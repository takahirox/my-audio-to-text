import { writeMoonshineAssetFixture } from './moonshine-asset-fixture.js';
import { moonshineWorkerFixture } from '../fixtures/moonshine-worker.js';
import { expectPreparedIdle } from './live-lifecycle.js';
import { dragDisplay, floatingDisplays } from './floating-displays.js';
import { test as base, expect, chromium } from '@playwright/test';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { edge, GRAPH_VERSION, graphNode } from '../../extension/graph.js';

function wav(frequency) {
  const length = 48000 * 2, buffer = Buffer.alloc(44 + length * 2);
  buffer.write('RIFF'); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(48000, 24);
  buffer.writeUInt32LE(96000, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(length * 2, 40);
  for (let i = 0; i < length; i++) buffer.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * frequency * i / 48000)), 44 + i * 2);
  return buffer;
}
const fixture = `<title>Controlled input/output fixture</title>
<button id="play">Play both</button><audio id="first" src="/440.wav" loop controls></audio><audio id="second" src="/880.wav" loop controls></audio>
<form id="ordinary"><label>Notes <input id="focused" value="manual"></label><textarea id="chosen">existing</textarea><button type="submit">Submit</button></form>
<div id="editable" contenteditable="true">draft</div><input id="search" type="search" value="query"><button id="activate-comment">Add a comment</button><div id="comment-shell"></div><input id="password" type="password"><input id="card" autocomplete="cc-number"><input id="iban" name="iban"><input id="hidden" hidden><input id="readonly" readonly>
<div id="shadow-host"></div><form><label>Security code<input id="security"></label><input type="password"></form><iframe src="/frame"></iframe>
<script>document.querySelector('#play').onclick=()=>Promise.all([...document.querySelectorAll('audio')].map(a=>a.play()));
document.querySelector('#activate-comment').onclick=()=>{document.querySelector('#comment-shell').innerHTML='<div id="comment" contenteditable="true" role="textbox" aria-label="Comment"><span></span><br></div>'; document.querySelector('#comment').focus()};
document.querySelector('#shadow-host').attachShadow({mode:'open'}).innerHTML='<input id="shadow-field">';
window.submits=0;document.querySelector('form').onsubmit=e=>{e.preventDefault();window.submits++}; window.edits=[];
document.addEventListener('input',e=>edits.push(e.target.id));</script>`;
const test = base.extend({
  targets: async ({}, use) => {
    const temporary = await mkdtemp(path.join(tmpdir(), 'extension-targets-')), root = path.join(temporary, 'bundle');
    const server = createServer((req, res) => {
      if (req.url.endsWith('.wav')) { const body = wav(req.url.includes('880') ? 880 : 440); res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': body.length }); res.end(body); }
      else { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(req.url === '/frame' ? '<input id="frame-field">' : fixture); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let context;
    try {
      await cp(path.resolve('dist/chrome-extension'), root, { recursive: true, filter: source => !source.includes(`${path.sep}vendor`) });
      for (const role of ['moonshine-small-ja', 'moonshine-medium']) await writeFile(path.join(root, `web/${role}-worker.js`), moonshineWorkerFixture({}));
      for (const name of ['translategemma-worker.js']) await writeFile(path.join(root, 'web', name), `self.onmessage=({data})=>{if(data.type==='load')postMessage({type:'ready',id:data.id});if(data.type==='translate')postMessage({type:'result',id:data.id,texts:['translated '+data.text]});if(data.type==='drain')postMessage({type:'drained',id:data.id});};`);
      context = await chromium.launchPersistentContext(path.join(temporary, 'profile'), { channel: 'chromium', headless: false,
        ignoreDefaultArgs: ['--disable-extensions', '--mute-audio'], args: ['--enable-unsafe-extension-debugging', '--use-fake-device-for-media-stream'] });
      const cdp = await context.browser().newBrowserCDPSession(), { id } = await cdp.send('Extensions.loadUnpacked', { path: root });
      await writeMoonshineAssetFixture(root, `chrome-extension://${id}/extension/`);
      const translationBytes = Buffer.from('controlled translation model');
      await writeFile(path.join(root, 'extension/translategemma-fixture.bin'), translationBytes);
      await writeFile(path.join(root, 'extension/translategemma-assets.json'), JSON.stringify([{
        path: 'weights.bin', bytes: translationBytes.length,
        sha256Chunks: [createHash('sha256').update(translationBytes).digest('hex')],
        sourceURL: `chrome-extension://${id}/extension/translategemma-fixture.bin`,
      }]));
      const page = await context.newPage(); await page.goto(`chrome-extension://${id}/extension/recorder.html`);
      await page.evaluate(async () => {
        const { TabSession } = await import('./session.js'), start = TabSession.prototype.start;
        TabSession.prototype.start = function(...args) { window.targetSession = this; return start.apply(this, args); };
        const { defaultGraph } = await import('./graph.js'); const { saveLiveGraphData } = await import('./graph-library.js'); await saveLiveGraphData(localStorage, defaultGraph());
        const { OptionalAsrNode: SpeechToTextNode } = await import('../web/optional-asr-node.js'), original = SpeechToTextNode.prototype.start;
        SpeechToTextNode.prototype.start = function(context) { window.activeSpeech = this; return original.call(this, context); };
        const { ExtensionTabAudioNode } = await import('./tab-audio-node.js'), capture = ExtensionTabAudioNode.prototype.start;
        ExtensionTabAudioNode.prototype.start = function(context) {
          window.captured = []; const emit = context.emit;
          return capture.call(this, { ...context, emit(port, value) { if (window.captured.length < 16000 * 4) window.captured.push(...value); emit(port, value); } });
        };
      });
      const website = await context.newPage(); await website.goto(`http://127.0.0.1:${server.address().port}/`);
      // Live lives in its own actual browser popup, as in toolbar-created UX.
      await page.evaluate(async () => { const tab = await chrome.tabs.getCurrent(); await chrome.windows.create({ tabId: tab.id, type: 'popup', width: 620, height: 800 }); });
      // Playwright enables focus emulation by default (every page appears focused).
      // Disable it to exercise actual browser focus and trusted blur/focus events.
      for (const target of [page, website]) await (await context.newCDPSession(target)).send('Emulation.setFocusEmulationEnabled', { enabled: false });
      const invoke = async (target = website) => {
        await target.bringToFront(); // Match an actual toolbar click on this tab.
        const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] });
        await cdp.send('Extensions.triggerAction', { id, targetId: targetInfos.find(info => info.url === target.url()).targetId });
        if (!page.isClosed()) {
          await page.waitForTimeout(100);
          const manual = await page.evaluate(async () => {
            const { executableGraph } = await import('./graph.js'); const { readLiveGraphData } = await import('./graph-library.js');
            return executableGraph(readLiveGraphData(localStorage)).nodes.some(node => node.type === 'MicrophoneAudio');
          });
          // The fixture's ordinary tab cases explicitly Start after selecting
          // the toolbar target. Microphone cases exercise that gesture below.
          if (!manual && !await page.evaluate(() => !!window.targetSession?.session)) {
            await expect(page.locator('#start')).toBeEnabled();
            await page.locator('#start').click();
          }
        }
      };
      const graph = async ({ source = 'PlaybackAudio', outputs = [], translation = false, live = true } = {}) => {
        await page.evaluate(async ({ source, outputs, translation, live }) => {
          const { defaultGraph, graphNode, edge, GRAPH_KEY } = await import('./graph.js'); const { saveLiveGraphData } = await import('./graph-library.js');
          const graph = defaultGraph(); graph.nodes[0].type = source;
          if (translation) {
            graph.nodes.push(graphNode('TranslateGemma4B', 'translation'));
            graph.edges.push(edge('speech', 'finalId', 'translation', 'id'), edge('speech', 'final', 'translation', 'text'),
              edge('translation', 'id', 'pair', 'id2'), edge('translation', 'text', 'pair', 'input2'));
          }
          if (!live) {
            const views = graph.nodes.filter(node => ['Display', 'TextFormatter'].includes(node.type)).map(node => node.id);
            graph.nodes = graph.nodes.filter(node => !views.includes(node.id)); graph.edges = graph.edges.filter(edge => !views.includes(edge.to[0]) && !views.includes(edge.from[0]));
          }
          for (const [id, type, translated] of outputs) {
            graph.nodes.push(graphNode(type, id));
            graph.edges.push(edge(translated ? 'translation' : 'speech', translated ? 'text' : 'final', id, 'text'));
          }
          await saveLiveGraphData(localStorage, (graph)); window.dispatchEvent(new StorageEvent('storage', { key: GRAPH_KEY }));
        }, { source, outputs, translation, live });
      };
      await use({ context, cdp, id, page, website, invoke, graph, origin: `chrome-extension://${id}`, webOrigin: `http://127.0.0.1:${server.address().port}` });
    } finally { await context?.close(); await new Promise(resolve => server.close(resolve)); await rm(temporary, { recursive: true, force: true }); }
  },
});
async function stop(t) {
  // Native tab end may begin Stop between an enabled check and a click.
  // Dispatch the control synchronously, then await the restored idle owner.
  await t.page.locator('#stop').evaluate(button => button.click());
  await expect(t.page.locator('#start')).toBeEnabled();
}
async function emit(t, id, text, type = 'final') { await t.page.evaluate(({ id, text, type }) => window.activeSpeech.receiveEvent({ type, id, text }), { id, text, type }); }

for (const selector of ['#focused', '#search', '#chosen', '#editable']) test(`plain TEXT appends verbatim to ${selector}, preserving whitespace, selections and event data`, async ({ targets: t }) => {
  await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] }); await t.invoke();
  await expect(t.page.locator('#status')).toHaveText('Transcription active'); await stop(t);
  // Supply TEXT directly so the upstream producer's formatting cannot
  // hide output changes to whitespace. Use the actual Pipeline and page port.
  expect(await t.page.evaluate(async webOrigin => {
    const { Pipeline } = await import('../web/pipeline.js');
    const { TEXT } = await import('../web/translation-nodes.js');
    const { FocusedInputTextOutputNode } = await import('./page-output-node.js');
    const { authorizePage } = await import('./page-target.js');
    const tab = (await chrome.tabs.query({})).find(tab => tab.url?.startsWith(webOrigin));
    window.plainOutput = new FocusedInputTextOutputNode({ target: await authorizePage(tab.id) });
    window.plainSource = { inputs: {}, outputs: { text: TEXT }, start(context) { this.emit = text => context.emit('text', text); } };
    window.plainPipeline = new Pipeline({ nodes: { source: window.plainSource, output: window.plainOutput }, connections: [{ from: ['source', 'text'], to: ['output', 'text'] }] });
    await window.plainPipeline.start(); return window.plainOutput.connected;
  }, t.webOrigin)).toBe(true);
  const field = t.website.locator(selector), multiline = ['#chosen', '#editable'].includes(selector);
  await field.evaluate(element => {
    for (const type of ['beforeinput', 'input', 'change']) element.addEventListener(type, event => window.insertionEvents.push({ type: event.type, data: event.data ?? null, inputType: event.inputType ?? null, bubbles: event.bubbles, cancelable: event.cancelable }));
  });
  const cases = [
    { initial: '', texts: ['', '今日は', 'いい天気ですね', 'いい天気ですね', ''] },
    { initial: 'manual', texts: ['Hello', 'world'] },
    { initial: 'Hello', texts: ['', ' world', '  ', '\t', ...(multiline ? ['\nnext\n'] : []), ''] },
    { initial: multiline ? '\n existing \t \n' : ' existing \t ', texts: ['\t end  ', ' <b>plain</b> ', ...(multiline ? ['\n', ' \n\t '] : [])] },
  ];
  try {
    for (const { initial, texts } of cases) {
      await field.evaluate((element, value) => {
        if (element.isContentEditable) element.textContent = value; else element.value = value;
        window.insertionEvents = [];
      }, initial);
      await t.website.bringToFront(); await field.click();
      await field.evaluate(element => {
        if (element.isContentEditable) { const range = document.createRange(); range.selectNodeContents(element); getSelection().removeAllRanges(); getSelection().addRange(range); }
        else element.setSelectionRange(0, element.value.length);
      });
      await t.page.bringToFront();
      expect(await t.page.evaluate(async texts => {
        for (const text of texts) window.plainSource.emit(text);
        await window.plainPipeline.entries.get('output').queue;
        // Replayed port deliveries must not append again or dispatch events.
        const connection = window.plainOutput.connection, sequence = window.plainOutput.sequence - 1;
        return [await connection.request('append', { sequence, text: 'duplicate' }), await connection.request('append', { sequence: 0, text: 'stale' })];
      }, texts)).toEqual([{ duplicate: true }, { duplicate: true }]);
      const expected = initial + texts.join('');
      expect(await field.evaluate(element => element.isContentEditable ? element.textContent : element.value)).toBe(expected);
      expect(await t.website.evaluate(() => window.insertionEvents)).toEqual(texts.filter(text => text.length).flatMap(data => [
        { type: 'beforeinput', data, inputType: 'insertText', bubbles: true, cancelable: true },
        { type: 'input', data, inputType: 'insertText', bubbles: true, cancelable: false },
        { type: 'change', data: null, inputType: null, bubbles: true, cancelable: false },
      ]));
      expect(await field.locator('b').count()).toBe(0);
    }
    expect(await t.website.evaluate(() => window.submits)).toBe(0);
  } finally {
    await t.page.evaluate(async () => { await window.plainPipeline.stop(); await window.plainPipeline.dispose(); });
  }
});

