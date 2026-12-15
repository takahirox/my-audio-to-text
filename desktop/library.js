import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { GraphLibraryState } from './library-state.js';

export const DEFAULT_SHORTCUT = 'Control+Alt+Shift+D';

export class DesktopLibrary extends GraphLibraryState {
  constructor(path, defaultShortcut = DEFAULT_SHORTCUT) {
    let original;
    super(() => {
      try {
        const data = readFileSync(path, 'utf8');
        const value = JSON.parse(data);
        const parents = value.graphs.filter(entry => entry.kind !== 'subgraph').map(entry => entry.id);
        const ids = value.graphs.map(entry => entry.id);
        if (!parents.includes(value.selected) || ids.some(id => typeof id !== 'string' || !id)
            || new Set(ids).size !== ids.length) {
          throw Error('Invalid graph identity or selection.');
        }
        if (value.version === 1 && typeof value.shortcut === 'string' && !('shortcuts' in value)) {
          original = data;
          const { shortcut, ...library } = value;
          return { ...library, version: 2, shortcuts: shortcut ? { [value.selected]: shortcut } : {} };
        }
        if (value.version !== 2 || !value.shortcuts || typeof value.shortcuts !== 'object' || Array.isArray(value.shortcuts)
            || Object.entries(value.shortcuts).some(([id, key]) => !parents.includes(id) || typeof key !== 'string')) {
          throw Error('Invalid shortcut mappings.');
        }
        return value;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw Error('Desktop library could not be read. The original file was preserved.', { cause: error });
      }
    }, value => {
      const temp = `${path}.tmp`;
      writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, path);
    }, id => ({ shortcuts: { [id]: defaultShortcut } }), 2);
    if (original) {
      const backup = `${path}.v1`;
      try { writeFileSync(backup, original, { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      this.write(this.value);
    }
  }

  shortcut(id, value) {
    if (typeof id !== 'string' || this.lookup(id).kind === 'subgraph') throw Error('Choose a parent graph.');
    const shortcuts = { ...this.value.shortcuts, [id]: value };
    if (!value) delete shortcuts[id];
    this.write({ ...this.value, shortcuts });
  }

  remove(id) {
    if (typeof id !== 'string' || this.lookup(id).kind === 'subgraph') throw Error('Choose a parent graph.');
    const graphs = this.value.graphs.filter(entry => entry.id !== id);
    const selected = this.value.selected === id ? graphs.find(entry => entry.kind !== 'subgraph')?.id : this.value.selected;
    if (!selected) throw Error('Keep at least one parent graph.');
    const shortcuts = { ...this.value.shortcuts };
    delete shortcuts[id];
    this.write({ ...this.value, graphs, selected, shortcuts });
  }
}
