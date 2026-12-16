import { latestView } from './execution-view.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { _electron } from 'playwright';
import { FocusedApplicationTextOutputNode } from '../../desktop/focused-output.js';
import { FocusedTarget } from '../../desktop/focused-target.js';
import { defaultDesktopGraph, FOCUSED_OUTPUT } from '../../desktop/graph.js';
import { DesktopSession } from '../../desktop/session.js';
import { edge, graphNode, GRAPH_VERSION } from '../../extension/graph.js';
import { Pipeline } from '../../web/pipeline.js';
import { TEXT } from '../../web/port-contracts.js';
import { browserFixture } from './browser-fixture.js';

const binary = resolve(process.env.DESKTOP_TEST_BINARY
  || 'dist/desktop/My Audio to Text.app/Contents/MacOS/my-audio-to-text');
const defaultShortcut = process.env.DESKTOP_TEST_SHORTCUT || 'Control+Alt+Super+D';
const conflictingShortcut = 'Control+Alt+Super+F11';
const audioFixture = resolve('tests/desktop/fixtures/konnichiwa.wav');
const manifest = JSON.parse(await readFile('extension/moonshine-small-ja-assets.json', 'utf8'));

async function eventually(check, description, timeout = 10000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    const result = await check();
    if (result) return result;
    await wait(100);
  }
  throw Error(description);
}

async function temp(t, prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 10 }));
  return path;
}

async function launch(t, existingProfile) {
  const profile = existingProfile ?? await mkdtemp(join(tmpdir(), 'desktop-macos-'));
  if (!existingProfile && process.env.DESKTOP_TEST_SHORTCUT) {
    const { DesktopLibrary } = await import('../../desktop/library.js');
    new DesktopLibrary(join(profile, 'desktop-library.json'), defaultShortcut);
  }
  let desktop;
  t.after(async () => {
    await desktop?.close().catch(() => {});
    if (!existingProfile) await rm(profile, { recursive: true, force: true, maxRetries: 10 });
  });
  desktop = await _electron.launch({
    executablePath: binary, args: ['--user-data-dir=' + profile], chromiumSandbox: true, timeout: 30000,
  });
  const management = await eventually(
    () => desktop.windows().find(page => page.url().endsWith('/management.html')), 'Management window did not load',
  );
  assert.deepEqual(await desktop.evaluate(({ app }) => ({
    packaged: app.isPackaged, profile: app.getPath('userData'), name: app.getName(),
  })), { packaged: true, profile: await realpath(profile), name: 'My Audio to Text' });
  // The renderer can load before the tray and shortcut have initialized.
  await eventually(
    () => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .some(window => window.webContents.getURL().endsWith('/management.html') && window.isVisible())),
    'The packaged app did not show the management window',
  );
  const view = () => latestView(management);
  return { desktop, management, view, profile };
}

function shortcutClient(t) {
  const process = spawn(join(dirname(binary), 'focused-text'), [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(process, 'exit');
  const lines = createInterface({ input: process.stdout });
  t.after(async () => {
    process.stdin.end();
    const timer = setTimeout(() => process.kill(), 2000);
    try { await exited; }
    finally { clearTimeout(timer); }
  });
  let request = 0;
  return async text => {
    const response = once(lines, 'line', { signal: AbortSignal.timeout(5000) });
    process.stdin.write(JSON.stringify({ request: ++request, action: 'set-shortcut', text }) + '\n');
    const [line] = await response;
    const value = JSON.parse(line);
    assert.equal(value.request, request);
    return value.error;
  };
}

async function fixture(t) {
  let tool = process.env.DESKTOP_MACOS_TEST_DRIVER;
  if (!tool) {
    const directory = await temp(t, 'desktop-macos-fixture-');
    tool = join(directory, 'fixture');
    execFileSync('xcrun', ['swiftc', '-O', 'tests/desktop/macos-fixture.swift', '-o', tool]);
  }
  return (...args) => execFileSync(tool, args, { encoding: 'utf8', timeout: 25000 }).trim();
}

async function inputFixture(t) {
  const run = await fixture(t);
  const permissions = JSON.parse(run('permissions'));
  if (!permissions.accessibility || !permissions.keyboard) {
    t.skip(`Native input permission preflight blocked: ${JSON.stringify(permissions)}`);
    return;
  }
  return run;
}

function testGraph(output, text) {
  const literal = graphNode('Text', 'literal', 20, 50);
  literal.settings.value = text;
  return { version: GRAPH_VERSION, nodes: [literal, graphNode(output, 'out', 280, 50)],
    edges: [edge('literal', 'value', 'out', output === 'Display' ? 'input1' : 'text')] };
}

async function selectFocusedGraph({ desktop, management }, name, literal = '') {
  await management.evaluate(async ({ graph, name }) => {
    const entry = await window.desktop.add(name, graph);
    const { library } = await window.desktop.get();
    const key = library.shortcuts[library.selected];
    await window.desktop.shortcut(library.selected, '');
    await window.desktop.shortcut(entry.id, key);
  }, { graph: testGraph(FOCUSED_OUTPUT, literal), name });
  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(win => win.webContents.getURL().endsWith('/management.html')).close();
  });
}

async function externalEditor(t, run, name, initialText) {
  const path = join(await temp(t, 'desktop-textedit-'), `${name}.txt`);
  await writeFile(path, initialText);
  const existing = new Set(run('app-pids', 'com.apple.TextEdit').split(' '));
  execFileSync('/usr/bin/open', ['-n', '-a', '/System/Applications/TextEdit.app', path]);
  const pid = await eventually(() => {
    if (run('frontmost') !== 'com.apple.TextEdit') return false;
    const pid = run('front-pid');
    return !existing.has(pid) && Number(pid);
  }, 'The test TextEdit instance did not come to the foreground');
  t.after(() => {
    try { process.kill(pid, 'SIGTERM'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
  const text = () => JSON.parse(run('text'));
  await eventually(() => {
    try { return text() === initialText; }
    catch { return false; }
  }, 'Independent editor did not open the test document');
  return { pid, text };
}

async function externalSafari(t, run) {
  const { url, state, select } = await browserFixture(t);
  const bundle = 'com.apple.Safari';
  const existing = new Set(run('app-pids', bundle).split(' '));
  execFileSync('/usr/bin/open', ['-n', '-a', '/Applications/Safari.app', url]);
  const pid = await eventually(() => {
    if (run('frontmost') !== bundle) return false;
    const pid = run('front-pid');
    return !existing.has(pid) && Number(pid);
  }, 'The independent Safari test instance did not come to the foreground', 30000);
  t.after(() => {
    try { process.kill(pid, 'SIGTERM'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
  await eventually(() => state()?.active, 'The Safari test page did not receive focus');

  const focus = (field, caret, limitOnEdit) => {
    const serial = select(field, caret, limitOnEdit);
    return eventually(() => {
      const current = state();
      return current.selection === serial && current.active && current.focus === field && current.caret === caret && current;
    }, `Safari did not focus the test caret in ${field}`);
  };
  return { pid, state, focus };
}

async function runningWithExternalFocus({ desktop, view }, run, pid) {
  await eventually(async () => {
    const { session } = await view();
    if (session.error) throw Error(session.error);
    return session.phase === 'running';
  }, 'The packaged graph did not start');
  const indicator = await eventually(() => desktop.windows().find(page => page.url().endsWith('/indicator.html')),
    'The indicator did not load');
  await eventually(async () => (await indicator.getByRole('status').textContent()) === 'Running',
    'The indicator did not show the running graph');
  const indicatorState = await desktop.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().endsWith('/indicator.html'));
    return { visible: window.isVisible(), focused: window.isFocused() };
  });
  assert.deepEqual(indicatorState, { visible: true, focused: false });
  assert.equal(Number(run('front-pid')), pid);
}

async function idle(view) {
  return eventually(async () => {
    const { session } = await view();
    return session.phase === 'idle' && session;
  }, 'The packaged graph did not stop');
}

async function textProducer(desktop) {
  const runtime = await eventually(() => desktop.windows().find(page => page.url().endsWith('/runtime.html')),
    'The packaged runtime did not load');
  await runtime.evaluate(async () => {
    // Control the timing of one graph source. Pipeline, IPC, and the native
    // output helper are the production path, including output serialization.
    const { TextNode } = await import(new URL('../web/text-constant-node.js', location.href));
    TextNode.prototype.start = function (context) {
      globalThis.emitTestText = values => values.forEach(value => context.emit('value', value));
    };
  });
  return (...values) => runtime.evaluate(values => globalThis.emitTestText(values), values);
}

async function compileDispatchFixture(t) {
  const directory = await temp(t, 'desktop-macos-dispatch-');
  const tool = join(directory, 'dispatch-fixture');
  execFileSync('xcrun', ['clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
    '-framework', 'AppKit', '-framework', 'ApplicationServices', '-framework', 'Carbon',
    'tests/desktop/macos-dispatch-fixture.m', '-o', tool]);
  return tool;
}

const plainText = 'public.utf8-plain-text';
const originalClipboard = [
  { [plainText]: 'existing', 'public.html': '<b>existing</b>' },
  { 'net.example.binary': 'AP8=' },
];

function dispatchFixture(t, tool) {
  const target = new FocusedTarget(tool, [], {
    onFailure: (id, error) => { void controller.cancel(error, id); },
    onSelection: (...args) => controller.selection(...args),
    onLost: () => {},
  });
  const runtime = [], selections = [], warnings = [];
  const controller = new DesktopSession({
    platform: 'darwin',
    target,
    onSelection: update => selections.push(update),
    run: async (action, id) => {
      runtime.push([action, id]);
      controller.captureState(id, action === 'start');
    },
    onChange: () => {},
  });
  const lines = createInterface({ input: target.connect().process.stdout });
  t.after(() => {
    lines.close();
    target.close();
  });
  let state, waiting, focusReadPaused;
  lines.on('line', line => {
    const message = JSON.parse(line);
    state = message.fixture ?? state;
    if (message.warning) warnings.push(message.warning);
    waiting = message.waiting ?? waiting;
    focusReadPaused = message.focusReadPaused ?? focusReadPaused;
  });
  const configure = async (options = {}) => {
    await target.request('fixture', null, options);
    return state;
  };
  const dispatched = count => eventually(async () => {
    const current = await configure();
    return current.keyDowns === count && current;
  }, 'The helper did not dispatch the expected number of pastes');
  const start = async () => {
    await controller.start({ focused: true, microphone: true, displays: [], graph: {} });
    return controller.current?.id;
  };
  // The stdin reader signals the blocked AX call without waiting for main.
  const resumeFocus = () => target.connect().process.stdin.write('{"action":"resume-focus"}\n');
  return { target, controller, configure, dispatched, start, runtime, selections, warnings, resumeFocus, waiting: () => waiting, focusReadPaused: () => focusReadPaused };
}

test('macOS keeps the last nonempty AX selection across app switches and clears without posting keys', async t => {
  const { configure, controller, selections } = dispatchFixture(t, await compileDispatchFixture(t));
  const initial = '  東京🙂\n next  ';
  const plan = { selectedText: true, displays: [], graph: {} };
  const original = await configure({ selection: initial, readOnly: true, notEditable: true, canPost: false, advance: 500 });
  assert.equal(original.selectionReads, 0);
  await controller.start(plan);
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), initial);
  assert.deepEqual(selections.map(update => update.text), [initial]);

  let state = await configure({ frontPid: process.pid, selection: 'own controls', advance: 500 });
  assert.equal(state.selectionReads, 1);
  assert.equal(await controller.observeSelection(id), initial);
  await configure({ frontPid: 200, focused: 1, button: true, selection: '', advance: 500 });
  assert.equal(await controller.observeSelection(id), initial);
  assert.equal(selections.length, 1);
  assert.match(controller.state.selectionWarning, /does not expose/);
  await configure({ focused: 2, button: false, selection: 'new external text', advance: 500 });
  assert.deepEqual(selections.map(update => update.text), [initial, 'new external text']);
  await configure({ selection: '', advance: 500 });
  assert.equal(await controller.observeSelection(id), 'new external text');
  await configure({ selection: 'new external text', advance: 500 });
  state = await configure({ focused: 1, button: true, selection: '', advance: 500 });
  assert.equal(state.selectionReads, 6);
  assert.equal(await controller.observeSelection(id), 'new external text');
  await configure({ focused: 0, button: false, selection: 'text before protected field', advance: 500 });
  state = await configure({ protected: true, selection: 'secret', advance: 500 });
  assert.equal(state.selectionReads, 7);
  assert.deepEqual(selections.map(update => update.text), [initial, 'new external text', 'text before protected field']);
  state = await configure({ protected: false, secureInput: true, selection: 'private', advance: 500 });
  assert.equal(state.selectionReads, 7);
  await configure({ secureInput: false, axFailure: 'AXFocusedUIElement', advance: 500 });
  assert.equal(await controller.observeSelection(id), 'text before protected field');
  await configure({ axFailure: '', selection: 'recovered', advance: 1000 });
  assert.deepEqual(selections.map(update => update.text), [
    initial, 'new external text', 'text before protected field', 'recovered',
  ]);
  await controller.stop();
  controller.selection(id, 'late');
  state = await configure({ selection: 'after stop', advance: 500 });
  assert.equal(state.selectionReads, 8);
  assert.equal(state.keyDowns, 0);
  assert.deepEqual(state.clipboard, originalClipboard);
  assert.equal(selections.length, 4);

  await configure({ trusted: false });
  await controller.start(plan);
  await assert.rejects(controller.observeSelection(controller.current.id), /Accessibility/);
  assert.equal(controller.state.phase, 'running');
  await controller.cancel();
});

test('macOS Cancel ends active AX observation and lets a fresh session emit the same selection', async t => {
  const { configure, controller, selections } = dispatchFixture(t, await compileDispatchFixture(t));
  const plan = { selectedText: true, displays: [], graph: {} };
  const text = 'selected before Cancel';
  await configure({ selection: text });
  await controller.start(plan);
  const first = controller.current.id;
  assert.equal(await controller.observeSelection(first), text);
  assert.equal(selections.length, 1);

  const canceling = controller.cancel();
  controller.selection(first, 'late during Cancel');
  await canceling;
  assert.equal(controller.state.phase, 'idle');
  assert.equal((await configure({ advance: 500 })).selectionReads, 1);
  assert.equal(selections.length, 1);

  await controller.start(plan);
  const second = controller.current.id;
  assert.notEqual(second, first);
  assert.equal(await controller.observeSelection(second), text);
  controller.selection(first, 'late after restart');
  assert.deepEqual(selections.map(({ id, text }) => [id, text]), [[first, text], [second, text]]);
  await controller.stop();
});

test('macOS Selected Text retries Chrome activation and disables only successful requests', async t => {
  const { configure, controller, selections } = dispatchFixture(t, await compileDispatchFixture(t));
  const chrome = { bundle: 'com.google.Chrome', webParent: true, marker: 'opaque', text: 'page', activationDelay: 1.5 };
  await configure({ selection: 'previous' });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), 'previous');

  let state = await configure({ frontPid: 200, provider: chrome, advance: 500 });
  assert.equal(state.chromeEnables, 1);
  assert.match(controller.state.selectionWarning, /timed out/);
  assert.equal(await controller.observeSelection(id), 'previous');
  state = await configure({ advance: 400 });
  assert.equal(state.chromeEnables, 1);
  state = await configure({ advance: 400 });
  assert.equal(state.chromeEnables, 2);
  assert.equal(state.globalAXTimeout, 2);
  assert.equal(controller.state.selectionWarning, '');
  assert.equal(await controller.observeSelection(id), 'page');
  state = await configure({ advance: 1000 });
  assert.equal(state.chromeEnables, 2);

  const field = { bundle: chrome.bundle, activationUnsupported: true, direct: 'field' };
  await configure({ frontPid: 300, provider: field, advance: 500 });
  state = await configure({ advance: 500 });
  assert.equal(state.chromeEnables, 3);
  await configure({ frontPid: 400, provider: chrome, advance: 500 });
  await controller.stop();
  state = await configure();
  assert.equal(state.chromeEnables, 4);
  assert.equal(state.chromeDisables, 1);
  assert.deepEqual(selections.map(update => update.text), ['previous', 'page', 'field']);
});

test('macOS Selected Text reads Chrome fields while tree activation keeps timing out', async t => {
  const { configure, controller, selections } = dispatchFixture(t, await compileDispatchFixture(t));
  const direct = '  Chrome café\t東京🙂\n ';
  const field = { bundle: 'com.google.Chrome', direct, activationDelay: 2.5 };
  await configure({ fieldRole: 'AXTextField', provider: field });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  await controller.observeSelection(id);
  for (let i = 0; i < 3; i++) await configure({ advance: 1000 });
  const state = await configure();
  assert.ok(state.chromeEnables >= 2);
  assert.ok(state.selectionReads > 0);
  assert.equal(await controller.observeSelection(id), direct);
  assert.equal(controller.state.selectionWarning, '');
  await configure({ provider: { ...field, direct: '' }, advance: 1000 });
  assert.equal(await controller.observeSelection(id), direct);
  // Two consecutive two-second timeouts would exhaust the three-second poll.
  const page = { ...field, marker: 'opaque', text: 'page', direct: 'page', delay: 2.5 };
  await configure({ fieldRole: 'AXWebArea', provider: page, advance: 1000 });
  await configure({ advance: 1000 });
  assert.equal(await controller.observeSelection(id), page.direct);
  await configure({ provider: { ...page, activationDelay: 0, delay: 0, text: 'complete' }, advance: 1000 });
  assert.deepEqual(selections.map(update => update.text), [direct, 'page', 'complete']);
  await controller.stop();
  assert.equal((await configure()).chromeDisables, 1);
});

test('macOS Selected Text retries Chrome editable ranges when markers keep timing out', async t => {
  const tool = await compileDispatchFixture(t);
  for (const fieldRole of ['AXTextField', 'AXTextArea']) {
    await t.test(fieldRole, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      await configure({ fieldRole, selection: 'previous' });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const { id } = controller.current;
      assert.equal(await controller.observeSelection(id), 'previous');
      const range = '  か\u3099 café\t東京🙂\n ';
      const field = { bundle: 'com.google.Chrome', focusDelay: 0.5, marker: 'opaque', delay: 2.5, range };
      const poll = async (provider, count, options = {}) => {
        for (let i = 0; i < count; i++) {
          const state = await configure({ provider, advance: 1000, focused: 0, ...options });
          assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
        }
      };
      await poll(field, 1);
      assert.match(controller.state.selectionWarning, /timed out/);
      assert.equal(await controller.observeSelection(id), 'previous');
      await poll(field, 3);
      const recovered = await controller.observeSelection(id);
      await poll(field, 36);
      assert.equal(await controller.observeSelection(id), range);
      assert.equal(recovered, range);
      assert.equal(controller.state.selectionWarning, '');
      assert.equal(warnings.length, 1);

      await poll({ ...field, range: 'stale', moveOnRange: true }, 4);
      await poll({ ...field, range: 'protected' }, 4, { protectedContent: true });
      await poll({ ...field, range: 'next', delay: 0.1 }, 1, { protectedContent: false });
      assert.deepEqual(selections.map(update => update.text), ['previous', range, 'next']);
      await controller.stop();
    });
  }
});

