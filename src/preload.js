const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clipAPI', {
  getHistory: () => ipcRenderer.invoke('history:get'),
  copyItem: (id, options) => ipcRenderer.invoke('item:copy', id, options),
  deleteItem: (id) => ipcRenderer.invoke('item:delete', id),
  favoriteItem: (id) => ipcRenderer.invoke('item:favorite', id),
  updateFavorite: (id, meta) => ipcRenderer.invoke('item:favoriteMeta', id, meta),
  pinItem: (id) => ipcRenderer.invoke('item:pin', id),
  previewImage: (id) => ipcRenderer.invoke('preview:image', id),
  startImageDrag: (ids) => ipcRenderer.send('drag:images', ids),
  copyGroup: (ids, options) => ipcRenderer.invoke('group:copy', ids, options),
  pasteSelection: (text, options) => ipcRenderer.invoke('text:pasteSelection', text, options),
  copyAI: (ids, mode) => ipcRenderer.invoke('ai:copy', ids, mode),
  hideWindow: () => ipcRenderer.send('window:hide-now'),
  pauseCapture: (paused) => ipcRenderer.invoke('capture:pause', paused),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  getTrashCount: () => ipcRenderer.invoke('trash:count'),
  restoreTrash: () => ipcRenderer.invoke('trash:restore'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  syncFavorites: () => ipcRenderer.invoke('favorites:sync-now'),
  loginFavorites: () => ipcRenderer.invoke('favorites:login'),
  logoutFavorites: () => ipcRenderer.invoke('favorites:logout'),
  onHistoryChanged: (callback) => {
    ipcRenderer.on('history:changed', (_event, items) => callback(items));
  },
  onTrashChanged: (callback) => {
    ipcRenderer.on('trash:changed', (_event, count) => callback(count));
  },
  onCapturePaused: (callback) => {
    ipcRenderer.on('capture:paused', (_event, paused) => callback(paused));
  },
  onOpenSettings: (callback) => {
    ipcRenderer.on('settings:open', () => callback());
  },
  onWindowShowed: (callback) => {
    ipcRenderer.on('window:showed', () => callback());
  },
  onFavoriteSyncStatus: (callback) => {
    ipcRenderer.on('favorites:sync-status', (_event, status) => callback(status));
  },
  createFavorite: (data) => ipcRenderer.invoke('item:create-favorite', data)
});
