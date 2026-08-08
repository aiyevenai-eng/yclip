const { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, safeStorage, screen, shell, Tray } = require('electron');
if (process.platform === 'darwin') app.setActivationPolicy('accessory');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { LanSync, DEFAULT_TCP_PORT } = require('./lan-sync');

const MAX_ITEMS = 1000;
// Clipboard contents can be very expensive to materialize in Electron (a large
// screenshot becomes a full RGBA bitmap).  The native helper tells us when the
// NSPasteboard changeCount changes, so these timers are only fallbacks.
const POLL_MS = 1500;
const HIDDEN_POLL_MS = 3000;
const MONITOR_HEALTH_POLL_MS = 30000;
const CLIPBOARD_CHANGE_DEBOUNCE_MS = 60;
const COPY_WINDOW_POLL_MS = 250;
const MIN_WINDOW_WIDTH = 640;
const MIN_WINDOW_HEIGHT = 600;
const THUMBNAIL_MAX_WIDTH = 640;
const THUMBNAIL_MIN_WIDTH = 480;
const FALLBACK_SHORTCUTS = ['Alt+Space', 'CommandOrControl+Shift+V'];
const DEFAULT_SHORTCUT_KEYS = new Set(FALLBACK_SHORTCUTS.map(canonicalShortcutForComparison));
const FAVORITES_SYNC_FILE = 'yclip-favorites.json';
const WINDOW_LAYOUT_VERSION = 2;
const GITHUB_DEVICE_CODE_SCOPE = 'gist';