test('macOS Selected Text reads Safari text and ranges when web markers keep timing out', async t => {
  const { configure, controller, selections, warnings } = dispatchFixture(t, await compileDispatchFixture(t));
  const text = '  Safari café\n\t東京🙂 ';
  const page = { bundle: 'com.apple.Safari', marker: 'opaque', text, direct: text, delay: 2.5 };
  await configure({ fieldRole: 'AXWebArea', provider: page });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  await controller.observeSelection(id);
  for (let i = 0; i < 3; i++) await configure({ advance: 1000 });
  const state = await configure();
  assert.ok(state.markerReads >= 2);
  assert.ok(state.selectionReads > 0);
  assert.equal(await controller.observeSelection(id), text);
  assert.equal(controller.state.selectionWarning, '');
  await configure({ provider: { ...page, direct: 'stale', moveFocus: true }, advance: 1000 });
  const protectedState = await configure({ protectedContent: true, provider: page, advance: 1000 });
  assert.equal(protectedState.selectionReads, state.selectionReads + 1);
  assert.equal(await controller.observeSelection(id), text);
  const range = '  range\n東京🙂 ';
  await configure({ protectedContent: false, provider: { ...page, direct: '', range }, advance: 1000 });
  await configure({ provider: { ...page, direct: '' }, advance: 1000 });
  assert.equal(await controller.observeSelection(id), range);
  assert.equal(warnings.length, 1);
  await configure({ provider: { ...page, delay: 0, text: 'complete', direct: 'partial' }, advance: 1000 });
  assert.deepEqual(selections.map(update => update.text), [text, range, 'complete']);
  await controller.stop();
});

test('macOS Selected Text reserves time for slow web selections after marker timeouts', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    for (const path of ['direct', 'range']) {
      await t.test(`${bundle} ${path}`, async t => {
        const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
        await configure({ fieldRole: 'AXWebArea', selection: 'previous' });
        await controller.start({ selectedText: true, displays: [], graph: {} });
        const { id } = controller.current;
        assert.equal(await controller.observeSelection(id), 'previous');
        const short = '  か\u3099 東京🙂\t\n';
        const page = { bundle, marker: 'opaque', text: 'complete', delay: 2.5,
          [path]: short, [path + 'Delay']: 1.5 };
        const poll = async provider => {
          const state = await configure({ provider, focused: 0, advance: 1000 });
          assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
        };
        await poll(page);
        assert.match(controller.state.selectionWarning, /timed out/);
        assert.equal(await controller.observeSelection(id), 'previous');
        await poll(page);
        await poll(page);
        assert.equal(await controller.observeSelection(id), short);
        assert.equal(controller.state.selectionWarning, '');

        // A second unresponsive representation must not starve the working
        // one. Discard its reply if focus changed during the marker probe.
        const long = short.repeat(1024);
        const other = path === 'direct' ? { range: 'late', rangeDelay: 2.5 } : { directDelay: 2.5 };
        const slow = { ...page, ...other, [path]: long, focusDelay: 0.2 };
        await poll(slow);
        if (path === 'range') await poll(slow);
        await poll({ ...slow, moveFocus: true });
        assert.equal(await controller.observeSelection(id), short);
        await poll(slow);
        assert.equal(await controller.observeSelection(id), long);
        assert.equal(controller.state.selectionWarning, '');

        // Restore the full marker budget after success, and prefer a fast
        // marker even during a retry reserved for conventional reads.
        await poll({ ...page, delay: 1.5 });
        await poll(page);
        await poll({ ...page, delay: 0.1, text: 'recovered' });
        assert.deepEqual(selections.map(update => update.text), ['previous', short, long, page.text, 'recovered']);
        assert.equal(warnings.length, 1);
        await controller.stop();
      });
    }
  }
});

test('macOS Selected Text budgets primary retries for a faster final focus check', async t => {
  const tool = await compileDispatchFixture(t);
  const text = 'first\nsecond';
  const page = { marker: 'opaque', delay: 1.5, text };
  for (const [bundle, fieldRole, read] of [
    ['com.google.Chrome', 'AXWebArea', page],
    ['com.apple.Safari', 'AXWebArea', page],
    ['com.google.Chrome', 'AXTextField', { direct: text, directDelay: 1.5 }],
    ['com.apple.Terminal', 'AXWindow', { terminal: true, range: text, rangeDelay: 1.5 }],
  ]) {
    await t.test(`${bundle} ${fieldRole}`, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      await configure({ fieldRole, selection: 'previous' });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const current = () => controller.observeSelection(controller.current.id);
      assert.equal(await current(), 'previous');
      const provider = { bundle, focusDelay: 0.8, recheckDelay: 0.1, ...read };
      const poll = async (overrides = {}) => {
        const state = await configure({ provider: { ...provider, ...overrides }, advance: 1000 });
        assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
      };
      await poll();
      assert.equal(await current(), 'previous');
      assert.match(controller.state.selectionWarning, /timed out/);
      await poll();
      assert.equal(await current(), text);
      assert.equal(controller.state.selectionWarning, '');
      for (let i = 2; i < 40; i++) await poll();
      // A previous fast check cannot authorize a result when this check
      // runs out of time or the selection read itself moves focus.
      if (read.marker) await poll({ text: 'stale', moveFocus: true });
      else if (read.range) await poll({ range: 'stale', moveOnRange: true });
      else await poll({ direct: 'unverified', recheckDelay: 0.9 });
      assert.equal(await current(), text);
      assert.equal(warnings.length, 1);
      assert.deepEqual(selections.map(update => update.text), ['previous', text]);
      await controller.stop();
    });
  }
});

test('macOS Selected Text bounds web retries and slow focus checks in the same poll', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    for (const path of ['direct', 'range']) {
      for (const [fieldRole, focusDelay] of [
        ['AXStaticText', 0], ['AXWebArea', 0.5], ['AXWebArea', 0.7], ['AXStaticText', 0.7],
      ]) {
        await t.test(`${bundle} ${fieldRole} ${path} focus=${focusDelay}`, async t => {
          const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
          await configure({ fieldRole, selection: 'previous' });
          await controller.start({ selectedText: true, displays: [], graph: {} });
          const { id } = controller.current;
          assert.equal(await controller.observeSelection(id), 'previous');
          const text = '  か\u3099 東京🙂\t\n';
          const provider = { bundle, marker: 'opaque', text: 'complete', delay: 2.5,
            [path]: text, [path + 'Delay']: 1.5, focusDelay };
          if (fieldRole === 'AXStaticText') {
            Object.assign(provider, { webParent: true, childDirect: '' });
            if (path === 'range') provider.childRangeDelay = 2.5;
          }
          const durations = [];
          for (let poll = 0; poll < 10; poll++) {
            const state = await configure({ provider, advance: 1000 });
            durations.push(state.pollMs);
            if (!poll) {
              assert.equal(await controller.observeSelection(id), 'previous');
              assert.match(controller.state.selectionWarning, /timed out/);
            }
          }
          assert.ok(Math.max(...durations) <= 3000, `polls in ms: ${durations}`);
          assert.deepEqual(selections.map(update => update.text), ['previous', text]);
          assert.equal(warnings.length, 1);
          await controller.stop();
        });
      }
    }
  }
});

test('macOS Selected Text keeps complete web ranges and verifies slow child fallbacks', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    const start = async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      await configure({ fieldRole: 'AXStaticText', selection: 'previous' });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const current = () => controller.observeSelection(controller.current.id);
      assert.equal(await current(), 'previous');
      const poll = async (provider, count) => {
        for (let i = 0; i < count; i++) {
          const state = await configure({ provider: { bundle, webParent: true, ...provider }, advance: 1000 });
          assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
        }
      };
      return { controller, current, selections, warnings, poll };
    };
    for (const delay of [0.5, 0.7]) {
      await t.test(`${bundle} retains the complete page with focus=${delay}`, async t => {
        const { controller, current, selections, warnings, poll } = await start(t);
        const page = { childDirect: 'first', marker: 'opaque', delay: 2.5,
          range: 'first\nsecond', rangeDelay: 1.5, focusDelay: delay };
        await poll(page, 4);
        assert.equal(await current(), page.range);
        await poll(page, 9);
        assert.deepEqual(selections.map(update => update.text), ['previous', 'first', page.range]);

        // A failed parent lookup must not forget which page supplied the text.
        await poll({ ...page, parentDelay: 2.5 }, 1);
        await poll(page, 4);
        assert.deepEqual(selections.map(update => update.text), ['previous', 'first', page.range]);
        await poll({ ...page, rangeDelay: 2.5, childDirect: 'changed' }, 4);
        assert.equal(await current(), 'changed');
        assert.equal(warnings.length, 1);
        await controller.stop();
      });

      await t.test(`${bundle} verifies the slow child with recheck=${delay}`, async t => {
        const { controller, current, selections, warnings, poll } = await start(t);
        const child = { childDirect: 'child', directDelay: 1.5, focusDelay: 0.1, recheckDelay: delay };
        await poll(child, 4);
        assert.equal(await current(), child.childDirect);
        await poll(child, 16);
        assert.deepEqual(selections.map(update => update.text), ['previous', child.childDirect]);
        assert.equal(warnings.length, 1);
        await controller.stop();
      });
    }
  }
});

