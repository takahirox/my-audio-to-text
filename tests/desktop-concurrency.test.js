import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DesktopExecutions } from '../desktop/executions.js';
import { DesktopLibrary, DEFAULT_SHORTCUT } from '../desktop/library.js';
import { ModelRequests } from '../desktop/model-requests.js';
import { desktopHost } from '../desktop/graph-tools.js';
import { GraphShortcuts } from '../desktop/shortcuts.js';
import { createGraphRuntime } from '../desktop/graph-runtime.js';
import { edge, graphNode, GRAPH_VERSION } from '../extension/graph.js';
import { exportEntry } from '../extension/graph-library.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-graphs-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'library.json');
  const library = new DesktopLibrary(path);
  const a = library.lookup();
  const b = library.add('Second');
  return { path, library, a, b };
}

test('shortcut migration, changes and removal preserve graph identity and portable revisions', async t => {
  const { a, b, path, library: before } = fixture(t);
  const bundle = JSON.parse(readFileSync('docs/examples/brackets-bundle.json', 'utf8'));
  bundle.graphs[0].description = 'Keep this description';
  const parent = before.import('With dependency', bundle);
  const definition = before.value.graphs.find(entry => entry.kind === 'subgraph');
  const legacy = { version: 1, selected: b.id, shortcut: 'Control+Shift+B', graphs: before.value.graphs };
  writeFileSync(path, JSON.stringify(legacy));
  const library = new DesktopLibrary(path);
  assert.deepEqual(JSON.parse(readFileSync(path + '.v1')), legacy);
  assert.deepEqual(library.value.graphs, legacy.graphs);
  assert.equal(library.value.selected, b.id);
  library.select(a.id);
  assert.deepEqual(library.value.shortcuts, { [b.id]: legacy.shortcut });
  const native = new Map(), hits = [];
  const target = { async request(action, id, key) {
    if (action !== 'set-shortcut') return;
    if (key === 'Control+Alt+X') throw Error('OS conflict');
    if (key) native.set(id, key);
    else native.delete(id);
  } };
  const keys = new GraphShortcuts(library, target, id => hits.push(id));
  await keys.restore();
  await assert.rejects(keys.change(definition.id, 'Control+Alt+S'), /parent graph/);
  assert.equal(library.lookup(parent.id).description, 'Keep this description');
  assert.equal(library.lookup(definition.id).revision, definition.revision);
  await keys.change(a.id, DEFAULT_SHORTCUT);
  const first = keys.bindings.get(a.id).context;
  await assert.rejects(keys.change(b.id, 'Shift+Alt+Control+D'), /Already assigned/);
  await assert.rejects(keys.change(b.id, 'Control+Alt+X'), /OS conflict/);
  const persist = library.persist;
  library.persist = () => { throw Error('disk full'); };
  await assert.rejects(keys.change(b.id, 'Control+Alt+Y'), /disk full/);
  library.persist = persist;
  assert.deepEqual(Object.fromEntries(native), { [a.id]: DEFAULT_SHORTCUT, [b.id]: legacy.shortcut });
  const second = keys.bindings.get(b.id).context;
  await keys.refresh(a.id);
  keys.release(DEFAULT_SHORTCUT, first);
  keys.release(DEFAULT_SHORTCUT, second);
  keys.release(legacy.shortcut, second);
  assert.deepEqual(hits, [b.id]);
  const exported = JSON.parse(exportEntry(b, library.value));
  assert.deepEqual(exported, b.graph);
  const copy = library.import('Copy', exported);
  assert.equal(library.value.shortcuts[copy.id], undefined);
  library.save(a.id, a.revision, a.graph);
  const reopened = new DesktopLibrary(path);
  assert.deepEqual(reopened.value.shortcuts, Object.fromEntries(native));
  assert.equal(reopened.lookup(b.id).revision, b.revision);
  const restored = new GraphShortcuts(reopened, target, id => hits.push(id));
  native.clear();
  await restored.restore();
  assert.deepEqual(Object.fromEntries(native), reopened.value.shortcuts);
  await keys.change(b.id, '');
  keys.release(legacy.shortcut, second);
  assert.deepEqual(hits, [b.id]);
  await keys.change(a.id, '', 'delete');
  assert.equal(native.size, 0);
  assert.deepEqual(new DesktopLibrary(path).value.shortcuts, {});
  writeFileSync(path, '{"version":2}');
  assert.throws(() => new DesktopLibrary(path), /preserved/);
  assert.equal(readFileSync(path, 'utf8'), '{"version":2}');
});

