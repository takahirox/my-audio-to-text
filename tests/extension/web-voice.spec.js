import { moonshineWorkerFixture } from '../fixtures/moonshine-worker.js';
import { build } from 'esbuild';
import { toolbarHarness } from './toolbar-harness.js';
import { floatingDisplays, dragDisplay } from './floating-displays.js';
import { test as base, expect, chromium } from '@playwright/test';
import { cp, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const real = process.env.WEB_VOICE_REAL === '1';
const test = base.extend({
  voice: async ({}, use, info) => {
    const temporary = await mkdtemp(path.join(tmpdir(), 'web-voice-')), root = path.join(temporary, 'bundle');
    const richBundle = info.title.startsWith('rich framework') ? (await build({ entryPoints: ['tests/fixtures/rich-editors/editors.js'], bundle: true, write: false, define: { 'process.env.NODE_ENV': '"development"', global: 'globalThis' } })).outputFiles[0].text : null;
    const server = createServer((request, response) => {
      if (request.url === '/rich-editors.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(richBundle); return; }
      if (request.url === '/rich-editors') { response.end('<!doctype html><title>Real editor composers</title><style>section{margin:20px} [contenteditable],textarea{min-height:50px;white-space:pre-wrap}</style><script src="/rich-editors.js" defer></script>'); return; }
      response.writeHead(200, { 'Content-Type': 'text/html', ...(request.url.includes('policy-blocked') ? { 'Permissions-Policy': 'microphone=()' } : {}), ...(request.url.includes('strict-csp') ? { 'Content-Security-Policy': "script-src 'none'; worker-src 'none'; object-src 'none'" } : {}) });
      response.end(`<title>Voice fields</title><form><input id="first" value="before after"><textarea id="second">left right</textarea><button type="submit">Send</button></form>
        <input id="password" type="password"><input id="otp" autocomplete="one-time-code"><input id="card" autocomplete="cc-number"><input id="readonly" readonly><input id="disabled" disabled>
        <div contenteditable="true" id="basic">hello world</div><iframe src="/frame"></iframe>
        <script>window.submits=0;window.edits=[];document.querySelector('form').onsubmit=e=>{e.preventDefault();submits++};document.addEventListener('input',e=>edits.push(e.target.id));document.querySelector('iframe').remove();</script>`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let context;
    const pageErrors = [], remote = [];
    try {
      // Assemble the current extension sources directly. Real mode includes
      // the pinned Moonshine runtime; no unrelated optional weights required.
      if (real) await readFile('scripts/optional-asr-runtime.json');
      await cp('extension', path.join(root, 'extension'), { recursive: true });
      await cp('web', path.join(root, 'web'), { recursive: true, filter: source => !/\/(tts-assets|correction-assets)(\/|$)/.test(source) && (real || !/\/vendor(\/|$)/.test(source)) });
      await cp('extension/manifest.json', path.join(root, 'manifest.json'));
      if (!real) {
        // Insertion assertions recognize one utterance, regardless of Chromium's fake
        // microphone tone/silence cycle or how long placement checks take.
        const singleUtterance = /^(active recording stays|closed-shadow modal|stacked modal dialogs)/.test(info.title);
        const options = /^Floating Display (shows|translation failure|text processing)/.test(info.title) ? { partial: null } : {};
        for (const role of ['moonshine-small-ja', 'moonshine-medium']) await writeFile(path.join(root, `web/${role}-worker.js`), moonshineWorkerFixture(options));
      }
      if (info.title.includes('transport measurements')) {
        // Opt into the production worklet timestamps for the concurrent Live
        // microphone baseline; no PCM markers or resampler changes are needed.
        const audioFile = path.join(root, 'web/audio.js');
        await writeFile(audioFile, (await readFile(audioFile, 'utf8'))
          .replace('this.source = this.context.createMediaStreamSource', 'this.captureTimestamps = true; this.probeClock = performance.timeOrigin + performance.now() - this.context.currentTime * 1000; this.source = this.context.createMediaStreamSource')
          .replace('const onChunk = (chunk, capturedAt) => {', `const onChunk = (chunk, capturedAt) => {
            (globalThis.baselineDelays ??= []).push(performance.timeOrigin + performance.now() -
              (this.probeClock + (capturedAt + chunk.length / this.context.sampleRate) * 1000));`));
      }
      await writeFile(path.join(root, 'extension/toolbar-test-harness.js'), toolbarHarness);
      const background = path.join(root, 'extension/background.js');
      await writeFile(background, "import './toolbar-test-harness.js';\n" + await readFile(background, 'utf8'));
      const launch = () => chromium.launchPersistentContext(path.join(temporary, 'profile'), { channel: 'chromium', headless: true,
        ignoreDefaultArgs: ['--disable-extensions', ...(info.title.includes('back-forward navigation') ? ['--disable-back-forward-cache'] : [])], args: ['--enable-unsafe-extension-debugging', '--use-fake-device-for-media-stream',
          ...(info.title.includes('first site grant') ? ['--use-fake-ui-for-media-stream'] : []),
          ...(real ? [`--use-file-for-fake-audio-capture=${path.resolve('tests/fixtures/ordinary-english.wav')}${info.title.includes('overlap') ? '' : '%noloop'}`] : [])] });
      context = await launch();
      context.on('serviceworker', worker => worker.on('console', message => { if (['warning', 'error'].includes(message.type())) console.log(message.type(), message.text()); }));
      const cdp = await context.browser().newBrowserCDPSession();
      // Seed a real Chrome host grant as an installation/upgrade fixture. The
      // production optional-only manifest is restored before any feature test.
      // Native permission-bubble button automation is outside Playwright/CDP.
      const manifestPath = path.join(root, 'manifest.json'), originalManifest = await readFile(manifestPath, 'utf8');
      if (!info.title.includes('fresh install')) await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(originalManifest), host_permissions: ['http://*/*', 'https://*/*'] }));
      const { id } = await cdp.send('Extensions.loadUnpacked', { path: root });
      await writeFile(manifestPath, originalManifest);
      await cdp.send('Extensions.loadUnpacked', { path: root });
      let worker;
      const url = `chrome-extension://${id}/extension/`;
      if (!real) {
        // Mock Workers still use Live's real verified-asset preparation. Package
        // tiny deterministic files so overlap/isolation checks never fetch weights.
        for (const kind of ['moonshine-small-ja', 'moonshine-medium-en']) {
          const file = path.join(root, 'extension', `${kind}-assets.json`);
          const manifest = JSON.parse(await readFile(file, 'utf8'));
          manifest.revision = createHash('sha256').update(`web-voice-fixture-${kind}`).digest('hex');
          for (const [index, asset] of manifest.files.entries()) {
            const name = `voice-${kind}-${index}.bin`, bytes = Buffer.from(`controlled ${kind} ${asset.path}`);
            await writeFile(path.join(root, 'extension', name), bytes);
            Object.assign(asset, { bytes: bytes.length, sha256Chunks: [createHash('sha256').update(bytes).digest('hex')], sourceURL: url + name });
          }
          await writeFile(file, JSON.stringify(manifest));
        }
      }
      const instrument = () => {
        if (!navigator.mediaDevices || window.voiceResources) return;
        window.voiceFinals = [];
        window.voiceResources = { workers: [], streams: [], acquisitions: [], audioSamples: 0, arrivals: [], contexts: [] };
        const NativeContext = AudioContext;
        window.AudioContext = class extends NativeContext { constructor(...args) { super(...args); voiceResources.contexts.push(this); } };
        const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async options => {
          voiceResources.acquisitions.push({ active: navigator.userActivation.isActive });
          const stream = await getUserMedia(options); window.voiceResources.streams.push(stream); return stream;
        };
        const NativeWorker = Worker;
        window.Worker = class extends NativeWorker {
          constructor(...args) {
            super(...args);
            this.url = String(args[0]); this.released = false; window.voiceResources.workers.push(this);
            this.addEventListener('message', ({ data }) => { if (data.type === 'final') { const item = { id: data.id, text: data.text }; window.voiceFinals.push(item); console.debug('voice-test-final:' + JSON.stringify(item)); } });
          }
          postMessage(data, ...rest) {
            if (data.type === 'audio') { window.voiceResources.audioSamples += data.audio.length; if (voiceResources.arrivals.length < 2000) voiceResources.arrivals.push(performance.timeOrigin + performance.now()); }
            if (window.voiceDelay && ['load', 'stop'].includes(data.type)) { setTimeout(() => super.postMessage(data, ...rest), window.voiceDelay); return; }
            return super.postMessage(data, ...rest);
          }
          terminate() { this.released = true; super.terminate(); }
        };
      };
      await context.addInitScript(instrument);
      await writeFile(path.join(root, 'extension/voice-test-probe.js'), `(${instrument.toString()})();`);
      const captureJS = path.join(root, 'extension/web-voice-capture.js');
      await writeFile(captureJS, `(${instrument.toString()})();\n` + await readFile(captureJS, 'utf8') + `\n(() => { if (globalThis.captureInstrumented) return; globalThis.captureInstrumented = true; const NativeCapture = WebVoiceCapture; globalThis.WebVoiceCapture = class extends NativeCapture {
        constructor(...args) { super(...args); globalThis.captureProbe = this; this.measurements = { encodeMs: 0, messages: 0, bytes: 0, peakPending: 0 }; }
        chunk(...args) { const before = performance.now(); super.chunk(...args); const m = this.measurements; m.encodeMs += performance.now()-before; m.messages++; m.bytes += (args[0]?.length || 0)*4; m.peakPending = Math.max(m.peakPending, this.pending.size); }
      }; })();`);
      const runtimeHTML = path.join(root, 'extension/web-voice-runtime.html');
      await writeFile(runtimeHTML, (await readFile(runtimeHTML, 'utf8')).replace('<body>', '<body><script src="voice-test-probe.js"></script>'));
      context.on('page', page => page.on('pageerror', error => pageErrors.push(error.message)));
      context.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(`http://127.0.0.1:${server.address().port}/`)) remote.push(request.url()); });
      const library = await context.newPage(); await library.goto(url + 'graph-library.html');
      await expect(library.locator('#graph-list button[data-id]')).toHaveCount(1);
      const graphId = await library.evaluate(async () => {
        const { GraphLibrary, readLibrary } = await import('./graph-library.js'), { graphNode, edge } = await import('./graph.js');
        const graph = { version: 15, nodes: [graphNode('MicrophoneAudio', 'mic'), graphNode('SpeechToTextMoonshineSmallJa', 'asr'), graphNode('FocusedInputTextOutputNode', 'field')],
          edges: [edge('mic','audio','asr','audio'),edge('asr','final','field','text')] };
        const store = new GraphLibrary(localStorage), next = await store.create({ name: 'Dictation', graph }, readLibrary(localStorage).revision);
        const id = next.graphs.at(-1).id; await store.assign('webVoice', id, next.revision); return id;
      });
      await library.reload();
      await expect.poll(async () => {
        for (const candidate of [...context.serviceWorkers()].reverse()) {
          if (await candidate.evaluate(() => !!globalThis.toolbarMenus?.['live-library']).catch(() => false)) { worker = candidate; return true; }
        }
        return false;
      }).toBe(true);
      // Headless event calls cannot supply native context-menu activation.
      // Control only the request result, retaining Chrome's real host grants.
      await worker.evaluate(() => { chrome.permissions.request = options => chrome.permissions.contains(options); });
      const website = await context.newPage(); await website.goto(`http://127.0.0.1:${server.address().port}/`);
      await use({ context, library, website, url, cdp, id, graphId, pageErrors, remote, root, worker,
        async restart() {
          const websiteURL = website.url(); await context.close(); context = await launch();
          this.context = context; this.cdp = await context.browser().newBrowserCDPSession();
          // Reapply the fixture's native host grant: loading an unpacked optional-only
          // manifest does not persist the earlier required-host installation grant.
          await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(originalManifest), host_permissions: ['http://*/*', 'https://*/*'] }));
          expect((await this.cdp.send('Extensions.loadUnpacked', { path: root })).id).toBe(id);
          await writeFile(manifestPath, originalManifest);
          await this.cdp.send('Extensions.loadUnpacked', { path: root });
          this.library = await context.newPage(); await this.library.goto(url + 'graph-library.html');
          await expect.poll(async () => {
            for (const candidate of [...context.serviceWorkers()].reverse()) {
              if (await candidate.evaluate(() => !!globalThis.toolbarMenus?.['live-library']).catch(() => false)) { this.worker = candidate; return true; }
            }
            return false;
          }).toBe(true);
          await this.worker.evaluate(() => { chrome.permissions.request = options => chrome.permissions.contains(options); });
          this.website = await context.newPage(); await this.website.goto(websiteURL);
        } });
      if (info.status !== info.expectedStatus) console.log('Toolbar diagnostics', await Promise.all(context.serviceWorkers().map(w => w.evaluate(() => ({ menus: toolbarMenus, calls: globalThis.permissionCalls, url: location.href })).catch(e => ({ error: e.message })))));
      if (info.status !== info.expectedStatus && !library.isClosed()) console.log('Voice test state:', await library.evaluate(async () => ({
        preferences: await chrome.storage.local.get(['web-voice-typing-v1', 'web-microphone-default-v1']),
        origins: (await chrome.permissions.getAll()).origins, registered: (await chrome.scripting.getRegisteredContentScripts()).length,
        status: document.getElementById('web-voice-status')?.textContent,
        offscreen: (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length
      })));
      expect(pageErrors).toEqual([]); expect(remote).toEqual([]);
    } finally { await context?.close(); await rm(temporary, { recursive: true, force: true }); await new Promise(resolve => server.close(resolve)); }
  },
});
const widget = page => page.locator('[data-local-web-voice]');
// The closed shadow root prevents page-world code from inspecting the control.
// A real pointer click is delivered using its host's visible geometry.
async function mic(page) {
  const box = await widget(page).boundingBox(); expect(box).not.toBeNull();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}