test('toolbar automatically readies one TEXT sink; Live popup focus, input/search/textarea, order, once, Stop and Cancel', async ({ targets: t }) => {
  await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] });
  await t.website.locator('#focused').click(); await t.invoke();
  await expect(t.page.locator('#status')).toHaveText('Transcription active');
  await expect(t.page.locator('#output-status')).toContainText('connected and authorized');
  await expect(t.page.getByRole('button', { name: /Authorize capture|Pick field|Use next toolbar/ })).toHaveCount(0);
  await t.page.bringToFront();
  await expect.poll(() => t.website.evaluate(() => document.hasFocus())).toBe(false);
  await emit(t, 1, '今日は'); await emit(t, 1, 'duplicate'); await emit(t, 0, 'stale'); await emit(t, 2, 'いい天気ですね'); await emit(t, 3, 'いい天気ですね');
  await expect(t.website.locator('#focused')).toHaveValue('manual今日はいい天気ですねいい天気ですね');
  // The ASR producer deduplicates before fan-out to field output and Live.
  await expect(t.page.locator('[data-display="transcript"] .display-content')).toHaveText('今日はいい天気ですねいい天気ですね');
  await t.website.bringToFront(); await t.website.locator('#search').click();
  await t.website.locator('#search').evaluate(e => e.setSelectionRange(0, 5));
  await t.page.bringToFront(); await emit(t, 4, 'search'); await expect(t.website.locator('#search')).toHaveValue('querysearch');
  await t.website.bringToFront(); await t.website.locator('#chosen').click(); await t.page.bringToFront();
  await emit(t, 5, 'notes'); await expect(t.website.locator('#chosen')).toHaveValue('existingnotes');
  await stop(t); await expect(t.website.locator('#chosen')).toHaveValue('existingnotes');
  expect(await t.website.evaluate(() => window.submits)).toBe(0);
  await t.page.locator('#start').click(); await expect(t.page.locator('#status')).toHaveText('Transcription active');
  await emit(t, 1, 'fresh'); await expect(t.website.locator('#chosen')).toHaveValue('existingnotesfresh');
  await t.page.evaluate(() => window.targetSession.cancel()); await emit(t, 2, 'late');
  await expect(t.website.locator('#chosen')).toHaveValue('existingnotesfresh');
  expect(await t.page.evaluate(async () => (await chrome.tabCapture.getCapturedTabs()).filter(tab => tab.status === 'active').length)).toBe(0);
});