test('macOS Selected Text keeps a complete page across slow, recovered and slow markers', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    for (const path of ['direct', 'range']) {
      for (const focusDelay of [0.5, 0.7]) {
        const label = `${bundle} ${path} focus=${focusDelay}`;
        const text = 'first\nsecond';
        const page = { bundle, webParent: true, childDirect: 'first', marker: 'opaque',
          text, [path]: text, [path + 'Delay']: 1.5, focusDelay, delay: 2.5 };
        // Let the child answer quickly while every page route times out.
        const unavailable = { bundle, webParent: true, childDirect: 'first', marker: 'opaque',
          delay: 2.5, range: 'late', rangeDelay: 2.5, focusDelay: 0.1 };
        const start = async (t, initial) => {
          const { configure, controller, selections } = dispatchFixture(t, tool);
          const poll = async (provider, count, options = {}) => {
            let state;
            for (let i = 0; i < count; i++) {
              state = await configure({ provider, advance: 1000, ...options });
              assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
            }
            return state;
          };
          const emitted = () => selections.map(update => update.text);
          await configure({ fieldRole: 'AXStaticText', provider: initial });
          await controller.start({ selectedText: true, displays: [], graph: {} });
          await controller.observeSelection(controller.current.id); // First slow poll.
          return { controller, emitted, poll };
        };

        await t.test(`${label} recovers before the first verified child`, async t => {
          const slow = { ...page, directDelay: 1.5 };
          const { controller, emitted, poll } = await start(t, slow);
          assert.deepEqual(emitted(), []);
          await poll({ ...slow, delay: 0.1 }, 1);
          assert.deepEqual(emitted(), [text]);
          await poll(slow, 8);
          assert.deepEqual(emitted(), [text]);
          await controller.stop();
        });

        for (const childDirect of ['two', 'first']) {
          await t.test(`${label} new page followed by child "${childDirect}"`, async t => {
            const { controller, emitted, poll } = await start(t, page);
            await poll(page, 3);
            assert.deepEqual(emitted(), ['first', text]);
            const next = { ...page, childDirect: 'two', text: 'two\nmore', [path]: 'two\nmore', delay: 0.1 };
            await poll(next, 3);
            assert.deepEqual(emitted(), ['first', text, next.text]);
            const fallback = { ...unavailable, childDirect };
            await poll(fallback, 4);
            const expected = ['first', text, next.text];
            if (childDirect !== next.childDirect) expected.push(childDirect);
            assert.deepEqual(emitted(), expected);
            await poll(fallback, 8);
            assert.deepEqual(emitted(), expected);
            await controller.stop();
          });
        }

        for (const [sample, initial, childDirect] of [
          ['empty', { childDirect: '' }, 'two'],
          ['timed-out', { directDelay: 1.5 }, 'more'],
        ]) {
          await t.test(`${label} retries the ${sample} child sample after marker recovery`, async t => {
            const { controller, emitted, poll } = await start(t, page);
            await poll(page, 3);
            assert.deepEqual(emitted(), ['first', text]);
            const recovered = { ...page, text: 'two\nmore', [path]: 'two\nmore', delay: 0.1,
              childDirect: 'two', directDelay: 0 };
            const first = await poll({ ...recovered, ...initial }, 1);
            const expected = ['first', text, recovered.text];
            assert.deepEqual(emitted(), expected);
            const steady = await poll(recovered, 6);
            assert.equal(steady.selectionReads, first.selectionReads + 1);
            assert.deepEqual(emitted(), expected);

            // Give both conventional page reads their turns before accepting a changed child.
            const fallback = { ...unavailable, childDirect };
            await poll(fallback, 2);
            assert.deepEqual(emitted(), expected);
            await poll(fallback, 2);
            if (childDirect !== recovered.childDirect) expected.push(childDirect);
            assert.deepEqual(emitted(), expected);
            await poll(fallback, 36);
            assert.deepEqual(emitted(), expected);
            await controller.stop();
          });
        }

        await t.test(`${label} delivers changes to another part of the same selection`, async t => {
          const { controller, emitted, poll } = await start(t, page);
          await poll(page, 3);
          await poll({ ...page, delay: 0.1 }, 3);
          await poll({ ...unavailable, childDirect: 'second' }, 4);
          assert.deepEqual(emitted(), ['first', text, 'second']);

          const next = { bundle, webParent: true, focusDelay, marker: 'opaque',
            childDirect: 'two', text: 'two\nmore', delay: 0 };
          await poll(next, 3);
          await poll({ ...unavailable, childDirect: 'more' }, 4);
          assert.deepEqual(emitted(), ['first', text, 'second', next.text, 'more']);
          await controller.stop();
        });

        await t.test(`${label} recovers after the page fallback`, async t => {
          const { controller, emitted, poll } = await start(t, page);
          await poll(page, 3);
          assert.deepEqual(emitted(), ['first', text]);
          await poll({ ...page, delay: 0.1 }, 1);
          await poll(page, 4);
          assert.deepEqual(emitted(), ['first', text]);

          await poll(unavailable, 8);
          assert.deepEqual(emitted(), ['first', text]);
          const changed = { ...unavailable, childDirect: 'changed' };
          await poll(changed, 4);
          assert.deepEqual(emitted(), ['first', text, 'changed']);

          // Another focus in the same web area can select the same fragment.
          const recovered = { ...changed, delay: 0.1, text: 'changed\nsecond' };
          await poll(recovered, 1);
          await poll(changed, 1, { focused: 1 });
          assert.deepEqual(emitted(), ['first', text, 'changed', recovered.text, 'changed']);
          await controller.stop();
        });
      }
    }
  }
});

test('macOS Selected Text verifies the child of a readable page before markers fail', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    for (const [path, previous, child, startWithoutMarkers, timing] of [
      ['inherited', 'more', { childDirect: 'two' }],
      ['slow direct without prior marker timeout', 'more', { childDirect: 'two', directDelay: 1.5 }, true],
      ['slow direct and focus without prior marker timeout', 'more',
        { childDirect: 'two', directDelay: 1.5 }, true, { focusDelay: 0.7 }],
      ['slow page and direct with fast focus', 'more', { childDirect: 'two', directDelay: 1.9 }, true, { delay: 0.8 }],
      ['slower initial focus than recheck', 'more', { childDirect: 'two', directDelay: 1.4 }, true,
        { focusDelay: 0.6, recheckDelay: 0.1, delay: 0.7 }],
      ['slow page and slower final focus after direct timeout', 'more',
        { directDelay: 2.5, recheckDelay: 0.2, range: 'two', childRangeDelay: 0.3 }, false, { delay: 0.8 }],
      ['slow direct', undefined, { childDirect: 'two', directDelay: 0.3 }],
      ['range only', undefined, { range: 'two', childRangeDelay: 0.3 }],
      ['attributed range after direct timeout', 'more',
        { directDelay: 2.5, focusDelay: 0.7, range: 'two', childRangeDelay: 0.3, styled: true }],
    ]) {
      const page = { bundle, webParent: true, marker: 'opaque', text: 'two\nmore', delay: 0.1, focusDelay: 0.1, ...timing };
      for (const [sample, initial] of [
        ['missing', {}], ['empty', { childDirect: '' }], ['timed out', { childDirect: 'two', directDelay: 2.5 }],
      ]) {
        for (const childDirect of ['two', 'more']) {
          await t.test(`${bundle} ${path}, initially ${sample}, fallback "${childDirect}"`, async t => {
            const { configure, controller, selections } = dispatchFixture(t, tool);
            const emitted = () => selections.map(update => update.text);
            const poll = async (provider, count) => {
              let state;
              for (let i = 0; i < count; i++) {
                state = await configure({ provider: { ...page, ...provider }, advance: 1000 });
                assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
              }
              return state;
            };
            // A fragment delivered before the page becomes readable may also occur in it.
            const start = startWithoutMarkers
              ? { bundle, webParent: true, focusDelay: page.focusDelay }
              : { ...page, delay: 2.5 };
            await configure({ fieldRole: 'AXStaticText', provider: { ...start, childDirect: previous } });
            await controller.start({ selectedText: true, displays: [], graph: {} });
            await controller.observeSelection(controller.current.id);
            const expected = previous ? [previous] : [];
            assert.deepEqual(emitted(), expected);
            const first = await poll(initial, 1);
            expected.push(page.text);
            assert.deepEqual(emitted(), expected);
            const sampled = await poll(child, 2);
            const steady = await poll(child, 4);
            assert.equal(steady.markerReads, first.markerReads + 6);
            assert.deepEqual(emitted(), expected);

            const fallback = { delay: 2.5, childDirect };
            await poll(fallback, 4);
            const afterRetries = emitted();
            await poll(fallback, 36);
            if (childDirect === 'more') expected.push(childDirect);
            assert.deepEqual(emitted(), expected);
            assert.deepEqual(afterRetries, expected);
            assert.ok(sampled.selectionReads > first.selectionReads);
            assert.equal(steady.selectionReads, sampled.selectionReads);
            await controller.stop();
          });
        }
      }
    }
    await t.test(`${bundle} reserves a known slower recheck while the child stays unavailable`, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      const provider = { bundle, webParent: true, marker: 'opaque', text: 'two\nmore',
        delay: 0.8, directDelay: 2.5, focusDelay: 0.1, recheckDelay: 0.2 };
      await configure({ fieldRole: 'AXStaticText', provider });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      assert.equal(await controller.observeSelection(controller.current.id), provider.text);
      for (let i = 0; i < 4; i++) {
        const state = await configure({ advance: 1000 });
        assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
      }
      assert.deepEqual(warnings, []);
      assert.deepEqual(selections.map(update => update.text), [provider.text]);
      await controller.stop();
    });
  }
});

test('macOS Selected Text keeps the complete page when a web marker cannot be resolved', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    const page = { bundle, webParent: true, marker: 'opaque', text: 'two\nmore', childDirect: 'two' };
    for (const childDirect of ['two', 'more']) {
      await t.test(`${bundle} unresolved marker with child "${childDirect}"`, async t => {
        const { configure, controller, selections } = dispatchFixture(t, tool);
        await configure({ fieldRole: 'AXStaticText', provider: page });
        await controller.start({ selectedText: true, displays: [], graph: {} });
        const { id } = controller.current;
        const snapshots = [await controller.observeSelection(id)];
        await configure({ provider: { ...page, unresolved: true, childDirect }, advance: 500 });
        snapshots.push(await controller.observeSelection(id));
        const recovered = await configure({ provider: page, advance: 500 });
        snapshots.push(await controller.observeSelection(id));

        const unchanged = childDirect === page.childDirect;
        assert.equal(recovered.markerReads, 3);
        assert.deepEqual(snapshots, [page.text, unchanged ? page.text : childDirect, page.text]);
        assert.deepEqual(selections.map(update => update.text),
          unchanged ? [page.text] : [page.text, childDirect, page.text]);
        await controller.stop();
      });
    }
  }
});

test('macOS Selected Text budgets activation, discovery and a slower final focus check', async t => {
  const { configure, controller, selections, warnings } = dispatchFixture(t, await compileDispatchFixture(t));
  await configure({ fieldRole: 'AXStaticText', selection: 'previous' });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), 'previous');
  const page = { bundle: 'com.google.Chrome', webParent: true, childDirect: '',
    marker: 'opaque', text: 'complete', direct: 'page', focusDelay: 0.1 };
  const poll = async provider => {
    const state = await configure({ provider: { ...page, ...provider }, advance: 1000 });
    assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
    return state;
  };
  const first = await poll({ activationDelay: 1.5 });
  const second = await poll({ activationDelay: 1.5, roleDelay: 0.7, parentDelay: 1.2 });
  assert.equal(second.chromeEnables, 2);
  assert.equal(second.selectionReads, first.selectionReads);
  assert.equal((await poll({ roleDelay: 0.9, parentDelay: 1.5 })).markerReads, 0);
  assert.match(controller.state.selectionWarning, /timed out/);
  assert.equal((await poll({ parentPID: 200 })).selectionReads, first.selectionReads);
  assert.match(controller.state.selectionWarning, /does not expose/);
  await poll({ delay: 1.5, recheckDelay: 2.5 });
  assert.equal(await controller.observeSelection(id), 'previous');
  assert.equal(warnings.length, 2);
  const slow = { delay: 2.5, directDelay: 1.5, recheckDelay: 0.9 };
  for (let i = 0; i < 5; i++) await poll(slow);
  assert.equal(await controller.observeSelection(id), 'page');
  await poll({ delay: 0.1 });
  assert.equal(controller.state.selectionWarning, '');
  assert.deepEqual(selections.map(update => update.text), ['previous', 'page', 'complete']);
  await controller.stop();
  assert.equal((await configure()).chromeDisables, 1);
});

