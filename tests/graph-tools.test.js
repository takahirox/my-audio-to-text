import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DesktopLibrary } from '../desktop/library.js';
import { desktopHost, desktopTools } from '../desktop/graph-tools.js';
import { serveGraphs } from '../desktop/graph-socket.js';
import { GRAPH_VERSION, NODE_TYPES, assertGraph, defaultGraph, graphNode, nodeDefinition } from '../extension/graph.js';
import { GraphLibrary, openLibrary, readLibrary, resolvedEntryGraph } from '../extension/graph-library.js';
import { callGraphTool, catalog, extensionHost, graphTools } from '../extension/graph-tools.js';
import { registerGraphTools } from '../extension/graph-webmcp.js';
import { extractSubgraph } from '../extension/subgraphs.js';
import { KeyedTextCoalesceNode } from '../web/keyed-text-coalesce-node.js';
import { compatiblePorts } from '../web/port-contracts.js';
import { connectMcp, runCli } from './graph-tool-client.js';

const example = 'docs/examples/japanese-dictation.json', bundle = 'docs/examples/brackets-bundle.json';
const read = file => JSON.parse(readFileSync(file));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, 'app.sock');
  return { socket, file: join(dir, 'graph.json'), path: join(dir, 'library.json'), cli: (...args) => runCli(socket, ...args) };
}

test('catalog tracks every canonical port, compatible output, group and factory setting on both hosts', () => {
  for (const host of [desktopHost, extensionHost]) {
    const spec = JSON.parse(JSON.stringify(catalog(host)));
    assert.equal(spec.graph.version, GRAPH_VERSION);
    assert.deepEqual(assertGraph(spec.graph), spec.graph);
    assert.deepEqual(spec.bundle, read(bundle));
    assert.deepEqual(Object.keys(spec.nodes), Object.keys(NODE_TYPES));
    for (const [type, item] of Object.entries(spec.nodes)) {
      const node = graphNode(type, 'example');
      const graph = assertGraph({ version: GRAPH_VERSION, nodes: [node], edges: [] });
      const def = nodeDefinition(node, graph);
      assert.ok(item.description);
      assert.deepEqual(item.defaults, node.settings);
      assert.deepEqual(Object.keys(item.inputs), Object.keys(def.inputs));
      assert.deepEqual(Object.keys(item.outputs), Object.keys(def.outputs));
      assert.deepEqual(item.outputGroups, def.outputGroups || []);
      for (const [name, input] of Object.entries(def.inputs)) {
        assert.equal(item.inputs[name].type, input.name);
        assert.equal(item.inputs[name].optional, !!def.optionalInputs?.includes(name));
        for (const other of Object.values(NODE_TYPES)) for (const out of Object.values(other.outputs)) {
          assert.equal(item.inputs[name].accepts.includes(out.name), compatiblePorts(out, input));
        }
      }
      for (const [name, output] of Object.entries(def.outputs)) {
        assert.equal(item.outputs[name].type, output.name);
        assert.equal(item.outputs[name].delivery, def.sampledOutputs?.includes(name) ? 'sampled' : 'event');
      }
      if (def.ai) assert.ok(item.defaultModels.length);
      for (const [key, values] of Object.entries(def.settings || {})) assert.deepEqual(item.settings[key].enum, values);
      if (item.dynamicInputs) {
        node.settings.inputCount = 5;
        assert.equal(nodeDefinition(node, graph).inputs.input5.name, item.dynamicInputs.type);
      }
    }
    assert.equal(spec.nodes.Display.settings.inputCount.maximum, 32);
    assert.equal(spec.nodes.TextProcessingLfm2.settings.prompt.maxLength, 4096);
    assert.equal(spec.nodes.Hold.whenConnected.trigger.value.delivery, 'event');
  }
});

