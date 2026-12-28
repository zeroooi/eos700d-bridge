const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('eosBridge', {
  chooseCaptureDirectory: defaultPath => ipcRenderer.invoke('capture:choose-directory', defaultPath),
});
