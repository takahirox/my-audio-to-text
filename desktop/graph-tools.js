import { desktopNodeTypes, planGraph } from './graph.js';
import { callGraphTool } from '../extension/graph-tools.js';

export const desktopHost = {
  name: 'desktop', types: desktopNodeTypes, modes: ['Run graphs', 'global shortcut or tray'],
  execution(graph) {
    let error = null;
    try { planGraph(graph, 'desktop'); } catch (failure) { error = failure.message; }
    return { liveError: error, dictationError: error };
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