test('first toolbar-created Live popup prepares a pre-focused editor before window blur', async ({ targets: t }) => {
  await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] });
  await t.page.close(); await t.website.bringToFront();
  await t.website.locator('#play').click(); await t.website.locator('#chosen').click();
  await t.website.evaluate(() => window.addEventListener('blur', () => document.activeElement.blur()));
  const opening = t.context.waitForEvent('page'); await t.invoke(); const live = await opening;
  await live.waitForURL(/extension\/recorder.html/);
  await (await t.context.newCDPSession(live)).send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await expect(live.locator('#start')).toBeEnabled(); await live.locator('#start').click();
  await expect(live.locator('#status')).toHaveText('Transcription active');
  await expect(live.locator('#output-status')).toContainText('connected and authorized');
  await expect.poll(() => t.website.evaluate(() => document.hasFocus())).toBe(false);
  await expect(live.locator('[data-display="transcript"] .display-content')).toHaveText('pending fixture');
  await live.locator('#stop').click(); await expect(live.locator('#status')).toContainText('Stopped');
  await expect(t.website.locator('#chosen')).toHaveValue('existingconfirmed fixture');
  await expect(live.locator('[data-display="transcript"] .display-content')).toHaveText('confirmed fixture');
});

async function saveFloatingButtons(t, sourceType = 'SelectedText') {
  const source = graphNode(sourceType, 'source');
  const port = sourceType === 'Text' ? 'value' : 'text';
  if (sourceType === 'Text') source.settings.value = 'fixed text';
  const graph = {
    version: GRAPH_VERSION, nodes: [source, graphNode('Display', 'latest')],
    edges: [edge('source', port, 'latest', 'input1')],
  };
  for (const id of ['a', 'b', 'normal']) {
    const button = graphNode('Button', id);
    if (id !== 'normal') button.settings = { label: 'Show', presentation: 'floating' };
    graph.nodes.push(button, graphNode('Hold', 'hold-' + id), graphNode('Display', 'result-' + id));
    graph.edges.push(edge('source', port, 'hold-' + id, 'input'), edge(id, 'trigger', 'hold-' + id, 'trigger'),
      edge('hold-' + id, 'value', 'result-' + id, 'input1'));
  }
  await t.page.evaluate(async graph => (await import('./graph-library.js')).saveLiveGraphData(localStorage, graph), graph);
}