// DevTools can inspect closed Shadow DOM without adding page-world access or
// production-only test hooks. Activation still uses real pointer/key events.
async function controlUI(t, focus = false) {
  await expect(widget(t.website)).toBeVisible();
  return inspectControl(t, focus);
}
// A widget relocated into a site's closed-root modal is also opaque to
// Playwright locators. Inspect it through DevTools, just like its own root.
async function inspectControl(t, focus = false) {
  const cdp = await t.context.newCDPSession(t.website);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = node => node.attributes?.includes('data-local-web-voice') ? node :
      [...node.children || [], ...node.shadowRoots || []].map(find).find(Boolean);
    const host = find(root); expect(host?.shadowRoots).toHaveLength(1);
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
    const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, arguments:[{ value:focus }],
      functionDeclaration: `function(focus) {
        const button = this.querySelector('button'), svg = button.querySelector('svg'), status = this.querySelector('span');
        if (focus) button.focus();
        const style = getComputedStyle(button), motion = getComputedStyle(svg);
        const rect = element => { const r = element.getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height }; };
        return { icon:svg.dataset.icon, path:svg.firstChild.getAttribute('d'), viewBox:svg.getAttribute('viewBox'),
          ariaHidden:svg.getAttribute('aria-hidden'), focusable:svg.getAttribute('focusable'), text:button.textContent,
          label:button.getAttribute('aria-label'), title:button.title, disabled:button.disabled, status:status.textContent,
          button:rect(button), svg:rect(svg), bubble:rect(status), bubbleClip:getComputedStyle(status).clipPath, theme:this.host.dataset.theme,
          circle:style.borderRadius, display:style.display, align:style.alignItems, justify:style.justifyContent,
          padding:style.padding, boxSizing:style.boxSizing, appearance:style.appearance, lineHeight:style.lineHeight,
          color:style.color, background:style.backgroundColor, fill:motion.fill, animation:motion.animationName,
          outline:style.outlineStyle, focused:this.activeElement === button, visibility:style.visibility };
      }` });
    return result.value;
  } finally { await cdp.detach(); }
}
async function recoveryUI(t, label) {
  const cdp = await t.context.newCDPSession(t.website);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = node => node.attributes?.includes('data-local-text-recovery') ? node : [...node.children || [], ...node.shadowRoots || []].map(find).find(Boolean);
    const panel = find(root); expect(panel).toBeTruthy();
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: panel.shadowRoots[0].backendNodeId });
    const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, arguments: [{ value: label }],
      functionDeclaration: `function(label){ const button = [...this.querySelectorAll('button')].find(b=>b.textContent===label), preview=this.querySelector('textarea'); const r=button?.getBoundingClientRect(); return {x:r&&r.x+r.width/2,y:r&&r.y+r.height/2,disabled:button?.disabled,previewFocused:this.activeElement===preview,previewHidden:preview.hidden,text:preview.value}; }` });
    return result.value;
  } finally { await cdp.detach(); }
}
async function recoveryAction(t, label) {
  const ui = await recoveryUI(t, label);
  expect(ui.disabled).toBe(false); await t.website.mouse.click(ui.x, ui.y);
}
function expectIcon(ui, icon) {
  expect(ui.icon).toBe(icon); expect(ui.viewBox).toBe('0 -960 960 960');
  expect(ui.ariaHidden).toBe('true'); expect(ui.focusable).toBe('false'); expect(ui.text).toBe('');
  expect(ui.button.width).toBe(36); expect(ui.button.height).toBe(36);
  // A rotating SVG's bounding rectangle grows mid-animation; its CSS size is
  // asserted at rest/reduced motion, along with the actual centered geometry.
  if (ui.animation === 'none') { expect(ui.svg.width).toBe(20); expect(ui.svg.height).toBe(20); }
  expect(ui.svg.x + ui.svg.width / 2).toBeCloseTo(ui.button.x + 18, 1);
  expect(ui.svg.y + ui.svg.height / 2).toBeCloseTo(ui.button.y + 18, 1);
  expect(ui.fill).toBe(ui.color);
}
function intersects(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
function fitsViewport({ visible, box }, { width, height }) {
  return visible && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height;
}

const toolbarWorker = t => t.worker;
async function toolbarVoiceState(t) {
  return toolbarWorker(t).evaluate(() => toolbarMenus['web-microphone']);
}
async function microphoneHierarchy(t) {
  await expect.poll(() => toolbarWorker(t).evaluate(() => Object.values(toolbarMenus)
    .filter(item => !item.parentId || item.parentId === 'microphone' || item.parentId === 'microphone-position')
    .map(({ id, parentId, title, type }) => ({ id, parentId, title, type })))).toEqual([
    { id: 'microphone', title: 'Microphone' },
    { id: 'web-microphone', parentId: 'microphone', title: 'Enable', type: 'checkbox' },
    { id: 'microphone-position', parentId: 'microphone', title: 'Icon position' },
    { id: 'microphone-position:auto', parentId: 'microphone-position', title: 'Auto', type: 'radio' },
    { id: 'microphone-position:left', parentId: 'microphone-position', title: 'Left', type: 'radio' },
    { id: 'microphone-position:right', parentId: 'microphone-position', title: 'Right', type: 'radio' },
    { id: 'live-graphs', title: 'Graphs' },
  ]);
}
async function toolbarVoice(t, enabled) {
  await toolbarWorker(t).evaluate(checked => toolbarEvents.menu({ menuItemId: 'web-microphone', checked }), enabled);
  await expect.poll(async () => { const state = await toolbarVoiceState(t); return state?.enabled && state.checked === enabled; }).toBe(true);
}
async function enable(t) { await toolbarVoice(t, true); }
async function positionMenu(t, value) {
  await toolbarWorker(t).evaluate(value => toolbarEvents.menu({ menuItemId: 'microphone-position:' + value, checked: true }), value);
  await expect.poll(() => toolbarWorker(t).evaluate(() => Object.values(toolbarMenus).filter(item => item.parentId === 'microphone-position' && item.checked).map(item => item.id))).toEqual(['microphone-position:' + value]);
}
async function pageCapture(t, action = 'info') {
  return t.library.evaluate(async ({ url, action }) => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url);
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'ISOLATED', args: [action], func: action => {
      if (action === 'stall') captureProbe.ack = () => {};
      if (action === 'fallback') Object.defineProperty(AudioContext.prototype, 'audioWorklet', { get: () => undefined, configurable: true });
      if (action === 'end') voiceResources.streams[0].getTracks()[0].dispatchEvent(new Event('ended'));
      if (action === 'fail') navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Controlled missing microphone', 'NotFoundError'));
      if (action === 'delay') {
        const native = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async options => { const stream = await native(options); await new Promise(r => setTimeout(r, 1000)); return stream; };
      }
      return { acquisitions: voiceResources.acquisitions, transport: globalThis.captureProbe?.measurements, worklet: !!globalThis.captureProbe?.node?.port, pending: globalThis.captureProbe?.pending.size, streams: voiceResources.streams.filter(s => s.active).length, contexts: voiceResources.contexts.map(c => c.state) };
    } });
    return result.result;
  }, { url: t.website.url(), action });
}
async function permission(t, setting) {
  await t.cdp.send('Browser.setPermission', { permission: { name: 'microphone' }, setting, origin: new URL(t.website.url()).origin });
}
async function start(t, selector = '#first', grant = 'granted') {
  if (grant) await permission(t, grant);
  await t.website.bringToFront(); await t.website.locator(selector).focus();
  await t.website.locator(selector).evaluate(e => {
    if (e.setSelectionRange) e.setSelectionRange(7, 7);
    else { const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); const range = document.createRange(); range.setStart(walker.nextNode(), 6); range.collapse(true); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); }
  });
  await expect(widget(t.website)).toBeVisible(); await mic(t.website);
}
const recording = t => expect(widget(t.website)).toHaveAttribute('data-voice-state', 'recording', { timeout: real ? 120000 : 10000 });
async function offscreenCount(t) {
  return t.library.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length);
}
async function idle(t) { await expect.poll(() => offscreenCount(t)).toBe(0); }
async function stop(t) {
  await t.website.bringToFront(); await mic(t.website);
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'idle');
  const capture = await pageCapture(t); expect(capture.streams).toBe(0); expect(capture.contexts.every(state => state === 'closed')).toBe(true);
}
async function noVisibleRuntime(t, pages) {
  expect(t.context.pages().filter(p => /web-voice-(runtime|permission)\.html/.test(p.url()))).toHaveLength(0);
  if (pages) expect(t.context.pages()).toHaveLength(pages);
  const contexts = await t.library.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }));
  expect(contexts).toHaveLength(1);
}
// Offscreen documents are CDP targets, not Playwright Pages. Inspect the real
// target directly; never open a visible runtime document for test access.
async function runtime(t) {
  let target;
  await expect.poll(async () => {
    target = (await t.cdp.send('Target.getTargets')).targetInfos.find(x => x.url.includes('web-voice-runtime.html'));
    return !!target;
  }).toBe(true);
  const { sessionId } = await t.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false });
  let next = 0;
  const pending = new Map(), finals = [], errors = [];
  const listener = event => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    if (message.id) { const callback = pending.get(message.id); pending.delete(message.id); callback?.(message); }
    if (message.method === 'Runtime.consoleAPICalled') {
      const text = message.params.args[0]?.value;
      if (typeof text === 'string' && text.startsWith('voice-test-final:')) finals.push(JSON.parse(text.slice('voice-test-final:'.length)));
    }
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
  };
  t.cdp.on('Target.receivedMessageFromTarget', listener);
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, message => message.error ? reject(Error(message.error.message)) : resolve(message.result));
    t.cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
  });
  await send('Runtime.enable');
  return { finals, errors, targetId: target.targetId,
    async evaluate(fn, arg) {
      const result = await send('Runtime.evaluate', { expression: `(${fn.toString()})(${JSON.stringify(arg) ?? ''})`, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
    async detach() { t.cdp.off('Target.receivedMessageFromTarget', listener); await t.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}); },
  };
}
async function bootstrap(t, source) {
  await idle(t); // Ensure the next offscreen generation loads this test instrumentation.
  const file = path.join(t.root, 'extension/voice-test-probe.js');
  await writeFile(file, (await readFile(file, 'utf8')) + '\n' + source);
}

test('toolbar consent stays OFF for an assignment; ON never records, sensitive fields and OFF cleanup', async ({ voice: t }) => {
  await expect(t.library.locator('#web-voice-enabled, #web-voice-help')).toHaveCount(0);
  await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(false);
  await t.website.locator('#first').focus(); await expect(widget(t.website)).toHaveCount(0);
  await enable(t);
  await t.website.bringToFront(); await t.website.locator('#first').focus(); await expect(widget(t.website)).toBeVisible();
  expect((await pageCapture(t)).streams).toBe(0);
  for (const selector of ['#password', '#otp', '#card', '#readonly']) { await t.website.locator(selector).focus(); await expect(widget(t.website)).toHaveCount(0); }
  await toolbarVoice(t, false);
  await t.website.locator('#first').focus(); await expect(widget(t.website)).toHaveCount(0);
  expect(await t.library.evaluate(() => JSON.parse(localStorage.getItem('processing-graph-library-v1')).assignments.webVoice)).toBe(t.graphId);
  await enable(t); await start(t); await recording(t); await toolbarVoice(t, false); await idle(t);
  await expect(widget(t.website)).toHaveCount(0); expect((await pageCapture(t)).streams).toBe(0);
});

test('fresh install toolbar denial keeps native checkbox OFF without scripts or recording', async ({ voice: t }) => {
  test.skip(real);
  expect(await t.library.evaluate(async () => (await chrome.permissions.getAll()).origins)).toEqual([]);
  await toolbarWorker(t).evaluate(() => {
    globalThis.permissionCalls = [];
    chrome.permissions.request = async request => { permissionCalls.push(request); return false; };
  });
  await toolbarWorker(t).evaluate(() => toolbarEvents.menu({ menuItemId: 'web-microphone', checked: true }));
  await expect.poll(async () => (await toolbarVoiceState(t))?.enabled).toBe(true);
  expect((await toolbarVoiceState(t)).checked).toBe(false);
  expect(await toolbarWorker(t).evaluate(() => permissionCalls)).toEqual([{ origins: ['http://*/*', 'https://*/*'] }]);
  expect(await t.library.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length)).toBe(0);
  await t.website.locator('#first').focus(); await expect(widget(t.website)).toHaveCount(0);
});

test('pending toolbar permission ignores repeated clicks and external OFF cancels the grant', async ({ voice: t }) => {
  test.skip(real);
  await toolbarWorker(t).evaluate(() => {
    globalThis.permissionCalls = 0;
    chrome.permissions.request = () => { permissionCalls++; return new Promise(resolve => { globalThis.finishPermission = resolve; }); };
    toolbarEvents.menu({ menuItemId: 'web-microphone', checked: true });
    toolbarEvents.menu({ menuItemId: 'web-microphone', checked: true });
  });
  await expect.poll(async () => (await toolbarVoiceState(t))?.enabled).toBe(false);
  expect((await toolbarVoiceState(t)).checked).toBe(false);
  await t.library.evaluate(() => chrome.storage.local.set({ 'web-voice-typing-v1': { version: 1, enabled: false } }));
  await toolbarWorker(t).evaluate(() => finishPermission(true));
  await expect.poll(async () => (await toolbarVoiceState(t))?.enabled).toBe(true);
  expect((await toolbarVoiceState(t)).checked).toBe(false);
  expect(await toolbarWorker(t).evaluate(() => permissionCalls)).toBe(1);
});

test('toolbar state survives graph rebuilds, external permission removal and restart without restoring opt-in', async ({ voice: t }) => {
  test.skip(real);
  await microphoneHierarchy(t);
  await positionMenu(t, 'left'); await enable(t);
  const other = await t.context.newPage(); await other.goto(t.url + 'graph-library.html');
  const added = await addVoice(t, 'Rebuild menus');
  await expect.poll(() => toolbarWorker(t).evaluate(id => !!toolbarMenus['live-run:' + id], added)).toBe(true);
  await microphoneHierarchy(t);
  expect((await toolbarVoiceState(t)).checked).toBe(true);
  expect(await toolbarWorker(t).evaluate(() => toolbarMenus['microphone-position:left'].checked)).toBe(true);
  await other.evaluate(() => chrome.permissions.remove({ origins: ['http://*/*', 'https://*/*'] }));
  await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(false);
  await expect.poll(() => other.evaluate(async () => (await chrome.storage.local.get('web-voice-typing-v1'))['web-voice-typing-v1']?.enabled)).toBe(false);
  await t.restart();
  await microphoneHierarchy(t);
  await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(false);
  expect(await toolbarWorker(t).evaluate(() => toolbarMenus['microphone-position:left'].checked)).toBe(true);
  await t.website.locator('#first').focus(); await expect(widget(t.website)).toHaveCount(0);
});

test('failed OFF persistence still removes controls and stops capture; the error window retries canonical OFF', async ({ voice: t }) => {
  test.skip(real);
  await enable(t); await start(t); await recording(t);
  await toolbarWorker(t).evaluate(() => {
    const set = chrome.storage.local.set.bind(chrome.storage.local);
    globalThis.restorePreferenceWrite = () => { chrome.storage.local.set = set; };
    chrome.storage.local.set = value => value['web-voice-typing-v1']?.enabled === false ? Promise.reject(Error('Controlled OFF write failure')) : set(value);
  });
  const opened = t.context.waitForEvent('page', { predicate: page => page.url().includes('web-voice-consent.html') });
  await toolbarVoice(t, false);
  const recovery = await opened; await recovery.waitForLoadState();
  await expect(recovery.locator('#error')).toContainText('Could not save OFF');
  await expect(widget(t.website)).toHaveCount(0); await idle(t);
  expect((await pageCapture(t)).streams).toBe(0);
  expect(await t.library.evaluate(async () => (await chrome.storage.local.get('web-voice-typing-v1'))['web-voice-typing-v1'].enabled)).toBe(true);
  await toolbarWorker(t).evaluate(() => restorePreferenceWrite());
  await recovery.getByRole('button', { name: 'Retry OFF', exact: true }).click();
  await expect.poll(() => recovery.isClosed()).toBe(true);
  expect(await t.library.evaluate(async () => (await chrome.storage.local.get('web-voice-typing-v1'))['web-voice-typing-v1'].enabled)).toBe(false);
});

test('rejected menu permission request offers a small explicit consent button with a fresh user gesture', async ({ voice: t }) => {
  test.skip(real);
  await toolbarWorker(t).evaluate(() => { chrome.permissions.request = () => Promise.reject(Error('This function must be called during a user gesture.')); });
  const opened = t.context.waitForEvent('page', { predicate: page => page.url().includes('web-voice-consent.html') });
  await toolbarWorker(t).evaluate(() => toolbarEvents.menu({ menuItemId: 'web-microphone', checked: true }));
  const consent = await opened; await consent.waitForLoadState();
  await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(false);
  await consent.evaluate(() => {
    globalThis.permissionGesture = false;
    const request = chrome.permissions.request.bind(chrome.permissions);
    chrome.permissions.request = options => { permissionGesture = navigator.userActivation.isActive; if (!permissionGesture) throw Error('Missing user gesture'); return request(options); };
  });
  await consent.getByRole('button', { name: 'Enable', exact: true }).click();
  await expect.poll(() => consent.isClosed()).toBe(true);
  await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(true);
  await t.website.bringToFront(); await t.website.locator('#first').focus(); await expect(widget(t.website)).toBeVisible();
  expect((await pageCapture(t)).streams).toBe(0); await idle(t);
});

async function assignLiveMicrophone(t) {
  await t.library.evaluate(async () => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js'), { graphNode, edge, GRAPH_VERSION } = await import('./graph.js');
    const graph = { version: GRAPH_VERSION, nodes: [graphNode('MicrophoneAudio', 'mic'), graphNode('SpeechToTextMoonshineSmallJa', 'asr'), graphNode('Display', 'display')],
      edges: [edge('mic', 'audio', 'asr', 'audio'), edge('asr', 'final', 'display', 'input1')] };
    const store = new GraphLibrary(localStorage), next = await store.create({ name: 'Independent Live', graph }, readLibrary(localStorage).revision);
    await store.assign('live', next.graphs.at(-1).id, next.revision);
  });
}
async function openLive(t) {
  await t.cdp.send('Browser.setPermission', { permission: { name: 'microphone' }, setting: 'granted', origin: t.url.replace(/\/extension\/$/, '') });
  const live = await t.context.newPage(); await live.goto(t.url + 'recorder.html');
  await expect(live.locator('#model-status')).toHaveText('Ready');
  return live;
}
async function expectLiveRecording(live) {
  await expect(live.locator('#session-state')).toHaveText('Recording');
  await expect(live.locator('#errors')).toBeEmpty();
  expect(await live.evaluate(() => ({ workers: voiceResources.workers.filter(w => !w.released).length,
    tracks: voiceResources.streams.flatMap(s => s.getTracks()).filter(t => t.readyState === 'live').length }))).toEqual({ workers: 1, tracks: 1 });
}