test('macOS Selected Text restores system focus timeouts across Paste and selection polls', async t => {
  const { configure, target } = dispatchFixture(t, await compileDispatchFixture(t));
  const selections = [];
  target.onSelection = (id, text) => { if (text) selections.push(text); };
  await configure({ selection: 'previous', fieldRole: 'AXWebArea', noField: true, systemField: true });
  await target.request('authorize', 'A');
  await target.request('observe-selection', 'A');
  const page = { bundle: 'com.apple.Safari', focusDelay: 0.35, marker: 'opaque',
    delay: 2.5, text: 'complete', direct: 'page', directDelay: 1.5 };
  for (let poll = 0; poll < 3; poll++) {
    const state = await configure({ provider: page, advance: 1000 });
    assert.ok(state.pollMs <= 3000);
    assert.equal(state.globalAXTimeout, poll ? 2 : 1);
  }
  assert.deepEqual(selections, ['previous', 'page']);
  await target.request('insert', 'A', 'skip');
  const skipped = await configure();
  assert.equal(skipped.globalAXTimeout, 0.25);
  assert.equal(skipped.keyDowns, 0);
  assert.deepEqual(skipped.clipboard, originalClipboard);
  const recovered = await configure({ provider: { ...page, delay: 1.5 }, advance: 1000 });
  assert.equal(recovered.globalAXTimeout, 2);
  assert.deepEqual(selections, ['previous', 'page', 'complete']);
  await target.request('stop-selection', 'A');
  await target.request('release', 'A');
});

test('macOS Selected Text falls back across AX providers after optional query failures', async t => {
  const tool = await compileDispatchFixture(t);
  const text = '  café 東京🙂\n\tsecond line  \n';
  const chrome = 'com.google.Chrome';
  const terminal = 'com.apple.Terminal';
  const page = { webParent: true, marker: 'opaque', text };
  for (const [name, fieldRole, provider, axFailure] of [
    ['Chrome field', 'AXTextField', { bundle: chrome, range: text }, 'AXSelectedText'],
    ['Terminal area', 'AXTextArea', { bundle: terminal, range: text }, 'AXSelectedText'],
    ['Terminal window', 'AXWindow', { bundle: terminal, terminal: true, range: text, styled: true }, 'AXSelectedText'],
    ['Terminal attributed range', 'AXTextArea', { bundle: terminal, range: text }, 'AXStringForRange'],
    ['Chrome page', 'AXStaticText', { bundle: chrome, ...page }, 'AXSelectedTextRange'],
    ['Safari page', 'AXStaticText', { bundle: 'com.apple.Safari', ...page }, 'AXSelectedTextRange'],
    ['TextEdit', 'AXTextArea', { bundle: 'com.apple.TextEdit', range: text }, 'AXSelectedText'],
  ]) {
    await t.test(name, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      await configure({ selection: 'previous' });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const { id } = controller.current;
      assert.equal(await controller.observeSelection(id), 'previous');
      await configure({ fieldRole, provider, axFailure });
      let state;
      for (let poll = 0; poll < 4; poll++) state = await configure({ advance: 1000 });
      assert.equal(state.markerReads, provider.webParent ? 4 : 0);
      assert.equal(await controller.observeSelection(id), text);
      assert.deepEqual(selections.map(update => update.text), ['previous', text]);
      assert.deepEqual(warnings, []);
      await controller.stop();
    });
  }
});

test('macOS Selected Text keeps a readable descendant when the web area times out', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    await t.test(bundle, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      await configure({ selection: 'previous' });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const { id } = controller.current;
      assert.equal(await controller.observeSelection(id), 'previous');
      const childDirect = '  か\u3099 東京🙂\t\n';
      const page = { bundle, webParent: true, childDirect };
      await configure({ fieldRole: 'AXStaticText', provider: page, axFailure: 'AXSelectedTextRange' });
      for (let poll = 0; poll < 4; poll++) {
        await configure({ advance: 1000 });
        assert.equal(await controller.observeSelection(id), childDirect);
      }
      // A slow preferred representation still gets a longer attempt, even
      // when the initial timeout produced usable text and no warning.
      const text = childDirect + '  café\n🙂'.repeat(1024);
      const full = { ...page, marker: 'opaque', text, delay: 1.5 };
      await configure({ axFailure: '', provider: full, advance: 1000 });
      await configure({ advance: 1000 });
      assert.equal(await controller.observeSelection(id), text);

      const fallback = { ...full, childDirect: text + '\t', delay: 2.5, range: 'late', rangeDelay: 2.5 };
      await configure({ provider: { ...fallback, moveFocus: true }, advance: 1000 });
      assert.equal(await controller.observeSelection(id), text);
      const retry = await configure({ focused: 0, provider: fallback, advance: 1000 });
      assert.equal(retry.globalAXTimeout, 2);
      assert.ok(retry.pollMs <= 3000);
      assert.equal(await controller.observeSelection(id), fallback.childDirect);
      await configure({ provider: { ...full, text: '短🙂', delay: 0 }, advance: 1000 });
      assert.deepEqual(selections.map(update => update.text), ['previous', childDirect, text, fallback.childDirect, '短🙂']);
      assert.deepEqual(warnings, []);
      // Even the descendant may need a full retry after the web reads fail.
      const slowChild = { ...fallback, childDirect: '  slow\t東京🙂 ', directDelay: 1.5 };
      await configure({ provider: slowChild, advance: 1000 });
      assert.match(controller.state.selectionWarning, /timed out/);
      assert.equal(await controller.observeSelection(id), '短🙂');
      const recovered = await configure({ advance: 1000 });
      assert.ok(recovered.pollMs <= 3000);
      assert.equal(await controller.observeSelection(id), slowChild.childDirect);
      assert.equal(controller.state.selectionWarning, '');
      const slowPage = { ...page, direct: text, directDelay: 1.9 };
      await configure({ provider: slowPage, axFailure: 'AXSelectedTextRange', advance: 1000 });
      assert.equal(await controller.observeSelection(id), text);

      // A valid child is still only a fallback for a complete page range.
      const partial = { ...fallback, childDirect: 'first', range: 'first\nsecond', rangeDelay: 1.5 };
      await configure({ focused: 1, provider: partial, axFailure: '', advance: 1000 });
      assert.equal(await controller.observeSelection(id), partial.childDirect);
      await configure({ advance: 1000 });
      assert.equal(await controller.observeSelection(id), partial.range);
      const delivered = selections.length;
      for (let poll = 0; poll < 4; poll++) await configure({ advance: 1000 });
      assert.equal(selections.length, delivered);
      const childOnly = { ...partial, rangeDelay: 2.5, childDirect: 'child only' };
      for (let poll = 0; poll < 3; poll++) await configure({ provider: childOnly, advance: 1000 });
      assert.equal(await controller.observeSelection(id), childOnly.childDirect);
      await controller.stop();
    });
  }
});

test('macOS Selected Text budgets a range retry after a persistent direct timeout', async t => {
  const tool = await compileDispatchFixture(t);
  for (const [name, fieldRole, app] of [
    ['Chrome field', 'AXTextField', { bundle: 'com.google.Chrome' }],
    ['Terminal area', 'AXTextArea', { bundle: 'com.apple.Terminal' }],
    ['Terminal window', 'AXWindow', { bundle: 'com.apple.Terminal', terminal: true, styled: true }],
    ['TextEdit', 'AXTextArea', { bundle: 'com.apple.TextEdit' }],
  ]) {
    await t.test(name, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      await configure({ selection: 'previous' });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const { id } = controller.current;
      assert.equal(await controller.observeSelection(id), 'previous');
      const range = '  café 東京🙂\n\tか\u3099  ';
      const provider = { ...app, directDelay: 2.5, rangeDelay: 1.5, range };
      await configure({ fieldRole, provider, advance: 1000 });
      assert.match(controller.state.selectionWarning, /timed out/);
      assert.equal(await controller.observeSelection(id), 'previous');
      for (let poll = 1; poll < 4; poll++) {
        const state = await configure({ advance: 1000 });
        assert.ok(state.pollMs <= 3000, `poll took ${state.pollMs} ms`);
        assert.equal(await controller.observeSelection(id), range);
        assert.equal(controller.state.selectionWarning, '');
      }
      const long = { ...provider, range: range.repeat(1024), focusDelay: 0.2 };
      await configure({ provider: { ...long, moveOnRange: true }, advance: 1000 });
      assert.equal(await controller.observeSelection(id), range);
      const state = await configure({ focused: 0, provider: long, advance: 1000 });
      assert.ok(state.pollMs <= 3000);
      assert.equal(await controller.observeSelection(id), long.range);
      await configure({ provider: { ...app, direct: 'recovered', directDelay: 1.5 }, advance: 1000 });
      await configure({ provider: { ...app, direct: '' }, advance: 1000 });
      assert.equal(await controller.observeSelection(id), 'recovered');
      assert.deepEqual(selections.map(update => update.text), ['previous', range, long.range, 'recovered']);
      const slowDirect = { ...provider, direct: '  direct 東京🙂 ', directDelay: 1.5, rangeDelay: 2.5 };
      await configure({ provider: slowDirect, advance: 1000 });
      await configure({ advance: 1000 });
      assert.equal(await controller.observeSelection(id), slowDirect.direct);
      assert.equal(controller.state.selectionWarning, '');
      assert.equal(warnings.length, 1);
      await controller.stop();
    });
  }
});

test('macOS Selected Text reserves a complete retry when Chrome activation also times out', async t => {
  const { configure, controller, selections, warnings } = dispatchFixture(t, await compileDispatchFixture(t));
  const chrome = { bundle: 'com.google.Chrome', activationDelay: 2.5 };
  const field = { ...chrome, directDelay: 2.5, rangeDelay: 1.5, range: '  field\t東京🙂 ' };
  await configure({ fieldRole: 'AXTextField', provider: field });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  await controller.observeSelection(id);
  for (let poll = 0; poll < 3; poll++) await configure({ advance: 1000 });
  assert.equal(await controller.observeSelection(id), field.range);

  const page = { ...chrome, webParent: true, marker: 'opaque', delay: 1.5, text: 'first\nsecond' };
  await configure({ fieldRole: 'AXStaticText', provider: { ...page, childRangeDelay: 2.5 }, advance: 1000 });
  await configure({ advance: 1000 });
  assert.equal(await controller.observeSelection(id), page.text);
  for (let poll = 0; poll < 4; poll++) {
    await configure({ provider: { ...page, childDirect: 'first' }, advance: 1000 });
  }
  assert.deepEqual(selections.map(update => update.text), [field.range, page.text]);
  assert.equal(warnings.length, 1);
  await controller.stop();
});

test('macOS Selected Text preserves web selections across slow and unsupported AX reads', async t => {
  const tool = await compileDispatchFixture(t);
  for (const bundle of ['com.google.Chrome', 'com.apple.Safari']) {
    const page = { bundle, webParent: true };
    await t.test(`${bundle} retries slow markers despite a persistent child range timeout`, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      await configure({ selection: 'previous' });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const { id } = controller.current;
      assert.equal(await controller.observeSelection(id), 'previous');

      const provider = { ...page, childRangeDelay: 2.5, marker: 'opaque', delay: 1.5, text: '  page\n東京🙂 ' };
      const first = await configure({ fieldRole: 'AXStaticText', provider, advance: 500 });
      assert.equal(first.markerReads, 1);
      assert.match(controller.state.selectionWarning, /timed out/);
      assert.equal(await controller.observeSelection(id), 'previous');
      const retry = await configure({ advance: 1000 });
      assert.equal(retry.markerReads, 2);
      assert.equal(await controller.observeSelection(id), provider.text);
      assert.equal(controller.state.selectionWarning, '');
      await configure({ provider: { ...provider, text: 'stale', moveFocus: true }, advance: 1000 });
      assert.deepEqual(selections.map(update => update.text), ['previous', provider.text]);
      assert.equal(warnings.length, 1);
      await controller.stop();
    });

    await t.test(`${bundle} keeps a child clear when the web area has no selection API`, async t => {
      const { configure, controller, selections, warnings } = dispatchFixture(t, tool);
      const provider = { ...page, childDirect: 'selected' };
      await configure({ fieldRole: 'AXStaticText', provider });
      await controller.start({ selectedText: true, displays: [], graph: {} });
      const { id } = controller.current;
      assert.equal(await controller.observeSelection(id), provider.childDirect);
      await configure({ provider: { ...provider, childDirect: '' }, advance: 500 });
      assert.equal(await controller.observeSelection(id), provider.childDirect);
      assert.deepEqual(warnings, []);
      await configure({ provider, advance: 500 });
      assert.deepEqual(selections.map(update => update.text), [provider.childDirect]);
      await configure({ fieldRole: 'AXButton', provider: { bundle }, advance: 500 });
      await configure({ advance: 500 });
      assert.match(controller.state.selectionWarning, /does not expose/);
      assert.equal(warnings.length, 1);
      await controller.stop();
    });
  }
});

test('macOS Selected Text validates focus and field boundaries after a descendant timeout', async t => {
  const { configure, controller, selections, warnings } = dispatchFixture(t, await compileDispatchFixture(t));
  await configure({ selection: 'previous' });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  await controller.observeSelection(id);
  const page = { webParent: true, marker: 'opaque', text: 'page' };
  const stale = await configure({ axFailure: 'AXSelectedTextRange', provider: { ...page, moveFocus: true }, advance: 500 });
  assert.equal(stale.markerReads, 1);
  assert.deepEqual(warnings, []);
  await configure({ focused: 0, provider: page, protectedContent: true, advance: 1000 });
  await configure({ protectedContent: false, protected: true, advance: 1000 });
  await configure({ protected: false, fieldRole: 'AXTextField', advance: 1000 });
  assert.match(controller.state.selectionWarning, /timed out/);
  await configure({ fieldRole: 'AXTextArea', advance: 1000 });
  await configure({ fieldRole: 'AXGroup', provider: { ...page, editable: true }, advance: 1000 });
  await configure({ provider: page, axFailure: 'AXEditable', advance: 1000 });
  const blocked = await configure({ axFailure: 'AXProtectedContent', advance: 1000 });
  assert.equal(blocked.markerReads, 1);
  assert.equal(warnings.length, 1);
  assert.equal(await controller.observeSelection(id), 'previous');
  await configure({ axFailure: 'AXSelectedTextRange', advance: 1000 });
  assert.equal(controller.state.selectionWarning, '');
  assert.deepEqual(selections.map(update => update.text), ['previous', page.text]);
  await controller.stop();
});