let mainWindow;
const previewWindows = new Set();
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
let clipboardChangePending = true;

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
  windowBounds: null,
  windowLayouts: {},
  favoriteSync: {
    enabled: false,
    gistId: '',
    token: '',
    lastSyncedAt: '',
    status: 'idle',
    lastError: ''
  },
  lanSync: {
    enabled: false,
    port: DEFAULT_TCP_PORT,
    deviceId: '',
    deviceName: '',
    pairedToken: '',
    status: 'idle',
    lastError: '',
    lastPeer: null
  }
};
let registeredShortcuts = [];
let favoriteSyncTimer = null;
let favoriteSyncInFlight = false;
let githubLoginInFlight = false;
let didRunBeforeQuitSync = false;
let suppressBoundsSaveUntil = 0;
let lanSyncController = null;
const MAIN_WINDOW_TOP_LEVEL = 'floating';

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

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeText(text) {
  return String(text || '').replace(/\r\n/g, '\n').trim();
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Cheap content fingerprint for images: sampling a handful of bytes across the
// raw bitmap is enough to tell two same-resolution screenshots apart (e.g. two
// full-screen captures back to back) without paying for a full PNG+base64
// encode on every poll tick.
function quickImageFingerprint(image) {
  const buf = image.toBitmap();
  const len = buf.length;
  if (!len) return '0';
  const sampleCount = 64;
  const stride = Math.max(1, Math.floor(len / sampleCount));
  const sampleHash = crypto.createHash('md5');
  for (let i = 0; i < len; i += stride) sampleHash.update(buf.subarray(i, i + 1));
  return `${len}:${sampleHash.digest('hex')}`;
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

function imageBase64FromPath(imagePath) {
  if (!imagePath || !fs.existsSync(imagePath)) return '';
  try {
    return fs.readFileSync(imagePath).toString('base64');
  } catch {
    return '';
  }
}

function writeSyncedImageAsset(id, base64) {
  if (!base64) return {};
  try {
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) return {};
    fs.mkdirSync(assetsDir(), { recursive: true });
    const safeId = String(id || hash(base64)).replace(/[^a-zA-Z0-9._-]/g, '_');
    const imagePath = path.join(assetsDir(), `${safeId}.png`);
    const thumbnailPath = path.join(assetsDir(), `${safeId}-thumb.png`);
    fs.writeFileSync(imagePath, buffer);
    const image = nativeImage.createFromBuffer(buffer);
    if (image && !image.isEmpty()) {
      const imageWidth = image.getSize().width;
      fs.writeFileSync(thumbnailPath, image.resize({ width: Math.min(THUMBNAIL_MAX_WIDTH, imageWidth), quality: 'best' }).toPNG());
      return { imagePath, thumbnailPath, imageSize: image.getSize() };
    }
    return { imagePath, thumbnailPath: imagePath };
  } catch {
    return {};
  }
}

function favoriteSyncPayload() {
  const favorites = history
    .filter((item) => item.favorite)
    .map((item) => ({
      id: item.id,
      signature: item.signature,
      kind: item.kind,
      title: item.title,
      text: item.text || '',
      html: item.html || '',
      groupText: item.groupText || '',
      createdAt: item.createdAt,
      usedAt: item.usedAt,
      source: item.source || 'sync',
      tags: Array.isArray(item.tags) ? item.tags : inferTags(item.text || '', item.kind),
      favorite: true,
      favoriteName: item.favoriteName || '',
      favoriteCategory: item.favoriteCategory || '默认',
      favoriteUpdatedAt: item.favoriteUpdatedAt || item.usedAt || item.createdAt || new Date().toISOString(),
      imageSize: item.imageSize || null,
      imageBase64: imageBase64FromPath(item.imagePath)
    }));
  const deletedFavorites = [...history, ...trash]
    .filter((item) => item.favoriteDeletedAt)
    .map((item) => ({
      id: item.id,
      signature: item.signature,
      deletedAt: item.favoriteDeletedAt
    }));
  return {
    app: 'yclip',
    version: 1,
    updatedAt: new Date().toISOString(),
    favorites,
    deletedFavorites
  };
}

function mergeFavoritePayload(payload) {
  if (!payload || !Array.isArray(payload.favorites)) return 0;
  let changed = 0;
  const deleted = new Map(
    (Array.isArray(payload.deletedFavorites) ? payload.deletedFavorites : [])
      .filter((item) => item?.id || item?.signature)
      .map((item) => [item.id || item.signature, item.deletedAt || ''])
  );
  payload.favorites.forEach((remote) => {
    if (!remote || !remote.id) return;
    const signature = remote.signature || remote.id;
    const deletedAt = deleted.get(remote.id) || deleted.get(signature);
    if (deletedAt && new Date(deletedAt).getTime() >= new Date(remote.favoriteUpdatedAt || remote.usedAt || remote.createdAt || 0).getTime()) {
      return;
    }
    const existing = history.find((item) => item.id === remote.id || (signature && item.signature === signature));
    if (existing?.favoriteDeletedAt && new Date(existing.favoriteDeletedAt).getTime() >= new Date(remote.favoriteUpdatedAt || remote.usedAt || remote.createdAt || 0).getTime()) {
      return;
    }
    const imageAssets = !existing?.imagePath && remote.imageBase64
      ? writeSyncedImageAsset(remote.id || signature, remote.imageBase64)
      : {};
    const favoriteFields = {
      favorite: true,
      favoriteName: normalizeText(remote.favoriteName || '').slice(0, 80),
      favoriteCategory: normalizeText(remote.favoriteCategory || '默认').slice(0, 40) || '默认',
      favoriteUpdatedAt: remote.favoriteUpdatedAt || remote.usedAt || remote.createdAt || new Date().toISOString(),
      favoriteDeletedAt: ''
    };
    if (existing) {
      const remoteUpdatedAt = new Date(favoriteFields.favoriteUpdatedAt || 0).getTime();
      const localUpdatedAt = new Date(existing.favoriteUpdatedAt || existing.usedAt || existing.createdAt || 0).getTime();
      if (remoteUpdatedAt >= localUpdatedAt) {
        Object.assign(existing, favoriteFields);
        changed += 1;
      }
      if (!existing.imagePath && imageAssets.imagePath) {
        existing.imagePath = imageAssets.imagePath;
        existing.thumbnailPath = imageAssets.thumbnailPath;
        existing.imageSize = imageAssets.imageSize || remote.imageSize || null;
        changed += 1;
      }
      return;
    }
    const kind = remote.kind || (remote.imageBase64 ? 'image' : 'text');
    history.unshift({
      id: remote.id,
      signature,
      kind,
      title: remote.title || remote.favoriteName || truncate(remote.text || '', 80) || kindLabel(kind),
      text: remote.text || '',
      html: remote.html || '',
      groupText: remote.groupText || '',
      imagePath: imageAssets.imagePath || '',
      thumbnailPath: imageAssets.thumbnailPath || '',
      imageSize: imageAssets.imageSize || remote.imageSize || null,
      createdAt: remote.createdAt || new Date().toISOString(),
      usedAt: remote.usedAt || remote.createdAt || new Date().toISOString(),
      source: remote.source || 'sync',
      tags: Array.isArray(remote.tags) ? remote.tags : inferTags(remote.text || '', kind),
      ...favoriteFields
    });
    changed += 1;
  });
  deleted.forEach((deletedAt, key) => {
    const existing = history.find((item) => item.id === key || item.signature === key);
    if (!existing?.favorite) return;
    const favoriteUpdatedAt = new Date(existing.favoriteUpdatedAt || existing.usedAt || existing.createdAt || 0).getTime();
    if (new Date(deletedAt).getTime() < favoriteUpdatedAt) return;
    existing.favorite = false;
    existing.favoriteDeletedAt = deletedAt || new Date().toISOString();
    changed += 1;
  });
  if (changed) {
    history = history.slice(0, MAX_ITEMS);
    saveHistory();
  }
  return changed;
}

function describeError(error) {
  const cause = error?.cause?.message || error?.cause?.code || '';
  const base = error?.message || '未知错误';
  return cause && !base.includes(cause) ? `${base}（${cause}）` : base;
}

async function githubGistRequest(method, endpoint, body) {
  const token = decryptSecret(settings.favoriteSync?.token);
  if (!token) throw new Error('还没有登录 GitHub');
  let response;
  try {
    response = await fetch(`https://api.github.com${endpoint}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (error) {
    throw new Error(`无法连接 GitHub：${describeError(error)}`);
  }
  if (!response.ok) {
    const message = await response.text().catch(() => '');
    throw new Error(`GitHub 同步失败：${response.status} ${message.slice(0, 120)}`);
  }
  return response.status === 204 ? null : response.json();
}

function githubOAuthClientId() {
  const fromEnv = process.env.YCLIP_GITHUB_CLIENT_ID || process.env.GITHUB_CLIENT_ID || '';
  if (fromEnv) return fromEnv.trim();

  const candidates = [
    path.join(app.getAppPath(), 'github-oauth.json'),
    path.join(process.resourcesPath || '', 'github-oauth.json')
  ];
  for (const filePath of candidates) {
    const parsed = readJsonFile(filePath);
    const clientId = parsed?.clientId || parsed?.githubOAuthClientId || '';
    if (clientId) return String(clientId).trim();
  }
  return '';
}

function githubCliToken() {
  try {
    return execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000
    }).trim();
  } catch {
    return '';
  }
}

function githubLoginAvailable() {
  return Boolean(githubOAuthClientId() || githubCliToken());
}

async function requestGitHubDeviceCode(clientId) {
  const response = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ client_id: clientId, scope: GITHUB_DEVICE_CODE_SCOPE })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error) {
    throw new Error(payload.error_description || payload.error || 'GitHub 登录初始化失败');
  }
  return payload;
}

async function pollGitHubDeviceToken(clientId, deviceCode, intervalSeconds) {
  let interval = Math.max(5, Number(intervalSeconds) || 5);
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    const response = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
      })
    });
    const payload = await response.json().catch(() => ({}));
    if (payload.access_token) return payload.access_token;
    if (payload.error === 'authorization_pending') continue;
    if (payload.error === 'slow_down') {
      interval = Number(payload.interval) || interval + 5;
      continue;
    }
    throw new Error(payload.error_description || payload.error || 'GitHub 登录失败');
  }
  throw new Error('GitHub 登录超时');
}

async function loginGitHubForFavorites() {
  if (githubLoginInFlight) return { ok: false, message: 'GitHub 登录正在进行' };
  const clientId = githubOAuthClientId();
  githubLoginInFlight = true;
  settings.favoriteSync.status = 'syncing';
  settings.favoriteSync.lastError = '';
  saveSettings();
  try {
    if (!clientId) {
      const token = githubCliToken();
      if (!token) throw new Error('GitHub 登录暂不可用');
      settings.favoriteSync.enabled = true;
      settings.favoriteSync.token = encryptSecret(token);
      settings.favoriteSync.status = 'syncing';
      settings.favoriteSync.lastError = '';
      await syncFavoritesNow({ broadcastAfter: true });
      showMainWindow();
      return { ok: true, settings: publicSettings(), message: '已登录 GitHub' };
    }

    const device = await requestGitHubDeviceCode(clientId);
    if (!device.verification_uri_complete) {
      await dialog.showMessageBox({
        type: 'info',
        title: 'GitHub 登录',
        message: `打开的网页需要输入这个验证码：${device.user_code}`,
        buttons: ['继续']
      });
    }
    await shell.openExternal(device.verification_uri_complete || device.verification_uri);
    const token = await pollGitHubDeviceToken(clientId, device.device_code, device.interval);
    settings.favoriteSync.enabled = true;
    settings.favoriteSync.token = encryptSecret(token);
    settings.favoriteSync.status = 'syncing';
    settings.favoriteSync.lastError = '';
    await syncFavoritesNow({ broadcastAfter: true });
    showMainWindow();
    return { ok: true, settings: publicSettings(), message: '已登录 GitHub' };
  } catch (error) {
    settings.favoriteSync.status = 'error';
    settings.favoriteSync.lastError = error ? describeError(error) : '登录失败';
    saveSettings();
    throw error;
  } finally {
    githubLoginInFlight = false;
  }
}

function logoutGitHubForFavorites() {
  clearTimeout(favoriteSyncTimer);
  settings.favoriteSync = normalizeFavoriteSyncSettings({ enabled: false });
  saveSettings();
  return { ok: true, settings: publicSettings() };
}

async function readRemoteFavorites() {
  const gistId = decryptSecret(settings.favoriteSync?.gistId);
  if (!gistId) return null;
  const gist = await githubGistRequest('GET', `/gists/${gistId}`);
  const file = gist?.files?.[FAVORITES_SYNC_FILE];
  if (!file) return null;
  let content = file.content;
  if (file.truncated && file.raw_url) {
    const token = decryptSecret(settings.favoriteSync?.token);
    const response = await fetch(file.raw_url, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined
    }).catch((error) => {
      throw new Error(`无法连接 GitHub：${describeError(error)}`);
    });
    if (!response.ok) throw new Error(`GitHub 同步失败：${response.status} 无法读取完整收藏数据`);
    content = await response.text();
  }
  if (!content) return null;
  return JSON.parse(content);
}

async function findExistingFavoritesGist() {
  const gists = await githubGistRequest('GET', '/gists?per_page=100');
  const match = Array.isArray(gists)
    ? gists.find((gist) => gist?.files?.[FAVORITES_SYNC_FILE])
    : null;
  if (!match?.id) return '';
  settings.favoriteSync.gistId = encryptSecret(match.id);
  saveSettings();
  return match.id;
}

async function writeRemoteFavorites(payload) {
  const content = JSON.stringify(payload, null, 2);
  const existingGistId = decryptSecret(settings.favoriteSync?.gistId) || await findExistingFavoritesGist();
  if (existingGistId) {
    await githubGistRequest('PATCH', `/gists/${existingGistId}`, {
      files: {
        [FAVORITES_SYNC_FILE]: { content }
      }
    });
    return existingGistId;
  }
  const gist = await githubGistRequest('POST', '/gists', {
    description: 'yclip favorites sync',
    public: false,
    files: {
      [FAVORITES_SYNC_FILE]: { content }
    }
  });
  settings.favoriteSync.gistId = encryptSecret(gist.id);
  saveSettings();
  return gist.id;
}

async function syncFavoritesNow({ broadcastAfter = true } = {}) {
  if (!settings.favoriteSync?.enabled) return { ok: false, skipped: true, message: '收藏云同步未开启' };
  if (favoriteSyncInFlight) return { ok: false, skipped: true, message: '收藏同步正在进行' };
  favoriteSyncInFlight = true;
  settings.favoriteSync.status = 'syncing';
  settings.favoriteSync.lastError = '';
  saveSettings();
  broadcastSyncStatus();
  try {
    if (!decryptSecret(settings.favoriteSync?.gistId)) await findExistingFavoritesGist();
    const remote = await readRemoteFavorites();
    const imported = mergeFavoritePayload(remote);
    const gistId = await writeRemoteFavorites(favoriteSyncPayload());
    settings.favoriteSync.gistId = encryptSecret(gistId);
    settings.favoriteSync.lastSyncedAt = new Date().toISOString();
    settings.favoriteSync.status = 'synced';
    settings.favoriteSync.lastError = '';
    saveSettings();
    if (broadcastAfter && imported) broadcast({ force: true });
    broadcastSyncStatus();
    return {
      ok: true,
      imported,
      lastSyncedAt: settings.favoriteSync.lastSyncedAt,
      message: imported ? `已同步，合并 ${imported} 条收藏` : '收藏已同步'
    };
  } catch (error) {
    settings.favoriteSync.status = 'error';
    settings.favoriteSync.lastError = error ? describeError(error) : '同步失败';
    saveSettings();
    broadcastSyncStatus();
    throw error;
  } finally {
    favoriteSyncInFlight = false;
  }
}

function scheduleFavoriteSync() {
  if (!settings.favoriteSync?.enabled || !decryptSecret(settings.favoriteSync?.token)) return;
  clearTimeout(favoriteSyncTimer);
  favoriteSyncTimer = setTimeout(() => {
    syncFavoritesNow().catch((error) => {
      console.error('[favorite-sync]', error);
    });
  }, 1200);
}

function broadcastSyncStatus() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('favorites:sync-status', publicSettings().favoriteSync);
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

function writeImageAssets(signature, image, pngBuffer = null) {
  fs.mkdirSync(assetsDir(), { recursive: true });
  const imagePath = path.join(assetsDir(), `${signature}.png`);
  const thumbnailPath = path.join(assetsDir(), `${signature}-thumb.png`);
  const imageWidth = image.getSize().width;
  fs.writeFileSync(imagePath, pngBuffer || image.toPNG());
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

function canonicalShortcutForComparison(shortcut) {
  return String(shortcut || '')
    .trim()
    .replace(/Option/g, 'Alt')
    .replace(/CommandOrControl/g, 'Command')
    .replace(/CmdOrCtrl/g, 'Command')
    .replace(/Cmd/g, 'Command');
}

function normalizeShortcutList(value, fallback = FALLBACK_SHORTCUTS) {
  const seen = new Set();
  const shortcuts = (Array.isArray(value) ? value : [])
    .map((item) => String(item || '').trim().replace(/Option/g, 'Alt'))
    .filter(Boolean)
    .filter((shortcut) => {
      const key = canonicalShortcutForComparison(shortcut);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  const hasCustomShortcut = shortcuts.some((shortcut) => !DEFAULT_SHORTCUT_KEYS.has(canonicalShortcutForComparison(shortcut)));
  const visibleShortcuts = hasCustomShortcut
    ? shortcuts.filter((shortcut) => !DEFAULT_SHORTCUT_KEYS.has(canonicalShortcutForComparison(shortcut)))
    : shortcuts;

  return visibleShortcuts.length ? visibleShortcuts : [...fallback];
}

function loadSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    const shortcuts = normalizeShortcutList(parsed.shortcuts);
    settings = {
      shortcuts,
      launchAtLogin: Boolean(parsed.launchAtLogin),
      defaultView: parsed.defaultView === 'gallery' ? 'gallery' : 'list',
      windowBounds: normalizeWindowBounds(parsed.windowBounds),
      windowLayouts: normalizeWindowLayouts(parsed.windowLayouts),
      favoriteSync: normalizeFavoriteSyncSettings(parsed.favoriteSync),
      lanSync: normalizeLanSyncSettings(parsed.lanSync)
    };
    if (JSON.stringify(parsed.shortcuts || []) !== JSON.stringify(shortcuts)) saveSettings();
  } catch {
    settings = {
      shortcuts: [...FALLBACK_SHORTCUTS],
      launchAtLogin: false,
      defaultView: 'list',
      windowBounds: null,
      windowLayouts: {},
      favoriteSync: normalizeFavoriteSyncSettings(),
      lanSync: normalizeLanSyncSettings()
    };
  }
}

function saveSettings() {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
}

function normalizeFavoriteSyncSettings(value = {}) {
  return {
    enabled: Boolean(value.enabled),
    gistId: String(value.gistId || '').trim(),
    token: String(value.token || ''),
    lastSyncedAt: String(value.lastSyncedAt || ''),
    status: ['idle', 'syncing', 'synced', 'error'].includes(value.status) ? value.status : 'idle',
    lastError: String(value.lastError || '')
  };
}

function normalizeLanSyncSettings(value = {}) {
  const port = Number(value.port);
  const lastPeer = value.lastPeer && typeof value.lastPeer === 'object'
    ? {
        deviceId: String(value.lastPeer.deviceId || ''),
        deviceName: String(value.lastPeer.deviceName || ''),
        host: String(value.lastPeer.host || ''),
        port: Number(value.lastPeer.port) || DEFAULT_TCP_PORT
      }
    : null;
  return {
    enabled: Boolean(value.enabled),
    port: Number.isFinite(port) && port > 0 ? port : DEFAULT_TCP_PORT,
    deviceId: String(value.deviceId || '').trim(),
    deviceName: String(value.deviceName || '').trim(),
    pairedToken: String(value.pairedToken || ''),
    status: ['idle', 'listening', 'waiting', 'connecting', 'connected', 'error'].includes(value.status)
      ? value.status
      : 'idle',
    lastError: String(value.lastError || ''),
    lastPeer
  };
}

function broadcastLanSyncStatus(status) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('lan-sync:status', status || lanSyncPublicStatus());
}

function lanSyncPublicStatus() {
  return lanSyncController ? lanSyncController.publicStatus() : {
    enabled: Boolean(settings.lanSync?.enabled),
    status: settings.lanSync?.status || 'idle',
    lastError: settings.lanSync?.lastError || '',
    deviceId: settings.lanSync?.deviceId || '',
    deviceName: settings.lanSync?.deviceName || '',
    localAddress: '',
    port: settings.lanSync?.port || DEFAULT_TCP_PORT,
    pairingPin: '',
    paired: Boolean(decryptSecret(settings.lanSync?.pairedToken)),
    connected: false,
    peer: settings.lanSync?.lastPeer || null,
    peers: []
  };
}

function serializeLanSyncItem(item) {
  if (!item || !item.signature) return null;
  if (item.source === 'lan-sync') return null;
  if (item.kind === 'imageGroup') return null;
  const imageBase64 = item.imagePath ? imageBase64FromPath(item.imagePath) : '';
  return {
    id: item.id,
    signature: item.signature,
    kind: item.kind,
    title: item.title || '',
    text: item.text || '',
    html: item.html || '',
    groupText: item.groupText || '',
    createdAt: item.createdAt,
    usedAt: item.usedAt,
    tags: Array.isArray(item.tags) ? item.tags : [],
    imageSize: item.imageSize || null,
    imageBase64: imageBase64 || undefined
  };
}

function ingestLanSyncItem(remote) {
  if (!remote || !remote.signature) return false;
  if (history.some((entry) => entry.signature === remote.signature || entry.id === remote.id)) return false;
  const imageAssets = remote.imageBase64
    ? writeSyncedImageAsset(remote.id || remote.signature, remote.imageBase64)
    : {};
  const kind = remote.kind || (imageAssets.imagePath ? 'image' : detectKind(remote.text || '', remote.html || '', null));
  const item = {
    id: remote.id || `${Date.now()}-${String(remote.signature).slice(0, 8)}`,
    signature: remote.signature,
    kind,
    title: remote.title || truncate(remote.text || '', 80) || (imageAssets.imagePath ? 'Image from clipboard' : kindLabel(kind)),
    text: remote.text || '',
    html: remote.html || '',
    groupText: remote.groupText || '',
    imagePath: imageAssets.imagePath || '',
    thumbnailPath: imageAssets.thumbnailPath || '',
    imageSize: imageAssets.imageSize || remote.imageSize || null,
    createdAt: remote.createdAt || new Date().toISOString(),
    usedAt: remote.usedAt || remote.createdAt || new Date().toISOString(),
    source: 'lan-sync',
    tags: Array.isArray(remote.tags) ? remote.tags : inferTags(remote.text || '', kind),
    favorite: false
  };
  history = [item, ...history].slice(0, MAX_ITEMS);
  saveHistory();
  broadcast();
  return true;
}

function createLanSyncController() {
  return new LanSync({
    getState: () => ({
      ...settings.lanSync,
      pairedToken: decryptSecret(settings.lanSync?.pairedToken)
    }),
    setState: (next) => {
      const prevToken = decryptSecret(settings.lanSync?.pairedToken);
      const nextToken = String(next.pairedToken || '');
      settings.lanSync = normalizeLanSyncSettings({
        ...next,
        pairedToken: nextToken
          ? (nextToken === prevToken ? settings.lanSync.pairedToken : encryptSecret(nextToken))
          : ''
      });
      saveSettings();
    },
    onStatus: (status) => broadcastLanSyncStatus(status),
    onPeers: () => broadcastLanSyncStatus(),
    onItem: (item) => {
      try {
        ingestLanSyncItem(item);
      } catch (error) {
        console.error('[lan-sync:item]', error);
      }
    },
    serializeItem: serializeLanSyncItem,
    getRecentItems: () => history.filter((item) => item.source !== 'lan-sync').slice(0, 20)
  });
}

function encryptSecret(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    if (safeStorage?.isEncryptionAvailable()) {
      return `safe:${safeStorage.encryptString(text).toString('base64')}`;
    }
  } catch {
    // Fall through to base64 so sync still works on systems without keychain access.
  }
  return `plain:${Buffer.from(text, 'utf8').toString('base64')}`;
}

function decryptSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  try {
    if (text.startsWith('safe:')) {
      return safeStorage.decryptString(Buffer.from(text.slice(5), 'base64'));
    }
    if (text.startsWith('plain:')) {
      return Buffer.from(text.slice(6), 'base64').toString('utf8');
    }
  } catch {
    return '';
  }
  return text;
}

function publicSettings() {
  const loggedIn = Boolean(decryptSecret(settings.favoriteSync?.token));
  return {
    shortcuts: settings.shortcuts,
    launchAtLogin: settings.launchAtLogin,
    defaultView: settings.defaultView,
    windowBounds: settings.windowBounds,
    favoriteSync: {
      enabled: Boolean(settings.favoriteSync?.enabled),
      loggedIn,
      loginAvailable: githubLoginAvailable(),
      status: settings.favoriteSync?.status || (loggedIn ? 'synced' : 'idle'),
      lastSyncedAt: settings.favoriteSync?.lastSyncedAt || '',
      lastError: settings.favoriteSync?.lastError || ''
    },
    lanSync: lanSyncPublicStatus()
  };
}

function adaptiveWindowSize(display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())) {
  const area = display.workArea;
  const shortSide = Math.min(area.width, area.height);
  const compact = shortSide < 900;
  const mid = shortSide < 1080;
  const widthRatio = compact ? 0.9 : mid ? 0.82 : 0.58;
  const heightRatio = compact ? 0.86 : mid ? 0.82 : 0.78;
  const maxWidth = Math.max(MIN_WINDOW_WIDTH, Math.round(area.width * 0.94));
  const maxHeight = Math.max(MIN_WINDOW_HEIGHT, Math.round(area.height * 0.9));
  const preferredWidth = compact ? 720 : mid ? 840 : 1080;
  const preferredHeight = compact ? 560 : mid ? 620 : 720;
  return {
    width: Math.max(MIN_WINDOW_WIDTH, Math.min(maxWidth, Math.round(Math.min(preferredWidth, area.width * widthRatio)))),
    height: Math.max(MIN_WINDOW_HEIGHT, Math.min(maxHeight, Math.round(Math.min(preferredHeight, area.height * heightRatio)))),
    maxWidth,
    maxHeight
  };
}

function fitBoundsToDisplay(bounds, display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())) {
  if (!bounds) return null;
  const area = display.workArea;
  const adaptive = adaptiveWindowSize(display);
  const savedArea = bounds.displayWorkArea;
  const savedShortSide = savedArea ? Math.min(savedArea.width, savedArea.height) : 0;
  const currentShortSide = Math.min(area.width, area.height);
  const displayChanged = bounds.layoutVersion !== WINDOW_LAYOUT_VERSION || !savedArea || Math.abs(savedShortSide - currentShortSide) > 120;
  const widthLimit = displayChanged ? adaptive.width : adaptive.maxWidth;
  const heightLimit = displayChanged ? adaptive.height : adaptive.maxHeight;
  const width = Math.max(MIN_WINDOW_WIDTH, Math.min(bounds.width, widthLimit));
  const height = Math.max(MIN_WINDOW_HEIGHT, Math.min(bounds.height, heightLimit));
  const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - height);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height)
  };
}

function displayKey(display) {
  return String(display?.id ?? 'default');
}

function normalizeWindowBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const width = Math.round(Number(bounds.width));
  const height = Math.round(Number(bounds.height));
  const x = Math.round(Number(bounds.x));
  const y = Math.round(Number(bounds.y));
  if (![x, y, width, height].every(Number.isFinite)) return null;
  const normalized = {
    x,
    y,
    width: Math.max(MIN_WINDOW_WIDTH, width),
    height: Math.max(MIN_WINDOW_HEIGHT, height)
  };
  if (bounds.displayWorkArea && typeof bounds.displayWorkArea === 'object') {
    const areaWidth = Math.round(Number(bounds.displayWorkArea.width));
    const areaHeight = Math.round(Number(bounds.displayWorkArea.height));
    if ([areaWidth, areaHeight].every(Number.isFinite)) {
      normalized.displayWorkArea = { width: areaWidth, height: areaHeight };
    }
  }
  if (Number(bounds.layoutVersion) === WINDOW_LAYOUT_VERSION) normalized.layoutVersion = WINDOW_LAYOUT_VERSION;
  if (bounds.displayId !== undefined && bounds.displayId !== null) normalized.displayId = String(bounds.displayId);
  return normalized;
}

function normalizeWindowLayouts(layouts = {}) {
  if (!layouts || typeof layouts !== 'object') return {};
  return Object.fromEntries(
    Object.entries(layouts)
      .map(([key, bounds]) => {
        const normalized = normalizeWindowBounds(bounds);
        return normalized ? [String(key), normalized] : null;
      })
      .filter(Boolean)
  );
}

function constrainBoundsToDisplay(bounds, display) {
  if (!bounds || !display) return null;
  const area = display.workArea;
  const width = Math.max(MIN_WINDOW_WIDTH, Math.min(bounds.width, area.width));
  const height = Math.max(MIN_WINDOW_HEIGHT, Math.min(bounds.height, area.height));
  const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - height);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height)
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
  const display = screen.getDisplayMatching(nextBounds);
  nextBounds.displayWorkArea = {
    width: display.workArea.width,
    height: display.workArea.height
  };
  nextBounds.layoutVersion = WINDOW_LAYOUT_VERSION;
  nextBounds.displayId = displayKey(display);
  settings.windowBounds = nextBounds;
  settings.windowLayouts = {
    ...(settings.windowLayouts || {}),
    [nextBounds.displayId]: nextBounds
  };
  saveSettings();
}

function queueMainWindowBoundsSave() {
  if (Date.now() < suppressBoundsSaveUntil) return;
  clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(saveMainWindowBounds, 250);
}

function setMainWindowBounds(bounds) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  suppressBoundsSaveUntil = Date.now() + 500;
  mainWindow.setBounds(bounds);
}

function launchAgentPlistPath() {
  return path.join(app.getPath('home'), 'Library', 'LaunchAgents', 'com.local.yclip.autostart.plist');
}

// Unsigned/ad-hoc-signed apps are frequently denied by macOS's modern login-item
// API (SMAppService) with "Operation not permitted". A LaunchAgent is the
// reliable fallback that still works without code signing.
function applyLaunchAtLoginViaLaunchAgent() {
  if (process.platform !== 'darwin' || !app.isPackaged) return;
  const plistPath = launchAgentPlistPath();
  if (!settings.launchAtLogin) {
    if (fs.existsSync(plistPath)) {
      execFile('launchctl', ['unload', plistPath], () => {
        try { fs.unlinkSync(plistPath); } catch {}
      });
    }
    return;
  }
  const bundlePath = path.resolve(path.join(path.dirname(process.execPath), '..', '..'));
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.local.yclip.autostart</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/open</string>
    <string>-a</string>
    <string>${bundlePath}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
  try {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, plist);
    execFile('launchctl', ['unload', plistPath], () => {
      execFile('launchctl', ['load', plistPath], (error) => {
        if (error) console.error('[launch-at-login] launchctl load failed', error);
      });
    });
  } catch (error) {
    console.error('[launch-at-login] failed to write LaunchAgent', error);
  }
}

function applyLaunchAtLogin() {
  const loginSettings = {
    openAtLogin: settings.launchAtLogin,
    openAsHidden: true
  };
  if (!app.isPackaged) {
    loginSettings.path = process.execPath;
    loginSettings.args = [app.getAppPath()];
  }
  try {
    app.setLoginItemSettings(loginSettings);
  } catch (error) {
    console.error('[launch-at-login] setLoginItemSettings failed', error);
  }
  applyLaunchAtLoginViaLaunchAgent();
}

function registerConfiguredShortcuts(shortcuts = settings.shortcuts) {
  registeredShortcuts.forEach((shortcut) => globalShortcut.unregister(shortcut));
  registeredShortcuts = [];

  const failed = [];
  const requestedShortcuts = normalizeShortcutList(shortcuts);
  const requestedSet = new Set(requestedShortcuts);
  requestedShortcuts.forEach((shortcut) => {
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

      if (value === 'CLIPBOARD_CHANGED') {
        clipboardChangePending = true;
        scheduleClipboardPoll(CLIPBOARD_CHANGE_DEBOUNCE_MS);
      }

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
  const currentBounds = mainWindow.getBounds();
  const width = Math.max(MIN_WINDOW_WIDTH, Math.min(currentBounds.width, Math.round(area.width * 0.94)));
  const height = Math.max(MIN_WINDOW_HEIGHT, Math.min(currentBounds.height, Math.round(area.height * 0.9)));
  setMainWindowBounds({
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height
  });
}

function restoreMainWindowBounds() {
  if (!mainWindow) return false;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const key = displayKey(display);
  const savedForDisplay = normalizeWindowBounds(settings.windowLayouts?.[key]);
  const legacyBounds = normalizeWindowBounds(settings.windowBounds);
  const legacyMatchesDisplay = legacyBounds?.displayId && legacyBounds.displayId === key;
  const bounds = savedForDisplay || (legacyMatchesDisplay ? legacyBounds : null);
  const nextBounds = constrainBoundsToDisplay(bounds, display);
  if (!nextBounds) return false;
  setMainWindowBounds(nextBounds);
  return true;
}

function prepareMainWindowForOverlay() {
  if (!mainWindow) return;
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWindow.setAlwaysOnTop(true, MAIN_WINDOW_TOP_LEVEL);
  if (!restoreMainWindowBounds()) {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const area = display.workArea;
    const size = adaptiveWindowSize(display);
    setMainWindowBounds({
      x: Math.round(area.x + (area.width - size.width) / 2),
      y: Math.round(area.y + (area.height - size.height) / 2),
      width: size.width,
      height: size.height
    });
  }
}

function cancelPendingHide() {
  clearTimeout(blurHideTimer);
  clearTimeout(pendingHideTimer);
}

function hideMainWindow(options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  clearTimeout(pendingHideTimer);
  const saveBounds = options.saveBounds !== false;
  if (saveBounds) {
    clearTimeout(boundsSaveTimer);
    saveMainWindowBounds();
  }
  mainWindow.hide();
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
  prepareMainWindowForOverlay();
  app.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.moveTop();
  // Accessory-policy apps need to steal activation, otherwise macOS
  // switches to the Desktop Space instead of overlaying the window on
  // top of another app's fullscreen Space.
  if (process.platform === 'darwin') app.focus({ steal: true });
  mainWindow.focus();
  broadcast({ force: true });
  mainWindow.webContents.send('window:showed');
  scheduleClipboardPoll(COPY_WINDOW_POLL_MS);
}

function handleDisplayLayoutChange() {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  prepareMainWindowForOverlay();
}

function restoreMainWindowAfterPreview() {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  clearTimeout(blurHideTimer);
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWindow.setAlwaysOnTop(true, MAIN_WINDOW_TOP_LEVEL);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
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
  const imagePng = hasImage ? image.toPNG() : null;
  const imageFingerprint = imagePng ? hash(imagePng) : '';
  const quickCheck = `${text}||${html.length}||${imageFingerprint}`;
  if (quickCheck === lastPollQuickCheck) return null;
  lastPollQuickCheck = quickCheck;
  const signatureHash = crypto.createHash('sha256');
  signatureHash.update(text);
  signatureHash.update('\n--clip--\n');
  signatureHash.update(html);
  signatureHash.update('\n--clip--\n');
  if (imagePng) signatureHash.update(imagePng);
  const signature = signatureHash.digest('hex');
  if (signature === lastSignature) return null;
  const imageAssets = hasImage ? writeImageAssets(signature, image, imagePng) : {};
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
  if (item.source !== 'lan-sync' && lanSyncController) {
    try {
      lanSyncController.broadcastItem(item);
    } catch (error) {
      console.error('[lan-sync:broadcast]', error);
    }
  }
}

function nextClipboardPollDelay() {
  if (copyWindowStartTime && Date.now() - copyWindowStartTime < USER_COPY_WINDOW_MS) return COPY_WINDOW_POLL_MS;
  if (copyMonitorReady) return MONITOR_HEALTH_POLL_MS;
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
  const inCopyWindow = copyWindowStartTime && Date.now() - copyWindowStartTime < USER_COPY_WINDOW_MS;
  // With the native monitor active, a timer wake is only a health check.  Do
  // not touch NSPasteboard unless its changeCount actually moved.
  if (copyMonitorReady && !clipboardChangePending && !inCopyWindow) return;
  clipboardChangePending = false;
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
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const size = adaptiveWindowSize(display);
  mainWindow = new BrowserWindow({
    width: size.width,
    height: size.height,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: 'AI Clipboard',
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    show: false,
    skipTaskbar: true,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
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
    prepareMainWindowForOverlay();
    app.show();
    mainWindow.show();
    mainWindow.moveTop();
    if (process.platform === 'darwin') app.focus({ steal: true });
    mainWindow.focus();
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
      if (previewWindows.size > 0) return;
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
  previewWindows.add(nextPreviewWindow);
  nextPreviewWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  nextPreviewWindow.setAlwaysOnTop(true, MAIN_WINDOW_TOP_LEVEL);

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
    previewWindows.delete(nextPreviewWindow);
    if (previewWindows.size === 0) restoreMainWindowAfterPreview();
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

app.whenReady().then(async () => {
  loadHistory();
  loadSettings();
  lanSyncController = createLanSyncController();
  if (settings.favoriteSync.enabled && decryptSecret(settings.favoriteSync.token)) {
    await syncFavoritesNow({ broadcastAfter: false }).catch((error) => {
      console.error('[favorite-sync:start]', error);
    });
  }
  if (settings.lanSync?.enabled) {
    await lanSyncController.start().catch((error) => {
      console.error('[lan-sync:start]', error);
    });
  }
  applyLaunchAtLogin();
  createApplicationMenu();
  createDockMenu();
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  createTray();
  screen.on('display-added', handleDisplayLayoutChange);
  screen.on('display-removed', handleDisplayLayoutChange);
  screen.on('display-metrics-changed', handleDisplayLayoutChange);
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
  ipcMain.handle('settings:get', () => publicSettings());
  ipcMain.handle('settings:save', (_event, nextSettings) => {
    const shortcuts = Array.isArray(nextSettings?.shortcuts)
      ? normalizeShortcutList(nextSettings.shortcuts)
      : normalizeShortcutList(settings.shortcuts);
    const nextSavedSettings = {
      shortcuts,
      launchAtLogin: Boolean(nextSettings?.launchAtLogin),
      defaultView: nextSettings?.defaultView === 'gallery' ? 'gallery' : 'list',
      windowBounds: settings.windowBounds,
      windowLayouts: settings.windowLayouts || {},
      favoriteSync: {
        ...settings.favoriteSync,
        enabled: Boolean(nextSettings?.favoriteSync?.enabled)
      },
      lanSync: settings.lanSync
    };

    const previousSettings = settings;
    const failedShortcuts = registerConfiguredShortcuts(nextSavedSettings.shortcuts);
    if (failedShortcuts.length) {
      registerConfiguredShortcuts(previousSettings.shortcuts);
      return { settings: publicSettings(), failedShortcuts };
    }

    settings = nextSavedSettings;
    saveSettings();
    applyLaunchAtLogin();
    if (settings.favoriteSync.enabled && decryptSecret(settings.favoriteSync.token)) scheduleFavoriteSync();
    return { settings: publicSettings(), failedShortcuts };
  });
  ipcMain.handle('favorites:sync-now', async () => {
    const result = await syncFavoritesNow();
    return { ...result, settings: publicSettings() };
  });
  ipcMain.handle('favorites:login', async () => loginGitHubForFavorites());
  ipcMain.handle('favorites:logout', () => logoutGitHubForFavorites());
  ipcMain.handle('lan-sync:status', () => lanSyncPublicStatus());
  ipcMain.handle('lan-sync:set-enabled', async (_event, enabled) => {
    if (!lanSyncController) lanSyncController = createLanSyncController();
    const status = await lanSyncController.setEnabled(Boolean(enabled));
    return { ok: true, settings: publicSettings(), lanSync: status };
  });
  ipcMain.handle('lan-sync:connect', async (_event, payload = {}) => {
    if (!lanSyncController) lanSyncController = createLanSyncController();
    if (!settings.lanSync.enabled) {
      await lanSyncController.setEnabled(true);
    }
    try {
      const status = await lanSyncController.connectToPeer({
        host: payload.host,
        port: payload.port,
        pin: payload.pin
      });
      return { ok: true, settings: publicSettings(), lanSync: status };
    } catch (error) {
      return {
        ok: false,
        message: error?.message || '连接失败',
        settings: publicSettings(),
        lanSync: lanSyncPublicStatus()
      };
    }
  });
  ipcMain.handle('lan-sync:disconnect', async () => {
    if (!lanSyncController) return { ok: true, settings: publicSettings(), lanSync: lanSyncPublicStatus() };
    const status = lanSyncController.disconnectPeer();
    return { ok: true, settings: publicSettings(), lanSync: status };
  });
  ipcMain.handle('lan-sync:unpair', async () => {
    if (!lanSyncController) return { ok: true, settings: publicSettings(), lanSync: lanSyncPublicStatus() };
    const status = await lanSyncController.unpair();
    return { ok: true, settings: publicSettings(), lanSync: status };
  });
  ipcMain.handle('lan-sync:regenerate-pin', async () => {
    if (!lanSyncController) lanSyncController = createLanSyncController();
    if (!settings.lanSync.enabled) await lanSyncController.setEnabled(true);
    const pin = lanSyncController.regeneratePin();
    return { ok: true, pin, settings: publicSettings(), lanSync: lanSyncPublicStatus() };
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
  ipcMain.handle('preview:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.close();
    return true;
  });
  ipcMain.handle('item:delete', (_event, id) => {
    const item = history.find((entry) => entry.id === id);
    if (!item) return false;
    if (item.favorite) {
      item.favorite = false;
      item.favoriteDeletedAt = new Date().toISOString();
    }
    moveItemsToTrash([item], 'delete');
    history = history.filter((entry) => entry.id !== id);
    pinnedIds.delete(id);
    saveHistory();
    scheduleFavoriteSync();
    broadcast();
    return true;
  });
  ipcMain.handle('item:favorite', (_event, id) => {
    const item = history.find((entry) => entry.id === id);
    if (!item) return false;
    item.favorite = !item.favorite;
    if (item.favorite) {
      if (!item.favoriteCategory) item.favoriteCategory = '默认';
      item.favoriteUpdatedAt = new Date().toISOString();
      item.favoriteDeletedAt = '';
    } else {
      item.favoriteDeletedAt = new Date().toISOString();
    }
    saveHistory();
    scheduleFavoriteSync();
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
    item.favoriteUpdatedAt = new Date().toISOString();
    item.favoriteDeletedAt = '';
    saveHistory();
    scheduleFavoriteSync();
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
  ipcMain.handle('item:create-favorite', async (_event, { text, imageDataUrl, name, category }) => {
    const sig = hash((text || imageDataUrl || '') + Date.now());
    let imagePath = '';
    let thumbnailPath = '';
    let imageSize = null;
    let kind = 'text';
    if (imageDataUrl) {
      kind = 'image';
      const buf = dataUrlToBuffer(imageDataUrl);
      if (buf) {
        const img = nativeImage.createFromBuffer(buf);
        const assets = writeImageAssets(sig, img);
        imagePath = assets.imagePath;
        thumbnailPath = assets.thumbnailPath;
        imageSize = img.getSize();
      }
    }
    const favName = (name || '').trim().slice(0, 80);
    const favCategory = (category || '默认').trim().slice(0, 40) || '默认';
    const item = {
      id: sig,
      signature: sig,
      kind,
      title: favName || (text ? text.slice(0, 80) : '图片'),
      text: text || '',
      html: '',
      imagePath,
      thumbnailPath,
      imageSize,
      createdAt: new Date().toISOString(),
      usedAt: new Date().toISOString(),
      source: 'manual',
      tags: inferTags(text || '', kind),
      favorite: true,
      favoriteName: favName,
      favoriteCategory: favCategory,
      favoriteUpdatedAt: new Date().toISOString(),
      favoriteDeletedAt: ''
    };
    history = [item, ...history].slice(0, MAX_ITEMS);
    saveHistory();
    scheduleFavoriteSync();
    broadcast();
    return item.id;
  });

  ipcMain.handle('history:clear', () => {
    const removable = history.filter((item) => !pinnedIds.has(item.id));
    removable.forEach((item) => {
      if (!item.favorite) return;
      item.favorite = false;
      item.favoriteDeletedAt = new Date().toISOString();
    });
    moveItemsToTrash(removable, 'clear');
    history = history.filter((item) => pinnedIds.has(item.id));
    saveHistory();
    scheduleFavoriteSync();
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

app.on('before-quit', async (event) => {
  if (!didRunBeforeQuitSync && settings.favoriteSync?.enabled && decryptSecret(settings.favoriteSync?.token)) {
    event.preventDefault();
    didRunBeforeQuitSync = true;
    clearTimeout(favoriteSyncTimer);
    await syncFavoritesNow({ broadcastAfter: false }).catch((error) => {
      console.error('[favorite-sync:quit]', error);
    });
    app.quit();
    return;
  }
  app.isQuitting = true;
  globalShortcut.unregisterAll();
  clearTimeout(pollTimer);
  clearTimeout(favoriteSyncTimer);
  if (lanSyncController) {
    lanSyncController.stop({ clearPairing: false }).catch(() => {});
  }
  if (copyMonitorProcess) copyMonitorProcess.kill();
});
