import { assertGraph, edge, executableGraph, graphNode, GRAPH_VERSION, NODE_TYPES, PLAYBACK_AUDIO, SELECTED_TEXT } from '../extension/graph.js';
import { graphModelRequirements } from '../extension/graph-model-preparation.js';
import { assertSubgraph, resolveSubgraphs } from '../extension/subgraphs.js';
import { buttonLabel } from '../web/button-node.js';

export const MICROPHONE = 'MicrophoneAudio';
export const JAPANESE_ASR = 'SpeechToTextMoonshineSmallJa';
export const FOCUSED_OUTPUT = 'FocusedInputTextOutputNode';

const modelHelp = [
  ['Auto Save prepares 305 MB of weights', 'Prepare 305 MB of weights in Models'],
  ['Auto Save prepares 122 MB of weights', 'Prepare 122 MB of weights in Models'],
  ['Auto Save prepares model files; Live initializes an owned CPU WASM Worker before enabling Start.', 'Prepare model files in Models. Live initializes an owned CPU WASM Worker before processing.'],
  ['Auto Save prepares 1.81 GB of verified GGUF data', 'Prepare 1.81 GB of verified GGUF data in Models'],
  ['Auto Save prepares the same shared 3.112 GB cache', 'Prepare the shared 3.112 GB cache in Models'],
  ['Auto Save prepares pinned weights; Live downloads missing files before enabling Start.', 'Prepare pinned weights in Models. Live verifies required files before processing.'],
];
const sharedTypes = Object.fromEntries(Object.entries(NODE_TYPES)
  .map(([type, definition]) => {
    const help = modelHelp.reduce((text, [from, to]) => text?.replace(from, to), definition.help);
    return [type, help === definition.help ? definition : { ...definition, help }];
  }));

export const desktopNodeTypes = Object.freeze({
  ...sharedTypes,
  [PLAYBACK_AUDIO]: { ...sharedTypes[PLAYBACK_AUDIO], help: 'Captures system playback on macOS or the default output monitor on Linux X11 when you start the graph.' },
  [MICROPHONE]: { ...sharedTypes[MICROPHONE], help: 'Captures the default system microphone after an intentional Start.' },
  [FOCUSED_OUTPUT]: { ...sharedTypes[FOCUSED_OUTPUT], label: 'Focused application text output',
    help: 'Insert each nonempty TEXT delivery into the field focused at delivery. The default graph connects ASR final. Use the global shortcut or tray to start.' },
});

export function defaultDesktopGraph() {
  return { version: GRAPH_VERSION, nodes: [
    graphNode(MICROPHONE, 'microphone', 32, 110),
    graphNode(JAPANESE_ASR, 'speech', 285, 64),
    graphNode(FOCUSED_OUTPUT, 'focused-output', 650, 110),
    graphNode('FloatingDisplay', 'floating-display', 650, 260),
  ], edges: [
    edge('microphone', 'audio', 'speech', 'audio'),
    edge('speech', 'final', 'focused-output', 'text'),
    edge('speech', 'provisional', 'floating-display', 'text'),
  ] };
}

export function assertDesktopGraph(value, definitions = [], kind = 'graph') {
  if (value?.format === 'graph-bundle') throw Error('Import graph dependency bundles in Graph Library.');
  const graph = kind === 'subgraph' ? assertSubgraph(value) : assertGraph(value, definitions);
  resolveSubgraphs(graph, definitions);
  return graph;
}

export function planGraph(value, mode, definitions = []) {
  const graph = executableGraph(resolveSubgraphs(assertDesktopGraph(value, definitions), definitions));
  const byType = type => graph.nodes.filter(node => node.type === type);
  const focused = byType(FOCUSED_OUTPUT).length > 0;
  const microphone = byType(MICROPHONE).length > 0;
  const playback = byType(PLAYBACK_AUDIO).length > 0;
  const selectedText = byType(SELECTED_TEXT).length > 0;
  if (mode === 'dictation' && !focused && !(selectedText && (byType('Display').length || byType('FloatingDisplay').length))) {
    throw Error('Choose a saved graph with a connected focused application output or a Selected Text graph with a display in Graph Library.');
  }
  if (mode === 'keyboard' && playback) throw Error('Start a Playback Audio graph from Live in the Android app.');
  if (mode === 'live' && focused) throw Error('Start this graph from the global shortcut or tray.');
  if (!graph.nodes.length) throw Error('No executable path. Connect a source through complete processors to an output destination.');
  const displays = byType('Display').map(({ id, settings }) => ({ id, settings }));
  const actions = byType('Button').map(({ id, settings }) => ({ id, label: buttonLabel(settings.label) }));
  const modelKeys = graphModelRequirements(graph).map(({ key }) => key);
  return { graph, microphone, playback, focused, selectedText, displays, actions, modelKeys };
}