test('Material Symbols circle: isolated styles, light/dark, focus, hover, reduced motion and forced colors', async ({ voice: t }, info) => {
  test.skip(real, 'Visual checks use the lightweight installed extension.');
  await enable(t); await t.website.bringToFront();
  await t.website.evaluate(() => {
    const style = document.createElement('style');
    style.textContent = `body{padding:70px;background:#fafafa} input{width:220px;height:34px}
      button,svg{width:100px!important;padding:40px!important;fill:lime!important}
      [data-local-web-voice]{width:300px!important;margin:20px!important;font-size:80px!important}`;
    document.head.append(style);
  });
  await t.website.locator('#first').focus();
  let ui = await controlUI(t); expectIcon(ui, 'mic');
  const micSource = await readFile(path.join(t.root,'extension/icons/material-symbols/mic.svg'), 'utf8');
  expect(micSource).toContain(`d="${ui.path}"`);
  expect(ui).toMatchObject({ circle:'50%', display:'inline-flex', align:'center', justify:'center', padding:'0px', boxSizing:'border-box', appearance:'none', lineHeight:'14px', theme:'light', disabled:false, label:'Start voice typing', title:'Start voice typing', status:'' });
  expect(await t.website.locator('[data-local-web-voice]').evaluate(e => e.shadowRoot)).toBeNull();
  const idleBackground = ui.background;
  await t.website.mouse.move(ui.button.x + 18, ui.button.y + 18);
  expect((await controlUI(t)).background).not.toBe(idleBackground);
  ui = await controlUI(t, true); expect(ui.focused).toBe(true); expect(ui.outline).toBe('solid');
  await t.website.screenshot({ path:info.outputPath('mic-light-focus.png'),clip:{x:0,y:50,width:600,height:220} });
  await t.website.locator('#first').focus();
  await t.website.locator('#first').evaluate(e => e.setSelectionRange(0,0));
  await t.website.keyboard.type('normal typing');
  await expect(t.website.locator('#first')).toHaveValue('normal typingbefore after');
  await t.website.mouse.move(0,0);
  for (const colorScheme of ['dark', 'light']) {
    await t.website.emulateMedia({ colorScheme, reducedMotion:'reduce' });
    await t.website.evaluate(dark => { document.documentElement.style.colorScheme = dark ? 'dark' : 'light'; document.body.style.background = dark ? '#141820' : '#fafafa'; }, colorScheme === 'dark');
    await expect.poll(async () => (await controlUI(t)).theme).toBe(colorScheme);
    ui = await controlUI(t); expectIcon(ui, 'mic');
    if (colorScheme === 'dark') { expect(ui.background).toBe('rgb(32, 40, 51)'); await t.website.screenshot({ path:info.outputPath('mic-dark.png'),clip:{x:0,y:50,width:600,height:220} }); }
  }
  await t.website.emulateMedia({ forcedColors:'active' });
  ui = await controlUI(t); expectIcon(ui, 'mic'); expect(ui.color).not.toBe(ui.background);
  await t.website.screenshot({ path:info.outputPath('mic-forced-colors.png') });
  await t.cdp.send('Browser.setPermission', { permission:{ name:'microphone' }, setting:'denied', origin:t.url.replace(/\/extension\/$/,'') });
  await controlUI(t,true); await t.website.keyboard.press('Space');
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
  await expect(widget(t.website)).toHaveAttribute('data-voice-state','error');
});

test('field attachment stays predictable across focus, reflow, zoom, resize and scroll', async ({ voice: t }, info) => {
  test.skip(real, 'Layout coverage uses controlled inference.');
  await enable(t); await t.website.bringToFront();
  await t.website.locator('#first').focus();
  await t.website.evaluate(() => {
    document.body.style.cssText = 'margin:0;min-height:2000px';
    for (const e of document.querySelectorAll('body > input, [contenteditable]')) e.remove();
    document.querySelector('form').style.cssText = 'position:absolute;left:100px;top:100px;display:flex;align-items:center;gap:60px';
    document.querySelector('#first').style.cssText = 'box-sizing:border-box;width:92px;height:22px';
    document.querySelector('#second').style.cssText = 'width:50px;height:22px';
  });
  await t.website.locator('#first').focus();
  const check = async () => {
    const ui = await controlUI(t), viewport = await t.website.evaluate(() => ({ width:innerWidth,height:innerHeight }));
    expect(ui.button.x).toBeGreaterThanOrEqual(4); expect(ui.button.y).toBeGreaterThanOrEqual(4);
    expect(ui.button.x + 36).toBeLessThanOrEqual(viewport.width - 4);
    expect(ui.button.y + 36).toBeLessThanOrEqual(viewport.height - 4);
    const field = await t.website.locator('#first').boundingBox();
    const preferredX = field.x + field.width + 6;
    const expectedX = preferredX + 36 <= viewport.width - 4 ? preferredX : field.x - 42;
    expect(ui.button.x).toBeCloseTo(Math.max(4, Math.min(viewport.width - 40, expectedX)), 1);
    expect(ui.button.y).toBeCloseTo(Math.max(4, Math.min(viewport.height - 40, field.y + (field.height - 36) / 2)), 1);
  };
  await expect(check).toPass({ timeout:5000 });
  for (const [width, height, left, top] of [[320,240,0,0],[320,240,228,0],[320,240,228,218],[600,360,250,160]]) {
    await t.website.setViewportSize({ width,height });
    await t.website.locator('form').evaluate((e, p) => { e.style.left = p.left+'px'; e.style.top = p.top+'px'; }, { left,top });
    // Reflow can occur without a resize.
    await expect(check).toPass({ timeout:5000 });
  }
  await t.website.evaluate(() => { document.body.style.zoom = '1.25'; });
  await expect(check).toPass({ timeout:5000 });
  await t.library.evaluate(async websiteURL => {
    const [tab] = await chrome.tabs.query({ url:websiteURL });
    await chrome.tabs.setZoom(tab.id,1.25);
  }, t.website.url());
  const metrics = await t.context.newCDPSession(t.website);
  await metrics.send('Emulation.setDeviceMetricsOverride', { width:600,height:360,deviceScaleFactor:2,mobile:false });
  await expect(check).toPass({ timeout:5000 });
  expect(await t.website.evaluate(() => devicePixelRatio)).toBeGreaterThan(1);
  await metrics.detach();
  await t.website.screenshot({ path:info.outputPath('mic-small-field-zoom.png') });
  await t.website.evaluate(() => scrollTo(0,900)); await expect(widget(t.website)).toBeHidden();
  await t.website.evaluate(() => scrollTo(0,0)); await expect(widget(t.website)).toBeVisible(); await check();
});


// Positioning fixtures use the installed content script and trusted activation;
// no page-world handles into its closed root or substituted collision APIs.
async function placementPage(t, extra = '') {
  await enable(t); await t.website.bringToFront();
  await t.website.setViewportSize({ width:480, height:320 });
  await t.website.evaluate(extra => {
    document.body.innerHTML = `<style>body{margin:0} #field{position:absolute;box-sizing:border-box;left:160px;top:120px;width:120px;height:36px}</style>
      <input id="field" value="before after">` + extra;
    window.siteClicks = 0;
    document.body.addEventListener('click', e => { if (e.target.closest('button,a,label')) siteClicks++; });
  }, extra);
  await t.website.locator('#field').focus();
}

test('position radios save while OFF and move idle and active controls live without changing caret', async ({ voice: t }) => {
  test.skip(real);
  await positionMenu(t, 'left');
  expect((await toolbarVoiceState(t)).checked).toBe(false);
  await placementPage(t);
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(118);
  await t.website.locator('#field').evaluate(field => field.setSelectionRange(3, 6, 'backward'));
  for (const [value, x] of [['right', 286], ['auto', 286], ['left', 118]]) {
    await positionMenu(t, value);
    await expect.poll(async () => (await controlUI(t)).button.x).toBe(x);
    expect(await t.website.locator('#field').evaluate(field => ({ focused: document.activeElement === field, start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection }))).toEqual({ focused: true, start: 3, end: 6, direction: 'backward' });
  }
  // Both explicit sides fall back at their edge, then clamp a full-width field.
  await t.website.locator('#field').evaluate(field => { field.style.left = '0px'; });
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(126);
  await positionMenu(t, 'right');
  await t.website.locator('#field').evaluate(field => { field.style.left = '360px'; });
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(318);
  await t.website.locator('#field').evaluate(field => { field.style.left = '0px'; field.style.width = '480px'; });
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(4);
  // Corrupt saved values restore the documented default in menus and content.
  await t.library.evaluate(() => chrome.storage.local.set({ 'web-microphone-position-v1': 'invalid' }));
  await expect.poll(() => toolbarWorker(t).evaluate(() => toolbarMenus['microphone-position:auto']?.checked)).toBe(true);
  await t.website.locator('#field').evaluate(field => { field.style.left = '160px'; field.style.width = '120px'; });
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(286);
  await start(t, '#field'); await recording(t);
  await positionMenu(t, 'left'); await expect.poll(async () => (await controlUI(t)).button.x).toBe(118);
  await mic(t.website); await idle(t);
});

test('idle mic stays visible and stable in a packed viewport without changing page layout', async ({ voice: t }) => {
  test.skip(real); await placementPage(t);
  const initial = (await controlUI(t)).button;
  expect(initial).toMatchObject({ x:286,y:120,width:36,height:36 });
  await occupyViewport(t);
  // Let mutation-triggered placement finish before checking visibility.
  await t.website.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(widget(t.website)).toBeVisible();
  expect((await controlUI(t)).button).toEqual(initial);
  expect(await t.website.locator('#field').boundingBox()).toMatchObject({ x:160,y:120,width:120,height:36 });
  expect(await t.website.locator('#field').evaluate(e => e.parentElement === document.body)).toBe(true);
  await expect(t.website.locator('#field')).toBeFocused();
  await start(t, '#field'); await recording(t);
  expect((await controlUI(t)).button).toEqual(initial);
  await stop(t); await idle(t);
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
  // The page is still clickable outside the existing mic's small hit target.
  await t.website.mouse.click(20,20); expect(await t.website.evaluate(() => siteClicks)).toBe(1);
  await t.website.locator('#field').focus();
  expect((await controlUI(t)).button).toEqual(initial);
  await t.website.locator('#cover').evaluate(e => e.remove());
  expect((await controlUI(t)).button).toEqual(initial);
  await idle(t);
});

test('right-side attachment uses only a deterministic left fallback at the viewport edge', async ({ voice: t }) => {
  test.skip(real); await placementPage(t, '<button id="neighbour" style="position:absolute;left:400px;top:120px;width:70px;height:36px">Send</button>');
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(286);
  await t.website.locator('#field').evaluate(e => { e.style.left = '360px'; });
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(318);
  const fallback = (await controlUI(t)).button;
  expect(intersects(fallback, await t.website.locator('#field').boundingBox())).toBe(false);
  expect(intersects(fallback, await t.website.locator('#neighbour').boundingBox())).toBe(false);
  await t.website.locator('#neighbour').click(); expect(await t.website.evaluate(() => siteClicks)).toBe(1);
  await t.website.locator('#field').focus();
  expect((await controlUI(t)).button).toEqual(fallback);
  await t.website.evaluate(() => {
    const other = document.createElement('textarea'); other.id = 'other';
    other.style.cssText = 'position:absolute;left:60px;top:200px;width:80px;height:36px;box-sizing:border-box';
    document.body.append(other); other.focus();
  });
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(146);
  await t.website.locator('#field').focus();
  expect((await controlUI(t)).button).toEqual(fallback);
  await expect(widget(t.website)).toHaveCount(1);
  await t.website.setViewportSize({ width:600,height:320 });
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(486);
  await idle(t);
});

async function occupyViewport(t, pocket = false) {
  await t.website.evaluate(pocket => {
    const cover = document.createElement('button'); cover.id = 'cover'; cover.textContent = 'Website';
    cover.style.cssText = `position:fixed;left:0;top:0;width:100%;height:${pocket ? '250px' : '100%'};border:0;padding:0`;
    document.body.append(cover);
    if (pocket) {
      const bottom = document.createElement('button'); bottom.id = 'bottom'; bottom.textContent = 'Website';
      bottom.style.cssText = 'position:fixed;left:0;top:250px;width:410px;height:70px;border:0;padding:0'; document.body.append(bottom);
    }
  }, pocket);
}

test('active recording stays beside its target in a crowded viewport with the same Stop, focus and status click-through', async ({ voice: t }) => {
  test.skip(real); await placementPage(t); await start(t, '#field'); await recording(t);
  await t.website.locator('#field').evaluate(e => e.setSelectionRange(7,7));
  const ui = await controlUI(t);
  // Status labels never intercept native page clicks, including when the label
  // overlaps another control.
  await t.website.evaluate(bubble => {
    const link = document.createElement('a'); link.id = 'under-status'; link.href = '#'; link.textContent = 'Link';
    link.style.cssText = `position:fixed;left:${bubble.x}px;top:${bubble.y}px;width:${bubble.width}px;height:${bubble.height}px`;
    link.onclick = e => e.preventDefault(); document.body.append(link);
  }, ui.bubble);
  await t.website.locator('#under-status').click();
  await t.website.locator('#field').focus();
  await occupyViewport(t, true);
  await expect(async () => {
    expect((await controlUI(t)).button).toEqual(ui.button);
  }).toPass();
  await expect(t.website.locator('#field')).toBeFocused();
  await expect(widget(t.website)).toHaveCount(1); await recording(t); await noVisibleRuntime(t);
  const clicks = await t.website.evaluate(() => siteClicks);
  const owner = await runtime(t);
  await expect.poll(() => owner.evaluate(() => voiceResources.audioSamples)).toBeGreaterThan(8000);
  await owner.detach();
  await stop(t); await idle(t);
  expect(await t.website.evaluate(() => siteClicks)).toBe(clicks);
  await expect(t.website.locator('#field')).toHaveValue('before confirmed fixtureafter');
  await expect(widget(t.website)).toBeVisible();
});

test('fully occupied active viewport retains Cancel and Stop without placement hops', async ({ voice: t }) => {
  test.skip(real); await placementPage(t); await bootstrap(t, 'window.voiceDelay = 1000;');
  await start(t, '#field');
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  await occupyViewport(t);
  await expect(widget(t.website)).toBeVisible();
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(286);
  await expect(t.website.locator('#field')).toBeFocused();
  await mic(t.website); await idle(t);
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
  await expect(widget(t.website)).toBeVisible();
  await t.website.locator('#cover').evaluate(e => e.remove());
  await start(t, '#field'); await recording(t);
  await occupyViewport(t);
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(286);
  const fallback = await controlUI(t); expectIcon(fallback, 'stop'); expect(fallback.disabled).toBe(false);
  expect(fallback.bubbleClip).toBe('none');
  await t.website.locator('#cover').evaluate(e => e.remove());
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(286);
  await recording(t); await expect(widget(t.website)).toHaveCount(1);
  await occupyViewport(t);
  await expect.poll(async () => (await controlUI(t)).button.x).toBe(286);
  await stop(t); await idle(t);
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
});


for (const phase of ['preparing', 'recording']) for (const unavailable of ['removed', 'disabled']) test(`unavailable target (${unavailable}) keeps ${phase === 'preparing' ? 'Cancel' : 'Stop'} reachable after resizing and opening a modal`, async ({ voice: t }) => {
  test.skip(real); await placementPage(t);
  if (phase === 'preparing') await bootstrap(t, 'window.voiceDelay = 3000;');
  await start(t, '#field');
  if (phase === 'recording') await recording(t);
  else await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  await expect.poll(async () => (await pageCapture(t)).streams).toBe(1);
  await t.website.evaluate(unavailable => {
    window.originalVoiceControl = document.querySelector('[data-local-web-voice]');
    const field = document.querySelector('#field');
    if (unavailable === 'removed') field.remove(); else field.disabled = true;
    const dialog = document.createElement('dialog'); dialog.id = 'modal'; dialog.textContent = 'Site dialog';
    document.body.append(dialog); dialog.showModal();
  }, unavailable);
  await t.website.setViewportSize({ width:240, height:180 });
  await expect(async () => {
    expect(await widget(t.website).evaluate(e => e === originalVoiceControl && e.parentElement.id === 'modal')).toBe(true);
    const ui = await controlUI(t);
    expect(ui.button.x).toBeGreaterThanOrEqual(4); expect(ui.button.x + 36).toBeLessThanOrEqual(236);
    expect(ui.button.y).toBeGreaterThanOrEqual(4); expect(ui.button.y + 36).toBeLessThanOrEqual(176);
    expect(await widget(t.website).evaluate(e => { const r = e.getBoundingClientRect(); return document.elementFromPoint(r.x + 18, r.y + 18) === e; })).toBe(true);
  }).toPass();
  expect((await controlUI(t, true)).focused).toBe(true);
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', phase);
  expect((await pageCapture(t)).streams).toBe(1);
  if (phase === 'preparing') await t.website.keyboard.press('Enter'); else await mic(t.website);
  await idle(t);
  expect((await pageCapture(t)).streams).toBe(0);
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
});

test('active Stop remains clickable above later maximum-z-index overlays, popovers and modal dialogs', async ({ voice: t }) => {
  test.skip(real); await placementPage(t); await start(t, '#field'); await recording(t);
  await occupyViewport(t);
  await t.website.locator('#cover').evaluate(e => { e.style.zIndex = '2147483647'; });
  const reachable = async () => {
    const rect = await widget(t.website).boundingBox();
    expect(await t.website.evaluate(rect => document.elementFromPoint(rect.x+18,rect.y+18)?.hasAttribute('data-local-web-voice'), rect)).toBe(true);
  };
  await expect(reachable).toPass();
  await t.website.evaluate(() => {
    const overlay = document.createElement('div'); overlay.id = 'popover'; overlay.popover = 'manual';
    overlay.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;margin:0';
    document.body.append(overlay); overlay.showPopover();
  });
  await expect(reachable).toPass();
  await t.website.evaluate(() => {
    document.querySelector('#popover').remove();
    const dialog = document.createElement('dialog'); dialog.id = 'modal'; dialog.textContent = 'Site dialog';
    document.body.append(dialog); dialog.showModal();
  });
  await expect(reachable).toPass();
  await controlUI(t, true); await t.website.keyboard.press('Enter'); await idle(t);
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
  await expect(widget(t.website)).toBeHidden();
});