test('floating Buttons preserve document and field selections, move and detach with their Live owner', async ({ targets: t }) => {
  await saveFloatingButtons(t);
  await t.page.reload();
  await t.page.locator('#start').click();
  await expect(t.page.locator('#floating-action-status')).toContainText('Invoke the toolbar');
  await expect(t.website.locator('[data-local-floating-actions]')).toHaveCount(0);
  await t.page.close();
  const opening = t.context.waitForEvent('page');
  await t.invoke();
  const live = await opening, page = t.website;
  await live.waitForURL(/extension\/recorder.html/);
  const panel = page.locator('[data-local-floating-actions]');
  const result = id => live.locator(`[data-display="result-${id}"] .display-content`);
  await expect(live.locator('#graph-action-buttons button')).toHaveText(['Run action']);
  await expect(panel).toHaveCount(0);
  await live.locator('#start').click();
  await expect(panel).toBeVisible();
  await page.bringToFront();
  await page.evaluate(() => {
    getSelection().selectAllChildren(document.querySelector('#editable'));
    document.addEventListener('click', () => getSelection().removeAllRanges());
  });
  await expect(result('a')).toBeEmpty();
  const initial = await panel.boundingBox();
  await dragDisplay(page, initial, -90, 100);
  const box = await panel.boundingBox();
  expect(box.x).toBeCloseTo(initial.x - 90, 0);
  expect(box.y).toBeCloseTo(initial.y + 100, 0);
  // Real pointer clicks in the two 44px rows inside the closed shadow root.
  const click = offset => page.mouse.click(box.x + box.width / 2, box.y + box.height - offset);
  await click(76);
  await expect(result('a')).toHaveText('draft');
  expect(await page.evaluate(() => getSelection().toString())).toBe('draft');
  const field = page.locator('#chosen');
  await field.evaluate(element => { element.focus(); element.setSelectionRange(1, 5); });
  await expect(result('b')).toBeEmpty();
  await click(28);
  await expect(result('b')).toHaveText('xist');
  await expect(result('a')).toHaveText('draft');
  await expect(field).toBeFocused();
  expect(await field.evaluate(element => [element.selectionStart, element.selectionEnd])).toEqual([1, 5]);
  await live.locator('#stop').click();
  await expect(panel).toHaveCount(0);
  await live.locator('#start').click();
  await expect(panel).toBeVisible();
  await live.close();
  await expect(panel).toHaveCount(0);
});

async function clickLastFloatingButton(page, panel) {
  await page.bringToFront();
  const box = await panel.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 28);
}

test('floating Buttons survive same-document history changes and restart, then detach on reload', async ({ targets: t }) => {
  await saveFloatingButtons(t);
  await t.page.close();
  const opening = t.context.waitForEvent('page');
  await t.invoke();
  const live = await opening, page = t.website;
  await live.waitForURL(/extension\/recorder.html/);
  await live.locator('#start').click();
  const panel = page.locator('[data-local-floating-actions]');
  await expect(panel).toBeVisible();
  await page.bringToFront();
  const result = live.locator('[data-display="result-b"] .display-content');
  for (const method of ['replaceState', 'pushState']) {
    await page.evaluate(method => {
      history[method]({}, '', method === 'replaceState' ? location.href : '/next');
      const editable = document.querySelector('#editable');
      editable.textContent = method;
      getSelection().selectAllChildren(editable);
    }, method);
    await expect(live.locator('[data-display="latest"] .display-content')).toHaveText(method);
    await expect(panel).toBeVisible();
    await clickLastFloatingButton(page, panel);
    await expect(result).toHaveText(method);
  }
  await live.locator('#stop').click();
  await expect(panel).toHaveCount(0);
  await live.locator('#start').click();
  await expect(panel).toBeVisible();
  await expect(live.locator('[data-display="latest"] .display-content')).toHaveText('pushState');
  await expect(result).toBeEmpty();
  await clickLastFloatingButton(page, panel);
  await expect(result).toHaveText('pushState');
  await page.reload();
  await expect(live.locator('#floating-action-status')).toContainText('unavailable');
  await expect(panel).toHaveCount(0);
});

test('floating Buttons without Selected Text survive history changes before Start and between runs', async ({ targets: t }) => {
  await saveFloatingButtons(t, 'Text');
  await t.page.close();
  const opening = t.context.waitForEvent('page');
  await t.invoke();
  const live = await opening, page = t.website;
  await live.waitForURL(/extension\/recorder.html/);
  const panel = page.locator('[data-local-floating-actions]');
  const result = live.locator('[data-display="result-b"] .display-content');
  for (const path of ['/first', '/second']) {
    await expect(live.locator('#start')).toBeEnabled();
    await page.evaluate(path => history.pushState({}, '', path), path);
    await live.locator('#start').click();
    await expect(panel).toBeVisible();
    await expect(result).toBeEmpty();
    await clickLastFloatingButton(page, panel);
    await expect(result).toHaveText('fixed text');
    await live.locator('#stop').click();
    await expect(panel).toHaveCount(0);
  }
  await page.reload();
  await live.locator('#start').click();
  await expect(live.locator('#floating-action-status')).toContainText('unavailable');
  await expect(panel).toHaveCount(0);
});

