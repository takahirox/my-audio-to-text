import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { GraphLibraryState } from './library-state.js';

export const DEFAULT_SHORTCUT = 'Control+Alt+Shift+D';

export class DesktopLibrary extends GraphLibraryState {
  constructor(path, defaultShortcut = DEFAULT_SHORTCUT) {
    super(() => {
      try {
        const value = JSON.parse(readFileSync(path, 'utf8'));
        if (value === null) throw Error('Missing library data.');
        return value;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw Error('Desktop library could not be read. The original file was preserved.', { cause: error });
      }
    }, value => {
      const temp = `${path}.tmp`;
      writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, path);
    }, { shortcut: defaultShortcut });
  }

  shortcut(shortcut) { this.write({ ...this.value, shortcut }); }
}