for (const phase of ['preparing', 'recording']) test(`open-shadow modal keeps ${phase === 'preparing' ? 'Cancel' : 'Stop'} clickable and keyboard focusable`, async ({ voice: t }) => {
  test.skip(real); await placementPage(t);
  if (phase === 'preparing') await bootstrap(t, 'window.voiceDelay = 3000;');
  await start(t, '#field');
  if (phase === 'recording') await recording(t);
  else await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  await t.website.evaluate(() => {
    const outer = document.createElement('div'), inner = document.createElement('span');
    const dialog = document.createElement('dialog'); dialog.id = 'shadow-modal'; dialog.textContent = 'Site dialog';
    inner.attachShadow({ mode:'open' }).append(dialog);
    outer.attachShadow({ mode:'open' }).append(inner); document.body.append(outer);
    dialog.showModal();
  });
  await expect.poll(() => widget(t.website).evaluate(e => e.parentElement.id)).toBe('shadow-modal');
  await expect(widget(t.website)).toHaveCount(1);
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', phase);
  await controlUI(t, true);
  // A placement recheck must not re-promote a reachable shadow control and
  // discard its keyboard focus just because document hits retarget its host.
  await t.website.evaluate(async () => {
    window.dispatchEvent(new Event('scroll'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  expect((await controlUI(t)).focused).toBe(true);
  await mic(t.website); await idle(t);
  await expect(widget(t.website)).toBeHidden();
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
});

for (const phase of ['preparing', 'recording']) test(`closed-shadow modal keeps ${phase === 'preparing' ? 'Cancel' : 'Stop'} reachable without replacing the control or session`, async ({ voice: t }) => {
  test.skip(real); await placementPage(t);
  if (phase === 'preparing') await bootstrap(t, 'window.voiceDelay = 3000;');
  await start(t, '#field');
  if (phase === 'recording') await recording(t);
  else await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  const owner = await runtime(t);
  // Stop drains transcription, so make recording output deterministic before
  // opening the modal; preparation cancellation must not insert any text.
  if (phase === 'recording') await expect.poll(() => owner.evaluate(() => voiceResources.audioSamples)).toBeGreaterThan(8000);
  await t.website.evaluate(() => {
    window.originalVoiceControl = document.querySelector('[data-local-web-voice]');
    const outer = document.createElement('div'), inner = document.createElement('span');
    const dialog = window.siteModal = document.createElement('dialog'); dialog.textContent = 'Site dialog';
    inner.attachShadow({ mode:'closed' }).append(dialog);
    outer.attachShadow({ mode:'closed' }).append(inner); document.body.append(outer); dialog.showModal();
  });
  await expect.poll(() => t.website.evaluate(() => originalVoiceControl.parentElement === siteModal)).toBe(true);
  const ui = await inspectControl(t, true);
  expect(ui.visibility).toBe('visible'); expect(ui.focused).toBe(true); expect(ui.disabled).toBe(false);
  expect(ui.icon).toBe(phase === 'recording' ? 'stop' : 'progress_activity');
  await t.website.evaluate(async () => {
    window.dispatchEvent(new Event('scroll'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  expect((await inspectControl(t)).focused).toBe(true);
  expect(await t.website.evaluate(() => siteModal.querySelector('[data-local-web-voice]') === originalVoiceControl)).toBe(true);
  const current = await runtime(t); expect(current.targetId).toBe(owner.targetId); await current.detach();
  const reachable = await inspectControl(t);
  await t.website.mouse.click(reachable.button.x + 18, reachable.button.y + 18);
  await idle(t); await owner.detach();
  // Modal/widget focus pauses delivery instead of editing an unfocused field.
  await expect(t.website.locator('#field')).toHaveValue('before after');
  if (phase === 'recording') {
    await recoveryAction(t, 'Review text');
    expect(await recoveryUI(t)).toMatchObject({ previewHidden: false, previewFocused: true, text: 'confirmed fixture' });
    await recoveryAction(t, 'Discard retained text');
  }
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
  if (phase === 'preparing') await expect(widget(t.website)).toBeHidden();
});

for (const phase of ['preparing', 'recording']) test(`stacked modal dialogs keep ${phase === 'preparing' ? 'Cancel' : 'Stop'} in the active modal regardless of DOM order`, async ({ voice: t }) => {
  test.skip(real); await placementPage(t);
  if (phase === 'preparing') await bootstrap(t, 'window.voiceDelay = 3000;');
  await start(t, '#field');
  if (phase === 'recording') await recording(t);
  else await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  await t.website.evaluate(() => {
    const first = document.createElement('dialog'), second = document.createElement('dialog');
    first.id = 'first-modal'; second.id = 'second-modal';
    first.textContent = 'First dialog'; second.textContent = 'Second dialog';
    document.body.append(first, second); first.showModal(); second.showModal();
  });
  const inModal = async id => {
    await expect(async () => {
      expect(await widget(t.website).evaluate(e => e.parentElement.id)).toBe(id);
      const rect = await widget(t.website).boundingBox();
      expect(await t.website.evaluate(rect => document.elementFromPoint(rect.x + 18, rect.y + 18)?.hasAttribute('data-local-web-voice'), rect)).toBe(true);
    }).toPass();
  };
  await inModal('second-modal');
  await t.website.locator('#second-modal').evaluate(e => e.close()); await inModal('first-modal');
  // Reverse opening order without changing DOM order. Neither the first nor
  // last matching :modal can identify the active dialog in both cases.
  await t.website.evaluate(() => {
    document.querySelector('#second-modal').showModal();
    document.querySelector('#first-modal').close(); document.querySelector('#first-modal').showModal();
  });
  await inModal('first-modal');
  await t.website.locator('#first-modal').evaluate(e => e.close()); await inModal('second-modal');
  await expect(widget(t.website)).toHaveCount(1);
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', phase);
  if (phase === 'recording') {
    const owner = await runtime(t);
    await expect.poll(() => owner.evaluate(() => voiceResources.audioSamples)).toBeGreaterThan(8000);
    await owner.detach();
  }
  // Keyboard focus proves that the button is outside the inert subtree,
  // and a trusted click proves hit-testing reaches the same Cancel/Stop.
  await controlUI(t, true);
  expect((await controlUI(t)).focused).toBe(true);
  await mic(t.website); await idle(t);
  // Modal/widget focus pauses delivery instead of editing an unfocused field.
  await expect(t.website.locator('#field')).toHaveValue('before after');
  if (phase === 'recording') await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  expect(await t.website.evaluate(() => siteClicks)).toBe(0);
});

async function realEvidence(t) {
  if (!real) return {};
  const sourceSha256 = {};
  for (const name of ['extension/session.js', 'extension/media-source.js', 'extension/page-target.js',
    'extension/web-voice-runtime.js', 'extension/web-voice-background.js', 'extension/web-voice-content.js',
    'web/optional-asr-core.js', 'web/transcription-nodes.js']) {
    const bytes = await readFile(name);
    expect((await readFile(path.join(t.root, name))).equals(bytes), `Use current source: ${name}`).toBe(true);
    sourceSha256[name] = createHash('sha256').update(bytes).digest('hex');
  }
  return { sourceSha256, fixtureSha256: createHash('sha256').update(await readFile('tests/fixtures/ordinary-english.wav')).digest('hex'),
    model: 'Moonshine streaming, CPU/WASM', assetManifest: JSON.parse(await readFile('scripts/optional-asr-runtime.json', 'utf8')) };
}

test('already granted input and textarea dictation stays in place, drains exactly once and closes offscreen resources', async ({ voice: t }, info) => {
  if (real) test.setTimeout(180000);
  await enable(t);
  const evidence = [];
  for (const [selector, prefix, suffix] of [['#first', 'before ', 'after'], ['#second', 'left ri', 'ght']]) {
    const pages = t.context.pages().length;
    await start(t, selector); await recording(t);
    await noVisibleRuntime(t, pages);
    await expect(t.website.locator(selector)).toBeFocused();
    expect(await t.website.locator(selector).evaluate(e => [e.selectionStart, e.selectionEnd])).toEqual([7, 7]);
    const r = await runtime(t);
    expect(await r.evaluate(() => ({ storage: !!chrome.storage, tabs: !!chrome.tabs, isolated: crossOriginIsolated }))).toEqual({ storage: false, tabs: false, isolated: true });
    await t.website.waitForTimeout(real ? 16000 : 650);
    await stop(t); await idle(t);
    const inserted = (await t.website.locator(selector).inputValue()).slice(prefix.length, -suffix.length);
    expect(inserted.trim()).toBeTruthy();
    expect(inserted).toBe([...new Map(r.finals.map(event => [event.id, event.text])).values()].filter(Boolean).join(''));
    if (!real) expect(inserted).toBe('confirmed fixture');
    expect(await t.website.locator(selector).inputValue()).toBe(prefix + inserted + suffix);
    expect(await t.website.evaluate(() => window.submits)).toBe(0); expect(r.errors).toEqual([]);
    await r.detach(); evidence.push({ selector, inserted, exactlyOnce: true, visibleRuntime: false });
  }
  await writeFile(info.outputPath('offscreen-voice-evidence.json'), JSON.stringify({ realModel: real,
    ...(await realEvidence(t)), browser: t.context.browser().version(), microphone: 'native gUM, fake device, CDP permission grant; native bubble buttons not automated',
    evidence, remoteRequests: t.remote, errors: t.pageErrors }, null, 2));
});

test('Floating Display shows two independent page panels and clears them while final insertion drains', async ({ voice: t }) => {
  test.skip(real);
  const other = 'Independent text';
  await t.library.evaluate(async ({ id, other }) => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js');
    const { graphNode, edge } = await import('./graph.js');
    const entry = readLibrary(localStorage).graphs.find(entry => entry.id === id);
    const literal = graphNode('Text', 'literal');
    literal.settings.value = other;
    entry.graph.nodes.push(graphNode('FloatingDisplay', 'preview'), literal, graphNode('FloatingDisplay', 'other'));
    entry.graph.edges.push(edge('asr', 'provisional', 'preview', 'text'), edge('literal', 'value', 'other', 'text'));
    for (const [port, value] of [['width', 210], ['height', 84]]) {
      const dimension = graphNode('Number', port);
      dimension.settings.value = value;
      entry.graph.nodes.push(dimension);
      entry.graph.edges.push(edge(port, 'value', 'other', port));
    }
    await new GraphLibrary(localStorage).save(id, entry.revision, entry.graph);
  }, { id: t.graphId, other });
  await enable(t);
  await t.website.setViewportSize({ width: 720, height: 420 });
  await start(t); await recording(t);
  const r = await runtime(t), panels = () => floatingDisplays(t.context, t.website);
  const field = t.website.locator('#first');
  try {
    expect(await r.evaluate(() => voiceResources.workers.filter(worker => !worker.released).length)).toBe(1);
    const emit = (type, id, text) => r.evaluate(message => {
      voiceResources.workers.find(worker => !worker.released).postMessage(message);
    }, { type, id, text });
    const visibleText = async () => (await panels()).filter(panel => panel.visible).map(panel => panel.text).sort();
    await expect.poll(visibleText).toEqual([other]);
    await emit('fixture-partial', 0, 'first hypothesis');
    await expect.poll(visibleText).toEqual([other, 'first hypothesis']);
    const initialIds = (await panels()).map(panel => panel.id);
    const smaller = { width: 500, height: 280 };
    await t.website.setViewportSize(smaller);
    await expect.poll(async () => (await panels()).map(panel => fitsViewport(panel, smaller))).toEqual([true, true]);
    const [b, a] = await panels();
    expect([b.id, a.id]).toEqual(initialIds);
    expect(b.box).toMatchObject({ width: 210, height: 84 });
    const micBefore = await inspectControl(t);
    expect(intersects(a.box, b.box)).toBe(false);
    expect(intersects(a.box, micBefore.button)).toBe(false);
    expect(intersects(b.box, micBefore.button)).toBe(false);
    await dragDisplay(t.website, a.box, 20, -110);
    const movedA = { ...a.box, x: a.box.x + 20, y: a.box.y - 110 };
    await expect.poll(async () => (await panels()).map(panel => panel.box)).toEqual([b.box, movedA]);
    expect((await inspectControl(t)).button).toEqual(micBefore.button);
    await expect(field).toBeFocused();

    await field.evaluate(field => {
      const dialog = document.createElement('dialog');
      dialog.id = 'floating-test-modal';
      dialog.style.margin = '40px auto auto';
      field.form.append(dialog);
      dialog.append(field);
      dialog.showModal();
      field.focus();
      field.setSelectionRange(7, 7);
    });
    await expect(t.website.locator('#floating-test-modal [data-local-web-voice]')).toHaveCount(1);
    await expect.poll(async () => (await panels()).map(panel => panel.box)).toEqual([b.box, movedA]);
    await dragDisplay(t.website, b.box, -40, -110);
    const movedB = { ...b.box, x: b.box.x - 40, y: b.box.y - 110 };
    await expect.poll(async () => (await panels()).map(panel => panel.box)).toEqual([movedB, movedA]);
    await expect(field).toBeFocused();

    const text = '<b>東京🙂</b> '.repeat(55).trim();
    await emit('fixture-partial', 0, text);
    const byId = async id => (await panels()).find(panel => panel.id === id);
    await expect.poll(() => byId(a.id)).toMatchObject({ text, visible: true, elements: 0, scrollable: true });
    const grown = await byId(a.id);
    expect(grown.box.height).toBeGreaterThan(movedA.height);
    expect(fitsViewport(grown, smaller)).toBe(true);

    await dragDisplay(t.website, grown.box, -45, -80, 'end');
    const resized = { ...grown.box, width: grown.box.width - 45, height: grown.box.height - 80 };
    expect((await byId(a.id)).box).toEqual(resized);
    await t.website.mouse.click(resized.x + resized.width - 14, resized.y + 12);
    await expect.poll(visibleText).toEqual([other]);
    await emit('fixture-partial', 0, 'reopened');
    await expect.poll(() => byId(a.id)).toMatchObject({ text: 'reopened', visible: true, box: resized });
    expect(await byId(b.id)).toMatchObject({ text: other, box: movedB });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('before after');

    await emit('fixture-final', 0, 'committed ');
    await expect.poll(() => byId(a.id)).toMatchObject({ text: '', visible: false });
    await expect.poll(visibleText).toEqual([other]);
    await expect(field).toHaveValue('before committed after');
    await field.evaluate(field => {
      const dialog = field.closest('dialog');
      dialog.before(field);
      dialog.close();
      dialog.remove();
      field.focus();
    });
    await expect(t.website.locator('html > [data-local-web-voice]')).toHaveCount(1);
    await expect.poll(() => byId(b.id)).toMatchObject({ text: other, visible: true, box: movedB });
    await emit('fixture-partial', 1, other);
    await expect.poll(visibleText).toEqual([other, other]);
    expect(await byId(a.id)).toMatchObject({ box: resized });
    expect(await byId(b.id)).toMatchObject({ box: movedB });
    await stop(t); await idle(t);
    expect(await panels()).toEqual([]);

    await start(t, '#second'); await recording(t);
    await expect.poll(visibleText).toEqual([other]);
    expect((await panels())[0].box).toEqual(b.box);
    await dragDisplay(t.website, b.box, -40, -30, 'start');
    expect((await panels())[0].box).toEqual({ x: b.box.x - 40, y: b.box.y - 30, width: 250, height: 114 });
    await toolbarVoice(t, false); await idle(t);
    await expect(widget(t.website)).toHaveCount(0);
    expect(await panels()).toEqual([]);
  } finally { await r.detach(); }
});

test('Floating Display text processing rejects an empty preview while final insertion continues', async ({ voice: t }) => {
  test.skip(real);
  await writeFile(path.join(t.root, 'web/text-summary-worker.js'), `self.onmessage = ({ data }) => {
    if (data.type === 'load') postMessage({ type: 'ready', id: data.id });
    if (data.type === 'process') postMessage({ type: 'result', id: data.id, result: 'processed ' + data.inputs[0] });
  };`);
  await t.library.evaluate(async id => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js');
    const { graphNode, edge } = await import('./graph.js');
    const { revision, graph } = readLibrary(localStorage).graphs.find(entry => entry.id === id);
    graph.nodes.push(graphNode('TextProcessingLfm2', 'processor'), graphNode('FloatingDisplay', 'preview'));
    graph.edges.push(edge('asr', 'provisional', 'processor', 'input1'), edge('processor', 'result', 'preview', 'text'));
    await new GraphLibrary(localStorage).save(id, revision, graph);
  }, t.graphId);
  await enable(t);
  await start(t); await recording(t);
  const r = await runtime(t);
  try {
    const emit = (type, id, text) => r.evaluate(message => {
      voiceResources.workers.find(worker => !worker.released && worker.url.endsWith('moonshine-small-ja-worker.js')).postMessage(message);
    }, { type, id, text });
    const field = t.website.locator('#first');
    await emit('fixture-partial', 0, 'first hypothesis');
    await expect.poll(async () => (await floatingDisplays(t.context, t.website)).map(panel => panel.text))
      .toEqual(['processed first hypothesis']);
    await expect(field).toHaveValue('before after');

    // The ASR clears the provisional input as it delivers this final.
    await emit('fixture-final', 0, 'first ');
    await expect(field).toHaveValue('before first after');
    await expect.poll(async () => (await inspectControl(t)).status).toMatch(/^Preview · processor: .*Text processing needs nonempty combined input/);
    await recording(t);
    expect(await inspectControl(t)).toMatchObject({ icon: 'stop', disabled: false });
    await emit('fixture-final', 1, 'second ');
    await expect(field).toHaveValue('before first second after');
    await expect(field).toBeFocused();
    await stop(t); await idle(t);
    expect(await floatingDisplays(t.context, t.website)).toEqual([]);
  } finally { await r.detach(); }
});

for (const { scenario, shared, preview, warning } of [
  { scenario: 'preview-only worker rejection', shared: false, preview: 'bad preview', warning: 'Controlled preview rejection' },
  { scenario: 'shared worker rejection', shared: true, preview: 'bad preview', warning: 'Controlled preview rejection' },
  { scenario: 'shared input over the character limit', shared: true, preview: 'x'.repeat(1001), warning: 'Provisional translation accepts at most 1,000 characters.' },
]) test(`Floating Display translation failure (${scenario}) keeps final insertion active`, async ({ voice: t }) => {
  test.skip(real);
  const bytes = Buffer.from('controlled PLaMo weights');
  await writeFile(path.join(t.root, 'extension/plamo-fixture.bin'), bytes);
  await writeFile(path.join(t.root, 'extension/plamo-assets.json'), JSON.stringify([{
    path: 'plamo-3-translate-2b-Q4_K_M.gguf', bytes: bytes.length,
    sha256Chunks: [createHash('sha256').update(bytes).digest('hex')], sourceURL: t.url + 'plamo-fixture.bin',
  }]));
  await writeFile(path.join(t.root, 'web/plamo-worker.js'), `self.onmessage = ({ data }) => {
    if (data.type === 'load') postMessage({ type: 'ready', id: data.id });
    if (data.type === 'translate') postMessage(data.text === 'bad preview'
      ? { type: 'error', id: data.id, message: 'Controlled preview rejection' }
      : { type: 'result', id: data.id, texts: ['translated ' + data.text] });
    if (data.type === 'drain') postMessage({ type: 'drained', id: data.id });
  };`);
  await t.library.evaluate(async ({ id, shared }) => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js');
    const { graphNode, edge } = await import('./graph.js');
    const { prepareGraphModelAssets } = await import('./graph-model-preparation.js');
    const { revision, graph } = readLibrary(localStorage).graphs.find(entry => entry.id === id);
    graph.nodes.push(graphNode('Plamo3Translate2B', 'translate'), graphNode('FloatingDisplay', 'preview'));
    graph.edges.push(edge('asr', 'provisional', 'translate', shared ? 'provisional' : 'text'),
      edge('translate', shared ? 'provisionalText' : 'text', 'preview', 'text'));
    if (shared) {
      graph.edges[1] = edge('asr', 'final', 'translate', 'text');
      graph.edges.push(edge('translate', 'text', 'field', 'text'));
    }
    await prepareGraphModelAssets(graph);
    await new GraphLibrary(localStorage).save(id, revision, graph);
  }, { id: t.graphId, shared });
  await enable(t);
  await start(t); await recording(t);
  const r = await runtime(t);
  try {
    const emit = (type, id, text) => r.evaluate(message => {
      voiceResources.workers.find(worker => !worker.released && worker.url.endsWith('moonshine-small-ja-worker.js')).postMessage(message);
    }, { type, id, text });
    const field = t.website.locator('#first'), prefix = shared ? 'translated ' : '';
    await emit('fixture-final', 0, 'first ');
    await expect(field).toHaveValue(`before ${prefix}first after`);
    await emit('fixture-partial', 1, preview);
    await expect.poll(async () => (await inspectControl(t)).status).toBe(`Preview · translate: Translation unavailable: ${warning}`);
    await recording(t);
    expect(await inspectControl(t)).toMatchObject({ icon: 'stop', disabled: false });
    await expect(field).toHaveValue(`before ${prefix}first after`);
    await emit('fixture-final', 1, 'second ');
    await expect(field).toHaveValue(`before ${prefix}first ${prefix}second after`);
    await expect(field).toBeFocused();
    await stop(t); await idle(t);
  } finally { await r.detach(); }
});

for (const viewport of [{ width: 320, height: 240 }, { width: 620, height: 800 }]) test(`Floating Display keeps Live Stop reachable at ${viewport.width}×${viewport.height}`, async ({ voice: t }) => {
  test.skip(real);
  const text = '<b>Live text</b> '.repeat(55).trim(), other = 'Second Live display';
  const id = await t.library.evaluate(async ([text, other]) => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js');
    const { graphNode, edge, GRAPH_VERSION } = await import('./graph.js');
    const graph = { version: GRAPH_VERSION, nodes: [], edges: [] };
    for (const [index, value] of [text, other].entries()) {
      const literal = graphNode('Text', 'literal-' + index);
      literal.settings.value = value;
      const display = graphNode('FloatingDisplay', 'display-' + index);
      graph.nodes.push(literal, display);
      graph.edges.push(edge(literal.id, 'value', display.id, 'text'));
    }
    const name = 'Translate Japanese to English with a live preview of the original transcript and the translated text side by side';
    const next = await new GraphLibrary(localStorage).create({ name, graph }, readLibrary(localStorage).revision);
    return next.graphs.at(-1).id;
  }, [text, other]);
  const live = await t.context.newPage();
  await live.setViewportSize(viewport);
  await live.goto(t.url + 'recorder.html?graph=' + id);
  await expect(live.locator('#model-status')).toHaveText('Ready');
  const panels = () => floatingDisplays(t.context, live);
  const stop = live.getByRole('button', { name: 'Stop' });
  const status = live.locator('#session-state');
  expect(await panels()).toEqual([]);
  await live.locator('#start').click();
  await expect.poll(async () => (await panels()).map(panel => panel.text).sort()).toEqual([text, other]);
  await expect(status).toHaveText('Running');
  const [first, second] = await panels();
  expect(intersects(first.box, second.box)).toBe(false);
  const controls = await live.locator('.recording-heading').boundingBox();
  for (const panel of [first, second]) {
    expect(panel).toMatchObject({ elements: 0, visible: true });
    expect(panel.box.x).toBeGreaterThanOrEqual(0);
    expect(panel.box.y + panel.box.height).toBeLessThanOrEqual(viewport.height);
    expect(intersects(panel.box, controls)).toBe(false);
  }
  if (viewport.width === 320) {
    expect(await live.locator('#live-graph-name').evaluate(title =>
      title.clientHeight > parseFloat(getComputedStyle(title).lineHeight) * 1.5)).toBe(true);
    for (const panel of [first, second]) expect(panel.textHeight).toBeGreaterThanOrEqual(20);
    for (const height of [321, 330, 360]) {
      const size = { ...viewport, height };
      await live.setViewportSize(size);
      await expect(stop).toBeInViewport();
      const heading = await live.locator('.recording-heading').boundingBox();
      await expect(async () => {
        const resized = await panels();
        expect(resized).toHaveLength(2);
        expect(intersects(resized[0].box, resized[1].box)).toBe(false);
        for (const panel of resized) {
          expect(fitsViewport(panel, size)).toBe(true);
          expect(panel.box.y).toBeGreaterThanOrEqual(heading.y + heading.height);
          expect(panel.textHeight).toBeGreaterThanOrEqual(20);
        }
      }).toPass({ timeout: 2000 });
    }
    const long = (await panels()).find(panel => panel.text === text);
    expect(long.scrollable).toBe(true);
    const { x, y, width, height } = long.box;
    await live.mouse.move(x + width / 2, y + height - 18);
    await live.mouse.wheel(0, 80);
    await expect.poll(async () => (await panels()).find(panel => panel.id === long.id).scrollTop).toBeGreaterThan(0);
    await live.mouse.click(x + width - 14, y + 12);
    await expect.poll(async () => (await panels()).filter(panel => panel.visible).map(panel => panel.text)).toEqual([other]);
    await expect(status).toHaveText('Running');
    await expect(stop).toBeInViewport();
  } else {
    const smaller = { width: 500, height: 620 };
    await live.setViewportSize(smaller);
    await expect.poll(async () => (await panels()).map(panel => fitsViewport(panel, smaller))).toEqual([true, true]);
    const [resizedFirst, resizedSecond] = await panels();
    expect([resizedFirst.id, resizedSecond.id]).toEqual([first.id, second.id]);
    expect(intersects(resizedFirst.box, resizedSecond.box)).toBe(false);
    const resizedControls = await live.locator('.recording-heading').boundingBox();
    const control = await stop.boundingBox();
    await dragDisplay(live, resizedFirst.box,
      control.x + (control.width - resizedFirst.box.width) / 2 - resizedFirst.box.x,
      control.y + (control.height - resizedFirst.box.height) / 2 - resizedFirst.box.y);
    const [moved, untouched] = await panels();
    expect(moved.box).not.toEqual(resizedFirst.box);
    expect(intersects(moved.box, resizedControls)).toBe(false);
    expect(untouched).toEqual(resizedSecond);

    await live.setViewportSize({ ...smaller, height: 660 });
    // Long text uses the new space while a dragged short panel stays in place.
    const long = [moved, untouched].find(panel => panel.text === text);
    await expect.poll(async () => (await panels()).find(panel => panel.id === long.id).box.height)
      .toBeGreaterThan(long.box.height);
    const short = (await panels()).find(panel => panel.text === other);
    if (moved.text === other) expect(short).toEqual(moved);
    else expect(short.box.y).toBeGreaterThan(untouched.box.y);
  }
  await stop.click({ timeout: 2000 });
  await expect(status).toHaveText('Completed');
  await expect.poll(panels).toEqual([]);
});

test('first site grant and already granted capture create zero visible pages', async ({ voice: t }) => {
  test.skip(real); await enable(t); await permission(t, 'prompt');
  expect(await t.website.evaluate(() => navigator.permissions.query({ name: 'microphone' }).then(p => p.state))).toBe('prompt');
  const pages = t.context.pages().length;
  await start(t, '#first', null);
  await recording(t);
  // Fake UI accepts the first native request without persisting a site grant.
  // Explicit site-scoped CDP grant covers the already-granted second request.
  await permission(t, 'granted');
  await noVisibleRuntime(t, pages); await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await start(t, '#second', null); await recording(t); await noVisibleRuntime(t, pages);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
});

for (const action of ['deny', 'cancel in page', 'navigate target']) test(`pending site microphone permission: ${action} releases capture without inserting`, async ({ voice: t }) => {
  test.skip(real); await enable(t);
  const pages = t.context.pages().length;
  if (action === 'deny') await permission(t, 'denied');
  else { await permission(t, 'granted'); await pageCapture(t, 'delay'); }
  await start(t, '#first', null);
  if (action !== 'deny') await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  if (action === 'cancel in page') await mic(t.website);
  if (action === 'navigate target') await t.website.reload();
  await idle(t); expect(t.context.pages()).toHaveLength(pages);
  await expect(t.website.locator('#first')).toHaveValue('before after');
  if (action !== 'navigate target') await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
  await t.website.waitForTimeout(1200);
  if (action !== 'navigate target') expect((await pageCapture(t)).streams).toBe(0);
  await expect(t.website.locator('#first')).toHaveValue('before after');
});

test('multiple Web sessions share one offscreen document and stop independently with fixed targets', async ({ voice: t }) => {
  test.skip(real); await enable(t); await start(t); await recording(t);
  const r = await runtime(t), other = await t.context.newPage(); await other.goto(t.website.url() + '?other');
  const second = { ...t, website: other };
  await start(second); await recording(second); await noVisibleRuntime(t);
  expect(await r.evaluate(() => voiceResources.workers.filter(w => !w.released).length)).toBe(2);
  expect((await pageCapture(t)).streams).toBe(1); expect((await pageCapture(second)).streams).toBe(1);
  await t.website.locator('#second').focus(); await t.website.waitForTimeout(650);
  await stop(t); await recording(second);
  expect(await offscreenCount(t)).toBe(1);
  await expect(t.website.locator('#first')).toHaveValue('before after');
  await expect(t.website.locator('#second')).toHaveValue('left right');
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  expect(await r.evaluate(() => voiceResources.workers.filter(w => !w.released).length)).toBe(1);
  expect((await pageCapture(t)).streams).toBe(0);
  // OFF preserves finals already committed and does not drain provisional text.
  await toolbarVoice(t, false); await idle(t);
  await expect(widget(other)).toHaveCount(0);
  const afterOff = await other.locator('#first').inputValue();
  expect(afterOff).not.toContain('pending fixture');
  await other.waitForTimeout(150); await expect(other.locator('#first')).toHaveValue(afterOff);
  await r.detach();
});

test('Live and Web overlap Ready, recording, Stop, restart, OFF and close independently', async ({ voice: t }, info) => {
  if (real) test.setTimeout(180000);
  await enable(t); await assignLiveMicrophone(t); const live = await openLive(t);
  await start(t); await recording(t); const r = await runtime(t);
  await expect(live.locator('#model-status')).toHaveText('Ready');
  await live.locator('#start').click(); await expectLiveRecording(live);
  const second = await openLive(t); await second.locator('#start').click(); await expectLiveRecording(second);
  await t.website.waitForTimeout(real ? 16000 : 650);
  await stop(t); await idle(t); await expectLiveRecording(live); await expectLiveRecording(second);
  const inserted = [...new Map(r.finals.map(event => [event.id, event.text])).values()].filter(Boolean).join('');
  expect(inserted.trim()).toBeTruthy(); await expect(t.website.locator('#first')).toHaveValue('before ' + inserted + 'after');
  await r.detach();
  await start(t, '#second'); await recording(t);
  await live.locator('#stop').click(); await expect(live.locator('#model-status')).toHaveText('Ready');
  const liveFinal = await live.evaluate(() => voiceFinals.at(-1)?.text);
  expect(liveFinal).toBeTruthy();
  await expect(live.locator('[data-display="display"] .display-content')).toHaveText(liveFinal);
  await recording(t); await expectLiveRecording(second);
  await live.locator('#start').click(); await expectLiveRecording(live);
  await second.close(); await recording(t);
  await toolbarVoice(t, false); await idle(t); await expectLiveRecording(live);
  await enable(t); await start(t); await recording(t); await live.close(); await recording(t);
  await t.website.waitForTimeout(real ? 16000 : 650); await stop(t); await idle(t);
  await writeFile(info.outputPath('offscreen-overlap.json'), JSON.stringify({ browser: t.context.browser().version(), realModel: real,
    ...(await realEvidence(t)), peakSessions: 3, independentStartStopClose: true, webOffPreservesLive: true, liveFinal, liveOutputMatchesFinal: true, inserted, remoteRequests: t.remote }, null, 2));
});

for (const reason of ['worker failure', 'device end', 'navigation', 'tab close', 'cancel preparing']) test(`${reason} cleans one Web owner and preserves Live and another Web session`, async ({ voice: t }) => {
  test.skip(real); await enable(t); await assignLiveMicrophone(t);
  const live = await openLive(t); await permission(t, 'granted'); await t.cdp.send('Browser.setPermission', { permission: { name: 'microphone' }, setting: 'granted', origin: t.url.replace(/\/extension\/$/, '') }); await live.locator('#start').click(); await expectLiveRecording(live);
  if (reason === 'cancel preparing') await bootstrap(t, 'window.voiceDelay = 1000;');
  await start(t);
  if (reason !== 'cancel preparing') await recording(t);
  const r = await runtime(t);
  const other = await t.context.newPage(); await other.goto(t.website.url() + '?peer');
  const peer = { ...t, website: other };
  await start(peer); await recording(peer);
  if (reason === 'worker failure') await r.evaluate(() => voiceResources.workers[0].dispatchEvent(new ErrorEvent('error', { message: 'Controlled model failure' })));
  if (reason === 'device end') await pageCapture(t, 'end');
  if (reason === 'navigation') await t.website.reload();
  if (reason === 'tab close') await t.website.close();
  if (reason === 'cancel preparing') {
    // Start a fresh owner with delayed load while peer remains in capture.
    await t.website.bringToFront(); await mic(t.website); // stop initial owner
    await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'idle');
    await start(t); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing'); await mic(t.website);
  }
  if (!['navigation', 'tab close'].includes(reason)) await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
  await expect.poll(() => r.evaluate(() => voiceResources.workers.filter(w => !w.released).length)).toBe(1);
  expect((await pageCapture(peer)).streams).toBe(1);
  if (!t.website.isClosed()) expect((await pageCapture(t)).streams).toBe(0);
  await recording(peer); await expectLiveRecording(live);
  if (!['field removal', 'tab close', 'cancel preparing'].includes(reason)) await expect(t.website.locator('#first')).toHaveValue('before after');
  await stop(peer); await idle(t); await expectLiveRecording(live); await r.detach();
});

for (const reason of ['host permission', 'microphone permission', 'offscreen loss', 'service worker restart', 'extension reload']) test(`${reason} rejects late events and leaves no offscreen capture`, async ({ voice: t }) => {
  test.skip(real); await enable(t); await start(t); await recording(t); const r = await runtime(t);
  if (reason === 'host permission') await t.library.evaluate(() => chrome.permissions.remove({ origins: ['http://*/*', 'https://*/*'] }));
  if (reason === 'microphone permission') await permission(t, 'denied');
  if (reason === 'offscreen loss') await t.library.evaluate(() => chrome.offscreen.closeDocument());
  if (reason === 'service worker restart') {
    const inspector = await t.context.newCDPSession(t.library);
    let version; const stopped = new Set();
    inspector.on('ServiceWorker.workerVersionUpdated', event => {
      for (const item of event.versions) if (item.runningStatus === 'stopped') stopped.add(item.versionId);
      const found = event.versions.findLast(v => v.scriptURL === t.url + 'background.js' && v.runningStatus === 'running' && v.status === 'activated');
      if (found) version = found;
    });
    await inspector.send('ServiceWorker.enable');
    await expect.poll(() => version?.versionId).toBeTruthy();
    const versionId = version.versionId;
    await inspector.send('ServiceWorker.stopWorker', { versionId });
    await expect.poll(() => stopped.has(versionId)).toBe(true);
    await t.library.evaluate(() => chrome.runtime.sendMessage({ type: 'web-voice-reconcile' }));
    await inspector.detach();
  }
  if (reason === 'extension reload') {
    await t.cdp.send('Extensions.loadUnpacked', { path: t.root });
    t.library = await t.context.newPage(); await t.library.goto(t.url + 'graph-library.html');
  }
  await idle(t); await expect(t.website.locator('#first')).toHaveValue('before after');
  await t.website.waitForTimeout(200); await expect(t.website.locator('#first')).toHaveValue('before after'); await r.detach();
  if (!['host permission', 'extension reload', 'service worker restart'].includes(reason)) await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
  if (reason === 'service worker restart' || reason === 'offscreen loss') {
    await start(t); await recording(t); await t.website.waitForTimeout(650); await stop(t); await idle(t);
  }
});

test('shared ASR processing updates the next Web execution without resaving its parent or hot-swapping active dictation', async ({ voice: t }) => {
  test.skip(real);
  const parentBefore = await t.library.evaluate(async id => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js');
    const { graphNode, edge } = await import('./graph.js');
    const { extractSubgraph } = await import('./subgraphs.js');
    const store = new GraphLibrary(localStorage), entry = readLibrary(localStorage).graphs.find(entry => entry.id === id);
    const graph = structuredClone(entry.graph), formatter = graphNode('TextFormatter', 'format'); formatter.settings.template = 'Before: {1}';
    graph.nodes.push(formatter); graph.edges[1] = edge('asr', 'final', 'format', 'input1'); graph.edges.push(edge('format', 'text', 'field', 'text'));
    const extracted = extractSubgraph(graph, ['asr', 'format'], 'shared-asr');
    await store.create({ id: 'shared-asr', kind: 'subgraph', name: 'Shared dictation processing', graph: extracted.shared });
    const saved = await store.save(id, entry.revision, extracted.parent);
    return saved.graphs.find(entry => entry.id === id);
  }, t.graphId);
  await enable(t); await start(t); await recording(t);
  await t.library.evaluate(async () => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js');
    const entry = readLibrary(localStorage).graphs.find(entry => entry.id === 'shared-asr'), graph = structuredClone(entry.graph);
    graph.nodes.find(node => node.type === 'TextFormatter').settings.template = 'After: {1}';
    await new GraphLibrary(localStorage).save(entry.id, entry.revision, graph);
  });
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before Before: confirmed fixtureafter');
  await t.website.locator('#first').fill('before after');
  await start(t); await recording(t); await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before After: confirmed fixtureafter');
  expect(await t.library.evaluate(async id => {
    const { readLibrary } = await import('./graph-library.js'); return readLibrary(localStorage).graphs.find(entry => entry.id === id);
  }, t.graphId)).toEqual(parentBefore);
});

test('snapshots, authenticated routing, replay rejection and model failures retain target safeguards', async ({ voice: t }) => {
  test.skip(real); await enable(t);
  await bootstrap(t, `const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = options => { const port = connect(options), send = port.postMessage.bind(port);
      if (options.name.startsWith('web-voice-output:')) port.postMessage = m => { send(m); if (m.action === 'append') send(m); }; return port; };`);
  await start(t); await recording(t);
  expect(await t.library.evaluate(async () => {
    const { PageConnection } = await import('./page-target.js');
    const tab = (await chrome.tabs.query({ url: 'http://127.0.0.1/*' }))[0];
    const [document] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => true });
    const connection = new PageConnection({ tabId: tab.id, documentId: document.documentId, portName: 'web-voice-output', capability: crypto.randomUUID() });
    try { await connection.request('append', { sequence: 0, text: 'spoofed' }); return false; } catch { return true; } finally { connection.close(); }
  })).toBe(true);
  await t.library.evaluate(async id => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js'), { defaultGraph } = await import('./graph.js');
    const entry = readLibrary(localStorage).graphs.find(e => e.id === id);
    await new GraphLibrary(localStorage).save(id, entry.revision, defaultGraph());
  }, t.graphId);
  await t.website.waitForTimeout(650); await mic(t.website); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before confirmed fixtureafter');
  await expect(widget(t.website)).toHaveCount(0);
  await t.library.reload();
  await expect(t.website.locator('#first')).toHaveValue('before confirmed fixtureafter');
});

