const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('eosBridge', {
  platform: process.platform,
  chooseCaptureDirectory: defaultPath => ipcRenderer.invoke('capture:choose-directory', defaultPath),
});
