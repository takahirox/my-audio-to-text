const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('indicator', {
  onUpdate: callback => ipcRenderer.on('indicator:update', (_event, view) => callback(view)),
  press: (id, node) => ipcRenderer.invoke('indicator:press', id, node),
  stop: id => ipcRenderer.send('indicator:stop', id),
  dismiss: id => ipcRenderer.send('indicator:dismiss', id),
});
