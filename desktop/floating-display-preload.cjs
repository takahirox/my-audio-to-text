const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('floatingDisplay', {
  reportHeight: (width, height) => ipcRenderer.send('floating-display:height', width, height),
  close: () => ipcRenderer.send('floating-display:close'),
  onUpdate: callback => ipcRenderer.on('floating-display:update', (_event, update) => callback(update)),
});