test('macOS Selected Text treats AX no value as a clear and reserves unsupported warnings for each observer', async t => {
  const { configure, controller, selections, warnings, target } = dispatchFixture(t, await compileDispatchFixture(t));
  const editor = { bundle: 'com.apple.TextEdit', direct: 'previous' };
  await configure({ fieldRole: 'AXTextArea', provider: editor });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), editor.direct);
  await configure({ provider: { ...editor, noValue: true }, advance: 500 });
  assert.equal(await controller.observeSelection(id), editor.direct);
  assert.deepEqual(warnings, []);
  await configure({ provider: { direct: 'recovered' }, advance: 500 });
  await configure({ fieldRole: 'AXButton', provider: {}, advance: 500 });
  await configure({ advance: 500 });
  assert.match(controller.state.selectionWarning, /does not expose/);
  assert.equal(warnings.length, 1);
  const peerWarnings = [];
  const onSelection = target.onSelection;
  target.onSelection = (owner, text, error, warning) => {
    if (owner === 'peer') peerWarnings.push(warning);
    else onSelection(owner, text, error, warning);
  };
  await target.request('observe-selection', 'peer');
  await configure({ advance: 500 });
  assert.deepEqual(peerWarnings, [controller.state.selectionWarning]);
  assert.equal(warnings.length, 2);
  await target.request('stop-selection', 'peer');
  await configure({ fieldRole: 'AXTextArea', provider: { noValue: true }, advance: 500 });
  assert.equal(controller.state.selectionWarning, '');
  assert.equal(await controller.observeSelection(id), 'recovered');
  assert.deepEqual(selections.map(update => update.text), ['previous', 'recovered']);
  await controller.stop();
});

test('macOS Selected Text checks conventional selections for empty web markers and retains the last text', async t => {
  const { configure, controller, selections } = dispatchFixture(t, await compileDispatchFixture(t));
  const empty = { marker: 'opaque', text: '' };
  const direct = '  direct 東京🙂\n';
  const range = '  range café\n';
  const styled = '  styled café\n';
  await configure({ fieldRole: 'AXWebArea', provider: empty });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), undefined);
  await configure({ provider: { ...empty, direct, range }, advance: 500 });
  await configure({ provider: { ...empty, direct: '', range }, advance: 500 });
  await configure({ provider: { ...empty, direct: '', range: '' }, advance: 500 });
  assert.equal(await controller.observeSelection(id), range);
  await configure({ provider: { ...empty, range: styled, styled: true }, advance: 500 });
  await configure({ provider: empty, axFailure: 'AXSelectedTextRange', advance: 500 });
  assert.match(controller.state.selectionWarning, /timed out/);
  await configure({ axFailure: '', advance: 1000 });
  assert.equal(controller.state.selectionWarning, '');
  assert.equal(await controller.observeSelection(id), styled);
  assert.deepEqual(selections.map(update => update.text), [direct, range, styled]);
  await controller.stop();
});

test('macOS Selected Text prefers complete web markers over partial descendants but keeps field selections', async t => {
  const { configure, controller, selections } = dispatchFixture(t, await compileDispatchFixture(t));
  const page = { bundle: 'com.google.Chrome', webParent: true, marker: 'opaque',
    childDirect: 'first line', text: 'first line\n  second line 東京🙂 ' };
  await configure({ provider: page });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  assert.equal(await controller.observeSelection(controller.current.id), page.text);
  await configure({ provider: { ...page, text: '' }, advance: 500 });
  const field = '  café 東京🙂\t ';
  const multiline = '  first café\n\t東京🙂 second  \n';
  await configure({ fieldRole: 'AXTextField', provider: { ...page, childDirect: field }, advance: 500 });
  await configure({ provider: { ...page, noValue: true }, advance: 500 });
  assert.equal(await controller.observeSelection(controller.current.id), field);
  await configure({ focused: 1, fieldRole: 'AXTextArea', provider: { ...page, childDirect: '' }, advance: 500 });
  assert.equal(await controller.observeSelection(controller.current.id), field);
  await configure({ provider: { ...page, noValue: true, range: multiline }, advance: 500 });
  await configure({ frontPid: 200, provider: { direct: '' }, advance: 500 });
  assert.equal(await controller.observeSelection(controller.current.id), multiline);
  await configure({ frontPid: 100, provider: { ...page, childDirect: multiline }, advance: 500 });
  await configure({ fieldRole: 'AXGroup', provider: { ...page, editable: true, childDirect: 'editor' }, advance: 500 });
  const state = await configure({ provider: { ...page, editable: true, noValue: true }, advance: 500 });
  assert.equal(await controller.observeSelection(controller.current.id), 'editor');
  assert.equal(state.markerReads, 2);
  assert.deepEqual(selections.map(update => update.text), [page.text, page.childDirect, field, multiline, 'editor']);
  await controller.stop();
});

test('macOS Selected Text discards stale reads without consuming the unsupported provider warning', async t => {
  const { configure, controller, selections, warnings } = dispatchFixture(t, await compileDispatchFixture(t));
  await configure({ selection: 'previous' });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), 'previous');
  const page = { webParent: true, marker: 'opaque', text: 'stale', moveFocus: true };
  await configure({ provider: page, advance: 500 });
  assert.deepEqual(warnings, []);
  assert.equal(await controller.observeSelection(id), 'previous');
  await configure({ provider: { direct: 'current' }, advance: 500 });
  await configure({ provider: {}, advance: 500 });
  await configure({ advance: 500 });
  assert.deepEqual(selections.map(update => update.text), ['previous', 'current']);
  assert.match(controller.state.selectionWarning, /does not expose/);
  assert.equal(warnings.length, 1);
  await controller.stop();
});

test('macOS Selected Text discards a stale range timeout without consuming the first real timeout warning', async t => {
  const { configure, controller, selections, warnings } = dispatchFixture(t, await compileDispatchFixture(t));
  await configure({ fieldRole: 'AXWebArea', provider: { direct: 'previous' } });
  await controller.start({ selectedText: true, displays: [], graph: {} });
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), 'previous');

  const empty = { marker: 'opaque', text: '' };
  const state = await configure({ provider: { ...empty, moveFocus: true }, axFailure: 'AXSelectedTextRange', advance: 500 });
  assert.equal(state.markerReads, 1);
  assert.deepEqual(warnings, []);
  assert.equal(await controller.observeSelection(id), 'previous');
  await configure({ provider: { direct: 'current' }, axFailure: '', advance: 500 });
  assert.equal(await controller.observeSelection(id), 'current');
  await configure({ provider: empty, axFailure: 'AXSelectedTextRange', advance: 500 });
  await configure({ advance: 1000 });
  assert.equal(warnings.length, 1);
  assert.match(controller.state.selectionWarning, /timed out/);
  assert.equal(await controller.observeSelection(id), 'current');
  await configure({ provider: { direct: 'recovered' }, axFailure: '', advance: 1000 });
  assert.equal(controller.state.selectionWarning, '');
  assert.deepEqual(selections.map(update => update.text), ['previous', 'current', 'recovered']);
  await controller.stop();
});

test('macOS Selected Text resolves web markers and retries slow AX providers without clearing', async t => {
  const { configure, controller, selections, warnings } = dispatchFixture(t, await compileDispatchFixture(t));
  const plan = { selectedText: true, displays: [], graph: {} };
  const text = '  English café 東京🙂\n next line  ';
  const chrome = { bundle: 'com.google.Chrome', webParent: true, direct: '', marker: 'opaque', text };
  await configure({ provider: chrome });
  await controller.start(plan);
  const { id } = controller.current;
  assert.equal(await controller.observeSelection(id), text);
  let state = await configure({ advance: 500 });
  assert.equal(state.markerReads, 2);
  assert.equal(state.chromeEnables, 1);
  assert.deepEqual(selections.map(update => update.text), [text]);

  const slow = { ...chrome, delay: 1.5, text: 'after timeout' };
  state = await configure({ provider: slow, advance: 500 });
  assert.equal(state.globalAXTimeout, 1);
  assert.match(controller.state.selectionWarning, /timed out/);
  assert.equal(await controller.observeSelection(id), text);
  state = await configure({ advance: 400 });
  assert.equal(state.markerReads, 3);
  state = await configure({ advance: 400 });
  assert.equal(state.globalAXTimeout, 2);
  assert.equal(controller.state.selectionWarning, '');
  assert.equal(await controller.observeSelection(id), slow.text);

  await configure({ frontPid: 200, axFailure: 'AXFocusedUIElement', advance: 500 });
  await configure({ advance: 1000 });
  assert.equal(warnings.length, 1);
  await configure({ axFailure: '', provider: { ...chrome, unresolved: true }, advance: 1000 });
  await configure({ advance: 500 });
  assert.match(controller.state.selectionWarning, /does not expose/);
  assert.equal(warnings.length, 2);
  assert.deepEqual(selections.map(update => update.text), [text, slow.text]);
  assert.equal(controller.state.phase, 'running');
  await configure({ provider: { ...chrome, moveFocus: true, text: 'stale' }, advance: 500 });
  await configure({ focused: 0, fieldRole: 'AXTextField', provider: { bundle: chrome.bundle, direct: slow.text }, advance: 500 });
  assert.equal(controller.state.selectionWarning, '');
  assert.equal(selections.length, 2);
  await configure({ provider: { bundle: chrome.bundle, direct: 'field' }, advance: 500 });
  await configure({ fieldRole: 'AXWebArea', provider: { bundle: 'com.apple.Safari', noValue: true,
    marker: 'webkit', text: 'Safari\n' + text }, advance: 500 });
  const terminal = { bundle: 'com.apple.Terminal', terminal: true, noValue: true, range: 'Terminal\n' + text };
  await configure({ provider: { ...terminal, inactive: true, range: 'background' }, advance: 500 });
  await configure({ provider: terminal, advance: 500 });
  await configure({ missingField: true, provider: { ...terminal, styled: true, range: text }, advance: 500 });
  await configure({ missingField: false, provider: { ...terminal, range: '' }, advance: 500 });
  const before = await configure();
  state = await configure({ protectedContent: true, provider: chrome, advance: 500 });
  assert.equal(state.markerReads, before.markerReads);
  assert.equal(await controller.observeSelection(id), text);
  assert.deepEqual(selections.map(update => update.text), [text, slow.text, 'field', 'Safari\n' + text, terminal.range, text]);
  await controller.stop();
  state = await configure();
  assert.equal(state.chromeEnables, state.chromeDisables);
  assert.equal(state.keyDowns, 0);
  assert.deepEqual(state.clipboard, originalClipboard);

  await configure({ protectedContent: false, axFailure: 'AXFocusedUIElement' });
  await controller.start(plan);
  assert.equal(await controller.observeSelection(controller.current.id), undefined);
  assert.match(controller.state.selectionWarning, /timed out/);
  assert.equal(warnings.length, 3);
  await controller.cancel();
  assert.equal(controller.state.selectionWarning, '');
});

