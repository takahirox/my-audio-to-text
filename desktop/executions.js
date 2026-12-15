import { DesktopSession } from './session.js';
import { planGraph } from './graph.js';

// Keep the most recent output for each graph, including after Stop. Only
// live IDs can receive callbacks or control a session.
export class DesktopExecutions {
  graphs = new Map();
  active = new Map();

  constructor(library, options) {
    this.library = library;
    this.options = options;
  }

  start(graphId) {
    if (typeof graphId !== 'string') throw Error('Choose a saved graph.');
    const previous = this.graphs.get(graphId);
    if (this.closed || previous?.controller.current) return;
    const entry = this.library.lookup(graphId);
    if (entry.kind === 'subgraph') throw Error('Choose a parent graph to run.');
    const record = { graphId, name: entry.name, items: new Map(), audio: new Map(), status: new Map() };
    const controller = new DesktopSession({
      ...this.options,
      onChange: state => {
        if (state.id && !record.id) {
          record.id = state.id;
          this.active.set(state.id, record);
        }
        if (state.phase === 'idle') this.active.delete(record.id);
        this.options.onChange(record);
      },
      onDisplay: item => {
        record.items.set(JSON.stringify([item.node, item.port]), item);
        this.options.onDisplay({ ...item, id: record.id });
      },
    });
    record.controller = controller;
    let plan;
    try {
      plan = structuredClone(planGraph(entry.graph, 'desktop', this.library.value.graphs));
      this.options.checkModels?.(plan.modelKeys);
    } catch (error) {
      // A rejected Start has no execution of its own. Keep the last output.
      if (!previous) this.graphs.set(graphId, record);
      (previous || record).controller.update({ error: error.message });
      return;
    }
    this.graphs.delete(graphId);
    this.graphs.set(graphId, record);
    return controller.start(plan);
  }

  toggle(graphId) {
    const controller = this.graphs.get(graphId)?.controller;
    return controller?.current ? controller.toggle() : this.start(graphId);
  }

  views() {
    return Array.from(this.graphs.values(), ({ graphId, id, name, controller, items, status, preparation }) => ({
      graphId, name, execution: id,
      session: { ...controller.state, modelKeys: controller.current?.plan.modelKeys || [] },
      items: [...items.values()], nodeStatus: [...status.values()], preparation,
    }));
  }

  quit() {
    this.closed = true;
    return Promise.allSettled(Array.from(this.active.values(), record => record.controller.cancel()));
  }
}
