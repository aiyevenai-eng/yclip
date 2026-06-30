const { app, BrowserWindow, clipboard, globalShortcut, ipcMain, Menu, nativeImage, screen, Tray } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { pathToFileURL } = require('url');

const MAX_ITEMS = 1000;
const POLL_MS = 650;
const HIDDEN_POLL_MS = 2500;
const COPY_WINDOW_POLL_MS = 250;
const MIN_WINDOW_WIDTH = 640;
const MIN_WINDOW_HEIGHT = 620;
const THUMBNAIL_MAX_WIDTH = 640;
const THUMBNAIL_MIN_WIDTH = 480;
const FALLBACK_SHORTCUTS = ['Alt+Space', 'CommandOrControl+Shift+V'];

let mainWindow;
let previewWindow;
let tray;
let history = [];
let trash = [];
let pinnedIds = new Set();
let lastSignature = '';
let lastPollQuickCheck = '';

let ignoredClipboardSignatures = new Set();
let ignoredClipboardTexts = new Set();
let ignoredClipboardFileKeys = new Set();
let pollTimer;
let capturePaused = false;
let pendingHistoryBroadcast = false;
let copyMonitorProcess;
let copyMonitorReady = false;
let copyMonitorUnavailable = false;

let internalClipboardWriteUntil = 0;
let previousAppBundleId = '';
let blurHideTimer;
let boundsSaveTimer;
let pendingHideTimer;
let ignoreClipboardUntil = 0;
let suppressBlurHideUntil = 0;
let settings = {
  shortcuts: ['Alt+Space', 'CommandOrControl+Shift+V', 'Control+Q'],
  launchAtLogin: false,
  defaultView: 'list',
  windowBounds: null
};
let registeredShortcuts = [];
const MAIN_WINDOW_TOP_LEVEL = 'screen-saver';

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  // Give the existing instance 2s to respond (show its window).
  // If the socket is stale / process is hung, Electron will have already
  // failed the IPC and we just exit — the user can try again.
  setTimeout(() => app.exit(0), 2000);
}

function dataPath() {
  return path.join(app.getPath('userData'), 'clipboard-history.json');
}

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function assetsDir() {
  return path.join(app.getPath('userData'), 'clipboard-assets');
}

