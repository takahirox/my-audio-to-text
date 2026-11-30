import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopNodeTypes, planGraph } from '../desktop/graph.js';
import { edge, GRAPH_VERSION, graphNode, NODE_TYPES, readGraph, saveGraph } from '../extension/graph.js';
import { TabSession } from '../extension/session.js';
import { extractSubgraph } from '../extension/subgraphs.js';
import { TEXT } from '../web/port-contracts.js';
import { domText } from './fixtures/dom.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const target = { tabId: 42, documentId: 'authorized-document' };
const initial = '  東京🙂\n\t next  ';
const graph = (nodes, edges) => ({ version: GRAPH_VERSION, nodes: nodes.map(([type, id]) => graphNode(type, id)), edges });

function fixture(value, options = {}) {
  const connections = [], translations = [], generations = [], floating = [];
  const worker = (command, inputs, result) => ({
    postMessage(message) {
      const { type, id } = message;
      if (type === command) inputs.push(command === 'translate' ? message.text : message.inputs[0]);
      const reply = type === 'load' ? { type: 'ready' } : type === 'drain' ? { type: 'drained' } : type === command ? result(message) : null;
      if (reply) queueMicrotask(() => this.onmessage?.({ data: { ...reply, id } }));
    },
    terminate() {},
  });
  const session = new TabSession(() => {}, {
    graph: value,
    prepareTranslateGemma: async () => {},
    translationWorkerFactory: () => worker('translate', translations, ({ text }) => ({ type: 'result', texts: [`Translated: ${text}`] })),
    textProcessingWorkerFactory: () => worker('process', generations, ({ inputs }) => ({ type: 'result', result: `Processed: ${inputs[0]}` })),
    onFloatingDisplay: update => floating.push(update),
    pageConnectionFactory(document, event) {
      assert.deepEqual(document, target);
      const connection = {
        async request(action) {
          assert.equal(action, 'observe-selection');
          this.select(options.initial);
        },
        select(text) { event({ event: 'selection', text }); },
        end() { event({ event: 'ended', error: 'Document closed' }); },
        close() { this.closed = true; },
      };
      connections.push(connection);
      return connection;
    },
  });
  return { session, connections, translations, generations, floating };
}

test('Selected Text is a shared, saveable TEXT source, including inside an executable Subgraph', () => {
  const source = NODE_TYPES.SelectedText;
  assert.equal(desktopNodeTypes.SelectedText, source);
  assert.deepEqual(source.inputs, {});
  assert.deepEqual(source.outputs, { text: TEXT });
  assert.deepEqual(graphNode('SelectedText', 'selection').settings, {});
  const original = graph([['SelectedText', 'selection'], ['Display', 'display']],
    [edge('selection', 'text', 'display', 'input1')]);
  const { shared, parent } = extractSubgraph(original, ['selection'], 'definition');
  const definitions = [{ id: 'definition', kind: 'subgraph', graph: shared }];
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  saveGraph(storage, original);
  assert.deepEqual(readGraph(storage), original);
  for (const mode of ['live', 'dictation']) {
    const plan = planGraph(parent, mode, definitions);
    assert.equal(plan.selectedText, true);
    assert.equal(plan.microphone, false);
    assert.equal(plan.focused, false);
    assert.ok(plan.graph.nodes.some(node => node.type === 'SelectedText'));
  }
});

test('direct Selected Text runs translation on changed snapshots and clears Floating Display', async () => {
  const value = graph([['SelectedText', 'selection'], ['TranslateGemma4B', 'translation'], ['FloatingDisplay', 'floating'], ['SelectedText', 'parked']],
    [edge('selection', 'text', 'translation', 'text'), edge('translation', 'text', 'floating', 'text')]);
  const f = fixture(value, { initial });
  const s = f.session;
  s.selectionTarget = target;
  await s.prepareModels({ download: false });
  assert.deepEqual(f.connections, []);
  await s.start(42); await tick();
  assert.equal(s.view.state, 'running');
  assert.equal(f.connections.length, 1);
  const [page] = f.connections;
  page.select(initial);
  page.select('different');
  page.select('');
  await tick();
  assert.deepEqual(f.translations, [initial, 'different']);
  assert.deepEqual(f.floating, [`Translated: ${initial}`, 'Translated: different', ''].map(text => ({
    sessionId: s.view.activeSessionId, nodeId: 'floating', text,
  })));
  await s.stop();
  assert.equal(page.closed, true);
  page.select('late after Stop'); await tick();
  assert.deepEqual(f.translations, [initial, 'different']);
  assert.equal(f.floating.length, 3);
  await s.close();
});

test('Button and Hold gate the latest selection, including repeat presses and document teardown', async () => {
  const value = graph([['SelectedText', 'selection'], ['Button', 'action'], ['Hold', 'hold'], ['TextProcessingLfm2', 'processor'], ['Display', 'display']],
    [edge('selection', 'text', 'hold', 'input'), edge('action', 'trigger', 'hold', 'trigger'),
      edge('hold', 'value', 'processor', 'input1'), edge('processor', 'result', 'display', 'input1')]);
  const f = fixture(value);
  const s = f.session;
  await s.start(99);
  assert.equal(s.view.state, 'running');
  assert.match(s.view.selectionStatus, /Invoke the toolbar/);
  assert.deepEqual(f.connections, []);
  await s.stop();

  s.selectionTarget = target;
  await s.start(42);
  const [page] = f.connections;
  assert.equal(await s.pressButton('action'), true);
  assert.deepEqual(f.generations, []);
  page.select('first');
  page.select(initial); await tick();
  assert.deepEqual(f.generations, []);
  for (let press = 0; press < 2; press++) assert.equal(await s.pressButton('action'), true);
  assert.deepEqual(f.generations, [initial, initial]);
  assert.equal(domText(s.view.displays.display.input1), `Processed: ${initial.trimEnd()}`);
  const hold = s.session.pipeline.entries.get('hold').node;
  page.select(''); await tick();
  assert.equal(hold.readOutput('value'), '');
  page.select('before navigation');
  page.end(); await tick();
  assert.equal(page.closed, true);
  page.select('late from detached document');
  assert.equal(hold.readOutput('value'), '');
  await s.pressButton('action');
  assert.match(s.view.error, /needs nonempty combined input/);
  assert.deepEqual(f.generations, [initial, initial]);
  await s.cancel();

  await s.start(42);
  const fresh = f.connections.at(-1);
  page.select('late from previous session');
  await s.pressButton('action');
  assert.deepEqual(f.generations, [initial, initial]);
  await s.cancel();
  assert.equal(fresh.closed, true);
});