test('macOS clipboard paste', async t => {
  const tool = await compileDispatchFixture(t);

  await t.test('drains successive TEXT despite Command flags left by synthetic Paste', async t => {
    const { target, controller, configure, dispatched, start, waiting } = dispatchFixture(t, tool);
    await configure({ frontPid: 200, noRole: true, appFieldNoValue: true });
    const id = await start();
    assert.ok(id);
    let source;
    const pipeline = new Pipeline({
      nodes: {
        source: { outputs: { text: TEXT }, start(context) { source = context; } },
        target: new FocusedApplicationTextOutputNode(text => controller.insert(id, text)),
      },
      connections: [edge('source', 'text', 'target', 'text')],
    });
    await pipeline.start();
    t.after(() => pipeline.dispose());
    const chunks = [' 東京🙂\n\t', ' 東京🙂\n\t', ' か\u3099 '];
    source.emitOutputs({ text: chunks[0] }, { provisional: true });
    source.emit('text', '');

    let prefix = 'left';
    for (const [index, chunk] of chunks.entries()) {
      if (index === 1) {
        source.emit('text', chunks[1]);
        source.emitOutputs({ text: chunks[2] }, { provisional: true });
      }
      const staged = await dispatched(index + 1);
      assert.equal(controller.state.phase, 'running');
      assert.equal(staged.keyUps, index + 1);
      assert.deepEqual(staged.keyCodes.slice(-2), [47, 47]); // Command+V in Dvorak.
      assert.equal(staged.clipboard[0][plainText], chunk);
      assert.equal(staged.currentHostOnly, true);
      assert.deepEqual(staged.reads, chunks.slice(0, index));
      assert.deepEqual((await configure({ advance: 149 })).reads, chunks.slice(0, index));

      prefix += chunk;
      const consumed = await configure({ advance: 1 });
      assert.deepEqual(consumed.reads, chunks.slice(0, index + 1));
      assert.equal(consumed.text, prefix + 'right');
      assert.equal(consumed.clipboard[0][plainText], chunk);
      const settled = await configure({ advance: 100 });
      assert.deepEqual(settled.clipboard, originalClipboard);
      assert.equal(settled.currentHostOnly, true);
    }
    await pipeline.stop();
    assert.equal(target.pending.size, 0);
    assert.equal(waiting(), undefined);
    assert.equal(controller.state.phase, 'running');
    await controller.stop();
    assert.equal(controller.state.error, '');
    assert.equal((await configure()).keyDowns, chunks.length);
  });

  await t.test('uses the keyboard layout selected during clipboard staging', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    await configure({ switchLayoutAfterStage: true });
    const id = await start();
    assert.ok(id);
    const pending = controller.insert(id, 'new layout');
    await dispatched(1);
    const settled = await configure({ advance: 250 });
    await pending;
    await controller.stop();
    assert.deepEqual(settled.keyCodes, [9, 9]); // Command+V in US.
    assert.deepEqual(settled.clipboard, originalClipboard);
  });

  await t.test('waits for modifiers and drains accepted chunks on Stop', async t => {
    const { controller, configure, dispatched, start, waiting } = dispatchFixture(t, tool);
    await configure({ clear: true });
    const id = await start();
    assert.ok(id);
    await configure({ modifiers: true });
    const first = controller.insert(id, 'one');
    const second = controller.insert(id, 'two');
    const stopped = controller.stop();
    await eventually(waiting, 'The helper did not wait for modifier release');
    const held = await configure({ advance: 1000 });
    assert.deepEqual(held.clipboard, []);
    assert.equal(held.keyDowns, 0);
    assert.equal(controller.state.phase, 'stopping');
    const released = await configure({ modifiers: false, advance: 100 });
    assert.equal(released.keyDowns, 1);
    await configure({ advance: 250 });
    await first;
    await dispatched(2);
    await configure({ advance: 250 });
    await second;
    await stopped;
    const state = await configure();
    assert.deepEqual(state.reads, ['one', 'two']);
    assert.deepEqual(state.clipboard, []);
    assert.equal(controller.state.error, '');
  });

  await t.test('preserves a newer copy before dispatch and after dispatch', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    const id = await start();
    const first = controller.insert(id, 'same text');
    await dispatched(1);
    await configure({ advance: 150 });
    // Same text still creates a new generation with its own ownership.
    await configure({ copy: 'same text', advance: 100 });
    await first;
    assert.deepEqual((await configure()).clipboard, [{ [plainText]: 'same text' }]);

    await configure({ copyAfterStage: true });
    await assert.rejects(controller.insert(id, 'discarded'), /clipboard changed before Paste/);
    await controller.current?.canceling;
    const state = await configure();
    assert.deepEqual(state.clipboard, [{ [plainText]: 'copied before dispatch' }]);
    assert.deepEqual(state.reads, ['same text']);
    assert.equal(state.keyDowns, 1);
  });

  await t.test('protects the clipboard on read or stage failure and never retries an ambiguous paste', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    let id = await start();
    await configure({ failSnapshot: true });
    await assert.rejects(controller.insert(id, 'never staged'), /read the existing clipboard/);
    await controller.current?.canceling;
    assert.deepEqual((await configure()).clipboard, originalClipboard);

    id = await start();
    await configure({ failSnapshot: false, failStage: true });
    await assert.rejects(controller.insert(id, 'never posted'), /stage text/);
    await controller.current?.canceling;
    const afterFailure = await configure({ failStage: false, failRestore: true });
    assert.equal(afterFailure.keyDowns, 0);
    assert.deepEqual(afterFailure.clipboard, originalClipboard);

    id = await start();
    const first = assert.rejects(controller.insert(id, 'already posted'), /restore the clipboard/);
    const second = assert.rejects(controller.insert(id, 'queued'), /no longer authorized/);
    await dispatched(1);
    await configure({ advance: 250 });
    await Promise.all([first, second]);
    await controller.current?.canceling;
    const state = await configure({ advance: 1000 });
    assert.equal(state.keyDowns, 1);
    assert.deepEqual(state.reads, ['already posted']);
  });

  await t.test('Cancel before dispatch restores staged data and drops pending text', async t => {
    const { controller, configure, start, focusReadPaused, resumeFocus } = dispatchFixture(t, tool);
    const id = await start();
    await configure({ pauseAfterStage: true });
    const first = assert.rejects(controller.insert(id, 'staged'), /no longer authorized/);
    const second = assert.rejects(controller.insert(id, 'queued'), /no longer authorized/);
    await eventually(focusReadPaused, 'The helper did not reach its dispatch focus check');
    const canceled = controller.cancel();
    resumeFocus();
    await Promise.all([first, second, canceled]);
    const state = await configure({ advance: 1000 });
    assert.equal(state.keyDowns, 0);
    assert.deepEqual(state.clipboard, originalClipboard);
  });

  await t.test('Cancel restores staged data without pasting when focus outlasts the request timeout', {
    timeout: 15000,
  }, async t => {
    const { target, controller, configure, start, focusReadPaused } = dispatchFixture(t, tool);
    const child = target.connect().process;
    const closed = once(child, 'close');
    t.after(() => { child.kill(); });
    const quitReport = join(await temp(t, 'desktop-macos-cancel-'), 'result.json');
    await configure({ pauseAfterStage: true, focusStallMs: 8000, quitReport });
    const id = await start();
    assert.ok(id);
    const first = assert.rejects(controller.insert(id, 'staged during Cancel'), /did not respond/);
    const second = assert.rejects(controller.insert(id, 'queued during Cancel'), /no longer authorized/);
    await eventually(focusReadPaused, 'The helper did not stall after staging');
    await Promise.all([first, second, controller.cancel()]);

    assert.match(controller.state.error, /did not respond/);
    assert.deepEqual(await closed, [0, null], 'The helper must be allowed to finish clipboard cleanup');
    const state = JSON.parse(await readFile(quitReport, 'utf8'));
    assert.deepEqual(state.clipboard, originalClipboard);
    assert.deepEqual(state.reads, []);
    assert.equal(state.keyDowns, 0);
    assert.equal(state.keyUps, 0);
  });

  await t.test('Cancel after dispatch lets the editor read before restoring and drops queued text', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    const id = await start();
    const first = controller.insert(id, 'already posted');
    const second = assert.rejects(controller.insert(id, 'queued'), /no longer authorized/);
    await dispatched(1);
    const canceled = controller.cancel();
    const beforeRead = await configure();
    assert.equal(controller.state.phase, 'canceling');
    assert.equal(beforeRead.clipboard[0][plainText], 'already posted');
    await configure({ advance: 250 });
    await Promise.all([first, second, canceled]);
    const state = await configure();
    assert.deepEqual(state.reads, ['already posted']);
    assert.equal(state.keyDowns, 1);
    assert.deepEqual(state.clipboard, originalClipboard);
    assert.equal(controller.state.phase, 'idle');
  });

  await t.test('pastes with incomplete AX metadata and leaves editability to the foreground app', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    const id = await start();
    const metadata = [
      { noRole: true, valueNotSettable: true },
      { noRole: false, fieldRole: 'AXStaticText' },
      { fieldRole: 'AXGroup', protectedContent: true },
      { missingField: true },
    ];
    const chunks = [];
    for (const [index, options] of metadata.entries()) {
      await configure(options);
      const text = ` chunk ${index + 1}`;
      chunks.push(text);
      const pending = controller.insert(id, text);
      await dispatched(index + 1);
      const settled = await configure({ advance: 250 });
      await pending;
      assert.deepEqual(settled.reads, chunks);
      assert.equal(settled.text, `left${chunks.join('')}right`);
      assert.equal(settled.keyUps, index + 1);
      assert.deepEqual(settled.clipboard, originalClipboard);
    }
    await controller.stop();
    assert.equal((await configure()).keyDowns, metadata.length);
    assert.equal(controller.state.retainedText, '');
  });

  await t.test('consumes a posted Paste even when the native editor ignores it', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    await configure({ noRole: true, editorEditable: false, valueNotSettable: true });
    const id = await start();
    assert.ok(id);
    const pending = controller.insert(id, 'native constraint');
    await dispatched(1);
    const settled = await configure({ advance: 250 });
    await pending;
    await controller.stop();
    assert.equal(settled.text, 'left|right');
    assert.deepEqual(settled.reads, ['native constraint']);
    assert.deepEqual(settled.clipboard, originalClipboard);
    assert.equal((await configure()).keyDowns, 1);
    assert.equal(controller.state.retainedText, '');
    assert.equal(controller.state.error, '');
  });

  await t.test('skips unavailable and protected targets without interrupting recording', async t => {
    const { controller, configure, start } = dispatchFixture(t, tool);
    await configure({ frontPid: 0 });
    const id = await start();
    assert.ok(id);
    await controller.insert(id, 'no foreground');
    await configure({ frontPid: 100 });
    for (const option of ['protected', 'secureInput', 'disabled', 'readOnly', 'notEditable', 'menu']) {
      await configure({ [option]: true });
      await controller.insert(id, option);
      assert.equal(controller.current.id, id);
      assert.equal(controller.state.phase, 'running');
      assert.equal(controller.state.error, '');
      assert.equal(controller.state.waitingForInput, false);
      const skipped = await configure({ [option]: false });
      assert.equal(skipped.keyDowns, 0);
      assert.deepEqual(skipped.clipboard, originalClipboard);
    }

    await controller.stop();
    const state = await configure();
    assert.equal(state.keyDowns, 0);
    assert.equal(state.text, 'left|right');
    assert.equal(controller.state.phase, 'idle');
    assert.equal(controller.state.retainedText, '');
  });

  await t.test('skips Paste when Accessibility focus or protection queries time out', async t => {
    const { controller, configure, start } = dispatchFixture(t, tool);
    const id = await start();
    for (const axFailure of ['AXSubrole', 'AXFocusedUIElement', 'system focus']) {
      await configure({ axFailure, noField: axFailure === 'system focus' });
      await controller.insert(id, 'skip');
      const state = await configure();
      assert.equal(state.keyDowns, 0);
      assert.equal(state.globalAXTimeout, 0.25);
      assert.deepEqual(state.clipboard, originalClipboard);
      assert.equal(controller.current.id, id);
      assert.equal(controller.state.phase, 'running');
    }

    await controller.stop();
  });

  await t.test('permission failures still prevent Start or stop delivery', async t => {
    for (const [option, error] of [['canPost', /post keyboard events/], ['trusted', /Accessibility/]]) {
      const { controller, configure, start } = dispatchFixture(t, tool);
      await configure({ [option]: false });
      assert.equal(await start(), undefined);
      assert.match(controller.state.error, error);

      await configure({ [option]: true });
      const id = await start();
      assert.ok(id);
      await configure({ [option]: false });
      await assert.rejects(controller.insert(id, 'must not dispatch'), error);
      await controller.current?.canceling;
      const state = await configure();
      assert.equal(state.keyDowns, 0);
      assert.deepEqual(state.clipboard, originalClipboard);
    }
  });

  await t.test('follows fields and apps while recording, including during the queue and clipboard staging', async t => {
    const { controller, configure, dispatched, start, runtime } = dispatchFixture(t, tool);
    const id = await start();
    const first = controller.insert(id, 'A');
    const second = controller.insert(id, 'B');
    const third = controller.insert(id, 'C');
    await dispatched(1);
    await configure({ focused: 1, advance: 250 });
    await first;
    await dispatched(2);
    await configure({ switchAppAfterStage: 200, advance: 250 });
    await second;
    assert.equal(controller.current.id, id);
    assert.equal(controller.state.microphone, true);
    assert.deepEqual(runtime, [['start', id]]);

    await dispatched(3);
    const stopped = controller.stop();
    const state = await configure({ advance: 250 });
    await Promise.all([third, stopped]);
    assert.deepEqual(runtime, [['start', id], ['stop', id]]);
    assert.deepEqual(state.reads, ['A', 'B', 'C']);
    assert.equal(state.text, 'leftAright');
    assert.match(state.other, /B/);
    assert.match(state.external, /C/);
    assert.equal(state.keyDowns, 3);
    assert.equal(state.keyUps, 3);
    assert.deepEqual(state.clipboard, originalClipboard);
  });

  await t.test('rechecks the current field if focus moves during protection checks', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    const id = await start();
    await configure({ noField: true, systemField: true, switchDuringProtection: true });
    const pending = controller.insert(id, 'new focus');
    await dispatched(1);
    const state = await configure({ advance: 250 });
    await pending;
    assert.equal(state.text, 'left|right');
    assert.match(state.other, /new focus/);
    assert.deepEqual(state.clipboard, originalClipboard);
  });

  await t.test('discards a delivery during a focus transition and pastes the next one at the new focus', async t => {
    const { controller, configure, dispatched, start } = dispatchFixture(t, tool);
    const id = await start();
    await configure({ noField: true, systemField: true, systemFieldPID: 200, protected: true });
    await controller.insert(id, 'discard during focus transition');
    const skipped = await configure();
    assert.equal(skipped.keyDowns, 0);
    assert.deepEqual(skipped.clipboard, originalClipboard);
    assert.equal(controller.current.id, id);
    assert.equal(controller.state.phase, 'running');

    await configure({ frontPid: 200, focused: 2, protected: false });
    controller.focusAvailable(id);
    assert.equal((await configure({ advance: 500 })).keyDowns, 0);
    const pending = controller.insert(id, 'fresh text');
    await dispatched(1);
    const state = await configure({ advance: 250 });
    await pending;
    await controller.stop();
    assert.deepEqual(state.reads, ['fresh text']);
    assert.match(state.external, /fresh text/);
    assert.equal((await configure()).keyDowns, 1);
    assert.deepEqual(state.clipboard, originalClipboard);
    assert.equal(controller.state.retainedText, '');
    assert.equal(controller.state.error, '');
  });
});

test('macOS WebKit Paste honors native field limits and pastes a newline without submitting', async t => {
  const directory = await temp(t, 'desktop-macos-webkit-');
  const tool = join(directory, 'webkit-fixture');
  execFileSync('xcrun', ['clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations',
    '-framework', 'AppKit', '-framework', 'WebKit', 'tests/desktop/macos-webkit-fixture.m', '-o', tool]);
  execFileSync(tool, { timeout: 10000 });
});

