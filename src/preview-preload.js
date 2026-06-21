const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('previewAPI', {
  close: () => ipcRenderer.invoke('preview:close'),
  copy: (id) => ipcRenderer.invoke('preview:copy', id),
  onItem: (callback) => {
    ipcRenderer.on('preview:item', (_event, item) => callback(item));
  }
});