test('basic editable, continued manual editing and idle target refresh stay bound to the selected field', async ({ voice: t }) => {
  test.skip(real); await enable(t); await start(t, '#basic'); await recording(t);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#basic')).toHaveText('hello confirmed fixtureworld');
  await start(t); await recording(t); await t.website.keyboard.type('manual ');
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before manual confirmed fixtureafter');
  await start(t); await recording(t); await t.website.locator('#second').focus();
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await recoveryAction(t, 'Discard retained text');
  await t.website.locator('#second').focus();
  await t.website.locator('#second').evaluate(e => e.setSelectionRange(5, 5)); await mic(t.website); await recording(t);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#second')).toHaveValue('left confirmed fixtureright');
});

test('missing verified translation cache fails before PCM streaming and releases page capture without downloads', async ({ voice: t }) => {
  test.skip(real); await enable(t);
  await t.library.evaluate(async id => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js'), { graphNode, edge } = await import('./graph.js');
    const entry = readLibrary(localStorage).graphs.find(e => e.id === id), graph = entry.graph;
    graph.nodes.push(graphNode('TranslateGemma4B', 'translate')); graph.edges[1] = edge('asr', 'final', 'translate', 'text'); graph.edges.push(edge('translate', 'text', 'field', 'text'));
    await new GraphLibrary(localStorage).save(id, entry.revision, graph);
  }, t.graphId);
  await start(t); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error'); await idle(t);
  await expect(widget(t.website)).toHaveAttribute('title', /Models|cached|files|fetch/i);
  const capture = await pageCapture(t); expect(capture.streams).toBe(0); expect(capture.contexts.every(state => state === 'closed')).toBe(true);
  await expect(t.website.locator('#first')).toHaveValue('before after');
});