test('macOS package launches, retains its shortcut after closing management, and releases it on Quit', {
  timeout: 45000,
}, async t => {
  const { desktop, management, view } = await launch(t);
  const reserve = shortcutClient(t);
  const { selected } = (await view()).library;
  assert.equal((await view()).library.shortcuts[selected], defaultShortcut);
  assert.deepEqual((await view()).shortcutErrors, {});
  assert.match(await reserve(defaultShortcut), /unavailable/);
  assert.equal(await reserve(conflictingShortcut), undefined);
  await assert.rejects(management.evaluate(async value => window.desktop.shortcut((await window.desktop.get()).library.selected, value), conflictingShortcut), /unavailable/);
  assert.equal((await view()).library.shortcuts[(await view()).library.selected], defaultShortcut);
  await reserve('');

  const graph = testGraph('Display', ' 東京🙂\n');
  await management.evaluate(async ({ graph, key }) => {
    const entry = await window.desktop.add('Packaged display test', graph);
    await window.desktop.shortcut(entry.id, key);
    await window.desktop.startLive(entry.id);
  }, { graph, key: conflictingShortcut });
  assert.match(await reserve(conflictingShortcut), /unavailable/);
  await eventually(async () => (await view()).items.some(item => JSON.stringify(item).includes('東京🙂')),
    'Packaged Pipeline did not reach Live display');
  await management.evaluate(async () => window.desktop.stop((await window.desktop.get()).executions.at(-1).session.id));
  await eventually(async () => (await view()).session.phase === 'idle', 'Desktop did not finish the graph');

  assert.equal(await desktop.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().endsWith('/management.html'));
    window.close();
    return window.isVisible();
  }), false);
  assert.match(await reserve(defaultShortcut), /unavailable/);
  await desktop.close();
  assert.equal(await reserve(defaultShortcut), undefined);
  assert.equal(await reserve(conflictingShortcut), undefined);
});

test('macOS Quit waits for clipboard restoration when the helper is stalled after staging', {
  timeout: 45000,
}, async t => {
  const tool = await compileDispatchFixture(t);
  const quitReport = join(await temp(t, 'desktop-macos-quit-'), 'result.json');
  const { desktop, management, view } = await launch(t);
  await desktop.evaluate(({ app }, { tool, quitReport }) => {
    const { createRequire } = process.getBuiltinModule('node:module');
    const load = createRequire(`${app.getAppPath()}/package.json`);
    const { DesktopSession } = load('./desktop/session.js');
    const { createInterface } = process.getBuiltinModule('node:readline');
    const start = DesktopSession.prototype.start;
    DesktopSession.prototype.start = async function (plan) {
      // Exercise the packaged Quit handler with a private clipboard and a
      // controlled focus stall, without posting system-wide keyboard events.
      this.target.onLost = () => {};
      this.target.close();
      this.target.command = tool;
      const reader = createInterface({ input: this.target.connect().process.stdout });
      reader.on('line', line => {
        if (JSON.parse(line).focusReadPaused) globalThis.testFocusReadPaused = true;
      });
      await this.target.request('fixture', null, { pauseAfterStage: true, focusStallMs: 4000, quitReport });
      await start.call(this, { ...plan, focused: true });
      const id = this.current.id;
      void this.insert(id, 'staged during Quit').catch(() => {});
      void this.insert(id, 'queued during Quit').catch(() => {});
    };
  }, { tool, quitReport });
  await management.evaluate(async graph => {
    const entry = await window.desktop.add('Quit clipboard test', graph);
    await window.desktop.startLive(entry.id);
  }, testGraph('Display', ''));
  await eventually(() => desktop.evaluate(() => globalThis.testFocusReadPaused), 'The helper did not stall after staging');
  assert.equal((await view()).session.phase, 'running');

  await desktop.close();
  const state = JSON.parse(await readFile(quitReport, 'utf8'));
  assert.deepEqual(state.clipboard, originalClipboard);
  assert.equal(state.currentHostOnly, true);
  assert.equal(state.keyDowns, 0);
  assert.equal(state.keyUps, 0);
});

test('macOS Live Cancel clears unfinished text, keeps committed text, and ignores stale deliveries', {
  timeout: 45000,
}, async t => {
  const { desktop, management, view } = await launch(t);
  const runtime = await eventually(() => desktop.windows().find(page => page.url().endsWith('/runtime.html')),
    'The packaged runtime did not load');
  await runtime.evaluate(async () => {
    const { TextNode } = await import(new URL('../web/text-constant-node.js', location.href));
    TextNode.prototype.start = function (context) {
      globalThis.deliver = (text, provisional) => context.emitOutputs({ value: text }, { provisional });
    };
  });

  await management.evaluate(async graph => {
    const entry = await window.desktop.add('Preview cancellation', graph);
    await window.desktop.startLive(entry.id);
  }, testGraph('Display', ''));
  await management.getByRole('button', { name: 'Run graphs', exact: true }).click();
  await eventually(async () => (await view()).session.phase === 'running', 'Live did not start');
  const display = management.locator('#displays');
  const cancel = management.getByRole('button', { name: 'Cancel', exact: true });
  const deliver = (text, provisional) => runtime.evaluate(
    ({ text, provisional }) => globalThis.deliver(text, provisional), { text, provisional });

  // Restore the committed snapshot after a newer preview.
  await deliver('東京🙂', false);
  await display.getByText('東京🙂', { exact: true }).waitFor();
  await deliver('unfinished prediction', true);
  await display.getByText('unfinished prediction', { exact: true }).waitFor();
  await cancel.click();
  assert.equal((await idle(view)).error, '');
  await display.getByText('東京🙂', { exact: true }).waitFor();
  assert.equal(await display.getByText('unfinished prediction', { exact: true }).count(), 0);

  await deliver('stale final', false);
  assert.deepEqual((await view()).items.map(({ item }) => item), ['東京🙂']);

  await management.getByRole('button', { name: 'Start', exact: true }).click();
  await eventually(async () => (await view()).session.phase === 'running', 'Live did not restart');
  await deliver('preview only', true);
  await display.getByText('preview only', { exact: true }).waitFor();
  await cancel.click();
  await idle(view);
  await display.getByText('preview only', { exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual((await view()).items.map(({ item }) => item), [[]]);
});

test('macOS Floating Display opens two independent inactive windows and closes them on Stop and Cancel', {
  timeout: 45000,
}, async t => {
  const { desktop, management, view } = await launch(t);
  const runtime = await eventually(() => desktop.windows().find(page => page.url().endsWith('/runtime.html')),
    'The packaged runtime did not load');
  await runtime.evaluate(async () => {
    const { TextNode } = await import(new URL('../web/text-constant-node.js', location.href));
    globalThis.displaySources = new Map();
    TextNode.prototype.start = function (context) { displaySources.set(this.value, context); };
  });
  const emit = (source, text) => runtime.evaluate(([source, text]) => displaySources.get(source).emit('value', text), [source, text]);
  const graph = testGraph('FloatingDisplay', 'a');
  const literal = graphNode('Text', 'second');
  literal.settings.value = 'b';
  graph.nodes.push(literal, graphNode('FloatingDisplay', 'second-out'), graphNode('FloatingDisplay', 'unconnected'));
  graph.edges.push(edge('second', 'value', 'second-out', 'text'));
  const id = await management.evaluate(async graph => (await window.desktop.add('Floating preview', graph)).id, graph);
  const displays = () => desktop.windows().filter(page => page.url().endsWith('/floating-display.html'));
  const indicator = desktop.windows().find(page => page.url().endsWith('/indicator.html'));
  const nativeIndicator = await desktop.browserWindow(indicator);
  const start = async () => {
    await management.evaluate(id => window.desktop.startLive(id), id);
    await eventually(async () => (await view()).session.phase === 'running', 'Live did not start');
    assert.deepEqual(displays(), []);
  };
  await start();
  const indicatorBounds = await nativeIndicator.evaluate(window => window.getBounds());
  const focused = () => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id);
  const focusedBefore = await focused();
  await emit('a', 'First hypothesis');
  const a = await eventually(() => displays()[0], 'First Floating Display did not open');
  const first = a.locator('#text');
  await first.getByText('First hypothesis', { exact: true }).waitFor();
  await emit('b', 'Other text');
  const b = await eventually(() => displays().find(page => page !== a), 'Second Floating Display did not open');
  const second = b.locator('#text');
  await second.getByText('Other text', { exact: true }).waitFor();

  const nativeA = await desktop.browserWindow(a), nativeB = await desktop.browserWindow(b);
  const state = window => window.evaluate(win => ({ visible: win.isVisible(), focused: win.isFocused(), bounds: win.getBounds() }));
  const aBefore = await state(nativeA), bBefore = await state(nativeB);
  assert.equal(aBefore.visible && bBefore.visible, true);
  assert.equal(aBefore.focused || bBefore.focused, false);
  assert.equal(await focused(), focusedBefore);
  const separated = (first, second) => first.x + first.width <= second.x || first.y + first.height <= second.y;
  assert.ok(separated(aBefore.bounds, bBefore.bounds) || separated(bBefore.bounds, aBefore.bounds));
  assert.equal(await a.locator('.handle').evaluate(handle => getComputedStyle(handle).getPropertyValue('-webkit-app-region')), 'drag');
  await nativeA.evaluate(win => { const [x, y] = win.getPosition(); win.setPosition(x, y - 80); });
  assert.deepEqual(await state(nativeB), bBefore);
  const movedA = await state(nativeA);
  assert.notDeepEqual(movedA.bounds, aBefore.bounds);
  await nativeB.evaluate(win => { const [x, y] = win.getPosition(); win.setPosition(x, y - 80); });
  const movedB = await state(nativeB);
  assert.notDeepEqual(movedB.bounds, bBefore.bounds);

  await emit('a', '<b>東京🙂</b>');
  await first.getByText('<b>東京🙂</b>', { exact: true }).waitFor();
  assert.equal(await first.locator('b').count(), 0);
  assert.equal(await second.textContent(), 'Other text');
  await emit('a', '');
  await eventually(async () => !(await state(nativeA)).visible, 'First Floating Display did not hide');
  assert.deepEqual(await state(nativeB), movedB);
  await emit('a', 'Other text');
  await first.getByText('Other text', { exact: true }).waitFor();
  assert.deepEqual(await state(nativeA), movedA);
  assert.deepEqual(await state(nativeB), movedB);
  assert.equal(await focused(), focusedBefore);
  assert.deepEqual(await nativeIndicator.evaluate(window => window.getBounds()), indicatorBounds);
  assert.deepEqual((await view()).items, []);

  await indicator.getByRole('button', { name: 'Stop' }).click();
  assert.equal((await idle(view)).error, '');
  await eventually(() => !displays().length, 'Stop did not close the Floating Displays');
  await emit('a', 'Stale after Stop');
  await start();
  await emit('a', 'Before Cancel');
  const fresh = await eventually(() => displays()[0], 'New session did not open a Floating Display');
  await fresh.getByText('Before Cancel', { exact: true }).waitFor();
  await management.evaluate(async () => window.desktop.cancel((await window.desktop.get()).executions.at(-1).session.id));
  assert.equal((await idle(view)).error, '');
  await eventually(() => !displays().length, 'Cancel did not close the Floating Display');
  await emit('a', 'Stale after Cancel');
  assert.deepEqual(displays(), []);
});

test('macOS package reopens an invalid Auto Save draft for repair or Undo', {
  timeout: 60000,
}, async t => {
  let app = await launch(t);
  const name = 'Recover formatter draft';
  const graph = testGraph('Display', 'hello');
  graph.nodes.push(graphNode('TextFormatter', 'format', 260, 260));
  graph.edges = [edge('literal', 'value', 'format', 'input1'), edge('format', 'text', 'out', 'input1')];
  const { id } = await app.management.evaluate(({ name, graph }) => window.desktop.add(name, graph), { name, graph });
  const saved = async () => (await app.view()).library.graphs.find(entry => entry.id === id);
  const openEditor = async () => {
    const { management } = app;
    await management.getByRole('article', { name }).getByRole('button', { name: 'Edit' }).click();
    await management.getByRole('button', { name: 'Select format', exact: true }).click();
    return management.getByRole('textbox', { name: 'format template' });
  };
  const invalid = async (control, template, expected) => {
    await control.fill(template);
    await app.management.locator('#graph-state').filter({ hasText: /^Save failed$/ }).waitFor();
    assert.match(await app.management.locator('#graph-save-error').textContent(), /99/);
    assert.deepEqual(await saved(), expected);
  };
  const relaunch = async () => {
    await app.desktop.close();
    app = await launch(t, app.profile);
  };

  const original = await saved();
  await invalid(await openEditor(), '{99}', original);
  await relaunch();
  let control = await openEditor();
  assert.equal(await control.inputValue(), '{99}');
  assert.deepEqual(await saved(), original);
  await control.fill('Fixed {1}');
  await app.management.locator('#graph-state').filter({ hasText: /^Saved$/ }).waitFor();
  const repaired = await saved();
  assert.equal(repaired.graph.nodes.find(node => node.id === 'format').settings.template, 'Fixed {1}');

  await invalid(control, 'Discard {99}', repaired);
  await relaunch();
  control = await openEditor();
  assert.equal(await control.inputValue(), 'Discard {99}');
  await app.management.locator('#graph-state').filter({ hasText: /^Save failed$/ }).waitFor();
  await relaunch();
  control = await openEditor();
  assert.equal(await control.inputValue(), 'Discard {99}');
  await app.management.getByRole('button', { name: 'Undo', exact: true }).click();
  await app.management.locator('#graph-state').filter({ hasText: /^Saved$/ }).waitFor();
  assert.deepEqual(await saved(), repaired);
  await relaunch();
  assert.equal(await (await openEditor()).inputValue(), 'Fixed {1}');
});

test('macOS host ignores a shortcut release from an ended Display-only session', {
  timeout: 45000,
}, async t => {
  const { desktop, management, view } = await launch(t);
  await desktop.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('node:module');
    const load = createRequire(`${app.getAppPath()}/package.json`);
    const { FocusedTarget } = load('./desktop/focused-target.js');
    const request = FocusedTarget.prototype.request;
    FocusedTarget.prototype.request = function (action, token, text) {
      // Control only the shortcut message timing at the helper boundary.
      if (action === 'shortcut-context' && token) {
        globalThis.releaseTestShortcut = value => this.worker.process.stdout.emit('data', Buffer.from(
          JSON.stringify({ shortcut: value, context: text }) + '\n',
        ));
      }
      return request.call(this, action, token, text);
    };
  });
  const entry = await management.evaluate(graph => window.desktop.add('Held Live shortcut', graph),
    testGraph('Display', 'Live output'));
  await management.evaluate(async id => {
    const { library } = await window.desktop.get();
    const key = library.shortcuts[library.selected];
    await window.desktop.shortcut(library.selected, '');
    await window.desktop.shortcut(id, key);
  }, entry.id);
  const startLive = async () => {
    await management.evaluate(id => window.desktop.startLive(id), entry.id);
    await eventually(async () => (await view()).session.phase === 'running', 'Live did not start');
  };
  const release = () => desktop.evaluate((_electron, value) => globalThis.releaseTestShortcut(value), defaultShortcut);
  await startLive();
  await desktop.evaluate(() => { globalThis.heldRelease = globalThis.releaseTestShortcut; });
  await management.evaluate(async () => window.desktop.stop((await window.desktop.get()).executions.at(-1).session.id));
  assert.equal((await idle(view)).error, '');
  await desktop.evaluate((_electron, key) => globalThis.heldRelease(key), defaultShortcut);
  await wait(250);
  const { session } = await view();
  assert.equal(session.phase, 'idle');
  assert.equal(session.error, '');

  await startLive();
  await release();
  assert.equal((await idle(view)).error, '');
});