test('toolbar Selected Text reads the authorized document only while Live runs and keeps the snapshot for Graph Actions', async ({ targets: t }) => {
  const graph = {
    version: GRAPH_VERSION, nodes: ['SelectedText', 'FloatingDisplay', 'Button', 'Hold', 'Display']
      .map((type, i) => graphNode(type, ['selection', 'latest', 'action', 'held', 'result'][i])),
    edges: [edge('selection', 'text', 'latest', 'text'), edge('selection', 'text', 'held', 'input'),
      edge('action', 'trigger', 'held', 'trigger'), edge('held', 'value', 'result', 'input1')],
  };
  await t.page.evaluate(async graph => {
    const { saveLiveGraphData } = await import('./graph-library.js');
    await saveLiveGraphData(localStorage, graph);
  }, graph);
  await t.page.close();
  await t.website.bringToFront();
  const initial = '  東京🙂\n next  ';
  await t.website.evaluate(text => {
    const readable = document.createElement('pre');
    readable.id = 'readable';
    readable.textContent = text;
    document.body.append(readable);
    getSelection().selectAllChildren(readable);
    window.copies = 0;
    document.addEventListener('copy', () => window.copies++);
  }, initial);
  const opening = t.context.waitForEvent('page');
  await t.invoke();
  const live = await opening;
  await live.waitForURL(/extension\/recorder.html/);
  await (await t.context.newCDPSession(live)).send('Emulation.setFocusEmulationEnabled', { enabled: false });
  const isolated = operation => live.evaluate(async ({ tabId, operation }) => {
    // The extension's own isolated world is used for observation. The test
    // counts calls on that side without replacing any selection behavior.
    const { result } = (await chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED',
      func: operation === 'install' ? () => {
        const read = document.getSelection.bind(document);
        globalThis.selectionReads = 0;
        document.getSelection = () => { globalThis.selectionReads++; return read(); };
      } : () => globalThis.selectionReads,
    }))[0];
    return result;
  }, { tabId: Number(new URL(live.url()).searchParams.get('tab')), operation });
  await expect(live.locator('#start')).toBeEnabled();
  await isolated('install');
  const latest = async () => (await floatingDisplays(t.context, live))[0]?.text ?? '';
  const held = live.locator('[data-display="result"] .display-content');
  const action = live.getByRole('button', { name: 'Run action' });
  await expect(live.locator('#session-state')).toHaveText('Idle');
  expect(await isolated('count')).toBe(0);
  await live.locator('#start').click();
  await expect(live.locator('#session-state')).toHaveText('Running');
  await expect.poll(latest).toBe(initial);
  await expect(held).toHaveText('');

  await t.website.bringToFront();
  await t.website.locator('#chosen').evaluate(control => {
    control.value = '  新しい🙂\n notes  ';
    control.focus();
    control.setSelectionRange(0, control.value.length);
  });
  const formText = '  新しい🙂\n notes  ';
  await expect.poll(latest).toBe(formText);
  await expect(held).toHaveText('');
  await live.bringToFront();
  await action.click();
  await expect.poll(() => held.textContent()).toBe(formText);
  expect(await latest()).toBe(formText);

  await t.website.bringToFront();
  await t.website.locator('#chosen').evaluate(control => control.setSelectionRange(3, 3));
  await expect.poll(latest).toBe('');
  await action.click();
  await expect(held).toHaveText('');
  await t.website.bringToFront();
  await t.website.locator('#readonly').evaluate(control => { control.value = 'read-only form'; control.focus(); control.select(); });
  await expect.poll(latest).toBe('read-only form');
  await t.website.locator('#password').evaluate(control => { control.value = 'protected text'; control.focus(); control.select(); });
  await expect.poll(latest).toBe('');
  expect(await t.website.evaluate(() => ({ copies, edits }))).toEqual({ copies: 0, edits: [] });

  await live.locator('#stop').click();
  await expect(live.locator('#session-state')).toHaveText('Completed');
  expect(await floatingDisplays(t.context, live)).toEqual([]);
  const afterStop = await isolated('count');
  await t.website.bringToFront();
  await t.website.evaluate(() => {
    document.activeElement.blur();
    getSelection().selectAllChildren(document.querySelector('#readable'));
  });
  await expect.poll(() => t.website.evaluate(() => getSelection().toString())).toBe(initial);
  expect(await isolated('count')).toBe(afterStop);

  const unauthorized = await t.context.newPage();
  await unauthorized.goto(t.origin + '/extension/recorder.html?tab=' + new URL(live.url()).searchParams.get('tab'));
  await unauthorized.locator('#start').click();
  await expect(unauthorized.locator('#selection-status')).toContainText('Invoke the toolbar');
  expect(await isolated('count')).toBe(afterStop);
  await unauthorized.close();

  await live.locator('#start').click();
  await expect.poll(latest).toBe(initial);
  await action.click();
  await expect.poll(() => held.textContent()).toBe(initial);
  await t.website.reload();
  await expect(live.locator('#selection-status')).toContainText('Selected Text unavailable');
  await expect.poll(latest).toBe('');
  await action.click();
  await expect(held).toHaveText('');
});

