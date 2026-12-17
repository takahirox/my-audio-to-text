import { GRAPH_VERSION, NODE_TYPES, edge, graphNode, graphWarnings, nodeDefinition } from './graph.js';
import { assertSubgraphUpdate, entryGraph, exportEntry, importGraphBundle } from './graph-library.js';
import { expandSubgraphs, extractSubgraph } from './subgraphs.js';
import { graphModelRequirements } from './graph-model-preparation.js';
import { webVoiceError } from './web-voice-graph.js';
import { compatiblePorts } from '../web/port-contracts.js';
import { MAX_DISPLAY_INPUTS } from '../web/display-node.js';
import { MAX_PROCESSING_INPUTS } from '../web/text-summary-policy.js';

export const extensionHost = {
  name: 'extension', types: NODE_TYPES,
  modes: ['Live (authorized tab for playback and page access)', 'Web voice (restricted field path)'],
  webVoiceError, execution: graph => ({ webVoiceError: webVoiceError(graph) || null }),
};

const maxFormatterInputs = 65536;
const outputs = [...new Set(Object.values(NODE_TYPES).flatMap(type => Object.values(type.outputs)))];
const map = (object, fn) => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, fn(value, key)]));
function ports(definition) {
  return {
    inputs: map(definition.inputs, (input, key) => ({
      type: input.name, optional: !!definition.optionalInputs?.includes(key),
      accepts: outputs.filter(output => compatiblePorts(output, input)).map(output => output.name),
    })),
    outputs: map(definition.outputs, (output, key) => ({
      type: output.name, delivery: definition.sampledOutputs?.includes(key) ? 'sampled' : 'event',
    })),
    outputGroups: definition.outputGroups || [],
  };
}
const models = graph => graphModelRequirements(graph).map(({ key, title }) => ({ key, title }));

// The editor's factory supplies complete settings, including enum defaults.
// Describe the extra checks performed by validateGraph on top of those fields.
function specification(type, definition) {
  const node = graphNode(type, 'example');
  const settings = {
    ...map(definition.settings || {}, (values, key) => ({ type: 'string', enum: values, ...(definition.optionalSettings?.includes(key) && { optional: true }) })),
    ...map(definition.textSettings || {}, (spec, key) => ({
      type: 'string', ...spec, ...(['condition', 'prompt'].includes(key) && { nonBlank: true }),
    })),
    ...map(definition.numberSettings || {}, spec => ({ type: 'number', ...spec })),
  };
  if (settings.inputCount) {
    const maximum = type === 'Display' ? MAX_DISPLAY_INPUTS : type === 'TextFormatter' ? Number.MAX_SAFE_INTEGER : MAX_PROCESSING_INPUTS;
    Object.assign(settings.inputCount, { type: 'integer', minimum: 1, maximum });
  }
  if (type === 'Display') settings.inputLabels = { type: 'object', optional: true, keys: 'input port IDs', values: { type: 'string', maxLength: 120 } };
  const contract = ports(definition);
  const description = definition.help || [
    definition.label, definition.ai?.model, definition.ai?.languages,
    ...Object.values(contract.inputs).map(input => `Accepts ${input.type}`),
  ].filter(Boolean).join(' · ');
  return {
    label: definition.label, description,
    ...contract, defaults: node.settings, settings, ai: definition.ai,
    defaultModels: models({ nodes: [node] }),
    ...(settings.inputCount && { dynamicInputs: { count: 'settings.inputCount', prefix: 'input', first: 1, ...contract.inputs.input1 } }),
    ...(type === 'Hold' && { whenConnected: { trigger: ports(nodeDefinition(node, { edges: [{ to: [node.id, 'trigger'] }] })).outputs } }),
  };
}

export function catalog(host) {
  // Return usable samples through the same extraction/export path as the UI.
  const source = graphNode('Text', 'source'), format = graphNode('TextFormatter', 'format', 340);
  source.settings.value = 'Hello';
  format.settings = { inputCount: 1, template: '[{1}]' };
  const graph = { version: GRAPH_VERSION, nodes: [source, format, graphNode('Display', 'display', 680)],
    edges: [edge('source', 'value', 'format', 'input1'), edge('format', 'text', 'display', 'input1')] };
  const { shared, parent } = extractSubgraph(graph, ['format'], 'brackets');
  const root = { id: 'example', kind: 'graph', name: 'Bracketed text', description: '', graph: parent };
  const dependency = { id: 'brackets', kind: 'subgraph', name: 'Brackets', description: '', graph: shared };
  return {
    catalogVersion: 1, host: host.name, modes: host.modes,
    graph, bundle: JSON.parse(exportEntry(root, { graphs: [root, dependency] })),
    limits: { idPattern: '^[a-zA-Z][a-zA-Z0-9_-]{0,63}$', minimumCoordinate: 0, maxEdgesPerInput: 1, maxFormatterInputs },
    subgraph: { type: 'Subgraph', nested: false, optionalInputs: true,
      description: 'Use subgraphId to reference a subgraph entry. Keep audio capture and sinks in parents. Exposed inputs must be internally unconnected. Types follow internal endpoints.' },
    nodes: map(host.types, (definition, type) => specification(type, definition)),
  };
}