test('overlapping preparation, Stop, rapid toggles, permission failure and Quit are graph-local', async t => {
  const { library, a, b } = fixture(t);
  const starts = new Map(), stops = new Map(), canceled = [], released = [];
  let denied = false;
  const runs = new DesktopExecutions(library, {
    platform: 'darwin', onChange() {}, onDisplay() {},
    target: { async request(action, id) {
      if (action === 'authorize' && denied) throw Error('Permission denied');
      if (action === 'release') released.push(id);
    } },
    async run(action, id, graph) {
      if (action === 'cancel') { canceled.push(id); starts.get(id)?.resolve(); return; }
      const pending = Promise.withResolvers();
      (action === 'start' ? starts : stops).set(id, { ...pending, graph });
      await pending.promise;
    },
  });
  const startA = runs.start(a.id), startB = runs.start(b.id);
  const owner = entry => runs.graphs.get(entry.id).controller;
  const first = owner(a).current.id, second = owner(b).current.id;
  await runs.start(a.id);
  assert.equal(starts.size, 2);
  assert.equal(runs.active.size, 2);
  assert.notEqual(first, second);
  assert.equal(owner(b).state.phase, 'preparing');
  const edit = structuredClone(a.graph);
  edit.nodes[0].position.x = 101;
  library.save(a.id, a.revision, edit);
  assert.notEqual(starts.get(first).graph.nodes[0].position.x, 101);
  starts.get(first).resolve();
  starts.get(second).resolve();
  await Promise.all([startA, startB]);
  const draining = runs.toggle(a.id);
  await runs.toggle(a.id);
  assert.equal(owner(a).state.phase, 'stopping');
  assert.equal(owner(b).state.phase, 'running');
  await owner(b).cancel('Device lost');
  assert.equal(owner(b).state.error, 'Device lost');
  const retry = runs.start(b.id);
  await Promise.resolve();
  const next = owner(b).current.id;
  assert.notEqual(second, next);
  owner(b).captureState(second, true);
  assert.equal(owner(b).state.microphone, false);
  await runs.toggle(b.id);
  await retry;
  assert.equal(runs.active.has(next), false);
  assert.equal(owner(a).state.phase, 'stopping');
  stops.get(first).resolve();
  await draining;
  const restarting = runs.start(a.id);
  await Promise.resolve();
  const fresh = owner(a).current.id;
  assert.equal(starts.get(fresh).graph.nodes[0].position.x, 101);
  starts.get(fresh).resolve();
  await restarting;
  denied = true;
  await runs.start(b.id);
  assert.equal(owner(b).state.error, 'Permission denied');
  assert.equal(owner(a).state.phase, 'running');
  denied = false;
  const final = runs.start(b.id);
  await Promise.resolve();
  const last = owner(b).current.id;
  await runs.quit();
  await final;
  assert.equal(runs.active.size, 0);
  assert.deepEqual(canceled, [second, next, fresh, last]);
  for (const id of [first, second, next, fresh, last]) assert.ok(released.includes(id));
  runs.start(a.id);
  assert.equal(runs.active.size, 0);
});