test('rapid preparation cancellation never lets an old owner stop or insert into its replacement', async ({ voice: t }) => {
  test.skip(real); await enable(t); await bootstrap(t, 'window.voiceDelay = 600;');
  for (let i = 0; i < 3; i++) {
    await start(t); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing'); await mic(t.website);
    await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
  }
  await start(t); await recording(t); await noVisibleRuntime(t);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before confirmed fixtureafter');
});

test('all visual states preserve focus and keep keyboard Stop visible when the target scrolls offscreen', async ({ voice: t }) => {
  test.skip(real); await enable(t); await bootstrap(t, 'window.voiceDelay = 700;');
  await start(t);
  let ui = await controlUI(t); expectIcon(ui, 'progress_activity'); expect(ui.label).toContain('cancel');
  await expect(t.website.locator('#first')).toBeFocused();
  await recording(t); ui = await controlUI(t); expectIcon(ui, 'stop'); expect(ui.status).toBe('Recording');
  await t.website.evaluate(() => { for (const e of document.querySelectorAll('input,textarea,button,[contenteditable]')) e.tabIndex = -1; document.body.style.minHeight = '2000px'; scrollTo(0,1000); });
  await expect(widget(t.website)).toBeVisible(); await controlUI(t, true); await t.website.keyboard.press('Enter');
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'stopping');
  ui = await controlUI(t); expectIcon(ui, 'progress_activity'); expect(ui.disabled).toBe(true);
  await idle(t); await t.website.evaluate(() => scrollTo(0,0));
  await start(t, '#first', 'denied'); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error'); await idle(t);
  ui = await controlUI(t); expectIcon(ui, 'error'); expect(ui.title).toContain('Chrome');
});

test('back-forward navigation restores idle controls without resuming capture or bypassing consent', async ({ voice: t }) => {
  test.skip(real); await enable(t); await start(t); await recording(t);
  await t.website.evaluate(() => {
    window.cachedVoiceDocument = true;
    window.addEventListener('pageshow', event => { window.voiceRestored = event.persisted; });
  });
  const original = t.website.url(); await t.website.goto(original + '?away'); await idle(t);
  await t.website.goBack({ waitUntil: 'commit' });
  // Chrome may exclude a document that used native gUM from BFCache. Both a
  // restored document and a fresh navigation must recheck consent and stay idle.
  await t.website.waitForLoadState('domcontentloaded');
  await t.website.locator('#second').focus(); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'idle');
  await expect(t.website.locator('#first')).toHaveValue('before after');
  await start(t, '#second'); await recording(t);
  await t.website.locator('#second').evaluate(e => e.setSelectionRange(5, 5));
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#second')).toHaveValue('left confirmed fixtureright');
  await t.website.goto(original + '?away-again'); await toolbarVoice(t, false);
  await t.website.goBack({ waitUntil: 'commit' });
  await t.website.waitForLoadState('domcontentloaded');
  await t.website.locator('#first').focus(); await expect(widget(t.website)).toHaveCount(0); await idle(t);
});

test('target removal during Stop retains final text and releases only that owner', async ({ voice: t }) => {
  test.skip(real); await enable(t); await bootstrap(t, 'window.voiceDelay = 900;');
  await start(t); await recording(t); const r = await runtime(t);
  const other = await t.context.newPage(); await other.goto(t.website.url() + '?peer'); const peer = { ...t, website: other };
  await start(peer); await recording(peer);
  const previous = await t.website.locator('#first').inputValue();
  await t.website.bringToFront(); await mic(t.website); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'stopping');
  await t.website.locator('#first').evaluate(e => { window.removedVoiceField = e; e.remove(); });
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'idle');
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  await expect.poll(() => r.evaluate(() => voiceResources.workers.filter(w => !w.released).length)).toBe(1);
  expect((await pageCapture(peer)).streams).toBe(1);
  if (!t.website.isClosed()) expect((await pageCapture(t)).streams).toBe(0);
  expect(await t.website.evaluate(() => removedVoiceField.value)).toBe(previous);
  await recording(peer); await stop(peer); await idle(t); await r.detach();
});

test('device startup failure is actionable and preserves another Web owner', async ({ voice: t }) => {
  test.skip(real); await enable(t);
  await start(t); await recording(t); const r = await runtime(t);
  const other = await t.context.newPage(); await other.goto(t.website.url() + '?device'); const peer = { ...t, website: other };
  await pageCapture(peer, 'fail');
  await start(peer); await expect(widget(other)).toHaveAttribute('data-voice-state', 'error');
  await expect(widget(other)).toHaveAttribute('title', /microphone|device/i); await recording(t);
  await expect.poll(() => r.evaluate(() => voiceResources.workers.filter(w => !w.released).length)).toBe(1);
  await expect(other.locator('#first')).toHaveValue('before after');
  await t.website.waitForTimeout(650); await stop(t); await idle(t); await r.detach();
});

async function graphMenu(t) {
  const cdp = await t.context.newCDPSession(t.website);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = node => node.attributes?.includes('data-local-web-voice') ? node :
      [...node.children || [], ...node.shadowRoots || []].map(find).find(Boolean);
    const host = find(root); if (!host) return [];
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
    const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
      functionDeclaration: `function() { return [...this.querySelectorAll('[role="menuitemradio"]')].map(item => {
        const r = item.getBoundingClientRect(); return { name:item.textContent, selected:item.getAttribute('aria-checked') === 'true',
          focused:this.activeElement === item, x:r.x, y:r.y, width:r.width, height:r.height }; }); }` });
    return result.value;
  } finally { await cdp.detach(); }
}
async function rightMic(t) {
  const box = await widget(t.website).boundingBox();
  await t.website.mouse.click(box.x + 18, box.y + 18, { button: 'right' });
}
async function addVoice(t, name, { disconnected = false, prefix = '' } = {}) {
  return t.library.evaluate(async ({ name, disconnected, prefix }) => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js'), { graphNode, edge } = await import('./graph.js');
    const graph = structuredClone(readLibrary(localStorage).graphs.find(e => e.name === 'Dictation').graph);
    if (disconnected) graph.edges.pop();
    if (prefix) {
      const formatter = graphNode('TextFormatter', 'formatter'); formatter.settings.template = prefix + '{1}';
      graph.nodes.push(formatter); graph.edges[1] = edge('asr', 'final', 'formatter', 'input1');
      graph.edges.push(edge('formatter', 'text', 'field', 'text'));
    }
    const next = await new GraphLibrary(localStorage).create({ name, graph }); return next.graphs.at(-1).id;
  }, { name, disconnected, prefix });
}
const savedDefault = t => t.library.evaluate(async () => (await chrome.storage.local.get('web-microphone-default-v1'))['web-microphone-default-v1']);

async function holdGraphSave(t, id, fail = false) {
  await toolbarWorker(t).evaluate(({ id, fail }) => {
    const write = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = async value => {
      if (value['web-microphone-default-v1'] === id) {
        await new Promise(resolve => { globalThis.releaseVoiceSave = resolve; });
        chrome.storage.local.set = write;
        if (fail) throw Error('Could not save default graph. Choose the graph again to retry.');
      }
      return write(value);
    };
  }, { id, fail });
}
async function chooseGraph(t, name, clickCount = 1) {
  await rightMic(t);
  const item = (await graphMenu(t)).find(x => x.name === name); expect(item).toBeTruthy();
  await t.website.mouse.click(item.x + item.width / 2, item.y + item.height / 2, { clickCount });
}
// Retain read-only inspection after website access is revoked; extension
// scripting APIs must no longer be able to inspect that document then.
async function captureReader(t) {
  const cdp = await t.context.newCDPSession(t.website), contexts = [];
  cdp.on('Runtime.executionContextCreated', ({ context }) => contexts.push(context.id));
  await cdp.send('Runtime.enable');
  let contextId;
  for (const id of contexts) {
    const { result } = await cdp.send('Runtime.evaluate', { contextId: id, expression: 'typeof captureProbe !== "undefined"', returnByValue: true });
    if (result.value) { contextId = id; break; }
  }
  expect(contextId).toBeDefined();
  return {
    async read() {
      const { result } = await cdp.send('Runtime.evaluate', { contextId, returnByValue: true,
        expression: '({streams:voiceResources.streams.filter(s=>s.active).length,contexts:voiceResources.contexts.map(c=>c.state)})' });
      return result.value;
    },
    close: () => cdp.detach(),
  };
}

test('graph-item click captures immediately during a slow save, executes the exact graph once and saves future clicks', async ({ voice: t }) => {
  test.skip(real);
  const b = await addVoice(t, 'Chosen graph', { prefix: 'B: ' });
  await enable(t); await idle(t); await permission(t, 'granted');
  await t.website.bringToFront(); await t.website.locator('#first').focus();
  await t.website.locator('#first').evaluate(e => e.setSelectionRange(7, 7));
  await expect(widget(t.website)).toBeVisible();
  const pages = t.context.pages().length;
  expect(await savedDefault(t)).toBe(t.graphId);
  await holdGraphSave(t, b); await chooseGraph(t, 'Chosen graph', 2);
  await expect.poll(() => toolbarWorker(t).evaluate(() => typeof releaseVoiceSave)).toBe('function');
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  await expect.poll(async () => (await pageCapture(t)).streams).toBe(1);
  expect((await pageCapture(t)).acquisitions).toEqual([{ active: true }]);
  expect(await savedDefault(t)).toBe(t.graphId);
  expect(await graphMenu(t)).toEqual([]);
  expect(await t.website.locator('#first').evaluate(e => [e.selectionStart, e.selectionEnd])).toEqual([7, 7]);
  // Switching stays unavailable throughout the save, while Cancel stays usable.
  await rightMic(t); expect(await graphMenu(t)).toEqual([]);
  await toolbarWorker(t).evaluate(() => releaseVoiceSave());
  await recording(t); await expect.poll(() => savedDefault(t)).toBe(b);
  // The second click lands on the page after menu removal. Lost editor focus
  // pauses delivery. After Stop, the retained text is available for manual copy.
  await t.website.waitForTimeout(650); await mic(t.website); await idle(t);
  const capture = await pageCapture(t);
  expect(capture.streams).toBe(0); expect(capture.contexts.every(s => s === 'closed')).toBe(true);
  await expect(t.website.locator('#first')).toHaveValue('before after');
  await t.website.locator('#first').focus();
  await t.website.locator('#first').evaluate(e => e.setSelectionRange(7, 7));
  await recoveryAction(t, 'Review text');
  expect((await recoveryUI(t)).text).toBe('B: confirmed fixture');
  await expect(t.website.locator('#first')).toHaveValue('before after');
  await recoveryAction(t, 'Discard retained text');
  await expect(t.website.locator('[data-local-text-recovery]')).toHaveCount(0);
  await start(t, '#second'); await recording(t);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#second')).toHaveValue('left riB: confirmed fixtureght');
  expect(t.context.pages()).toHaveLength(pages);
  expect(await t.website.evaluate(() => submits)).toBe(0);
});