const string = { type: 'string', minLength: 1, pattern: '\\S' };
const graph = { type: 'object', description: 'Graph JSON object. For create or validate, also accepts a portable graph-bundle.' };
function tool(name, description, properties = {}, required = Object.keys(properties)) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
export const graphTools = [
  tool('list_node_types', 'Discover all available Node contracts, settings, host modes and graph formats.'),
  tool('list_graphs', 'List saved graphs and Subgraphs with stable IDs and current revisions.'),
  tool('get_graph', 'Get a portable graph or bundle with dependencies. For updates edit the root graph only.', { id: string }),
  tool('validate_graph', 'Check a proposed graph or bundle without saving. Include id to check an update, including Subgraph compatibility.', { graph, id: string }, ['graph']),
  tool('create_graph', 'Import as new without selecting or running. Bundles retain their own names and receive fresh IDs.', { name: string, graph }),
  tool('update_graph', 'Replace one saved graph or Subgraph at its current revision. Use existing dependency IDs. No bundles.', { id: string, revision: string, graph }),
];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
function checkArguments(name, args) {
  const schema = graphTools.find(tool => tool.name === name)?.inputSchema;
  if (!schema) throw Error('Unknown graph tool.');
  if (!object(args) || Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) throw Error('Unexpected graph tool arguments.');
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (!schema.required.includes(key) && !Object.hasOwn(args, key)) continue;
    if (spec.type === 'object' ? !object(args[key]) : typeof args[key] !== 'string' || !args[key].trim()) throw Error(`Missing or invalid ${key}.`);
  }
  // Bound allocation before dynamic ports are materialized from untrusted JSON.
  const value = args.graph;
  if (!value) return;
  const bundle = value.format === 'graph-bundle';
  if (value.format !== undefined && !bundle) throw Error('Unknown graph format.');
  if (bundle && args.id) throw Error('Update one entry with graph JSON. Import bundles with create_graph.');
  const entries = bundle ? value.graphs : [{ graph: value }];
  let count = 0;
  if (!Array.isArray(entries)) throw Error('Expected bundle graphs array.');
  for (const entry of entries) {
    if (!Array.isArray(entry?.graph?.nodes)) throw Error('Expected graph nodes array.');
    for (const node of entry.graph.nodes) {
      if (typeof node?.type !== 'string') throw Error('Expected a Node type ID.');
      if (node.type === 'TextFormatter') count += Math.max(0, Number(node.settings?.inputCount) || 0);
    }
  }
  if (count > maxFormatterInputs) throw Error(`Graph tools support at most ${maxFormatterInputs} formatter inputs per request.`);
}

const metadata = ({ id, revision, name, description, kind = 'graph' }) => ({ id, revision, name, description, kind });

// Saving goes through the host library, which repeats validation under its
// own concurrency controls. Validation alone must never prepare model assets.
export async function callGraphTool(host, name, args = {}, library) {
  checkArguments(name, args);
  if (name === 'list_node_types') return catalog(host);
  const state = library?.read() ?? { graphs: [] };
  const { id, revision, graph } = args;
  const current = id && state.graphs.find(entry => entry.id === id);
  if (id && !current) throw Error('Saved graph not found.');
  if (name === 'validate_graph') {
    const bundle = graph.format === 'graph-bundle' && importGraphBundle(graph, state.graphs);
    const entry = bundle ? bundle.root : { graph, kind: current?.kind };
    const graphs = bundle ? bundle.entries : state.graphs;
    const valid = entryGraph(entry, { graphs });
    const { graph: resolved, definition } = expandSubgraphs(valid, graphs);
    const standalone = entry.kind === 'subgraph';
    if (current && standalone) assertSubgraphUpdate(state, id, valid, host.webVoiceError ?? null);
    return { valid: true, host: host.name, warnings: standalone ? [] : graphWarnings(resolved),
      execution: standalone ? null : host.execution(resolved), models: models(resolved),
      nodes: valid.nodes.map(node => ({ id: node.id, ...ports(definition(node)) })) };
  }
  if (!library) throw Error('Graph Library unavailable.');
  if (name === 'list_graphs') return { graphs: state.graphs.map(metadata) };
  if (name === 'get_graph') {
    return { ...metadata(current), graph: JSON.parse(exportEntry(current, state)) };
  }
  const saved = name === 'create_graph' ? await library.import(args.name, graph, state.revision) : await library.save(id, revision, graph);
  return metadata(saved);
}