for (const host of [desktopHost, extensionHost]) {
  test(`KeyedTextCoalesce output groups match runtime delivery before and after extraction on ${host.name}`, async () => {
    const node = new KeyedTextCoalesceNode(), deliveries = [];
    const context = { signal: new AbortController().signal, emitOutputs: values => deliveries.push(values) };
    node.start(context);
    node.receiveInputs({ id1: 7, input1: 'hello' }, context);
    assert.deepEqual(deliveries, [{ id: 7, text: 'hello' }]);
    const groups = deliveries.map(Object.keys);
    assert.deepEqual(catalog(host).nodes.KeyedTextCoalesce.outputGroups, groups);

    const graph = defaultGraph();
    const direct = await callGraphTool(host, 'validate_graph', { graph });
    assert.deepEqual(direct.nodes.find(node => node.id === 'coalesce').outputGroups, groups);
    const { shared, parent, instance } = extractSubgraph(graph, ['coalesce'], 'shared');
    const exposed = Object.fromEntries(shared.interface.outputs.map(({ port, id }) => [port, id]));
    const library = { read: () => ({ graphs: [{ id: 'shared', kind: 'subgraph', graph: shared }] }) };
    const extracted = await callGraphTool(host, 'validate_graph', { graph: parent }, library);
    assert.deepEqual(extracted.nodes.find(node => node.id === instance.id).outputGroups,
      groups.map(group => group.map(port => exposed[port])));
  });

  test(`validate_graph maps atomic Subgraph outputs separately for each producer on ${host.name}`, async () => {
    const { shared, parent, instance } = extractSubgraph(defaultGraph(), ['speech'], 'asr');
    const exposed = Object.fromEntries(shared.interface.outputs.map(({ port, id }) => [port, id]));
    shared.nodes.push({ ...shared.nodes[0], id: 'second' });
    shared.interface.outputs.push(
      { id: 'otherId', name: 'Other ID', node: 'second', port: 'finalId' },
      { id: 'otherText', name: 'Other text', node: 'second', port: 'final' },
    );
    const graph = { format: 'graph-bundle', version: 1, root: 'root', graphs: [
      { id: 'root', name: 'Speech', description: '', kind: 'graph', graph: parent },
      { id: 'asr', name: 'ASR', description: '', kind: 'subgraph', graph: shared },
    ] };
    const report = await callGraphTool(host, 'validate_graph', { graph });
    assert.deepEqual(report.nodes.find(node => node.id === instance.id).outputGroups, [
      [exposed.provisional, exposed.provisionalId], [exposed.final, exposed.finalId], ['otherText', 'otherId'],
    ]);
  });

  test(`validate_graph reports exposed Hold delivery per Subgraph instance on ${host.name}`, async () => {
    const { shared, parent, instance } = extractSubgraph(read(example), ['held'], 'hold');
    const untriggered = { ...instance, id: 'untriggered' };
    parent.nodes.push(untriggered);
    const input = parent.edges.find(route => route.to[0] === instance.id && route.from[0] === 'transcript');
    parent.edges.push({ from: input.from, to: [untriggered.id, input.to[1]] });
    const graph = { format: 'graph-bundle', version: 1, root: 'dictation', graphs: [
      { id: 'dictation', name: 'Dictation', description: '', kind: 'graph', graph: parent },
      { id: 'hold', name: 'Hold', description: '', kind: 'subgraph', graph: shared },
    ] };
    const report = await callGraphTool(host, 'validate_graph', { graph });
    const output = shared.interface.outputs[0].id;
    const delivery = id => report.nodes.find(node => node.id === id).outputs[output].delivery;
    assert.equal(delivery(instance.id), 'event');
    assert.equal(delivery(untriggered.id), 'sampled');
  });
}

