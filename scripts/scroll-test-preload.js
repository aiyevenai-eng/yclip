const { contextBridge } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

let hideCalls = 0;

function fileUrl(filePath) {
  return filePath ? pathToFileURL(filePath).toString() : '';
}

function loadItems() {
  const dataPath = path.join(process.env.HOME, 'Library/Application Support/yclip/clipboard-history.json');
  const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  const pinnedIds = new Set(Array.isArray(data.pinnedIds) ? data.pinnedIds : []);
  return (data.history || []).map((item) => ({
    id: item.id,
    signature: item.signature,
    kind: item.kind,
    title: item.title,
    text: item.text,
    html: item.html,
    groupText: item.groupText,
    groupCount: item.groupItems?.length || 0,
    groupImages: (item.groupItems || [])
      .filter((entry) => entry.imagePath)
      .map((entry) => ({
        imageUrl: fileUrl(entry.imagePath),
        thumbnailUrl: fileUrl(entry.thumbnailPath || entry.imagePath),
        imageSize: entry.imageSize
      })),
    imageUrl: fileUrl(item.imagePath),
    thumbnailUrl: fileUrl(item.thumbnailPath || item.imagePath),
    imageSize: item.imageSize,
    createdAt: item.createdAt,
    usedAt: item.usedAt,
    source: item.source,
    tags: item.tags,
    favorite: item.favorite,
    pinned: pinnedIds.has(item.id)
  }));
}

contextBridge.exposeInMainWorld('clipAPI', {
  getHistory: async () => loadItems(),
  copyItem: async () => true,
  deleteItem: async () => true,
  favoriteItem: async () => true,
  pinItem: async () => true,
  previewImage: async () => true,
  startImageDrag: () => {},
  copyGroup: async () => true,
  copyAI: async () => '',
  hideWindow: async () => {
    hideCalls += 1;
    return true;
  },
  getHideCount: async () => hideCalls,
  pauseCapture: async (paused) => paused,
  clearHistory: async () => 0,
  getTrashCount: async () => 0,
  restoreTrash: async () => 0,
  getSettings: async () => ({ defaultView: 'list', launchAtLogin: false, shortcuts: [] }),
  saveSettings: async () => ({ ok: true }),
  onHistoryChanged: () => {},
  onTrashChanged: () => {},
  onCapturePaused: () => {},
  onOpenSettings: () => {}
});