function normalizeText(text) {
  return String(text || '').replace(/\r\n/g, '\n').trim();
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function truncate(value, max = 220) {
  const text = normalizeText(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function detectKind(text, html, image) {
  if (image && !image.isEmpty()) return 'image';
  const value = normalizeText(text);
  if (!value && html) return 'html';
  if (/^https?:\/\/\S+$/i.test(value)) return 'link';
  if (/^\/.+|^~\/.+/.test(value)) return 'path';
  if (/^\s*[{[]/.test(value)) return 'code';
  if (/^(const|let|var|function|class|import|export|def|SELECT|CREATE|async|interface|type)\b/m.test(value)) return 'code';
  return 'text';
}

function kindLabel(kind) {
  return {
    text: '文本',
    code: '代码',
    link: '链接',
    image: '图片',
    html: 'HTML',
    path: '路径',
    group: '组合'
  }[kind] || kind;
}

function loadHistory() {
  try {
    const raw = fs.readFileSync(dataPath(), 'utf8');
    const parsed = JSON.parse(raw);
    history = Array.isArray(parsed.history) ? parsed.history : [];
    trash = Array.isArray(parsed.trash) ? parsed.trash : [];
    pinnedIds = new Set(Array.isArray(parsed.pinnedIds) ? parsed.pinnedIds : []);
    migrateImageDataToFiles();
    hydrateImageSizes();
    removeMalformedImageTextGroups();
  } catch {
    history = [];
    trash = [];
    pinnedIds = new Set();
  }
}

function saveHistory() {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(dataPath(), JSON.stringify({ history, trash, pinnedIds: [...pinnedIds] }, null, 2));
}

function moveItemsToTrash(items, reason = 'delete') {
  const deletedAt = new Date().toISOString();
  const existing = new Set(trash.map((item) => item.id));
  const moved = items
    .filter(Boolean)
    .map((item) => ({ ...item, deletedAt, deleteReason: reason }))
    .filter((item) => {
      if (existing.has(item.id)) return false;
      existing.add(item.id);
      return true;
    });
  if (!moved.length) return 0;
  trash = [...moved, ...trash].slice(0, 1000);
  return moved.length;
}

function restoreAllTrash() {
  const restored = trash.map(({ deletedAt, deleteReason, ...item }) => item);
  if (!restored.length) return 0;
  const activeIds = new Set(history.map((item) => item.id));
  history = [...restored.filter((item) => !activeIds.has(item.id)), ...history].slice(0, MAX_ITEMS);
  trash = [];
  return restored.length;
}

function dataUrlToBuffer(dataUrl) {
  const match = /^data:image\/\w+;base64,(.+)$/.exec(dataUrl || '');
  return match ? Buffer.from(match[1], 'base64') : null;
}

function writeImageAssets(signature, image) {
  fs.mkdirSync(assetsDir(), { recursive: true });
  const imagePath = path.join(assetsDir(), `${signature}.png`);
  const thumbnailPath = path.join(assetsDir(), `${signature}-thumb.png`);
  const imageWidth = image.getSize().width;
  fs.writeFileSync(imagePath, image.toPNG());
  fs.writeFileSync(thumbnailPath, image.resize({ width: Math.min(THUMBNAIL_MAX_WIDTH, imageWidth), quality: 'best' }).toPNG());
  return { imagePath, thumbnailPath };
}

function imageSizeFromPath(imagePath) {
  if (!imagePath || !fs.existsSync(imagePath)) return null;
  const image = nativeImage.createFromPath(imagePath);
  if (!image || image.isEmpty()) return null;
  const size = image.getSize();
  return size.width && size.height ? size : null;
}

function refreshThumbnailIfNeeded(item) {
  if (!item.imagePath || !fs.existsSync(item.imagePath)) return false;
  const sourceSize = imageSizeFromPath(item.imagePath);
  if (!sourceSize?.width || sourceSize.width <= THUMBNAIL_MIN_WIDTH) return false;

  const currentSize = imageSizeFromPath(item.thumbnailPath);
  if (currentSize?.width >= Math.min(THUMBNAIL_MIN_WIDTH, sourceSize.width)) return false;

  fs.mkdirSync(assetsDir(), { recursive: true });
  const thumbnailPath = item.thumbnailPath || path.join(assetsDir(), `${item.signature || hash(item.imagePath)}-thumb.png`);
  const image = nativeImage.createFromPath(item.imagePath);
  if (!image || image.isEmpty()) return false;

  fs.writeFileSync(thumbnailPath, image.resize({ width: Math.min(THUMBNAIL_MAX_WIDTH, sourceSize.width), quality: 'best' }).toPNG());
  item.thumbnailPath = thumbnailPath;
  return true;
}

function hydrateImageSizes() {
  let changed = false;
  const hydrateItem = (item) => {
    if (item.imagePath && (!item.imageSize?.width || !item.imageSize?.height)) {
      const size = imageSizeFromPath(item.imagePath);
      if (size) {
        item.imageSize = size;
        changed = true;
      }
    }
    if (refreshThumbnailIfNeeded(item)) changed = true;
    if (Array.isArray(item.groupItems)) item.groupItems.forEach(hydrateItem);
  };
  history.forEach(hydrateItem);
  trash.forEach(hydrateItem);
  if (changed) saveHistory();
}

function migrateImageDataToFiles() {
  let changed = false;
  history = history.map((item) => {
    if (!item.imageData || item.imagePath) return item;
    const imageBuffer = dataUrlToBuffer(item.imageData);
    if (!imageBuffer) return item;
    fs.mkdirSync(assetsDir(), { recursive: true });
    const key = item.signature || hash(item.imageData);
    const imagePath = path.join(assetsDir(), `${key}.png`);
    const thumbnailPath = path.join(assetsDir(), `${key}-thumb.png`);
    fs.writeFileSync(imagePath, imageBuffer);
    const thumbBuffer = dataUrlToBuffer(item.thumbnailData) || imageBuffer;
    fs.writeFileSync(thumbnailPath, thumbBuffer);
    changed = true;
    const { imageData, thumbnailData, ...rest } = item;
    return { ...rest, imagePath, thumbnailPath };
  });
  if (changed) saveHistory();
}

function removeMalformedImageTextGroups() {
  const before = history.length;
  history = history.filter((item) => {
    if (item.kind !== 'group' || item.source !== 'group') return true;
    const text = normalizeText(item.groupText || item.text || '');
    const hasOnlyImagePlaceholders = /^\d+\.\n\[(?:图片|Image)(?:[\s\d,图片]*)?\]/.test(text);
    const hasImageEntries = (item.groupItems || []).some((entry) => entry.kind === 'image' || entry.kind === 'imageGroup');
    return !(hasOnlyImagePlaceholders && hasImageEntries);
  });
  if (history.length !== before) saveHistory();
}

function fileUrl(filePath) {
  return filePath ? pathToFileURL(filePath).toString() : '';
}

function appleScriptString(value) {
  return `"${String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function escapePlistString(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildFilePathsPlist(filePaths) {
  const items = filePaths.map((file) => `\t<string>${escapePlistString(file)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<array>
${items}
</array>
</plist>`;
}

function fileListKey(files) {
  return uniqueExistingImageFiles(files).join('\n');
}

function unescapePlistString(value) {
  return String(value || '')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function readClipboardFileList() {
  try {
    const buffer = clipboard.readBuffer('NSFilenamesPboardType');
    const xml = buffer?.length ? buffer.toString('utf8') : '';
    const files = [...xml.matchAll(/<string>([\s\S]*?)<\/string>/g)]
      .map((match) => unescapePlistString(match[1]))
      .filter(Boolean);
    return files.length ? files : [];
  } catch {
    return [];
  }
}

function isIgnoredFileClipboard() {
  const files = readClipboardFileList();
  if (!files.length) return false;
  const key = fileListKey(files);
  return Boolean(key && ignoredClipboardFileKeys.has(key));
}

function loadSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    settings = {
      shortcuts: Array.isArray(parsed.shortcuts) && parsed.shortcuts.length ? parsed.shortcuts : settings.shortcuts,
      launchAtLogin: Boolean(parsed.launchAtLogin),
      defaultView: parsed.defaultView === 'gallery' ? 'gallery' : 'list',
      windowBounds: normalizeWindowBounds(parsed.windowBounds)
    };
  } catch {
    settings = {
      shortcuts: ['Alt+Space', 'CommandOrControl+Shift+V', 'Control+Q'],
      launchAtLogin: false,
      defaultView: 'list',
      windowBounds: null
    };
  }
}

function saveSettings() {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
}

function normalizeWindowBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const width = Math.round(Number(bounds.width));
  const height = Math.round(Number(bounds.height));
  const x = Math.round(Number(bounds.x));
  const y = Math.round(Number(bounds.y));
  if (![x, y, width, height].every(Number.isFinite)) return null;
  return {
    x,
    y,
    width: Math.max(MIN_WINDOW_WIDTH, width),
    height: Math.max(MIN_WINDOW_HEIGHT, height)
  };
}

function boundsFitDisplay(bounds) {
  if (!bounds) return false;
  const displays = screen.getAllDisplays();
  return displays.some((display) => {
    const area = display.workArea;
    const horizontal = bounds.x < area.x + area.width - 80 && bounds.x + bounds.width > area.x + 80;
    const vertical = bounds.y < area.y + area.height - 80 && bounds.y + bounds.height > area.y + 80;
    return horizontal && vertical;
  });
}

function saveMainWindowBounds() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
  const nextBounds = normalizeWindowBounds(mainWindow.getBounds());
  if (!nextBounds) return;
  settings.windowBounds = nextBounds;
  saveSettings();
}

function queueMainWindowBoundsSave() {
  clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(saveMainWindowBounds, 250);
}

function applyLaunchAtLogin() {
  app.setLoginItemSettings({
    openAtLogin: settings.launchAtLogin,
    openAsHidden: true
  });
}

function registerConfiguredShortcuts(shortcuts = settings.shortcuts) {
  registeredShortcuts.forEach((shortcut) => globalShortcut.unregister(shortcut));
  registeredShortcuts = [];

  const failed = [];
  const requestedShortcuts = shortcuts.map((item) => String(item || '').trim()).filter(Boolean);
  const requestedSet = new Set(requestedShortcuts);
  const uniqueShortcuts = [...new Set([...(requestedShortcuts.length ? requestedShortcuts : []), ...FALLBACK_SHORTCUTS])];
  uniqueShortcuts.forEach((shortcut) => {
    const ok = globalShortcut.register(shortcut, toggleWindow);
    if (ok) registeredShortcuts.push(shortcut);
    else if (requestedSet.has(shortcut)) failed.push(shortcut);
  });
  return failed;
}

let blockCaptureUntil = 0; // set only when AutoGLM's nothing-selected save-step is detected
let copyWindowStartTime = 0;
let clipboardSigAtCopy = null; // clipboard signature 30ms after COPY (user's actual selection)
let pendingCopyQuickCheck = null; // quickCheck at 30ms, for poll filtering
let copyGestureSeq = 0;
const USER_COPY_WINDOW_MS = 3000;

function currentQuickCheck() {
  const text = normalizeText(clipboard.readText());
  const html = clipboard.readHTML();
  const image = clipboard.readImage();
  const hasImage = image && !image.isEmpty();
  const imageSize = hasImage ? image.getSize() : null;
  return `${text}||${html.length}||${hasImage ? `${imageSize.width}x${imageSize.height}` : ''}`;
}

function markUserCopyGesture() {
  const seq = ++copyGestureSeq;
  copyWindowStartTime = Date.now();
  clipboardSigAtCopy = null;
  pendingCopyQuickCheck = null;
  scheduleClipboardPoll(COPY_WINDOW_POLL_MS);

  // 30ms: long enough for the app to write user's selection to clipboard,
  // but far too short for any cloud voice recognition to complete.
  setTimeout(() => {
    if (copyGestureSeq !== seq) return;
    const qc = currentQuickCheck();
    const sig = currentClipboardSignature();
    if (!sig || qc === lastPollQuickCheck) {
      // Clipboard unchanged → AutoGLM save-gesture, nothing selected → block captures
      // for the voice-write window so the incoming voice text isn't recorded
      blockCaptureUntil = Date.now() + USER_COPY_WINDOW_MS;
    } else {
      // Clipboard changed → real user copy → lock in this content
      clipboardSigAtCopy = sig;
      pendingCopyQuickCheck = qc;
    }
  }, 30);
}

function markUserPasteGesture() {
  copyGestureSeq++; // invalidate any pending setTimeout

  if (clipboardSigAtCopy !== null) {
    const currentSig = currentClipboardSignature();
    if (currentSig !== clipboardSigAtCopy) {
      // Clipboard changed between our snapshot and now → AutoGLM wrote voice text
      // Undo any text items captured during this copy window
      const windowStart = copyWindowStartTime;
      const before = history.length;
      history = history.filter(
        (item) => item.kind === 'image' || new Date(item.createdAt).getTime() < windowStart
      );
      if (history.length < before) {
        lastSignature = history[0]?.signature || '';
        saveHistory();
        broadcast();
      }
    }
  }

  clipboardSigAtCopy = null;
  pendingCopyQuickCheck = null;
  copyWindowStartTime = 0;
}

function markInternalClipboardWrite(duration = 5000) {
  internalClipboardWriteUntil = Math.max(internalClipboardWriteUntil, Date.now() + duration);
}

function shouldAcceptClipboardCapture() {
  if (!copyMonitorReady) return true;
  if (Date.now() < internalClipboardWriteUntil) return true;
  // Captures are accepted by default — e.g. clicking a "Copy" button in an app
  // never sends a Cmd+C keystroke, so it must not require one. Only the narrow
  // window right after a detected AutoGLM nothing-selected save-step is blocked.
  return Date.now() >= blockCaptureUntil;
}

function startCopyMonitor() {
  if (copyMonitorUnavailable) return;
  if (copyMonitorProcess) return;
  const helperBinaryPath = path.join(__dirname, 'helpers', 'copy-monitor');
  const helperScriptPath = path.join(__dirname, 'helpers', 'copy-monitor.swift');
  const command = fs.existsSync(helperBinaryPath) ? helperBinaryPath : '/usr/bin/swift';
  const args = fs.existsSync(helperBinaryPath) ? [] : [helperScriptPath];
  if (!fs.existsSync(helperBinaryPath) && !fs.existsSync(helperScriptPath)) return;

  copyMonitorProcess = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  copyMonitorProcess.stdout.on('data', (chunk) => {
    String(chunk || '').split(/\r?\n/).forEach((line) => {
      const value = line.trim();
      if (!value) return;
      if (value === 'READY') copyMonitorReady = true;

      if (value === 'UNAVAILABLE') {
        copyMonitorReady = false;
        copyMonitorUnavailable = true;
      }
      if (value === 'COPY' || value === 'CUT') markUserCopyGesture();
      if (value === 'PASTE') markUserPasteGesture();
    });
  });
  copyMonitorProcess.on('exit', () => {
    copyMonitorProcess = null;
    copyMonitorReady = false;
    if (copyMonitorUnavailable) return;
    setTimeout(startCopyMonitor, 1500);
  });
  copyMonitorProcess.on('error', () => {
    copyMonitorProcess = null;
    copyMonitorReady = false;
  });
}

function runAppleScript(script) {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 2500 }, (error, stdout) => {
      resolve(error ? '' : String(stdout || '').trim());
    });
  });
}

function runSwiftFileClipboard(files) {
  return new Promise((resolve) => {
    const helperPath = path.join(__dirname, 'helpers', 'multi-file-clipboard.swift');
    const helperBinaryPath = path.join(__dirname, 'helpers', 'multi-file-clipboard');
    const command = fs.existsSync(helperBinaryPath) ? helperBinaryPath : '/usr/bin/swift';
    const args = fs.existsSync(helperBinaryPath) ? files : [helperPath, ...files];
    execFile(command, args, { timeout: 5000 }, (error) => {
      resolve(!error);
    });
  });
}

async function rememberFrontmostApp() {
  const bundleId = await runAppleScript('tell application "System Events" to get bundle identifier of first application process whose frontmost is true');
  if (bundleId) previousAppBundleId = bundleId;
}

function pasteIntoPreviousApp() {
  const escapedBundleId = String(previousAppBundleId || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const activateLine = escapedBundleId ? `tell application id "${escapedBundleId}" to activate\n` : '';
  setTimeout(() => {
    runAppleScript(`${activateLine}delay 0.12\ntell application "System Events" to keystroke "v" using command down`);
  }, 140);
}

function centerMainWindowOnActiveDisplay() {
  if (!mainWindow) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  const bounds = mainWindow.getBounds();
  mainWindow.setBounds({
    x: Math.round(area.x + (area.width - bounds.width) / 2),
    y: Math.round(area.y + (area.height - bounds.height) / 2),
    width: bounds.width,
    height: bounds.height
  });
}

function restoreMainWindowBounds() {
  if (!mainWindow) return false;
  const bounds = normalizeWindowBounds(settings.windowBounds);
  if (!bounds || !boundsFitDisplay(bounds)) return false;
  mainWindow.setBounds(bounds);
  return true;
}

function prepareMainWindowForOverlay() {
  if (!mainWindow) return;
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWindow.setAlwaysOnTop(true, MAIN_WINDOW_TOP_LEVEL);
  restoreMainWindowBounds();
  centerMainWindowOnActiveDisplay();
}

function cancelPendingHide() {
  clearTimeout(blurHideTimer);
  clearTimeout(pendingHideTimer);
}

function hideMainWindow(options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  clearTimeout(pendingHideTimer);
  const saveBounds = options.saveBounds !== false;
  mainWindow.hide();
  if (saveBounds) queueMainWindowBoundsSave();
  scheduleClipboardPoll(HIDDEN_POLL_MS);
}

function scheduleHideMainWindow(delay = 0, options = {}) {
  clearTimeout(pendingHideTimer);
  pendingHideTimer = setTimeout(() => {
    pendingHideTimer = null;
    hideMainWindow(options);
  }, delay);
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  suppressBlurHideUntil = Date.now() + 1800;
  cancelPendingHide();
  app.show();
  app.focus({ steal: true });
  prepareMainWindowForOverlay();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.moveTop();
  mainWindow.focus();
  broadcast({ force: true });
  scheduleClipboardPoll(COPY_WINDOW_POLL_MS);
}

function restoreMainWindowAfterPreview() {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  clearTimeout(blurHideTimer);
  mainWindow.setAlwaysOnTop(true, MAIN_WINDOW_TOP_LEVEL);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function quitApp() {
  app.isQuitting = true;
  globalShortcut.unregisterAll();
  clearTimeout(pollTimer);
  if (copyMonitorProcess) {
    try { copyMonitorProcess.kill('SIGKILL'); } catch {}
    copyMonitorProcess = null;
  }
  app.quit();
  // Force exit if app.quit() hangs (e.g. window-all-closed isn't firing)
  setTimeout(() => process.exit(0), 800);
}

function createDockMenu() {
  if (!app.dock) return;
  app.dock.setMenu(
    Menu.buildFromTemplate([
      { label: 'Show yclip', click: toggleWindow },
      { type: 'separator' },
      { label: 'Quit yclip', click: quitApp }
    ])
  );
}

function createApplicationMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { label: 'Quit AI Clipboard', accelerator: 'Command+Q', click: quitApp }
        ]
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' }
        ]
      }
    ])
  );
}

function ignoreNextClipboardText(text, signature) {
  markInternalClipboardWrite();
  const normalized = normalizeText(text);
  if (signature) ignoredClipboardSignatures.add(signature);
  if (normalized) ignoredClipboardTexts.add(normalized);
  setTimeout(() => {
    if (signature) ignoredClipboardSignatures.delete(signature);
    if (normalized) ignoredClipboardTexts.delete(normalized);
  }, 5000);
}

function readClipboardItem() {
  if (Date.now() < ignoreClipboardUntil) return null;
  if (isIgnoredFileClipboard()) return null;

  const text = normalizeText(clipboard.readText());
  const html = clipboard.readHTML();
  const image = clipboard.readImage();
  const hasImage = image && !image.isEmpty();

  if (!text && !html && !hasImage) return null;

  const imageSize = hasImage ? image.getSize() : null;
  const quickCheck = `${text}||${html.length}||${hasImage ? `${imageSize.width}x${imageSize.height}` : ''}`;
  if (quickCheck === lastPollQuickCheck) return null;
  lastPollQuickCheck = quickCheck;
  const signature = hash([text, html, hasImage ? image.toDataURL() : ''].join('\n--clip--\n'));
  if (signature === lastSignature) return null;
  const imageAssets = hasImage ? writeImageAssets(signature, image) : {};
  const kind = detectKind(text, html, image);

  return {
    id: `${Date.now()}-${signature.slice(0, 8)}`,
    signature,
    kind,
    title: text ? truncate(text, 80) : hasImage ? 'Image from clipboard' : 'HTML fragment',
    text,
    html: html || '',
    imagePath: imageAssets.imagePath || '',
    thumbnailPath: imageAssets.thumbnailPath || '',
    imageSize,
    createdAt: new Date().toISOString(),
    usedAt: new Date().toISOString(),
    source: 'clipboard',
    tags: inferTags(text, kind),
    favorite: false
  };
}

function currentClipboardSignature() {
  const text = normalizeText(clipboard.readText());
  const html = clipboard.readHTML();
  const image = clipboard.readImage();
  const hasImage = image && !image.isEmpty();
  if (!text && !html && !hasImage) return '';
  return hash([text, html, hasImage ? image.toDataURL() : ''].join('\n--clip--\n'));
}

function inferTags(text, kind) {
  const tags = new Set([kind]);
  const value = normalizeText(text).toLowerCase();
  if (value.includes('todo') || value.includes('fixme')) tags.add('task');
  if (value.includes('http')) tags.add('url');
  if (value.includes('error') || value.includes('exception')) tags.add('debug');
  if (value.length > 800) tags.add('long');
  return [...tags].slice(0, 4);
}

function addItem(item) {
  if (!item || item.signature === lastSignature) return;
  const normalizedItemText = normalizeText(item.text || item.html || '');
  if (normalizedItemText && ignoredClipboardTexts.has(normalizedItemText)) {
    ignoredClipboardTexts.delete(normalizedItemText);
    ignoredClipboardSignatures.delete(item.signature);
    lastSignature = item.signature;
    return;
  }
  if (ignoredClipboardSignatures.has(item.signature)) {
    ignoredClipboardSignatures.delete(item.signature);
    lastSignature = item.signature;
    return;
  }
  lastSignature = item.signature;

  const existingIndex = history.findIndex((entry) => entry.signature === item.signature);
  if (existingIndex >= 0) {
    history[existingIndex].usedAt = new Date().toISOString();
    history = [history[existingIndex], ...history.filter((_, index) => index !== existingIndex)];
  } else {
    history = [item, ...history].slice(0, MAX_ITEMS);
  }

  saveHistory();
  broadcast();
}

function nextClipboardPollDelay() {
  if (copyWindowStartTime && Date.now() - copyWindowStartTime < USER_COPY_WINDOW_MS) return COPY_WINDOW_POLL_MS;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) return POLL_MS;
  return HIDDEN_POLL_MS;
}

function scheduleClipboardPoll(delay = nextClipboardPollDelay()) {
  if (capturePaused) return;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    pollClipboard();
    scheduleClipboardPoll();
  }, delay);
}

function pollClipboard() {
  const item = readClipboardItem();
  if (!item) return;
  // Images are never produced by voice IME — always capture them regardless of gesture state
  if (item.kind === 'image') {
    addItem(item);
    return;
  }
  // Text/HTML: require an explicit user copy gesture
  if (!shouldAcceptClipboardCapture()) return;
  if (copyMonitorReady && pendingCopyQuickCheck !== null && lastPollQuickCheck !== pendingCopyQuickCheck) return;
  addItem(item);
}

function broadcast(options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!options.force && !mainWindow.isVisible()) {
    pendingHistoryBroadcast = true;
    return;
  }
  pendingHistoryBroadcast = false;
  mainWindow.webContents.send('history:changed', serializeHistory());
  mainWindow.webContents.send('trash:changed', trash.length);
}

function serializeHistory() {
  return history.map((item) => ({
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
    favoriteName: item.favoriteName || '',
    favoriteCategory: item.favoriteCategory || '',
    pinned: pinnedIds.has(item.id)
  }));
}

function formatGroupText(items) {
  return items
    .map((item, index) => {
      const body = normalizeText(item.groupText || item.text || item.html || (item.imagePath ? '[图片]' : ''));
      return `${index + 1}.\n${body || '[空内容]'}`;
    })
    .join('\n\n');
}

function imageGroupText(items) {
  return `[${items.map((_, index) => `图片 ${index + 1}`).join(', ')}]`;
}

function imagePathsFromItems(items) {
  return items.flatMap((item) => {
    if (item.imagePath) return [item.imagePath];
    if (item.kind === 'imageGroup') {
      return (item.groupItems || []).map((entry) => entry.imagePath).filter(Boolean);
    }
    return [];
  });
}

function uniqueExistingImageFiles(files) {
  const seen = new Set();
  return files.filter((file) => {
    if (!file || !fs.existsSync(file) || seen.has(file)) return false;
    seen.add(file);
    return true;
  });
}

function uniqueImageItemsFromSelection(items) {
  const seen = new Set();
  const imageEntries = [];

  items.forEach((item) => {
    const entries = item?.imagePath
      ? [item]
      : item?.kind === 'imageGroup'
        ? item.groupItems || []
        : [];

    entries.forEach((entry) => {
      if (!entry?.imagePath || !fs.existsSync(entry.imagePath) || seen.has(entry.imagePath)) return;
      seen.add(entry.imagePath);
      imageEntries.push({
        id: entry.id || `${item.id}-${imageEntries.length}`,
        kind: 'image',
        title: entry.title || 'Image from clipboard',
        createdAt: entry.createdAt || item.createdAt,
        imagePath: entry.imagePath,
        thumbnailPath: entry.thumbnailPath || entry.imagePath,
        imageSize: entry.imageSize || null,
        signature: entry.signature || ''
      });
    });
  });

  return imageEntries;
}

function isImageLikeSelection(items) {
  return items.length > 0 && items.every((item) => {
    if (item?.imagePath) return true;
    if (item?.kind === 'imageGroup') return imagePathsFromItems([item]).length > 0;
    return false;
  });
}

function ignoreNextClipboardImages(files) {
  markInternalClipboardWrite();
  const signatures = uniqueExistingImageFiles(files)
    .map((file) => nativeImage.createFromPath(file))
    .filter((image) => image && !image.isEmpty())
    .map((image) => hash(['', '', image.toDataURL()].join('\n--clip--\n')));
  signatures.forEach((signature) => ignoredClipboardSignatures.add(signature));
  setTimeout(() => {
    signatures.forEach((signature) => ignoredClipboardSignatures.delete(signature));
  }, 5000);
}

async function writeImageFilesToClipboard(files) {
  const existingFiles = uniqueExistingImageFiles(files);
  if (!existingFiles.length) return false;
  ignoreClipboardUntil = Date.now() + 2500;
  ignoreNextClipboardImages(existingFiles);
  const key = fileListKey(existingFiles);
  if (key) ignoredClipboardFileKeys.add(key);

  if (existingFiles.length === 1) {
    const image = nativeImage.createFromPath(existingFiles[0]);
    if (!image.isEmpty()) {
      markInternalClipboardWrite();
      clipboard.write({ image });
      return 1;
    }
  }

  if (await runSwiftFileClipboard(existingFiles)) {
    return existingFiles.length;
  }

  const plist = buildFilePathsPlist(existingFiles);
  markInternalClipboardWrite();
  clipboard.writeBuffer('NSFilenamesPboardType', Buffer.from(plist, 'utf8'));
  return existingFiles.length;
}

async function createImageGroupCopy(selectedItems, options = {}) {
  const hideAfterCopy = Boolean(options.hideAfterCopy);
  const pasteAfterCopy = Boolean(options.pasteAfterCopy);
  const uniqueItems = uniqueImageItemsFromSelection(selectedItems);
  const files = uniqueItems.map((item) => item.imagePath);
  if (!files.length) return null;
  if (hideAfterCopy) hideMainWindow({ saveBounds: false });

  const groupText = imageGroupText(uniqueItems);
  const signature = hash(['image-group', ...files].join('\n--clip--\n'));
  const existing = history.find((item) => item.signature === signature && item.kind === 'imageGroup');
  const now = new Date().toISOString();

  if (existing) {
    existing.title = `组合图片 · ${uniqueItems.length} 张`;
    existing.text = groupText;
    existing.groupText = groupText;
    existing.groupItems = uniqueItems.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      createdAt: item.createdAt,
      imagePath: item.imagePath,
      thumbnailPath: item.thumbnailPath,
      imageSize: item.imageSize
    }));
    existing.createdAt = now;
    existing.usedAt = now;
    history = [existing, ...history.filter((item) => item.id !== existing.id)];
  } else {
    history = [
      {
        id: `${Date.now()}-${signature.slice(0, 8)}`,
        signature,
        kind: 'imageGroup',
        title: `组合图片 · ${uniqueItems.length} 张`,
        text: groupText,
        html: '',
        groupText,
        groupItems: uniqueItems.map((item) => ({
          id: item.id,
          kind: item.kind,
          title: item.title,
          createdAt: item.createdAt,
          imagePath: item.imagePath,
          thumbnailPath: item.thumbnailPath,
          imageSize: item.imageSize
        })),
        imagePath: '',
        thumbnailPath: '',
        imageSize: null,
        createdAt: now,
        usedAt: now,
        source: 'image-group',
        tags: ['image', 'group'],
        favorite: false
      },
      ...history
    ].slice(0, MAX_ITEMS);
  }

  lastSignature = signature;
  saveHistory();
  broadcast();
  const copyTask = writeImageFilesToClipboard(files);
  if (pasteAfterCopy) {
    await copyTask;
    pasteIntoPreviousApp();
  } else {
    copyTask.catch(() => {});
  }
  return { copied: true, count: uniqueItems.length, textLength: groupText.length, kind: 'imageGroup' };
}

async function createGroupCopy(ids, options = {}) {
  const hideAfterCopy = Boolean(options.hideAfterCopy);
  const pasteAfterCopy = Boolean(options.pasteAfterCopy);
  const idSet = new Set(ids);
  const selectedItems = history.filter((item) => idSet.has(item.id));
  if (!selectedItems.length) return null;
  if (selectedItems.length > 1 && isImageLikeSelection(selectedItems)) {
    return createImageGroupCopy(selectedItems, options);
  }
  if (hideAfterCopy) hideMainWindow({ saveBounds: false });

  const groupText = formatGroupText(selectedItems);
  const signature = hash([groupText, '', ''].join('\n--clip--\n'));
  const existing = history.find((item) => item.signature === signature && item.kind === 'group');

  if (existing) {
    existing.usedAt = new Date().toISOString();
    history = [existing, ...history.filter((item) => item.id !== existing.id)];
  } else {
    history = [
      {
        id: `${Date.now()}-${signature.slice(0, 8)}`,
        signature,
        kind: 'group',
        title: `组合 · ${selectedItems.length} 条`,
        text: groupText,
        html: '',
        groupText,
        groupItems: selectedItems.map((item) => ({
          id: item.id,
          kind: item.kind,
          title: item.title,
          createdAt: item.createdAt
        })),
        imagePath: '',
        thumbnailPath: '',
        imageSize: null,
        createdAt: new Date().toISOString(),
        usedAt: new Date().toISOString(),
        source: 'group',
        tags: ['group'],
        favorite: false
      },
      ...history
    ].slice(0, MAX_ITEMS);
  }

  lastSignature = signature;
  saveHistory();
  broadcast();
  ignoreNextClipboardText(groupText, signature);
  clipboard.write({ text: groupText });
  if (pasteAfterCopy) pasteIntoPreviousApp();
  return { copied: true, count: selectedItems.length, textLength: groupText.length };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: 'AI Clipboard',
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
      spellcheck: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.meta && input.key?.toLowerCase() === 'q') {
      event.preventDefault();
      quitApp();
    }
  });
  mainWindow.once('ready-to-show', () => {
    suppressBlurHideUntil = Date.now() + 1800;
    cancelPendingHide();
    app.show();
    app.focus({ steal: true });
    prepareMainWindowForOverlay();
    mainWindow.show();
    mainWindow.moveTop();
  });
  mainWindow.on('show', cancelPendingHide);
  mainWindow.on('moved', queueMainWindowBoundsSave);
  mainWindow.on('resized', queueMainWindowBoundsSave);
  mainWindow.on('blur', () => {
    // Remember which app is taking focus (for paste-back), before hiding.
    // Delay 60ms so macOS finishes switching frontmost app.
    setTimeout(() => rememberFrontmostApp(), 60);
    clearTimeout(blurHideTimer);
    blurHideTimer = setTimeout(() => {
      if (Date.now() < suppressBlurHideUntil) return;
      if (previewWindow && !previewWindow.isDestroyed()) return;
      hideMainWindow();
    }, 120);
  });
  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      hideMainWindow();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.on('render-process-gone', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
    mainWindow = null;
  });
}

function createPreviewWindow(item) {
  if (!item?.imagePath) return false;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  const { width, height } = area;
  const imageWidth = Math.max(1, Number(item.imageSize?.width) || 1200);
  const imageHeight = Math.max(1, Number(item.imageSize?.height) || 900);
  const headerHeight = 68;
  const borderRoom = 2;
  const maxImageWidth = Math.round(width * 0.9) - borderRoom;
  const maxImageHeight = Math.round(height * 0.9) - headerHeight - borderRoom;
  const scale = Math.min(1, maxImageWidth / imageWidth, maxImageHeight / imageHeight);
  const previewWidth = Math.max(260, Math.round(imageWidth * scale + borderRoom));
  const previewHeight = Math.max(220, Math.round(imageHeight * scale + headerHeight + borderRoom));
  const previewX = Math.round(area.x + (area.width - previewWidth) / 2);
  const previewY = Math.round(area.y + (area.height - previewHeight) / 2);

  if (previewWindow && !previewWindow.isDestroyed()) {
    previewWindow.close();
  }

  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    mainWindow.setAlwaysOnTop(false);
  }

  const nextPreviewWindow = new BrowserWindow({
    x: previewX,
    y: previewY,
    width: previewWidth,
    height: previewHeight,
    minWidth: 260,
    minHeight: 220,
    title: 'Image Preview',
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preview-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
      spellcheck: false
    }
  });
  previewWindow = nextPreviewWindow;
  previewWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  previewWindow.setAlwaysOnTop(true, 'screen-saver');

  nextPreviewWindow.loadFile(path.join(__dirname, 'renderer', 'preview.html'));
  nextPreviewWindow.once('ready-to-show', () => {
    if (nextPreviewWindow.isDestroyed()) return;
    nextPreviewWindow.show();
    nextPreviewWindow.focus();
    nextPreviewWindow.webContents.send('preview:item', {
      id: item.id,
      title: item.title || '图片',
      kind: item.kind,
      imageUrl: fileUrl(item.imagePath),
      imageSize: item.imageSize,
      createdAt: item.createdAt
    });
  });
  nextPreviewWindow.on('closed', () => {
    clearTimeout(blurHideTimer);
    if (previewWindow === nextPreviewWindow) previewWindow = null;
    restoreMainWindowAfterPreview();
  });
  return true;
}

function createTray() {
  const icon = nativeImage.createFromDataURL(
    'data:image/svg+xml;utf8,' +
      encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#ff8a3d"/><path d="M10 8h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z" fill="white" opacity=".92"/><path d="M12 7h8v4h-8z" fill="#4f46e5"/><path d="M12 16h8M12 20h5" stroke="#4f46e5" stroke-width="2" stroke-linecap="round"/></svg>`)
  );
  tray = new Tray(icon.resize({ width: 18, height: 18 }));
  tray.setToolTip('AI Clipboard');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show AI Clipboard', click: toggleWindow },
      { label: 'Settings', click: () => mainWindow?.webContents.send('settings:open') },
      { label: 'Pause Capture', type: 'checkbox', click: (item) => setCapturePaused(item.checked) },
      { type: 'separator' },
      { label: 'Quit', accelerator: 'Command+Q', click: quitApp }
    ])
  );
  tray.on('click', toggleWindow);
}

function toggleWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    showMainWindow();
    return;
  }
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    hideMainWindow();
  } else {
    showMainWindow();
  }
}