test('CLI discovers host contracts, checks and edits portable files without an app', async t => {
  const { cli, file } = fixture(t);
  assert.match((await cli('catalog', 'extension')).nodes.PlaybackAudio.description, /Chrome tab/);
  assert.match((await cli('catalog', 'desktop')).nodes.PlaybackAudio.description, /macOS/);
  const report = await cli('write', 'desktop', example, file);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.execution.liveError, null);
  assert.equal(report.execution.dictationError, null);
  assert.equal(report.nodes.find(n => n.id === 'held').outputs.value.delivery, 'event');
  assert.equal(report.models.length, 2);
  assert.deepEqual(read(file), read(example));
  const edit = (await cli('inspect', 'extension', file)).graph;
  edit.nodes.at(-1).settings.title = 'Changed';
  const source = file + '.edit';
  writeFileSync(source, JSON.stringify(edit));
  await cli('write', 'extension', source, file);
  assert.deepEqual(read(file), edit);
  edit.edges[0].to[1] = 'missing';
  writeFileSync(source, JSON.stringify(edit));
  await assert.rejects(cli('write', 'desktop', source, file), /Unknown port/);
  assert.equal(read(file).nodes.at(-1).settings.title, 'Changed');
  writeFileSync(source, '{');
  await assert.rejects(cli('validate', 'desktop', source), { code: 1 });
  await assert.rejects(cli('catalog', 'invalid'), { code: 2 });
  const data = read(bundle);
  assert.equal((await cli('validate', 'desktop', bundle)).valid, true);
  data.graphs.pop();
  writeFileSync(source, JSON.stringify(data));
  await assert.rejects(cli('validate', 'extension', source), /Missing bundled dependency/);
  await assert.rejects(cli('live', 'list'), { code: 3, stderr: /Desktop app unavailable/ });
});

async function serveLibrary(t, socket, library, publish) {
  const server = serveGraphs(socket, desktopTools(library, publish));
  await once(server, 'listening');
  t.after(() => server.close());
  const client = await connectMcp(t, socket);
  assert.equal(client.getServerVersion().name, 'my-audio-to-text');
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), graphTools.map(tool => tool.name));
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  return { server, call };
}

test('CLI and MCP round-trip a legacy desktop graph without a description after Subgraph extraction', async t => {
  const { cli, file, path, socket } = fixture(t);
  const legacy = { id: 'legacy', revision: 'original', name: 'Legacy', graph: defaultGraph() };
  writeFileSync(path, JSON.stringify({ version: 1, shortcut: '', selected: legacy.id, graphs: [legacy] }));
  const library = new DesktopLibrary(path);
  const { shared, parent } = extractSubgraph(legacy.graph, ['coalesce'], 'shared');
  library.extract(legacy.id, legacy.revision, { id: 'shared', name: 'Coalesce', graph: shared, replacementGraph: parent });
  const { call } = await serveLibrary(t, socket, library, () => {});
  const graph = await cli('live', 'export', legacy.id);
  assert.deepEqual((await call('get_graph', { id: legacy.id })).graph, graph);
  assert.equal(graph.graphs.find(entry => entry.id === graph.root).description, '');
  writeFileSync(file, JSON.stringify(graph));
  assert.equal((await cli('validate', 'desktop', file)).valid, true);
  const imported = await call('create_graph', { name: 'Copy', graph });
  assert.notEqual(imported.id, legacy.id);
  assert.deepEqual(resolvedEntryGraph(library.lookup(imported.id), library.value),
    resolvedEntryGraph(library.lookup(legacy.id), library.value));
});