test('first site grant from a graph item starts at the original contenteditable selection', async ({ voice: t }) => {
  test.skip(real); await enable(t); await idle(t); await permission(t, 'prompt');
  expect(await t.website.evaluate(() => navigator.permissions.query({ name: 'microphone' }).then(p => p.state))).toBe('prompt');
  await t.website.bringToFront(); await t.website.locator('#basic').focus();
  await t.website.locator('#basic').evaluate(e => {
    const range = document.createRange(); range.setStart(e.firstChild, 6); range.setEnd(e.firstChild, 11);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await expect(widget(t.website)).toBeVisible(); const pages = t.context.pages().length;
  await chooseGraph(t, 'Dictation'); await recording(t);
  await expect(t.website.locator('#basic')).toBeFocused();
  expect((await pageCapture(t)).acquisitions).toEqual([{ active: true }]);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#basic')).toHaveText('hello confirmed fixture');
  expect(t.context.pages()).toHaveLength(pages);
});

for (const action of ['failed save', 'cancel', 'OFF', 'permission removal', 'target removed', 'disconnect']) test(`graph-item start during a slow save: ${action} releases audio without fallback`, async ({ voice: t }) => {
  test.skip(real);
  const b = await addVoice(t, 'Chosen graph');
  await enable(t); await idle(t); await permission(t, 'granted');
  await t.website.bringToFront(); await t.website.locator('#first').focus();
  await expect(widget(t.website)).toBeVisible();
  await holdGraphSave(t, b, action === 'failed save'); await chooseGraph(t, 'Chosen graph');
  await expect.poll(() => toolbarWorker(t).evaluate(() => typeof releaseVoiceSave)).toBe('function');
  await expect.poll(async () => (await pageCapture(t)).streams).toBe(1);
  const reader = action === 'permission removal' ? await captureReader(t) : null;
  if (action === 'cancel') await mic(t.website);
  if (action === 'OFF') await toolbarVoice(t, false);
  if (action === 'permission removal') await t.library.evaluate(() => chrome.permissions.remove({ origins: ['http://*/*', 'https://*/*'] }));
  if (action === 'target removed') await t.website.locator('#first').evaluate(e => { e.disabled = true; });
  if (action === 'disconnect') await t.website.reload();
  await toolbarWorker(t).evaluate(() => releaseVoiceSave());
  if (action === 'target removed') {
    await recording(t); expect((await pageCapture(t)).streams).toBe(1);
    await t.website.waitForTimeout(650); await mic(t.website);
  }
  await idle(t);
  const readCapture = () => reader ? reader.read() : pageCapture(t);
  await expect.poll(async () => (await readCapture()).streams).toBe(0);
  expect((await readCapture()).contexts.every(s => s === 'closed')).toBe(true);
  await reader?.close();
  await expect(t.website.locator('#first')).toHaveValue('before after');
  if (action === 'failed save') {
    expect(await savedDefault(t)).toBe(t.graphId);
    await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
    await expect(widget(t.website)).toHaveAttribute('title', /Could not save default graph/);
  }
});

test('denied graph-item microphone permission releases capture and reports site-specific recovery', async ({ voice: t }) => {
  test.skip(real); await enable(t); await idle(t); await permission(t, 'denied');
  await t.website.bringToFront(); await t.website.locator('#first').focus();
  await expect(widget(t.website)).toBeVisible(); await chooseGraph(t, 'Dictation');
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
  await expect(widget(t.website)).toHaveAttribute('title', /Allow microphone access for this website/);
  await idle(t);
  const capture = await pageCapture(t);
  expect(capture.acquisitions).toEqual([{ active: true }]); expect(capture.streams).toBe(0);
  expect(capture.contexts.every(s => s === 'closed')).toBe(true);
  await expect(t.website.locator('#first')).toHaveValue('before after');
});

test('one automatic graph: menu dismissal preserves caret and Enter immediately starts at the saved selection', async ({ voice: t }) => {
  test.skip(real);
  await enable(t); await t.website.bringToFront();
  await t.website.locator('#first').focus(); await t.website.locator('#first').evaluate(e => e.setSelectionRange(3, 7));
  await expect(widget(t.website)).toBeVisible(); await idle(t);
  await rightMic(t);
  expect((await graphMenu(t)).map(({ name, selected }) => ({ name, selected }))).toEqual([{ name: 'Dictation', selected: true }]);
  await t.website.keyboard.press('Escape'); expect(await graphMenu(t)).toEqual([]);
  expect(await t.website.locator('#first').evaluate(e => [document.activeElement === e, e.selectionStart, e.selectionEnd])).toEqual([true, 3, 7]);
  await controlUI(t, true); await t.website.keyboard.press('Shift+F10'); expect(await graphMenu(t)).toHaveLength(1);
  await permission(t, 'granted');
  await t.website.keyboard.press('Enter'); await expect.poll(() => savedDefault(t)).toBe(t.graphId); await recording(t);
  expect(await graphMenu(t)).toEqual([]); await expect(t.website.locator('#first')).toHaveValue('before after');
  expect(await t.website.evaluate(() => [submits, edits.length])).toEqual([0, 0]);
  expect(await t.website.locator('#first').evaluate(e => [document.activeElement === e, e.selectionStart, e.selectionEnd])).toEqual([true, 3, 7]);
  expect((await pageCapture(t)).acquisitions).toEqual([{ active: true }]);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('befconfirmed fixtureafter');
  await rightMic(t); await t.website.locator('#second').click(); expect(await graphMenu(t)).toEqual([]);
  await expect(t.website.locator('#second')).toBeFocused();
  // Menu dismissal with Tab returns to the ordinary tab order.
  await controlUI(t, true); await t.website.keyboard.press('Shift+F10'); await t.website.keyboard.press('Tab');
  expect(await graphMenu(t)).toEqual([]);
  await t.website.locator('#basic').focus();
  await t.website.locator('#basic').evaluate(e => {
    const range = document.createRange(); range.setStart(e.firstChild, 3); range.collapse(true);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await rightMic(t); await t.website.keyboard.press('Escape');
  expect(await t.website.locator('#basic').evaluate(e => [document.activeElement === e, getSelection().anchorOffset])).toEqual([true, 3]);
});

test('multiple graphs require a choice; selection starts immediately and persists across tabs and reloads; running sessions retain snapshots', async ({ voice: t }, info) => {
  test.skip(real);
  const b = await addVoice(t, 'Formatted dictation', { prefix: 'B: ' });
  await addVoice(t, 'Disconnected microphone', { disconnected: true });
  await t.library.evaluate(async () => {
    const { GraphLibrary } = await import('./graph-library.js'); await new GraphLibrary(localStorage).assign('webVoice', null);
    await chrome.storage.local.remove('web-microphone-default-v1');
  });
  await t.library.reload(); await enable(t); await t.website.bringToFront(); await t.website.locator('#first').focus();
  await expect(widget(t.website)).toBeVisible(); await mic(t.website);
  await expect(widget(t.website)).toHaveAttribute('title', /choose a voice graph/); await idle(t);
  await rightMic(t);
  expect((await graphMenu(t)).map(({ name, selected }) => ({ name, selected }))).toEqual([
    { name: 'Dictation', selected: false }, { name: 'Formatted dictation', selected: false }]);
  await t.website.screenshot({ path: info.outputPath('mic-graph-menu.png') });
  await permission(t, 'granted');
  await t.website.keyboard.press('End'); await t.website.keyboard.press('Space');
  await expect.poll(() => savedDefault(t)).toBe(b); await recording(t);
  expect((await pageCapture(t)).acquisitions).toEqual([{ active: true }]);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue(/B: confirmed fixture/);
  const second = await t.context.newPage(); await second.goto(t.website.url());
  const peer = { ...t, website: second };
  await second.locator('#first').focus(); await expect(widget(second)).toBeVisible(); await rightMic(peer);
  expect((await graphMenu(peer)).filter(x => x.selected).map(x => x.name)).toEqual(['Formatted dictation']);
  await second.keyboard.press('Escape');
  await t.website.reload(); await start(t); await recording(t);
  await rightMic(t); expect(await graphMenu(t)).toEqual([]);
  await t.library.evaluate(async id => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js'), { defaultGraph } = await import('./graph.js');
    const entry = readLibrary(localStorage).graphs.find(e => e.id === id);
    await new GraphLibrary(localStorage).save(id, entry.revision, defaultGraph());
  }, b);
  // A sole remaining candidate becomes the next default; the active graph is frozen.
  await expect.poll(() => savedDefault(t)).toBe(t.graphId);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before B: confirmed fixtureafter');
  await rightMic(t); expect((await graphMenu(t)).map(x => x.name)).toEqual(['Dictation']); await t.website.keyboard.press('Escape');
});

test('preparing and stopping reject right-click and keyboard switching until cleanup', async ({ voice: t }) => {
  test.skip(real); await addVoice(t, 'Another dictation'); await enable(t); await idle(t);
  await bootstrap(t, 'window.voiceDelay = 700;');
  await start(t); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'preparing');
  await rightMic(t); expect(await graphMenu(t)).toEqual([]);
  await controlUI(t, true); await t.website.keyboard.press('Shift+F10'); expect(await graphMenu(t)).toEqual([]);
  await mic(t.website); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error'); await idle(t);
  expect(await savedDefault(t)).toBe(t.graphId);
  await start(t); await recording(t); await t.website.waitForTimeout(650); await mic(t.website);
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'stopping'); await rightMic(t); expect(await graphMenu(t)).toEqual([]);
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'idle'); await idle(t);
  expect(await savedDefault(t)).toBe(t.graphId);
});

test('deleting defaults requires reselection for multiple candidates; zero graphs hides icons while opt-in stays ON', async ({ voice: t }) => {
  test.skip(real);
  await addVoice(t, 'Second'); const c = await addVoice(t, 'Third');
  await enable(t); await t.website.bringToFront(); await t.website.locator('#first').focus(); await expect(widget(t.website)).toBeVisible();
  await t.library.evaluate(async id => { const { GraphLibrary } = await import('./graph-library.js'); await new GraphLibrary(localStorage).delete(id); }, t.graphId);
  await expect.poll(() => savedDefault(t)).toBe(null);
  await mic(t.website); await expect(widget(t.website)).toHaveAttribute('title', /choose a voice graph/); await idle(t);
  await rightMic(t); expect((await graphMenu(t)).map(x => x.selected)).toEqual([false, false]);
  await permission(t, 'granted');
  const item = (await graphMenu(t)).find(x => x.name === 'Third');
  await t.website.mouse.click(item.x + item.width / 2, item.y + item.height / 2); await expect.poll(() => savedDefault(t)).toBe(c);
  await recording(t); await stop(t); await idle(t);
  await t.library.evaluate(async () => {
    const { GraphLibrary, readLibrary } = await import('./graph-library.js'), { defaultGraph } = await import('./graph.js');
    const store = new GraphLibrary(localStorage);
    for (const entry of readLibrary(localStorage).graphs.filter(e => e.name !== 'Live transcription')) await store.save(entry.id, entry.revision, defaultGraph());
  });
  await expect(widget(t.website)).toHaveCount(0); await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(true);
  await t.library.reload();
});

test('the selected default and explicit consent survive a full browser restart', async ({ voice: t }) => {
  test.skip(real);
  const b = await addVoice(t, 'Saved default'); await positionMenu(t, 'left'); await enable(t);
  await t.website.bringToFront(); await t.website.locator('#first').focus(); await expect(widget(t.website)).toBeVisible();
  await permission(t, 'granted');
  await rightMic(t); await t.website.keyboard.press('End'); await t.website.keyboard.press('Enter');
  await expect.poll(() => savedDefault(t)).toBe(b); await recording(t); await stop(t); await idle(t);
  await t.restart(); await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(true);
  await expect.poll(() => toolbarWorker(t).evaluate(() => toolbarMenus['microphone-position:left']?.checked)).toBe(true);
  await t.website.locator('#first').focus(); await expect(widget(t.website)).toBeVisible(); await rightMic(t);
  await expect.poll(async () => (await graphMenu(t)).filter(x => x.selected).map(x => x.name)).toEqual(['Saved default']);
  await t.website.keyboard.press('Escape'); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before after');
});

test('zero compatible graphs can stay explicitly enabled; adding a saved path reveals the mic without reauthorizing', async ({ voice: t }) => {
  await t.library.evaluate(async id => { const { GraphLibrary } = await import('./graph-library.js'); await new GraphLibrary(localStorage).delete(id); }, t.graphId);
  await t.library.reload(); await enable(t);
  await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(true);
  await t.website.bringToFront(); await t.website.locator('#first').focus(); await expect(widget(t.website)).toHaveCount(0);
  await t.library.evaluate(async () => {
    const { GraphLibrary } = await import('./graph-library.js'), { graphNode, edge } = await import('./graph.js');
    await new GraphLibrary(localStorage).create({ name: 'New dictation', graph: { version: 15,
      nodes: [graphNode('MicrophoneAudio', 'mic'), graphNode('SpeechToTextMoonshineSmallJa', 'asr'), graphNode('FocusedInputTextOutputNode', 'field')],
      edges: [edge('mic', 'audio', 'asr', 'audio'), edge('asr', 'final', 'field', 'text')] } });
  });
  await expect(widget(t.website)).toBeVisible(); await rightMic(t);
  expect((await graphMenu(t)).map(({ name, selected }) => ({ name, selected }))).toEqual([{ name: 'New dictation', selected: true }]);
  await t.website.keyboard.press('Escape'); await idle(t);
});

test('Web microphone remains revocable while the graph library needs storage recovery', async ({ voice: t }) => {
  test.skip(real, 'Storage recovery does not require real inference.');
  await enable(t); await start(t); await recording(t);
  await t.library.evaluate(() => localStorage.setItem('processing-graph-library-v1', '{broken library'));
  await t.library.reload();
  await expect(t.library.locator('#errors')).not.toBeEmpty();
  await expect.poll(async () => (await toolbarVoiceState(t))?.enabled).toBe(true);
  await expect.poll(async () => (await toolbarVoiceState(t))?.checked).toBe(true);
  await toolbarVoice(t, false); await idle(t);
  await expect(widget(t.website)).toHaveCount(0);
  expect(await t.library.evaluate(() => localStorage.getItem('processing-graph-library-v1'))).toBe('{broken library');
});

for (const fixture of ['ordinary', 'busy']) test(`page PCM transport measurements: ${fixture}`, async ({ voice: t }, info) => {
  test.skip(real); test.setTimeout(45000);
  await assignLiveMicrophone(t); await enable(t);
  await bootstrap(t, `import('./web-voice-pcm.js').then(({ WebVoicePCM }) => {
    window.relayProbe = { delays: [], arrivals: [], decodeMs: 0, messages: 0, base64Bytes: 0 };
    const receive = WebVoicePCM.prototype.receive;
    WebVoicePCM.prototype.receive = function(message) {
      const before = performance.now(), now = performance.timeOrigin + before, m = relayProbe;
      m.delays.push(now - message.capturedAt); m.arrivals.push(now); m.base64Bytes += message.pcm.length; m.messages++;
      receive.call(this, message); m.decodeMs += performance.now() - before;
    };
  });`);
  await start(t); await recording(t); const r = await runtime(t);
  const live = await openLive(t); await live.locator('#start').click(); await expectLiveRecording(live);
  const pageCDP = await t.context.newCDPSession(t.website); await pageCDP.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await pageCDP.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  await t.website.bringToFront();
  const before = await metrics();
  if (fixture === 'busy') await t.website.evaluate(() => { window.busyFixture = setInterval(() => { const until = performance.now() + 35; while (performance.now() < until) {} }, 100); });
  await t.website.waitForTimeout(8000);
  if (fixture === 'busy') await t.website.evaluate(() => clearInterval(busyFixture));
  const after = await metrics(), capture = await pageCapture(t), relay = await r.evaluate(() => relayProbe);
  const baseline = await live.evaluate(() => ({ arrivals: voiceResources.arrivals, samples: voiceResources.audioSamples, delays: baselineDelays }));
  const summarize = values => {
    const sorted = [...values].sort((a,b) => a-b);
    return { min: sorted[0], mean: values.reduce((a,b) => a+b,0)/values.length, p95: sorted[Math.floor(sorted.length*.95)], max: sorted.at(-1) };
  };
  const intervals = arrivals => arrivals.slice(1).map((time,i) => time-arrivals[i]);
  const report = { fixture, environment: { os: process.platform, arch: process.arch, browser: t.context.browser().version(), microphone: 'Chrome fake device', inference: 'controlled VAD/ASR Worker replies', permission: 'site-scoped native CDP decision' },
    capture, relay: { messages: relay.messages, base64Bytes: relay.base64Bytes, decodeMs: relay.decodeMs,
      captureToRuntimeMs: summarize(relay.delays), interarrivalMs: summarize(intervals(relay.arrivals)),
      absoluteJitterMs: summarize(intervals(relay.arrivals).map(value => Math.abs(value-80))) },
    baseline: { location: 'concurrent Live extension microphone; existing BrowserAudioSource, no runtime PCM relay', samples: baseline.samples, captureToRuntimeMs: summarize(baseline.delays), interarrivalMs: summarize(intervals(baseline.arrivals)) },
    pageMetrics: { taskSeconds: after.TaskDuration-before.TaskDuration, heapBefore: before.JSHeapUsedSize, heapAfter: after.JSHeapUsedSize },
    limits: '8-second fixtures; render-clock estimate at chunk emission, excludes device ADC and chunk collection; no physical mic or real model inference; heap/task values include page and test instrumentation' };
  expect(capture.worklet).toBe(true); expect(capture.transport.peakPending).toBeLessThanOrEqual(8);
  expect(relay.messages).toBeGreaterThan(85); expect(report.relay.captureToRuntimeMs.p95).toBeLessThan(120);
  expect(report.relay.captureToRuntimeMs.p95 - report.baseline.captureToRuntimeMs.p95).toBeLessThan(100);
  expect(await r.evaluate(() => voiceResources.streams.length)).toBe(0);
  await stop(t); await idle(t); await live.locator('#stop').click();
  await writeFile(info.outputPath('transport.json'), JSON.stringify(report, null, 2));
  await pageCDP.detach(); await r.detach();
});

