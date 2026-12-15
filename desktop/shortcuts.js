import { planGraph } from './graph.js';

function combination(value) {
  if (typeof value !== 'string' || value.length > 64) throw Error('Enter a supported key combination.');
  if (!value.trim()) return '';
  const parts = value.trim().split('+'), key = parts.pop();
  const order = ['Control', 'Alt', 'Shift', 'Super'];
  if (!/^(?:[A-Z0-9]|F(?:[1-9]|1[0-2]))$/.test(key) || parts.length < 2
      || new Set(parts).size !== parts.length || parts.some(part => !order.includes(part))) {
    throw Error('Use at least two distinct modifiers (Control, Alt, Shift, Super) and a letter, digit, or F1–F12.');
  }
  return [...order.filter(part => parts.includes(part)), key].join('+');
}

export class GraphShortcuts {
  bindings = new Map();
  errors = new Map();
  sequence = 0;
  pending = Promise.resolve();

  constructor(library, target, toggle) {
    Object.assign(this, { library, target, toggle });
  }

  async restore() {
    for (const [id, value] of Object.entries(this.library.value.shortcuts)) {
      try { await this.change(id, value, 'restore'); }
      catch { /* Report each conflict on its own graph. */ }
    }
  }

  change(id, value, action = 'save') {
    const operation = this.pending.then(() => this.apply(id, value, action));
    this.pending = operation.catch(error => { this.errors.set(id, error.message); });
    return operation;
  }

  async apply(id, value, action) {
    const entry = this.library.lookup(id);
    if (entry.kind === 'subgraph' || entry.id !== id) throw Error('Choose a parent graph.');
    const key = combination(value);
    if (key) {
      if (action === 'save') planGraph(entry.graph, 'desktop', this.library.value.graphs);
      for (const [other, shortcut] of Object.entries(this.library.value.shortcuts)) {
        if (other === id) continue;
        let assigned;
        try { assigned = combination(shortcut); }
        catch { continue; } // An invalid legacy binding must not disable other graphs.
        if (assigned === key) {
          throw Error(`Already assigned to ${this.library.lookup(other).name}. Remove that shortcut first.`);
        }
      }
    }
    const previous = this.bindings.get(id);
    if (key !== (previous?.key || '')) {
      // Register the replacement before touching the saved mapping. Native
      // registration itself keeps the previous grab on conflict.
      await this.target.request('set-shortcut', id, key);
    }
    try {
      if (action === 'delete') this.library.remove(id);
      else if (action === 'save') this.library.shortcut(id, key);
    } catch (error) {
      if (key !== (previous?.key || '')) {
        try {
          await this.target.request('set-shortcut', id, previous?.key || '');
          if (previous) await this.refresh(id);
        } catch (failure) { this.bindings.delete(id); throw failure; }
      }
      throw error;
    }
    this.errors.delete(id);
    if (!key) this.bindings.delete(id);
    else {
      this.bindings.set(id, { key });
      await this.refresh(id);
    }
  }

  async refresh(id) {
    const binding = this.bindings.get(id);
    if (!binding) return;
    binding.context = ++this.sequence;
    await this.target.request('shortcut-context', id, binding.context);
  }

  release(key, context) {
    for (const [id, binding] of this.bindings) {
      if (key === binding.key && context === binding.context) {
        this.toggle(id);
        return;
      }
    }
  }

  lost() {
    for (const id of this.bindings.keys()) this.errors.set(id, 'Shortcut released. Save it again to register.');
    this.bindings.clear();
  }
}