test('CLI and initialized SDK client share desktop persistence, revision conflicts and portable dependencies', async t => {
  const { cli, file, path, socket } = fixture(t);
  const library = new DesktopLibrary(path), selected = library.value.selected;
  let published = 0;
  const { server, call } = await serveLibrary(t, socket, library, () => published++);
  assert.equal((await call('list_node_types')).host, 'desktop');
  const graph = read(example);
  assert.deepEqual(await call('validate_graph', { graph }), await cli('live', 'validate', example));
  const saved = await cli('live', 'create', 'Proofreader', example);
  const { id, revision } = saved;
  library.shortcut(id, 'Control+Shift+P');
  const bindings = structuredClone(library.value.shortcuts);
  assert.deepEqual((await call('get_graph', { id })).graph, assertGraph(graph));
  assert.deepEqual((await call('list_graphs')).graphs.at(-1), saved);
  graph.nodes.at(-1).settings.title = 'Review';
  const updated = await call('update_graph', { id, revision, graph });
  assert.notEqual(updated.revision, revision);
  assert.deepEqual((await cli('live', 'get', id)).graph, graph);
  await assert.rejects(cli('live', 'update', id, revision, example), /graph changed/);
  const last = await cli('live', 'update', id, updated.revision, example);
  await assert.rejects(call('update_graph', { id, revision: updated.revision, graph }), /graph changed/);
  graph.nodes.at(-1).settings.inputCount = 33;
  writeFileSync(file, JSON.stringify(graph));
  await assert.rejects(cli('live', 'create', 'Broken', file), /Display inputCount/);
  await assert.rejects(call('update_graph', { id, revision: last.revision, graph }), /Display inputCount/);
  await assert.rejects(call('create_graph', { name: 'Bad', graph: read(example), select: true }), /Unexpected/);
  const imported = await call('create_graph', { name: 'Bundle', graph: read(bundle) });
  const portable = (await cli('live', 'get', imported.id)).graph;
  assert.equal(portable.root, imported.id);
  assert.deepEqual(await cli('live', 'export', imported.id), portable);
  assert.equal(portable.graphs.length, 2);
  const shared = portable.graphs.find(entry => entry.kind === 'subgraph');
  assert.notEqual(shared.id, 'brackets');
  assert.equal((await call('validate_graph', { graph: portable })).valid, true);
  const subgraph = (await cli('live', 'list')).graphs.find(entry => entry.id === shared.id);
  shared.graph.interface.inputs = [];
  await assert.rejects(call('validate_graph', { id: shared.id, graph: shared.graph }), /Cannot change exposed ports/);
  await assert.rejects(call('update_graph', { id: shared.id, revision: subgraph.revision, graph: shared.graph }), /Cannot change exposed ports/);
  assert.equal(published, 4);
  const reopened = new DesktopLibrary(path);
  assert.deepEqual(reopened.value, library.value);
  assert.equal(reopened.value.selected, selected);
  assert.deepEqual(reopened.value.shortcuts, bindings);
  assert.deepEqual(reopened.lookup(id), { ...last, graph: read(example) });
  await new Promise(resolve => server.close(resolve));
  await assert.rejects(call('list_graphs'), /Desktop app unavailable/);
});

test('desktop refuses shared socket directories', t => {
  const { socket } = fixture(t);
  chmodSync(join(socket, '..'), 0o755);
  assert.throws(() => serveGraphs(socket, () => {}), /private socket directory/);
});

test('WebMCP fails open for the UI and only registers on the extension Library page', async () => {
  const location = { protocol: 'chrome-extension:', pathname: '/extension/graph-library.html' };
  const tools = new Map(), modelContext = { registerTool(tool) { tools.set(tool.name, tool); } };
  assert.equal(await registerGraphTools({ location }), false);
  assert.equal(await registerGraphTools({ location, modelContext: { async registerTool() { throw Error('Unsupported'); } } }), false);
  for (const change of [{ protocol: 'https:' }, { pathname: '/extension/graph-editor.html' }]) {
    assert.equal(await registerGraphTools({ location: { ...location, ...change }, modelContext }), false);
  }
  assert.equal(tools.size, 0);
  const data = new Map(), storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const locks = { request: (_, fn) => fn() }, store = new GraphLibrary(storage, locks);
  const { library } = await openLibrary(storage, locks);
  let refreshes = 0;
  assert.equal(await registerGraphTools({ location, modelContext }, store, () => refreshes++), true);
  assert.equal(tools.size, graphTools.length);
  const graph = read(example);
  const { id, revision } = await tools.get('create_graph').execute({ name: 'Check', graph });
  const update = () => tools.get('update_graph').execute({ id, revision, graph });
  await update();
  await assert.rejects(update(), /changed/);
  assert.equal(refreshes, 2);
  assert.deepEqual(readLibrary(storage).assignments, library.assignments);
  const invalid = read(example);
  invalid.nodes[0].type = 'NotANode';
  await assert.rejects(callGraphTool(extensionHost, 'validate_graph', { graph: invalid }), /Unknown Node/);
});