test('stalled audio acknowledgments stop bounded capture and release page resources', async ({ voice: t }) => {
  test.skip(real); await enable(t); await start(t); await recording(t);
  await pageCapture(t, 'stall');
  await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error'); await idle(t);
  const capture = await pageCapture(t);
  expect(capture.streams).toBe(0); expect(capture.contexts.every(state => state === 'closed')).toBe(true);
  expect(capture.transport.peakPending).toBe(8);
  await expect(t.website.locator('#first')).toHaveValue('before after');
});

test('native fallback still streams and drains when AudioWorklet is unavailable', async ({ voice: t }) => {
  test.skip(real); await enable(t); await pageCapture(t, 'fallback');
  await start(t); await recording(t); expect((await pageCapture(t)).worklet).toBe(false);
  await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before confirmed fixtureafter');
});

test('site Permissions Policy blocks microphone locally without opening UI', async ({ voice: t }) => {
  test.skip(real); await enable(t); await t.website.goto(t.website.url() + '?policy-blocked');
  const pages = t.context.pages().length;
  await start(t); await expect(widget(t.website)).toHaveAttribute('data-voice-state', 'error');
  await expect(widget(t.website)).toHaveAttribute('title', /Permissions Policy/);
  await idle(t); expect(t.context.pages()).toHaveLength(pages); expect((await pageCapture(t)).streams).toBe(0);
});

test('strict site CSP retains isolated capture without exposing an audio bridge', async ({ voice: t }) => {
  test.skip(real); await enable(t); await t.website.goto(t.website.url() + '?strict-csp');
  const pages = t.context.pages().length;
  await start(t); await recording(t);
  expect(await t.website.evaluate(() => ({ adapter: typeof WebVoiceCapture, streams: voiceResources.streams.length }))).toEqual({ adapter: 'undefined', streams: 0 });
  // Website scripts have no access to the extension-only audio/control Ports.
  await t.website.evaluate(() => {
    window.postMessage({ type: 'stop' }, '*');
    window.postMessage({ type: 'pcm', sequence: 0, pcm: 'AAAAAA==' }, '*');
  });
  await recording(t); await t.website.waitForTimeout(650); await stop(t); await idle(t);
  await expect(t.website.locator('#first')).toHaveValue('before confirmed fixtureafter');
  expect(t.context.pages()).toHaveLength(pages);
});

for (const reason of ['rejected insertion', 'target removed', 'focus change', 'ambiguous reconciliation', 'read-only', 'IME composition']) test(`destination ${reason} retains final text without stopping microphone or ASR`, async ({ voice: t }) => {
  test.skip(real);
  await enable(t); await start(t); await recording(t);
  const original = t.website.locator('#first');
  if (reason === 'rejected insertion') await original.evaluate(e => { window.rejectVoice = event => event.preventDefault(); e.addEventListener('beforeinput', rejectVoice); });
  if (reason === 'target removed') await original.evaluate(e => { window.originalVoiceField = e; e.remove(); });
  if (reason === 'focus change') await t.website.locator('#second').focus();
  if (reason === 'ambiguous reconciliation') await original.evaluate(e => e.addEventListener('input', () => setTimeout(() => { e.value = 'reconciled'; }, 10), { once: true }));
  if (reason === 'read-only') await original.evaluate(e => { e.readOnly = true; });
  const ime = reason === 'IME composition' ? await t.context.newCDPSession(t.website) : null;
  if (ime) await ime.send('Input.imeSetComposition', { text: 'あ', selectionStart: 1, selectionEnd: 1 });
  // The fixture ASR finalizes on silence; force one final while capture remains
  // live, through the actual offscreen graph and authenticated output relay.
  const r = await runtime(t);
  await r.evaluate(async () => {
    const { OptionalAsrNode: SpeechToTextNode } = await import('../web/optional-asr-node.js');
    // Existing instances inherit this method, so the next decode is observed.
    const receive = SpeechToTextNode.prototype.receiveEvent;
    SpeechToTextNode.prototype.receiveEvent = function(event) {
      if (!globalThis.finalProbe) globalThis.finalProbe = this;
      return receive.call(this, event);
    };
  });
  // Stop/Start of VAD isn't needed: ordinary fake audio produces partials.
  await expect.poll(() => r.evaluate(() => !!globalThis.finalProbe)).toBe(true);
  await r.evaluate(() => finalProbe.receiveEvent({ type: 'final', id: 100, text: 'retained final' }));
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  await recording(t); expect((await pageCapture(t)).streams).toBe(1);
  expect(await r.evaluate(() => voiceResources.workers.filter(w => !w.released).length)).toBe(1);
  await expect(t.website.locator('#second')).toHaveValue('left right');
  if (reason === 'target removed') {
    await t.website.evaluate(() => { const replacement = document.createElement('input'); replacement.id = 'first'; replacement.value = 'replacement'; document.body.append(replacement); replacement.focus(); });
    await recoveryAction(t, 'Retry in original field');
    await expect(t.website.locator('#first')).toHaveValue('replacement');
  }
  if (reason === 'rejected insertion') {
    await t.website.locator('#first').evaluate(e => e.removeEventListener('beforeinput', rejectVoice));
    await t.website.locator('#first').focus();
    expect((await recoveryUI(t, 'Retry in original field')).disabled).toBe(true);
    await recoveryAction(t, 'Review text');
    expect((await recoveryUI(t, 'Review text')).text).toBe('retained final');
    await expect(t.website.locator('#first')).toHaveValue('before after');
    await recording(t);
  }
  if (reason === 'focus change') {
    await t.website.locator('#first').focus();
    await expect(t.website.locator('#first')).toHaveValue('before retained finalafter');
    await expect(t.website.locator('[data-local-text-recovery]')).toHaveCount(0);
    await recording(t);
  }
  if (reason === 'read-only' || ime) {
    await expect(original).toBeFocused();
    await expect(original).toHaveValue(ime ? 'before あafter' : 'before after');
    if (ime) {
      await ime.send('Input.insertText', { text: 'あ' });
      await ime.detach();
    } else await original.evaluate(e => { e.readOnly = false; });
    await expect(original).toHaveValue(ime ? 'before あretained finalafter' : 'before retained finalafter');
    await expect(original).toBeFocused();
    await expect(t.website.locator('[data-local-text-recovery]')).toHaveCount(0);
    await recording(t);
  }
  await stop(t); await idle(t); await r.detach();
});

for (const [id, selector] of Object.entries({ react: '#react textarea', pm: '#pm .ProseMirror', lexical: '#lexical [contenteditable]', draft: '#draft [contenteditable]', quill: '#quill .ql-editor' })) test(`rich framework ${id} exposes the website mic and commits final text into the actual model`, async ({ voice: t }) => {
  test.skip(real);
  await t.website.goto(new URL('/rich-editors', t.website.url()).href);
  await t.website.waitForFunction(() => window.fixtureReady);
  await enable(t); await start(t, selector); await recording(t);
  await t.website.waitForTimeout(650);
  expect(await t.website.evaluate(id => editors[id].read(), id)).not.toContain('pending fixture');
  await stop(t); await idle(t);
  await t.website.evaluate(id => editors[id].render(), id); await t.website.waitForTimeout(80);
  const expected = id === 'react' ? 'hello wconfirmed fixtureorld' : 'hello confirmed fixtureworld';
  expect(await t.website.evaluate(id => editors[id].read(), id)).toBe(expected);
});

test('authorized toolbar TEXT drains on first eligible focus without another graph value', async ({ voice: t }) => {
  test.skip(real);
  await t.website.bringToFront();
  await t.website.evaluate(() => document.activeElement.blur());
  await t.library.evaluate(async url => {
    const { authorizePage } = await import('./page-target.js');
    const { FocusedInputTextOutputNode } = await import('./page-output-node.js');
    const { Pipeline } = await import('../web/pipeline.js');
    const { TEXT } = await import('../web/port-contracts.js');
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url);
    window.toolbarStates = [];
    const output = new FocusedInputTextOutputNode({ target: await authorizePage(tab.id), onState: state => toolbarStates.push(state) });
    const source = { outputs: { text: TEXT }, start(context) { context.emit('text', ' B'); context.emit('text', ' C'); } };
    window.toolbarPipeline = new Pipeline({ nodes: { source, output }, connections: [{ from: ['source', 'text'], to: ['output', 'text'] }] });
    await toolbarPipeline.start();
    await toolbarPipeline.entries.get('output').queue;
  }, t.website.url());
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  await expect(t.website.locator('#second')).toHaveValue('left right');
  await t.website.locator('#second').click();
  await expect(t.website.locator('#second')).toHaveValue('left right B C');
  await expect(t.website.locator('[data-local-text-recovery]')).toHaveCount(0);
  await expect.poll(() => t.library.evaluate(() => toolbarStates.at(-1))).toContain('no text pending');
  await t.library.evaluate(async () => { await toolbarPipeline.stop(); await toolbarPipeline.dispose(); });
});

for (const [id, selector] of Object.entries({ react: '#react textarea', pm: '#pm .ProseMirror', lexical: '#lexical [contenteditable]', draft: '#draft [contenteditable]', quill: '#quill .ql-editor' })) test(`rich framework toolbar output ${id} uses the shared strategy with its own document authorization`, async ({ voice: t }) => {
  test.skip(real);
  await t.website.goto(new URL('/rich-editors', t.website.url()).href); await t.website.waitForFunction(() => window.fixtureReady);
  await t.website.bringToFront(); await t.website.locator(selector).focus();
  await t.website.locator(selector).evaluate(element => {
    if (element.setSelectionRange) element.setSelectionRange(6, 6);
    else { const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT), range = document.createRange(); range.setStart(walker.nextNode(), 6); range.collapse(true); getSelection().removeAllRanges(); getSelection().addRange(range); }
  });
  await t.website.waitForTimeout(30);
  await t.library.evaluate(async url => {
    const { authorizePage } = await import('./page-target.js'), { FocusedInputTextOutputNode } = await import('./page-output-node.js');
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url);
    window.toolbarOutputStates = []; window.toolbarOutputContext = { signal: new AbortController().signal };
    window.toolbarOutput = new FocusedInputTextOutputNode({ target: await authorizePage(tab.id), onState: (...state) => toolbarOutputStates.push(state) });
    await toolbarOutput.start(toolbarOutputContext); await toolbarOutput.receive('text', 'confirmed', toolbarOutputContext);
  }, t.website.url());
  await t.website.evaluate(id => editors[id].render(), id);
  expect(await t.website.evaluate(id => editors[id].read(), id)).toBe(id === 'react' ? 'hello worldconfirmed' : 'hello confirmedworld');
  await t.website.locator(selector).evaluate(element => element.addEventListener('beforeinput', event => event.preventDefault(), { once: true }));
  await t.library.evaluate(async () => toolbarOutput.receive('text', 'retained', toolbarOutputContext));
  expect(await t.library.evaluate(() => ({ failed: !!toolbarOutput.failed, severity: toolbarOutputStates.at(-1)[2] }))).toEqual({ failed: false, severity: 'warning' });
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  expect((await recoveryUI(t, 'Retry in original field')).disabled).toBe(true);
  await recoveryAction(t, 'Review text');
  expect((await recoveryUI(t, 'Review text')).text).toBe('retained');
  expect(await t.website.evaluate(id => editors[id].read(), id)).toBe(id === 'react' ? 'hello worldconfirmed' : 'hello confirmedworld');
  await t.library.evaluate(() => toolbarOutput.dispose());
});

for (const id of ['lexical', 'draft']) for (const route of ['website mic', 'toolbar output']) test(`rich framework multiline ${id} through ${route} preserves model, history and ordered recovery`, async ({ voice: t }) => {
  test.skip(real);
  const selector = `#${id} [contenteditable]`;
  await t.website.goto(new URL('/rich-editors', t.website.url()).href); await t.website.waitForFunction(() => window.fixtureReady);
  let r, sequence = 100;
  if (route === 'website mic') {
    await enable(t); await start(t, selector); await recording(t);
    r = await runtime(t);
    await r.evaluate(async () => {
      const { OptionalAsrNode: SpeechToTextNode } = await import('../web/optional-asr-node.js');
      const receive = SpeechToTextNode.prototype.receiveEvent;
      SpeechToTextNode.prototype.receiveEvent = function(event) {
        globalThis.finalProbe = this;
        // This case controls final segments while real capture/ASR stay live.
        // Suppress fixture-generated finals; partials still flow normally.
        if (event.type !== 'final') return receive.call(this, event);
      };
      globalThis.sendVoiceFinal = event => receive.call(finalProbe, event);
    });
    await expect.poll(() => r.evaluate(() => !!globalThis.finalProbe)).toBe(true);
  }
  await t.website.bringToFront(); await t.website.locator(selector).focus();
  await t.website.locator(selector).evaluate(element => {
    const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode(), range = document.createRange();
    range.setStart(node, 6); range.setEnd(node, 11); getSelection().removeAllRanges(); getSelection().addRange(range);
  });
  await t.website.waitForTimeout(40);
  if (route === 'toolbar output') await t.library.evaluate(async url => {
    const { authorizePage } = await import('./page-target.js'), { FocusedInputTextOutputNode } = await import('./page-output-node.js');
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url);
    window.toolbarOutputStates = []; window.toolbarOutputContext = { signal: new AbortController().signal };
    window.toolbarOutput = new FocusedInputTextOutputNode({ target: await authorizePage(tab.id), onState: (...state) => toolbarOutputStates.push(state) });
    await toolbarOutput.start(toolbarOutputContext);
  }, t.website.url());
  const send = async text => {
    if (r) await r.evaluate(({ id, text }) => sendVoiceFinal({ type: 'final', id, text }), { id: sequence++, text });
    else await t.library.evaluate(text => toolbarOutput.receive('text', text, toolbarOutputContext), text);
  };
  let expected = 'hello voice';
  for (const text of ['voice', ' voice', ' voice', '\nnext']) {
    await send(text); if (text !== 'voice') expected += text;
    await expect.poll(() => t.website.evaluate(id => editors[id].read(), id)).toBe(expected);
  }
  await t.website.evaluate(id => editors[id].render(), id); await t.website.waitForTimeout(80);
  expect(await t.website.evaluate(id => editors[id].read(), id)).toBe('hello voice voice voice\nnext');
  if (r) await r.evaluate(id => sendVoiceFinal({ type: 'final', id, text: '\nnext' }), sequence - 1);
  else expect(await t.library.evaluate(() => toolbarOutput.connection.request('append', { sequence: toolbarOutput.sequence - 1, text: '\nnext' }))).toMatchObject({ duplicate: true });
  await t.website.evaluate(id => editors[id].undo(), id); await expect.poll(() => t.website.evaluate(id => editors[id].read(), id)).toBe('hello voice voice voice');
  await t.website.evaluate(id => editors[id].redo(), id); await expect.poll(() => t.website.evaluate(id => editors[id].read(), id)).toBe('hello voice voice voice\nnext');
  await t.website.keyboard.type(' manual'); await send('\nfinal');
  await expect.poll(() => t.website.evaluate(id => editors[id].read(), id)).toBe('hello voice voice voice\nnext manual\nfinal');

  await t.website.locator(selector).evaluate(element => {
    window.rejectMultiline = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    element.addEventListener('beforeinput', rejectMultiline, true);
  });
  await send('\nretained'); await send(' tail');
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  expect(await t.website.evaluate(id => editors[id].read(), id)).toBe('hello voice voice voice\nnext manual\nfinal');
  if (r) { await recording(t); expect((await pageCapture(t)).streams).toBe(1); expect(await r.evaluate(() => voiceResources.workers.filter(w => !w.released).length)).toBe(1); }
  else expect(await t.library.evaluate(() => ({ failed: !!toolbarOutput.failed, severity: toolbarOutputStates.at(-1)[2] }))).toEqual({ failed: false, severity: 'warning' });
  await t.website.locator(selector).evaluate(element => element.removeEventListener('beforeinput', rejectMultiline, true));
  await recoveryAction(t, 'Retry in original field');
  await expect(t.website.locator('[data-local-text-recovery]')).toHaveCount(0);
  await expect.poll(() => t.website.evaluate(id => editors[id].read(), id)).toBe('hello voice voice voice\nnext manual\nfinal\nretained tail');
  await t.website.evaluate(id => editors[id].render(), id); await t.website.waitForTimeout(80);
  expect(await t.website.evaluate(id => editors[id].read(), id)).toBe('hello voice voice voice\nnext manual\nfinal\nretained tail');
  if (r) { await stop(t); await idle(t); await r.detach(); }
  else await t.library.evaluate(() => toolbarOutput.dispose());
});