test('targetless toolbar output automatically drains into a dynamic YouTube-style comment field', async ({ targets: t }) => {
  await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] }); await t.invoke();
  await expect(t.page.locator('#status')).toHaveText('Transcription active');
  await emit(t, 1, 'no target'); await expect(t.page.locator('#output-status')).toContainText('Text retained');
  await expect(t.website.locator('#focused')).toHaveValue('manual'); await expect(t.page.locator('[data-display="transcript"] .display-content')).toContainText('no target');
  await t.website.bringToFront(); await t.website.locator('#activate-comment').click();
  await expect(t.website.locator('#comment')).toHaveText('no target');
  await expect(t.page.locator('#output-status')).toContainText('no text pending');
  await emit(t, 2, '<b>plain</b>');
  await expect(t.website.locator('#comment')).toHaveText('no target<b>plain</b>'); expect(await t.website.locator('#comment b').count()).toBe(0);
  await t.website.locator('#editable').click();
  await emit(t, 3, 'next'); await expect(t.website.locator('#editable')).toHaveText('draftnext');
  // Explicit blur in the page invalidates the previous focus; Live cannot revive it.
  await t.website.bringToFront(); await t.website.locator('#editable').evaluate(e => e.blur()); await t.page.bringToFront();
  await emit(t, 4, 'retained on Stop'); await expect(t.page.locator('#output-status')).toContainText('Text retained');
  await expect(t.website.locator('#editable')).toHaveText('draftnext'); await stop(t);
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
  await t.website.bringToFront(); await t.website.locator('#editable').click();
  await expect(t.website.locator('#editable')).toHaveText('draftnext');
});

test('window-blur editor retains valid prior focus; clicks elsewhere and disconnected/replaced fields supersede it', async ({ targets: t }) => {
  await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] }); await t.invoke();
  await expect(t.page.locator('#status')).toHaveText('Transcription active');
  await t.website.bringToFront(); await t.website.locator('#chosen').click();
  await t.website.evaluate(() => window.addEventListener('blur', () => document.activeElement.blur()));
  await t.page.bringToFront(); await emit(t, 1, 'retained'); await expect(t.website.locator('#chosen')).toHaveValue('existingretained');
  await t.website.bringToFront(); await t.website.locator('#play').click();
  await t.website.evaluate(() => [...document.querySelectorAll('audio')].forEach(a => a.pause()));
  await t.page.bringToFront(); await emit(t, 2, 'not focused'); await expect(t.page.locator('#output-status')).toContainText('Text retained');
  await t.website.bringToFront(); await t.website.locator('#chosen').click();
  await expect(t.website.locator('#chosen')).toHaveValue('existingretainednot focused');
  await t.page.bringToFront();
  await t.website.locator('#chosen').evaluate(e => { const replacement = e.cloneNode(true); replacement.value = 'replacement'; e.replaceWith(replacement); });
  await emit(t, 3, 'stale'); await expect(t.website.locator('#chosen')).toHaveValue('replacement');
  await expect(t.page.locator('[data-display="transcript"] .display-content')).toContainText('stale'); await stop(t);
});

for (const selector of ['#password', '#card', '#iban', '#readonly', '#security', 'iframe', '#shadow-field']) {
  test(`unsupported ${selector} supersedes old focus and retains text safely`, async ({ targets: t }) => {
    await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] }); await t.website.locator('#focused').click(); await t.invoke();
    await expect(t.page.locator('#status')).toHaveText('Transcription active');
    await t.website.bringToFront();
    if (selector === 'iframe') await t.website.locator('iframe').contentFrame().locator('#frame-field').click();
    else await t.website.locator(selector).click();
    if (selector === '#shadow-field') await t.website.evaluate(() => window.addEventListener('blur', () => document.activeElement.blur()));
    await t.page.bringToFront(); await emit(t, 1, 'blocked');
    await expect(t.page.locator('#output-status')).toContainText('Text retained'); await expect(t.website.locator('#focused')).toHaveValue('manual');
    expect(await t.website.evaluate(() => window.edits)).toEqual([]); await expect(t.page.locator('[data-display="transcript"] .display-content')).toContainText('blocked'); await stop(t);
  });
}

for (const selector of ['#focused', '#chosen']) test(`disabled fieldset, hidden and canceled beforeinput retain text; controlled ${selector} still appends`, async ({ targets: t }) => {
  await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] }); await t.invoke(); await expect(t.page.locator('#status')).toHaveText('Transcription active');
  await t.website.bringToFront(); await t.website.locator(selector).click(); await t.page.bringToFront();
  const original = await t.website.locator(selector).inputValue();
  await t.website.locator(selector).evaluate(e => { const f = document.createElement('fieldset'); e.before(f); f.append(e); f.disabled = true; });
  await emit(t, 1, 'disabled'); await expect(t.page.locator('#output-status')).toContainText('Text retained'); await expect(t.website.locator(selector)).toHaveValue(original);
  await t.website.locator(selector).evaluate(e => { e.closest('fieldset').disabled = false; e.hidden = true; });
  await emit(t, 2, 'hidden'); await expect(t.website.locator(selector)).toHaveValue(original);
  await t.website.locator(selector).evaluate(e => {
    e.hidden = false;
    const native = Object.getOwnPropertyDescriptor(e instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value');
    let tracked = e.value; window.controlled = tracked;
    Object.defineProperty(e, 'value', { get() { return native.get.call(this); }, set(v) { tracked = v; native.set.call(this, v); } });
    e.addEventListener('input', () => { if (native.get.call(e) !== tracked) { window.controlled = native.get.call(e); tracked = window.controlled; } });
  });
  await t.website.bringToFront(); await t.website.locator(selector).click();
  await expect(t.website.locator(selector)).toHaveValue(original + 'disabledhidden');
  await t.page.bringToFront();
  await emit(t, 3, 'controlled'); await expect(t.website.locator(selector)).toHaveValue(original + 'disabledhiddencontrolled');
  expect(await t.website.evaluate(() => window.controlled)).toBe(original + 'disabledhiddencontrolled');
  await t.website.locator(selector).evaluate(e => e.addEventListener('beforeinput', event => event.preventDefault(), { once: true }));
  await emit(t, 4, 'rejected'); await expect(t.page.locator('#output-status')).toContainText('Review before copying');
  await expect(t.website.locator(selector)).toHaveValue(original + 'disabledhiddencontrolled');
  await emit(t, 5, 'recovered');
  await t.website.bringToFront(); await t.website.locator(selector).click();
  await stop(t);
  await expect(t.website.locator(selector)).toHaveValue(original + 'disabledhiddencontrolled');
  await expect(t.website.locator('[data-local-text-recovery]')).toBeVisible();
});

