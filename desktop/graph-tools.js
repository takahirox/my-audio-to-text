import { desktopNodeTypes, planGraph } from './graph.js';
import { callGraphTool } from '../extension/graph-tools.js';

export const desktopHost = {
  name: 'desktop', types: desktopNodeTypes, modes: ['Live', 'dictation (shortcut or tray)'],
  execution(graph) {
    function errorFor(mode) {
      try { planGraph(graph, mode); return null; } catch (error) { return error.message; }
    }
    return { liveError: errorFor('live'), dictationError: errorFor('dictation') };
  },
};

export function desktopTools(library, publish) {
  return (name, args) => callGraphTool(desktopHost, name, args, {
    read: () => library.value,
    import(name, graph) {
      const entry = library.import(name, graph);
      publish();
      return entry;
    },
    save(id, revision, graph) {
      const entry = library.save(id, revision, graph);
      publish();
      return entry;
    },
  });
}
