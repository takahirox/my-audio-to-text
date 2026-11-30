const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('floatingDisplay', {
  onUpdate: callback => ipcRenderer.on('floating-display:update', (_event, update) => callback(update)),
});