test('no cross-tab grants or output; toolbar retargets only after Stop; navigation expires the authorized document', async ({ targets: t }) => {
  await t.graph({ source: 'MicrophoneAudio', outputs: [['out', 'FocusedInputTextOutputNode']] }); await t.invoke();
  await t.cdp.send('Browser.setPermission', { permission: { name: 'microphone' }, setting: 'granted', origin: t.origin });
  const other = await t.context.newPage(); await other.goto(`${t.webOrigin.replace('127.0.0.1', 'localhost')}/other`); await other.bringToFront();
  expect(await t.page.evaluate(async () => {
    const tab = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]; const { authorizePage } = await import('./page-target.js');
    try { await authorizePage(tab.id); return false; } catch { return true; }
  })).toBe(true);
  await t.website.bringToFront(); await t.website.locator('#focused').click(); await t.page.locator('#start').click();
  await expect(t.page.locator('#status')).toHaveText('Transcription active');
  await t.invoke(other); await other.locator('#focused').click(); await emit(t, 1, 'same tab');
  await expect(t.website.locator('#focused')).toHaveValue('manualsame tab'); await expect(other.locator('#focused')).toHaveValue('manual');
  await t.website.goto(`${t.webOrigin}/replacement`); await expect(t.page.locator('#output-status')).toContainText(/detached|disconnected|unavailable/);
  await emit(t, 2, 'Live survives'); await expect(t.page.locator('[data-display="transcript"] .display-content')).toContainText('Live survives'); await expect(t.website.locator('#focused')).toHaveValue('manual');
  await stop(t); await t.invoke(other); await other.locator('#focused').click(); await t.page.locator('#start').click();
  await expect(t.page.locator('#status')).toHaveText('Transcription active'); await emit(t, 1, 'new toolbar tab');
  await expect(other.locator('#focused')).toHaveValue('manualnew toolbar tab'); await expect(t.website.locator('#focused')).toHaveValue('manual'); await stop(t);
});

test('lost connection during start and running detaches focused output; Live continues and toolbar retry recovers', async ({ targets: t }) => {
  await t.graph({ outputs: [['out', 'FocusedInputTextOutputNode']] }); await t.invoke(); await expect(t.page.locator('#status')).toHaveText('Transcription active'); await stop(t);
  await t.page.evaluate(() => { window.originalConnect = chrome.tabs.connect.bind(chrome.tabs); chrome.tabs.connect = () => { throw Error('Controlled output permission loss'); }; });
  await t.page.locator('#start').click(); await expect(t.page.locator('#status')).toHaveText('Transcription active');
  await expect(t.page.locator('#output-status')).toContainText('output skipped: target unavailable');
  await emit(t, 1, 'Live only'); await expect(t.page.locator('[data-display="transcript"] .display-content')).toContainText('Live only');
  await t.page.evaluate(() => { chrome.tabs.connect = window.originalConnect; }); await stop(t); await t.invoke();
  await expect(t.page.locator('#status')).toHaveText('Transcription active'); await t.website.locator('#focused').click();
  await emit(t, 1, 'retry'); await expect(t.website.locator('#focused')).toHaveValue('manualretry');
  // Close the native tab: connection loss must not send a later edit elsewhere.
  await t.website.close(); await expect(t.page.locator('#output-status')).toContainText(/detached|disconnected/); await stop(t);
});

test('completed translations flow directly to TEXT fan-out and paired Live; provisional/pending and duplicate finals never insert', async ({ targets: t }) => {
  await t.page.evaluate(async () => {
    const { TranslationSchedulerNode } = await import('./translation-scheduler.js'), start = TranslationSchedulerNode.prototype.start;
    TranslationSchedulerNode.prototype.start = function(context) { this.prepare = async () => {}; return start.call(this, context); };
  });
  await t.graph({ translation: true, outputs: [['out', 'FocusedInputTextOutputNode', true]] }); await t.website.locator('#focused').click(); await t.invoke();
  await expect(t.page.locator('#status')).toHaveText('Transcription active'); await expect(t.page.locator('#translation-status')).toHaveText('Local translation ready');
  await emit(t, 1, 'pending text', 'partial'); await expect(t.page.locator('[data-display="transcript"] tr td:last-child')).toHaveText(['']); await expect(t.website.locator('#focused')).toHaveValue('manual');
  await emit(t, 1, 'first'); await emit(t, 1, 'duplicate'); await emit(t, 2, 'second'); await stop(t);
  await expect(t.website.locator('#focused')).toHaveValue('manualtranslated firsttranslated second'); await expect(t.page.locator('[data-display="transcript"] tr td:last-child')).toHaveText(['translated first', 'translated second']);
  await expect(t.page.locator('#errors')).toBeEmpty();
});