function setCapturePaused(paused) {
  capturePaused = Boolean(paused);
  if (paused) {
    clearTimeout(pollTimer);
    pollTimer = null;
  } else if (!pollTimer) {
    scheduleClipboardPoll(COPY_WINDOW_POLL_MS);
  }
  if (mainWindow) mainWindow.webContents.send('capture:paused', paused);
}

function formatForAI(items, mode) {
  const selected = items.length ? history.filter((item) => items.includes(item.id)) : history.slice(0, 1);
  if (mode === 'json') {
    return JSON.stringify(
      selected.map((item) => ({
        type: item.kind,
        title: item.title,
        content: item.text || item.html || '[image]',
        tags: item.tags,
        captured_at: item.createdAt
      })),
      null,
      2
    );
  }

  return selected
    .map((item, index) => {
      const content = item.text || item.html || '[Image content captured in clipboard history]';
      return `## Clipboard ${index + 1}: ${item.title}\n\n- Type: ${item.kind}\n- Tags: ${item.tags.join(', ') || 'none'}\n- Captured: ${item.createdAt}\n\n\`\`\`\n${content}\n\`\`\``;
    })
    .join('\n\n---\n\n');
}

app.whenReady().then(() => {
  loadHistory();
  loadSettings();
  applyLaunchAtLogin();
  createApplicationMenu();
  createDockMenu();
  createWindow();
  createTray();
  startCopyMonitor();
  lastSignature = currentClipboardSignature() || lastSignature;
  pollClipboard();
  scheduleClipboardPoll();

  registerConfiguredShortcuts();

  ipcMain.handle('history:get', () => serializeHistory());
  ipcMain.handle('trash:count', () => trash.length);
  ipcMain.handle('trash:restore', () => {
    const restored = restoreAllTrash();
    if (!restored) return 0;
    saveHistory();
    broadcast();
    return restored;
  });
  ipcMain.handle('window:hide', () => {
    hideMainWindow({ saveBounds: false });
    return true;
  });
  ipcMain.on('window:hide-now', () => {
    hideMainWindow({ saveBounds: false });
  });
  ipcMain.handle('settings:get', () => settings);
  ipcMain.handle('settings:save', (_event, nextSettings) => {
    const shortcuts = Array.isArray(nextSettings?.shortcuts)
      ? nextSettings.shortcuts.map((item) => String(item || '').trim()).filter(Boolean)
      : settings.shortcuts;
    const nextSavedSettings = {
      shortcuts: shortcuts.length ? shortcuts : ['Alt+Space'],
      launchAtLogin: Boolean(nextSettings?.launchAtLogin),
      defaultView: nextSettings?.defaultView === 'gallery' ? 'gallery' : 'list',
      windowBounds: settings.windowBounds
    };

    const previousSettings = settings;
    const failedShortcuts = registerConfiguredShortcuts(nextSavedSettings.shortcuts);
    if (failedShortcuts.length) {
      registerConfiguredShortcuts(previousSettings.shortcuts);
      return { settings: previousSettings, failedShortcuts };
    }

    settings = nextSavedSettings;
    saveSettings();
    applyLaunchAtLogin();
    return { settings, failedShortcuts };
  });
  ipcMain.handle('item:copy', async (_event, id, options = {}) => {
    const item = history.find((entry) => entry.id === id);
    if (!item) return false;
    if (options.hideAfterCopy) hideMainWindow({ saveBounds: false });
    if (item.kind === 'imageGroup') {
      await writeImageFilesToClipboard(imagePathsFromItems([item]));
    } else if (item.kind === 'group') {
      const text = item.groupText || item.text || '';
      ignoreNextClipboardText(text, hash([normalizeText(text), '', ''].join('\n--clip--\n')));
      clipboard.write({ text });
    } else if (item.imagePath) {
      const image = nativeImage.createFromPath(item.imagePath);
      markInternalClipboardWrite();
      ignoredClipboardSignatures.add(hash(['', '', image.toDataURL()].join('\n--clip--\n')));
      clipboard.write({ image });
    } else {
      const text = item.text || item.html || '';
      ignoreNextClipboardText(text, hash([normalizeText(text), item.html || '', ''].join('\n--clip--\n')));
      clipboard.writeText(text);
    }
    item.usedAt = new Date().toISOString();
    history = [item, ...history.filter((entry) => entry.id !== item.id)].slice(0, MAX_ITEMS);
    saveHistory();
    broadcast();
    if (options.pasteAfterCopy) pasteIntoPreviousApp();
    return true;
  });
  ipcMain.handle('group:copy', (_event, ids, options = {}) => createGroupCopy(ids, options));
  ipcMain.handle('text:pasteSelection', (_event, text, options = {}) => {
    if (!text) return false;
    if (options.hideAfterCopy) hideMainWindow({ saveBounds: false });
    ignoreNextClipboardText(text, hash([normalizeText(text), '', ''].join('\n--clip--\n')));
    clipboard.writeText(text);
    if (options.pasteAfterCopy) pasteIntoPreviousApp();
    return true;
  });
  ipcMain.handle('preview:image', (_event, id) => {
    const item = history.find((entry) => entry.id === id);
    return createPreviewWindow(item);
  });
  ipcMain.handle('preview:copy', (_event, id) => {
    const item = history.find((entry) => entry.id === id);
    if (!item?.imagePath) return false;
    markInternalClipboardWrite();
    clipboard.write({ image: nativeImage.createFromPath(item.imagePath) });
    return true;
  });
  ipcMain.on('drag:images', (event, ids) => {
    const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
    const imageItems = history.filter((item) => idSet.has(item.id));
    const files = imagePathsFromItems(imageItems).filter((file) => fs.existsSync(file));
    if (!files.length) return;
    const iconSource = imageItems.find((item) => item.thumbnailPath || item.imagePath);
    const iconPath = iconSource?.thumbnailPath || iconSource?.imagePath || files[0];
    const DRAG_ICON_SIZE = 96;
    let dragIcon = fs.existsSync(iconPath) ? iconPath : files[0];
    const rawIcon = nativeImage.createFromPath(dragIcon);
    if (!rawIcon.isEmpty()) {
      const { width, height } = rawIcon.getSize();
      const scale = Math.min(1, DRAG_ICON_SIZE / Math.max(width, height));
      dragIcon = rawIcon.resize({
        width: Math.round(width * scale),
        height: Math.round(height * scale)
      });
    }
    event.sender.startDrag({
      file: files[0],
      files,
      icon: dragIcon
    });
    scheduleHideMainWindow(600, { saveBounds: false });
  });
  ipcMain.handle('preview:close', () => {
    if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close();
    return true;
  });
  ipcMain.handle('item:delete', (_event, id) => {
    const item = history.find((entry) => entry.id === id);
    if (!item) return false;
    moveItemsToTrash([item], 'delete');
    history = history.filter((entry) => entry.id !== id);
    pinnedIds.delete(id);
    saveHistory();
    broadcast();
    return true;
  });
  ipcMain.handle('item:favorite', (_event, id) => {
    const item = history.find((entry) => entry.id === id);
    if (!item) return false;
    item.favorite = !item.favorite;
    if (item.favorite && !item.favoriteCategory) item.favoriteCategory = '默认';
    saveHistory();
    broadcast();
    return item.favorite;
  });
  ipcMain.handle('item:favoriteMeta', (_event, id, meta = {}) => {
    const item = history.find((entry) => entry.id === id);
    if (!item) return false;
    const favoriteName = normalizeText(meta.favoriteName || '').slice(0, 80);
    const favoriteCategory = normalizeText(meta.favoriteCategory || '默认').slice(0, 40) || '默认';
    item.favorite = true;
    item.favoriteName = favoriteName;
    item.favoriteCategory = favoriteCategory;
    saveHistory();
    broadcast();
    return {
      favorite: item.favorite,
      favoriteName: item.favoriteName,
      favoriteCategory: item.favoriteCategory
    };
  });
  ipcMain.handle('item:pin', (_event, id) => {
    if (pinnedIds.has(id)) pinnedIds.delete(id);
    else pinnedIds.add(id);
    saveHistory();
    broadcast();
    return pinnedIds.has(id);
  });
  ipcMain.handle('ai:copy', (_event, ids, mode = 'markdown') => {
    const output = formatForAI(ids, mode);
    markInternalClipboardWrite();
    clipboard.writeText(output);
    return output;
  });
  ipcMain.handle('capture:pause', (_event, paused) => {
    setCapturePaused(Boolean(paused));
    return Boolean(paused);
  });
  ipcMain.handle('history:clear', () => {
    const removable = history.filter((item) => !pinnedIds.has(item.id));
    moveItemsToTrash(removable, 'clear');
    history = history.filter((item) => pinnedIds.has(item.id));
    saveHistory();
    broadcast();
    return removable.length;
  });
});

app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
  showMainWindow();
  // Acknowledge to the second instance that we responded (prevents its timeout exit)
  return true;
});

app.on('activate', () => {
  showMainWindow();
});

app.on('window-all-closed', (event) => {
  if (!app.isQuitting) event.preventDefault();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  globalShortcut.unregisterAll();
  clearTimeout(pollTimer);
  if (copyMonitorProcess) copyMonitorProcess.kill();
});
