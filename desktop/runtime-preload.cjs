const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('runtimeHost', {
  onCommand: callback => ipcRenderer.on('runtime:command', (_event, command) => callback(command)),
  ready: () => ipcRenderer.send('runtime:ready'),
  respond: result => ipcRenderer.send('runtime:response', result),
  insert: (id, text) => ipcRenderer.invoke('runtime:insert', id, text),
  failure: (id, message) => ipcRenderer.send('runtime:failure', id, message),
  captureState: (id, capturing, message) => ipcRenderer.send('runtime:capture-state', id, capturing, message),
  display: (id, node, port, item, provisional) => ipcRenderer.send('runtime:display', id, node, port, item, provisional),
  floatingDisplay: (id, nodeId, text) => ipcRenderer.send('runtime:floating-display', id, nodeId, text),
  microphone: id => ipcRenderer.invoke('runtime:microphone', id),
  playbackStart: id => ipcRenderer.invoke('runtime:playback-start', id),
  playbackStop: id => ipcRenderer.invoke('runtime:playback-stop', id),
  onPlaybackAudio: callback => {
    const listener = (_event, id, pcm) => {
      try { callback(id, pcm); }
      finally { ipcRenderer.send('runtime:playback-ack', id); }
    };
    ipcRenderer.on('runtime:playback-audio', listener);
    return () => ipcRenderer.removeListener('runtime:playback-audio', listener);
  },
  observeSelection: id => ipcRenderer.invoke('runtime:observe-selection', id),
  onSelection: callback => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('runtime:selection', listener);
    return () => ipcRenderer.removeListener('runtime:selection', listener);
  },
  status: (...args) => ipcRenderer.send('runtime:status', ...args),
  actions: (...args) => ipcRenderer.send('runtime:actions', ...args),
  audio: (...args) => ipcRenderer.send('runtime:audio', ...args),
  preparation: (...args) => ipcRenderer.send('runtime:preparation', ...args),
  modelProgress: (...args) => ipcRenderer.send('runtime:model-progress', ...args),
});