test('microphone has an explicit Start gesture, native permission denial, fake-device normalized capture and cleanup', async ({ targets: t }) => {
  await t.graph({ source: 'MicrophoneAudio' }); await t.invoke(); await expect(t.page.locator('#model-status')).toHaveText('Ready');
  await t.cdp.send('Browser.setPermission', { permission: { name: 'microphone' }, setting: 'denied', origin: t.origin });
  await t.page.locator('#start').click(); await expect(t.page.locator('#errors')).toContainText(/denied|Permission/i); await expect(t.page.locator('#status')).toContainText('failed');
  await t.cdp.send('Browser.setPermission', { permission: { name: 'microphone' }, setting: 'granted', origin: t.origin }); await t.page.locator('#start').click();
  await expect(t.page.locator('#status')).toHaveText('Transcription active'); await expect.poll(() => t.page.evaluate(() => window.captured.length)).toBeGreaterThan(1600);
  expect(await t.page.evaluate(() => window.captured.every(Number.isFinite))).toBe(true);
  await t.page.evaluate(() => window.targetSession.cancel()); await expect(t.page.locator('#start')).toBeEnabled();
  const count = await t.page.evaluate(() => window.captured.length); await t.page.waitForTimeout(150); expect(await t.page.evaluate(() => window.captured.length)).toBe(count);
  await t.page.locator('#start').click(); await expect(t.page.locator('#status')).toHaveText('Transcription active'); await t.page.locator('#stop').click(); await expect(t.page.locator('#status')).toContainText('Stopped');
});

test('native tab capture and permitted microphone run together; tab navigation drains only its path', async ({ targets: t }) => {
  await t.page.evaluate(async () => {
    const { defaultGraph, graphNode, edge, GRAPH_KEY } = await import('./graph.js'); const { saveLiveGraphData } = await import('./graph-library.js');
    const graph = defaultGraph();
    graph.nodes.push(graphNode('MicrophoneAudio','mic'),graphNode('SpeechToTextMoonshineSmallJa','local-asr'),graphNode('Display','local'),
      graphNode('PlaybackAudio','tab-copy'),graphNode('SpeechToTextMoonshineSmallJa','copy-asr'),graphNode('Display','copy-display'),graphNode('TextAccumulator','local-accumulator'),graphNode('TextAccumulator','copy-accumulator'));
    graph.edges.push(edge('mic','audio','local-asr','audio'),edge('local-asr','final','local-accumulator','append'),edge('local-accumulator','text','local','input1'),
      edge('tab-copy','audio','copy-asr','audio'),edge('copy-asr','final','copy-accumulator','append'),edge('copy-accumulator','text','copy-display','input1'));
    await saveLiveGraphData(localStorage, (graph));window.dispatchEvent(new StorageEvent('storage',{key:GRAPH_KEY}));
    const NativeWorker=Worker;window.concurrentWorkers=[];
    window.Worker=class extends NativeWorker {
      constructor(...args){super(...args);window.concurrentWorkers.push(this);}
      terminate(){this.released=true;return super.terminate();}
    };
    const getMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);window.concurrentStreams=[];
    navigator.mediaDevices.getUserMedia=async options=>{
      const stream=await getMedia(options);window.concurrentStreams.push({kind:options.audio?.mandatory?'tab':'mic',stream});return stream;
    };
    const { ExtensionTabAudioNode } = await import('./tab-audio-node.js');
    const start = ExtensionTabAudioNode.prototype.start; window.sharedTabDeliveries = [];
    ExtensionTabAudioNode.prototype.start = function(context) {
      if (this.constructor !== ExtensionTabAudioNode) return start.call(this, context);
      const chunks = []; window.sharedTabDeliveries.push(chunks);
      return start.call(this, { ...context, emit(port, pcm) {
        chunks.push({ samples: pcm.length, sum: pcm.reduce((sum, value) => sum + value, 0) });
        context.emit(port, pcm);
      } });
    };
  });
  await t.cdp.send('Browser.setPermission',{permission:{name:'microphone'},setting:'granted',origin:t.origin});
  for(const mode of ['branch-end','cancel','stop']) {
    await t.website.locator('#play').click();await t.invoke();
    await expect(t.page.locator('#model-status')).toHaveText('Ready');
    const count=await t.page.evaluate(()=>window.concurrentStreams.length);
    await t.page.evaluate(()=>{window.lastSessionWorkers=window.concurrentWorkers.filter(worker=>!worker.released);});
    await t.page.locator('#start').click();await expect(t.page.locator('#status')).toHaveText('Transcription active');
    await expect(t.page.locator('#signal')).toContainText('audio: Audio signal detected.');
    await expect(t.page.locator('#signal')).toContainText('mic: Audio signal detected.');
    expect(await t.page.evaluate(()=>window.concurrentStreams.length)).toBe(count+2);
    expect(await t.page.evaluate(()=>window.concurrentWorkers.filter(worker=>!worker.released).length)).toBe(6);
    if(mode==='branch-end') {
      await t.website.goto(t.webOrigin+'/?ended');
      await expect(t.page.locator('[data-display="transcript"] .display-content')).toContainText('confirmed fixture');
      await expect(t.page.locator('[data-display="copy-display"] .display-content')).toContainText('confirmed fixture');
      await expect(t.page.locator('#status')).toHaveText('Transcription active');
      await expect.poll(()=>t.page.evaluate(()=>window.concurrentWorkers.filter(worker=>!worker.released).length)).toBe(2);
      expect(await t.page.evaluate(()=>window.concurrentStreams.findLast(record=>record.kind==='mic').stream.getAudioTracks()[0].readyState)).toBe('live');
    }
    if (mode === 'cancel') await t.page.evaluate(() => window.targetSession.cancel());
    else await t.page.locator('#stop').click();
    await expect(t.page.locator('#start')).toBeEnabled();
    await expect(t.page.locator('#errors')).toBeEmpty();
    if(mode!=='cancel') await expect(t.page.locator('[data-display="local"] .display-content')).toContainText('confirmed fixture');
    if(mode!=='cancel') {
      const [original, copy] = await t.page.evaluate(() => window.sharedTabDeliveries.slice(-2));
      expect(original.length).toBeGreaterThan(0);
      expect(copy).toEqual(original); // Includes worklet/resampler PCM delivered during graceful drain.
    }
    expect(await t.page.evaluate(()=>window.concurrentStreams.every(record=>record.stream.getTracks().every(track=>track.readyState==='ended')))).toBe(true);
    await expectPreparedIdle(t.page, { workers: 'concurrentWorkers' });
  }
});