test('native shortcut and menu insert ordered Unicode at the TextEdit caret with the indicator visible', {
  skip: process.env.DESKTOP_MACOS_EDITOR !== '1', timeout: 90000,
}, async t => {
  const run = await inputFixture(t);
  if (!run) return;
  const app = await launch(t);
  const { desktop, view } = app;
  const emit = await textProducer(desktop);
  await selectFocusedGraph(app, 'TextEdit OS target');
  const { pid, text } = await externalEditor(t, run, 'dictation target', 'left|right');
  run('caret', '5');
  run('shortcut');
  await runningWithExternalFocus(app, run, pid);
  await emit(' 東京', '🙂\n ', 'か\u3099');
  const prefix = 'left| 東京🙂\n か\u3099';
  await eventually(() => text() === prefix + 'right', 'TextEdit did not receive the complete TEXT in order');
  run('shortcut-down');
  try {
    await emit(' held ');
    await wait(250);
    assert.equal(text(), prefix + 'right');
  } finally { run('shortcut-up'); }
  assert.equal((await idle(view)).error, '');
  assert.equal(Number(run('front-pid')), pid);
  assert.equal(text(), prefix + ' held right');

  const tray = label => run('tray', String(desktop.process().pid), label);
  tray('Start · TextEdit OS target · Ready · ' + defaultShortcut);
  await runningWithExternalFocus(app, run, pid);
  await emit('tray ');
  await eventually(() => text() === prefix + ' held tray right', 'Native menu Start did not authorize the caret');
  tray('Stop · TextEdit OS target · Running · ' + defaultShortcut);
  assert.equal((await idle(view)).error, '');
  assert.equal(Number(run('front-pid')), pid);
  assert.equal(text(), prefix + ' held tray right');

  tray('Start · TextEdit OS target · Ready · ' + defaultShortcut);
  await runningWithExternalFocus(app, run, pid);
  const reserve = shortcutClient(t);
  assert.match(await reserve(defaultShortcut), /unavailable/);
  const exited = once(desktop.process(), 'exit');
  tray('Quit');
  await exited;
  assert.equal(await reserve(defaultShortcut), undefined);
  assert.equal(text(), prefix + ' held tray right');
});

test('held macOS shortcut respects ended sessions and drains to the current app on Stop', {
  skip: process.env.DESKTOP_MACOS_EDITOR !== '1', timeout: 90000,
}, async t => {
  const run = await inputFixture(t);
  if (!run) return;
  const app = await launch(t);
  const { desktop, management, view } = app;
  const emit = await textProducer(desktop);
  await selectFocusedGraph(app, 'Held shortcut target');
  const first = await externalEditor(t, run, 'original target', 'left|right');
  run('caret', '5');

  const live = await management.evaluate(graph => window.desktop.add('Display-only Live', graph), testGraph('Display', ''));
  await management.evaluate(id => window.desktop.startLive(id), live.id);
  await runningWithExternalFocus(app, run, first.pid);
  run('shortcut-down');
  try {
    await management.evaluate(async () => window.desktop.stop((await window.desktop.get()).executions.at(-1).session.id));
    assert.equal((await idle(view)).error, '');
  } finally { run('shortcut-up'); }
  await wait(250);
  assert.equal((await view()).session.phase, 'idle');
  assert.equal((await view()).session.error, '');
  assert.equal(first.text(), 'left|right');

  run('shortcut');
  await runningWithExternalFocus(app, run, first.pid);
  run('shortcut-down');
  try {
    await emit('must never be inserted🙂\n');
    await wait(250);
    assert.equal(first.text(), 'left|right');
    await management.evaluate(async () => window.desktop.cancel((await window.desktop.get()).executions.at(-1).session.id));
    assert.equal((await idle(view)).error, '');
  } finally { run('shortcut-up'); }
  await wait(250);
  assert.equal((await view()).session.phase, 'idle');
  assert.equal((await view()).session.error, '');
  assert.equal(first.text(), 'left|right');

  const safari = await externalSafari(t, run);
  run('activate', String(first.pid));
  await eventually(() => Number(run('front-pid')) === first.pid, 'TextEdit did not receive focus');
  run('shortcut');
  await runningWithExternalFocus(app, run, first.pid);
  run('shortcut-down');
  try {
    await emit('new app🙂');
    await wait(250);
    assert.equal(first.text(), 'left|right');
    run('activate', String(safari.pid));
    await safari.focus('notes', 5);
    await runningWithExternalFocus(app, run, safari.pid);
  } finally { run('shortcut-up'); }
  assert.equal((await idle(view)).error, '');
  assert.equal(safari.state().values.notes, 'left|new app🙂right');
  run('activate', String(first.pid));
  await eventually(() => Number(run('front-pid')) === first.pid, 'TextEdit did not regain focus');
  assert.equal(first.text(), 'left|right');
});

test('macOS drains pending text to the current document in the same TextEdit process', {
  skip: process.env.DESKTOP_MACOS_EDITOR !== '1', timeout: 90000,
}, async t => {
  const run = await inputFixture(t);
  if (!run) return;
  const app = await launch(t);
  const emit = await textProducer(app.desktop);
  await selectFocusedGraph(app, 'Same-process focus change');
  const { pid, text } = await externalEditor(t, run, 'original document', 'left|right');
  const original = run('editor-window');
  run('editor-new');
  const other = await eventually(() => {
    const title = run('editor-window');
    return title !== original && title;
  }, 'TextEdit did not open a second document');
  const focus = async title => {
    run('editor-raise', title);
    await eventually(() => run('editor-window') === title, 'The requested TextEdit document did not receive focus');
    assert.equal(Number(run('front-pid')), pid);
  };
  const otherText = text();
  await focus(original);
  run('caret', '5');
  run('shortcut');
  await runningWithExternalFocus(app, run, pid);
  run('shortcut-down');
  try {
    await emit('new document🙂');
    await wait(250);
    assert.equal(text(), 'left|right');
    await focus(other);
  } finally { run('shortcut-up'); }
  assert.equal((await idle(app.view)).error, '');
  assert.equal(text(), otherText + 'new document🙂');
  await focus(original);
  assert.equal(text(), 'left|right');
});

test('native Safari receives ordered Unicode without submitting and refuses protected fields', {
  skip: process.env.DESKTOP_MACOS_EDITOR !== '1', timeout: 90000,
}, async t => {
  const run = await inputFixture(t);
  if (!run) return;
  const app = await launch(t);
  const emit = await textProducer(app.desktop);
  await selectFocusedGraph(app, 'Safari OS target');
  const safari = await externalSafari(t, run);
  await safari.focus('notes', 5);
  run('shortcut');
  await runningWithExternalFocus(app, run, safari.pid);
  await emit(' 東京', '🙂\n ', 'か\u3099');
  const prefix = 'left| 東京🙂\n か\u3099';
  const edited = await eventually(() => {
    const current = safari.state();
    return current.values.notes === prefix + 'right' && current.caret === prefix.length && current;
  }, 'Safari did not receive the complete TEXT at the caret');
  assert.equal(edited.focus, 'notes');
  assert.equal(edited.values.field, 'left|right');
  assert.deepEqual(edited.edits.filter(([event]) => event === 'input'), Array(3).fill(['input', 'notes']));
  assert.equal(edited.submits, 0);
  run('shortcut');
  assert.equal((await idle(app.view)).error, '');

  await safari.focus('multiline', 1);
  run('shortcut');
  await runningWithExternalFocus(app, run, safari.pid);
  await emit('AB東京');
  await eventually(() => safari.state().values.multiline === 'xABy', 'Safari did not apply the native field limit');
  assert.equal(safari.state().caret, 3);
  run('shortcut');
  assert.equal((await idle(app.view)).error, '');

  await safari.focus('field', 5);
  run('shortcut');
  await runningWithExternalFocus(app, run, safari.pid);
  await emit('\n');
  run('shortcut');
  assert.equal((await idle(app.view)).error, '');
  assert.equal(safari.state().submits, 0);
  assert.equal(safari.state().values.field, 'left|right');

  for (const field of ['password', 'readonly']) {
    const original = await safari.focus(field, 1);
    run('shortcut');
    await runningWithExternalFocus(app, run, safari.pid);
    await emit('must not change this field');
    run('shortcut');
    assert.equal((await idle(app.view)).error, '');
    const after = await eventually(() => safari.state().report > original.report && safari.state(),
      'Safari did not report its state after the protected field check');
    assert.deepEqual(after.values, original.values);
    assert.deepEqual(after.edits, original.edits);
    assert.equal(after.submits, 0);
  }
});

test('macOS package captures a virtual microphone and delivers a real offline Japanese Moonshine final to Live', {
  skip: process.env.DESKTOP_REAL_ASR !== '1', timeout: 900000,
}, async t => {
  const run = await fixture(t);
  const { desktop, management, view } = await launch(t);
  assert.equal(await desktop.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus('microphone')), 'granted',
    'The extracted app needs normal macOS microphone permission');
  const live = defaultDesktopGraph();
  const sink = live.nodes.find(node => node.type === FOCUSED_OUTPUT);
  live.nodes[live.nodes.indexOf(sink)] = graphNode('Display', sink.id, sink.position.x, sink.position.y);
  live.edges[1] = edge(live.edges[1].from[0], 'final', sink.id, 'input1');
  const entry = await management.evaluate(graph => window.desktop.add('Japanese loopback smoke', graph), live);
  const prepare = await management.evaluate(() => window.desktop.model('modelPrepare'));
  assert.equal(prepare.state, 'Ready', JSON.stringify(prepare));
  await desktop.evaluate(() => {
    globalThis.fetch = () => { throw Error('Network disabled by offline ASR smoke'); };
  });

  const previousInput = run('input');
  const loopback = run('blackhole');
  try {
    run('set-input', loopback);
    assert.equal(run('input'), loopback);
    await management.evaluate(id => window.desktop.startLive(id), entry.id);
    await eventually(async () => {
      const { session } = await view();
      if (session.error) throw Error(session.error);
      return session.phase === 'running' && session.microphone;
    }, 'The packaged app did not start recording from the virtual input', 90000);
    run('play', audioFixture);
    await management.evaluate(async () => window.desktop.stop((await window.desktop.get()).executions.at(-1).session.id));
    await eventually(async () => (await view()).session.phase === 'idle', 'The recording did not stop', 90000);
  } finally {
    if (run('input') === loopback && previousInput !== loopback) run('set-input', previousInput);
  }
  const { session, items } = await view();
  assert.equal(session.error, '');
  const transcript = items.find(item => item.node === sink.id)?.item;
  assert.equal(typeof transcript, 'string', JSON.stringify(items));
  assert.match(transcript, /\S/);
  console.log(JSON.stringify({ model: manifest.id, revision: manifest.revision,
    fixture: 'tests/desktop/fixtures/konnichiwa.wav', transcript, output: 'Live Display', network: 'HTTP(S) blocked' }));
});

test('macOS concurrent authorizations serialize Paste through cleanup and release selection independently', async t => {
  const { target, configure, dispatched } = dispatchFixture(t, await compileDispatchFixture(t));
  const selections = [];
  target.onSelection = (id, text) => selections.push([id, text]);
  await configure({ selection: 'first', frontPid: 200 });
  for (const id of ['A', 'B']) {
    await target.request('authorize', id);
    await target.request('observe-selection', id);
  }
  assert.deepEqual(selections, [['A', 'first'], ['B', 'first']]);
  const first = target.request('insert', 'A', 'A1');
  const second = target.request('insert', 'B', 'B1');
  const canceled = assert.rejects(target.request('insert', 'A', 'A2'), /no longer authorized/);
  const third = target.request('insert', 'B', 'B2');
  await dispatched(1);
  await target.request('release', 'A');
  await target.request('stop-selection', 'A');
  await canceled;
  const waiting = await configure({ advance: 200 });
  assert.equal(waiting.keyDowns, 1);
  assert.deepEqual(waiting.reads, ['A1']);
  assert.deepEqual((await configure({ advance: 50 })).clipboard, originalClipboard);
  await first;
  await dispatched(2);
  await configure({ selection: 'new', advance: 500 });
  await second;
  await dispatched(3);
  const done = await configure({ advance: 500 });
  await third;
  assert.deepEqual(done.clipboard, originalClipboard);
  assert.deepEqual(done.reads, ['A1', 'B1', 'B2']);
  assert.deepEqual(selections, [['A', 'first'], ['B', 'first'], ['B', 'new']]);
  await assert.rejects(target.request('insert', 'A', 'late'), /no longer authorized/);
  await target.request('release', 'B');
  await target.request('stop-selection', 'B');
});
