import { callGraphTool, extensionHost, graphTools } from './graph-tools.js';
import { readLibrary } from './graph-library.js';

// Only the extension's Graph Library page calls this. Same-document writes
// don't fire a storage event, so refresh through the page's normal handler.
export async function registerGraphTools(page, store, refresh) {
  try {
    if (page.location.protocol !== 'chrome-extension:' || page.location.pathname !== '/extension/graph-library.html') return false;
    const context = page.modelContext;
    if (typeof context?.registerTool !== 'function') return false;
    const library = {
      read: () => readLibrary(store.storage),
      async import(name, graph, revision) {
        const next = await store.import(graph, name, revision);
        refresh();
        return next.graphs.at(-1);
      },
      async save(id, revision, graph) {
        const next = await store.save(id, revision, graph);
        refresh();
        return next.graphs.find(entry => entry.id === id);
      },
    };
    for (const tool of graphTools) {
      await context.registerTool({
        ...tool,
        execute: args => callGraphTool(extensionHost, tool.name, args, library),
      });
    }
    return true;
  } catch {
    // Experimental API disabled or unsupported on this origin.
    return false;
  }
}