test('runtime routes identical actions and selection subscriptions by execution and ignores stale delivery', async () => {
  const graph = { version: GRAPH_VERSION, nodes: ['SelectedText', 'Button', 'Hold', 'Display']
    .map((type, index) => graphNode(type, ['source', 'action', 'hold', 'display'][index])),
  edges: [edge('source', 'text', 'hold', 'input'), edge('action', 'trigger', 'hold', 'trigger'),
    edge('hold', 'value', 'display', 'input1')] };
  const listeners = new Set(), seen = [];
  const runtime = createGraphRuntime({
    actions() {}, status() {}, failure(id, message) { assert.fail(id + message); },
    observeSelection: async id => id + ' initial',
    onSelection(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    display(id, node, port, item) { seen.push([id, node, item]); },
  }, {});
  await Promise.all(['A', 'B'].map(id => runtime.start(id, graph)));
  assert.equal(listeners.size, 2);
  const stale = [...listeners];
  await runtime.press('A', 'action');
  await runtime.stop('A');
  assert.equal(listeners.size, 1);
  for (const listener of stale) listener({ id: 'A', text: 'late' });
  for (const listener of listeners) listener({ id: 'B', text: 'updated' });
  assert.equal(runtime.press('A', 'action'), false);
  await runtime.press('B', 'action');
  await runtime.cancel('B');
  assert.equal(listeners.size, 0);
  assert.deepEqual(seen, [['A', 'display', 'A initial'], ['B', 'display', 'updated']]);
});

test('desktop host and Node help use the graph execution labels', () => {
  assert.ok(desktopHost.modes.includes('Run graphs'));
  for (const { help } of Object.values(desktopHost.types)) assert.doesNotMatch(help || '', /\bLive\b/);
});

test('graph reservations cover authorization through Stop even if the saved dependencies change', async t => {
  const { library, a } = fixture(t);
  const key = 'moonshine-small-ja';
  const authorizing = Promise.withResolvers(), draining = Promise.withResolvers();
  const models = new ModelRequests({ [key]: [{ url: 'speech' }] }, () => runs.active.values(),
    async () => ({ state: 'Not downloaded' }), () => {});
  const runs = new DesktopExecutions(library, {
    platform: 'darwin', onChange() {}, onDisplay() {},
    checkModels: keys => models.check(keys),
    target: { async request(action) { if (action === 'authorize') await authorizing.promise; } },
    async run(action) { if (action === 'stop') await draining.promise; },
  });
  const starting = runs.start(a.id);
  await assert.rejects(models.request('modelDelete', key), /before deleting files/);
  authorizing.resolve();
  await starting;
  library.save(a.id, a.revision, { version: GRAPH_VERSION, nodes: [graphNode('Text', 'text'), graphNode('Display', 'view')],
    edges: [edge('text', 'value', 'view', 'input1')] });
  const stopping = runs.toggle(a.id);
  await assert.rejects(models.request('modelDelete', key), /before deleting files/);
  draining.resolve();
  await stopping;
  assert.equal((await models.request('modelDelete', key)).state, 'Not downloaded');
});

test('rejected shortcut starts retain the previous dictation, display and audio until admission', async t => {
  const { library, a } = fixture(t);
  const graph = structuredClone(a.graph);
  graph.nodes.push(graphNode('Display', 'output'));
  graph.edges.push(edge('speech', 'final', 'output', 'input1'));
  library.save(a.id, a.revision, graph);
  const deleting = Promise.withResolvers(), key = 'moonshine-small-ja';
  const models = new ModelRequests({ [key]: [{ url: 'speech' }] }, () => runs.active.values(),
    () => deleting.promise, () => {});
  const runs = new DesktopExecutions(library, {
    platform: 'linux', onChange() {}, onDisplay() {}, async run() {},
    checkModels: keys => models.check(keys),
    target: { async request(action) { if (action === 'insert') return { outcome: 'unavailable' }; } },
  });
  await runs.toggle(a.id);
  const previous = runs.graphs.get(a.id);
  await previous.controller.insert(previous.id, 'Keep this');
  previous.controller.display(previous.id, 'output', 'input1', ['Last display'], false);
  previous.audio.set(1, { clip: 1, id: previous.id });
  await runs.toggle(a.id);
  const retained = error => {
    const [view] = runs.views();
    assert.equal(runs.active.size, 0);
    assert.equal(view.execution, previous.id);
    assert.equal(view.session.retainedText, 'Keep this');
    assert.deepEqual(view.items[0].item, ['Last display']);
    assert.equal(runs.graphs.get(a.id).audio.get(1).id, previous.id);
    assert.match(view.session.error, error);
  };
  const removal = models.request('modelDelete', key);
  await runs.toggle(a.id);
  retained(/Wait for deletion/);
  deleting.resolve({ state: 'Not downloaded' });
  await removal;
  library.save(a.id, library.lookup(a.id).revision, { version: GRAPH_VERSION, nodes: [], edges: [] });
  await runs.toggle(a.id);
  retained(/No executable path/);
  library.save(a.id, library.lookup(a.id).revision, graph);
  await runs.toggle(a.id);
  const [fresh] = runs.views();
  assert.notEqual(fresh.execution, previous.id);
  assert.equal(fresh.session.error, '');
  assert.equal(fresh.session.retainedText, '');
  assert.deepEqual(fresh.items, []);
  assert.equal(runs.graphs.get(a.id).audio.size, 0);
  await runs.quit();
});

test('a failed preparation reports the full cache without overwriting a faster retry', async () => {
  const checking = Promise.withResolvers(), inspection = Promise.withResolvers();
  let failed = false;
  const models = new ModelRequests({ key: [{ url: 'first', bytes: 10 }, { url: 'last', bytes: 20 }] },
    () => [], async action => {
      if (action === 'modelStatus') {
        checking.resolve();
        return inspection.promise;
      }
      assert.equal(action, 'prepareFile');
      if (failed) return { state: 'Ready' };
      failed = true;
      return { state: 'Error', error: 'Offline' };
    }, () => {});
  const first = models.request('modelPrepare', 'key');
  await checking.promise;
  assert.equal((await models.request('modelPrepare', 'key')).state, 'Ready');
  inspection.resolve({ state: 'Not downloaded', cachedBytes: 20, downloadedBytes: 20, totalBytes: 30 });
  const result = await first;
  assert.equal(result.cachedBytes, 20);
  assert.equal(result.error, 'Offline');
  assert.equal(models.views.get('key').state, 'Ready');
  assert.equal(models.views.get('key').cachedBytes, 30);
});

test('deferred cache checks coalesce and wait for the last overlapping file operation', async () => {
  const weights = { url: 'weights', bytes: 100 }, voice = { url: 'voice', bytes: 10 };
  const transfer = Promise.withResolvers(), deletion = Promise.withResolvers();
  const inspections = [];
  const models = new ModelRequests({ weights: [weights], voice: [voice], both: [weights, voice] },
    () => [], (action, key) => {
      if (action === 'prepareFile') return transfer.promise;
      if (action === 'modelDelete') return deletion.promise;
      inspections.push(key);
      return { state: 'Not downloaded', cachedBytes: weights.bytes };
    }, () => {});
  const preparing = models.request('modelPrepare', 'weights');
  const deleting = models.request('modelDelete', 'voice');
  await models.request('modelStatus', 'both');
  await models.request('modelStatus', 'both');
  transfer.resolve({ state: 'Ready' });
  await preparing;
  assert.deepEqual(inspections, []);
  deletion.resolve({ state: 'Not downloaded' });
  await deleting;
  assert.deepEqual(inspections, ['both']);
  assert.equal(models.views.get('both').cachedBytes, weights.bytes);
});

test('a graph preparing the selected voice supersedes its deferred inspection', async () => {
  const weights = { url: 'weights', bytes: 100 };
  const transfer = Promise.withResolvers(), actions = [];
  const models = new ModelRequests({ first: [weights], selected: [weights] }, () => [], action => {
    actions.push(action);
    return transfer.promise;
  }, () => {});
  const preparing = models.request('modelPrepare', 'first');
  await models.request('modelStatus', 'selected');
  const graph = models.prepare('selected', new AbortController().signal);
  transfer.resolve({ state: 'Ready' });
  await Promise.all([preparing, graph]);
  assert.deepEqual(actions, ['prepareFile']);
  assert.equal(models.views.get('selected').state, 'Ready');
});

test('late inspection and canceled listeners cannot overwrite shared transfer progress', async () => {
  const inspection = Promise.withResolvers(), transfer = Promise.withResolvers();
  let report;
  const models = new ModelRequests({ key: [{ url: 'shared', bytes: 100 }] }, () => [],
    (action, key, file, signal, progress) => {
      if (action === 'modelStatus') return inspection.promise;
      assert.equal(action, 'prepareFile');
      report = progress;
      return transfer.promise;
    }, () => {});
  const stale = models.request('modelStatus', 'key');
  const first = new AbortController(), second = new AbortController();
  const updates = [[], []];
  const start = (controller, index) => models.prepare('key', controller.signal, view => updates[index].push(view.downloadedBytes));
  const canceling = start(first, 0);
  report({ state: 'Downloading', downloadedBytes: 20 });
  const surviving = start(second, 1);
  assert.equal(updates[1].at(-1), 20);
  first.abort();
  assert.equal((await canceling).state, 'Canceled');
  report({ state: 'Downloading', downloadedBytes: 70 });
  assert.equal(updates[0].at(-1), 20);
  assert.equal(updates[1].at(-1), 70);
  transfer.resolve({ state: 'Ready' });
  assert.equal((await surviving).state, 'Ready');
  inspection.resolve({ state: 'Not downloaded' });
  assert.equal((await stale).state, 'Ready');
  assert.equal(models.views.get('key').state, 'Ready');
  assert.equal(models.files.size, 0);
});
