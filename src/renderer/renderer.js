const savedFilter = localStorage.getItem('clipFilter');
const savedFavoriteCategory = localStorage.getItem('clipFavoriteCategory');
const filterOrder = ['all', 'text', 'code', 'link', 'image', 'favorite'];
const RENDER_PAGE_SIZE = 150;

const state = {
  items: [],
  filter: filterOrder.includes(savedFilter) ? savedFilter : 'all',
  favoriteCategory: savedFavoriteCategory || 'all',
  query: '',
  selected: new Set(),
  focusedId: '',
  keyboardFocusVisible: false,
  mode: 'markdown',
  view: localStorage.getItem('clipView') || 'list',
  paused: false,
  detailId: null,
  imageFitMode: 'fit',
  groupImageIndex: 0,
  contextMenuId: null,
  categoryContextMenuTarget: null,
  renderLimit: RENDER_PAGE_SIZE
};

let imageClickTimer;
let imageWarmupRun = 0;
let middlePan = null;
let middlePanFrame = 0;
let scrollIdleTimer = 0;
let clickSelectionSnapshot = null;

const MAX_WARMUP_THUMBNAILS = 36;

const els = {
  items: document.querySelector('#items'),
  empty: document.querySelector('#emptyState'),
  search: document.querySelector('#searchInput'),
  clearSearch: document.querySelector('#clearSearch'),
  sectionTitle: document.querySelector('#sectionTitle'),
  emptyTitle: document.querySelector('#emptyTitle'),
  emptyDesc: document.querySelector('#emptyDesc'),
  countText: document.querySelector('#countText'),
  selectedCount: document.querySelector('#selectedCount'),
  selectionBar: document.querySelector('#selectionBar'),
  clearSelection: document.querySelector('#clearSelection'),
  deleteSelected: document.querySelector('#deleteSelected'),
  status: document.querySelector('#statusText'),
  copyAI: document.querySelector('#copyAI'),
  contextMenu: document.querySelector('#contextMenu'),
  contextMenuBackdrop: document.querySelector('#contextMenuBackdrop'),
  trashBtn: document.querySelector('#trashBtn'),
  settingsBtn: document.querySelector('#settingsBtn'),
  detailOverlay: document.querySelector('#detailOverlay'),
  detailKind: document.querySelector('#detailKind'),
  detailMeta: document.querySelector('#detailMeta'),
  detailBody: document.querySelector('#detailBody'),
  detailFit: document.querySelector('#detailFit'),
  detailCopy: document.querySelector('#detailCopy'),
  detailAI: document.querySelector('#detailAI'),
  detailClose: document.querySelector('#detailClose'),
  settingsOverlay: document.querySelector('#settingsOverlay'),
  settingsClose: document.querySelector('#settingsClose'),
  shortcutOne: document.querySelector('#shortcutOne'),
  shortcutTwo: document.querySelector('#shortcutTwo'),
  launchAtLogin: document.querySelector('#launchAtLogin'),
  defaultView: document.querySelector('#defaultView'),
  favoriteSyncEnabled: document.querySelector('#favoriteSyncEnabled'),
  favoriteSyncLoginState: document.querySelector('#favoriteSyncLoginState'),
  favoriteSyncLastSynced: document.querySelector('#favoriteSyncLastSynced'),
  favoriteSyncLogin: document.querySelector('#favoriteSyncLogin'),
  favoriteSyncLogout: document.querySelector('#favoriteSyncLogout'),
  favoriteSyncNow: document.querySelector('#favoriteSyncNow'),
  favoriteSyncStatus: document.querySelector('#favoriteSyncStatus'),
  lanSyncEnabled: document.querySelector('#lanSyncEnabled'),
  lanSyncDeviceState: document.querySelector('#lanSyncDeviceState'),
  lanSyncLocalInfo: document.querySelector('#lanSyncLocalInfo'),
  lanSyncPin: document.querySelector('#lanSyncPin'),
  lanSyncStatus: document.querySelector('#lanSyncStatus'),
  lanSyncPeer: document.querySelector('#lanSyncPeer'),
  lanSyncPeerList: document.querySelector('#lanSyncPeerList'),
  lanSyncHost: document.querySelector('#lanSyncHost'),
  lanSyncPinInput: document.querySelector('#lanSyncPinInput'),
  lanSyncRefreshPin: document.querySelector('#lanSyncRefreshPin'),
  lanSyncConnect: document.querySelector('#lanSyncConnect'),
  lanSyncDisconnect: document.querySelector('#lanSyncDisconnect'),
  lanSyncUnpair: document.querySelector('#lanSyncUnpair'),
  settingsHint: document.querySelector('#settingsHint'),
  settingsSave: document.querySelector('#settingsSave'),
  favoriteCategories: document.querySelector('#favoriteCategories'),
  favoriteOverlay: document.querySelector('#favoriteOverlay'),
  favoriteClose: document.querySelector('#favoriteClose'),
  favoriteName: document.querySelector('#favoriteName'),
  favoriteCategory: document.querySelector('#favoriteCategory'),
  newFavoriteCategoryWrap: document.querySelector('#newFavoriteCategoryWrap'),
  newFavoriteCategory: document.querySelector('#newFavoriteCategory'),
  newFavoriteCategoryBtn: document.querySelector('#newFavoriteCategoryBtn'),
  favoriteSave: document.querySelector('#favoriteSave'),
  newFavoriteBtn: document.querySelector('#newFavoriteBtn'),
  emptyNewFavoriteBtn: document.querySelector('#emptyNewFavoriteBtn'),
  createFavoriteOverlay: document.querySelector('#createFavoriteOverlay'),
  createFavoriteClose: document.querySelector('#createFavoriteClose'),
  createFavoriteText: document.querySelector('#createFavoriteText'),
  createFavoriteTextPane: document.querySelector('#createFavoriteTextPane'),
  createFavoriteImagePane: document.querySelector('#createFavoriteImagePane'),
  createFavoriteImage: document.querySelector('#createFavoriteImage'),
  imageUploadLabel: document.querySelector('#imageUploadLabel'),
  imageUploadHint: document.querySelector('#imageUploadHint'),
  imagePreview: document.querySelector('#imagePreview'),
  createFavoriteName: document.querySelector('#createFavoriteName'),
  createFavoriteCategory: document.querySelector('#createFavoriteCategory'),
  createNewCategoryWrap: document.querySelector('#createNewCategoryWrap'),
  createNewCategory: document.querySelector('#createNewCategory'),
  createNewCategoryBtn: document.querySelector('#createNewCategoryBtn'),
  createFavoriteSave: document.querySelector('#createFavoriteSave')
};

function formatTime(value) {
  const date = new Date(value);
  const diff = Date.now() - date.getTime();
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

function kindLabel(kind) {
  return {
    text: '文本',
    code: '代码',
    link: '链接',
    image: '图片',
    imageGroup: '组合图片',
    html: 'HTML',
    path: '路径',
    group: '组合'
  }[kind] || kind;
}

function visibleItems() {
  const query = state.query.toLowerCase();
  return state.items
    .filter((item) => {
      if (state.filter === 'favorite') {
        if (!item.favorite) return false;
        return state.favoriteCategory === 'all' || (item.favoriteCategory || '默认') === state.favoriteCategory;
      }
      if (state.filter === 'all') return true;
      if (state.filter === 'image') return item.kind === 'image' || item.kind === 'imageGroup';
      return item.kind === state.filter;
    })
    .filter((item) => {
      if (!query) return true;
      return [
        item.title,
        item.text,
        item.html,
        item.kind,
        item.favoriteName,
        item.favoriteCategory,
        ...(item.tags || [])
      ].join(' ').toLowerCase().includes(query);
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

function ensureFocusedItem(items = visibleItems()) {
  if (!items.length) {
    state.focusedId = '';
    return '';
  }
  if (state.keyboardFocusVisible && (!state.focusedId || !items.some((item) => item.id === state.focusedId))) {
    state.focusedId = items[0].id;
  }
  return state.focusedId;
}

function syncFocusedElements(previousId = '') {
  if (previousId) {
    els.items.querySelector(`[data-id="${CSS.escape(previousId)}"]`)?.classList.remove('focused');
  }
  els.items.querySelectorAll('.focused').forEach((element) => {
    if (element.dataset.id !== state.focusedId) element.classList.remove('focused');
  });
  if (state.keyboardFocusVisible && state.focusedId) {
    els.items.querySelector(`[data-id="${CSS.escape(state.focusedId)}"]`)?.classList.add('focused');
  }
}

function hideKeyboardFocus() {
  if (!state.keyboardFocusVisible) return;
  state.keyboardFocusVisible = false;
  syncFocusedElements();
}

function scrollFocusedIntoView() {
  if (!state.focusedId) return;
  const element = els.items.querySelector(`[data-id="${CSS.escape(state.focusedId)}"]`);
  element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function moveFocus(offset) {
  const items = visibleItems();
  if (!items.length) return;
  const previousId = state.focusedId;
  const currentIndex = items.findIndex((item) => item.id === state.focusedId);
  const fallbackIndex = offset < 0 ? items.length - 1 : 0;
  const nextIndex = currentIndex < 0
    ? fallbackIndex
    : Math.min(items.length - 1, Math.max(0, currentIndex + offset));
  state.focusedId = items[nextIndex].id;
  state.keyboardFocusVisible = true;
  syncFocusedElements(previousId);
  scrollFocusedIntoView();
}

function setFilter(filter) {
  state.filter = filter;
  state.focusedId = '';
  state.keyboardFocusVisible = false;
  state.renderLimit = RENDER_PAGE_SIZE;
  localStorage.setItem('clipFilter', state.filter);
  localStorage.setItem('clipFavoriteCategory', state.favoriteCategory);
  closeContextMenu();
  render();
  scrollFocusedIntoView();
}

function moveFilter(offset) {
  const currentIndex = Math.max(0, filterOrder.indexOf(state.filter));
  const nextIndex = (currentIndex + offset + filterOrder.length) % filterOrder.length;
  setFilter(filterOrder[nextIndex]);
}

function render() {
  const items = visibleItems();
  state.filteredCount = items.length;
  const pageItems = items.slice(0, state.renderLimit);
  const favoriteTotal = state.items.filter((item) => item.favorite).length;
  ensureFocusedItem(pageItems);
  els.countText.textContent = state.filter === 'favorite' ? `${favoriteTotal} 收藏` : `${state.items.length} 记录`;
  els.sectionTitle.textContent = state.filter === 'favorite' ? '我的收藏' : '最近使用';
  els.emptyTitle.textContent = state.filter === 'favorite' ? '还没有这个分类的收藏' : '复制任意内容后会出现在这里';
  els.emptyDesc.textContent = state.filter === 'favorite'
    ? '点星标会加入收藏；右键收藏项可以命名和设置分类。'
    : '文本、代码、链接和图片都会被整理成适合 AI 使用的片段。';
  updateSelectionControls();
  renderFavoriteCategories();
  const isFavoriteFilter = state.filter === 'favorite';
  els.newFavoriteBtn.hidden = !isFavoriteFilter;
  els.emptyNewFavoriteBtn.hidden = !(isFavoriteFilter && items.length === 0);
  els.empty.hidden = items.length > 0;
  els.items.hidden = items.length === 0;
  els.items.classList.toggle('list-view', state.view === 'list');
  els.items.classList.toggle('gallery-view', state.view === 'gallery');
  document.querySelectorAll('.view-mode').forEach((button) => {
    button.classList.toggle('active', button.dataset.view === state.view);
  });
  document.querySelectorAll('.filter').forEach((button) => {
    button.classList.toggle('active', button.dataset.filter === state.filter);
  });

  els.items.innerHTML = pageItems
    .map((item) => (state.view === 'list' ? renderListItem(item) : renderGalleryItem(item)))
    .join('');
}

function favoriteCategories() {
  const categories = state.items
    .filter((item) => item.favorite)
    .map((item) => item.favoriteCategory || '默认')
    .filter(Boolean);
  return [...new Set(categories)].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function renderFavoriteCategories() {
  const categories = favoriteCategories();
  if (state.favoriteCategory !== 'all' && !categories.includes(state.favoriteCategory)) {
    categories.push(state.favoriteCategory);
    categories.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }
  const show = state.filter === 'favorite' && categories.length > 0;
  els.favoriteCategories.hidden = !show;
  if (!show) {
    els.favoriteCategories.innerHTML = '';
    return;
  }
  els.favoriteCategories.innerHTML = [
    `<button class="${state.favoriteCategory === 'all' ? 'active' : ''}" data-favorite-category="__all__">全部收藏</button>`,
    ...categories.map((category) => `
      <button class="${state.favoriteCategory === category ? 'active' : ''}" data-favorite-category="${escapeHtml(category)}">${escapeHtml(category)}</button>
    `)
  ].join('');
}

async function renameFavoriteCategory(category) {
  if (!category || category === '默认') return;
  const affected = state.items.filter((item) => item.favorite && (item.favoriteCategory || '默认') === category);
  const nextName = normalizeText(prompt(`重命名分类"${category}"为：`, category) || '').slice(0, 40);
  if (!nextName || nextName === category) return;
  await Promise.all(affected.map((item) => {
    item.favoriteCategory = nextName;
    return window.clipAPI.updateFavorite(item.id, { favoriteName: item.favoriteName || '', favoriteCategory: nextName });
  }));
  if (state.favoriteCategory === category) {
    state.favoriteCategory = nextName;
    localStorage.setItem('clipFavoriteCategory', state.favoriteCategory);
  }
  render();
}

async function deleteFavoriteCategory(category) {
  if (!category || category === '默认') return;
  const affected = state.items.filter((item) => item.favorite && (item.favoriteCategory || '默认') === category);
  if (!affected.length) return;
  if (!confirm(`删除分类"${category}"？里面的 ${affected.length} 条收藏会移到"默认"分类，收藏本身不会被删除。`)) return;
  await Promise.all(affected.map((item) => {
    item.favoriteCategory = '默认';
    return window.clipAPI.updateFavorite(item.id, { favoriteName: item.favoriteName || '', favoriteCategory: '默认' });
  }));
  if (state.favoriteCategory === category) {
    state.favoriteCategory = 'all';
    localStorage.setItem('clipFavoriteCategory', state.favoriteCategory);
  }
  render();
}

function openCategoryContextMenu(category, x, y) {
  state.contextMenuId = null;
  state.categoryContextMenuTarget = category;
  els.contextMenu.innerHTML = `
    <button data-category-action="rename">重命名</button>
    <button class="danger" data-category-action="delete">删除</button>
  `;
  els.contextMenu.hidden = false;
  els.contextMenuBackdrop.hidden = false;
  els.contextMenu.style.left = `${x}px`;
  els.contextMenu.style.top = `${y}px`;

  requestAnimationFrame(() => {
    const rect = els.contextMenu.getBoundingClientRect();
    const margin = 10;
    const left = Math.min(Math.max(margin, x), window.innerWidth - rect.width - margin);
    const top = Math.min(Math.max(margin, y), window.innerHeight - rect.height - margin);
    els.contextMenu.style.left = `${left}px`;
    els.contextMenu.style.top = `${top}px`;
  });
}

function collectThumbnailUrls(items) {
  const urls = [];
  items.forEach((item) => {
    if (item.thumbnailUrl || item.imageUrl) urls.push(item.thumbnailUrl || item.imageUrl);
    (item.groupImages || []).forEach((image) => {
      if (image.thumbnailUrl || image.imageUrl) urls.push(image.thumbnailUrl || image.imageUrl);
    });
  });
  return [...new Set(urls)];
}

function warmupThumbnailCache(items) {
  if (document.hidden) return;
  const run = ++imageWarmupRun;
  const urls = collectThumbnailUrls(items.slice(0, MAX_WARMUP_THUMBNAILS));
  let index = 0;
  const loadNext = (deadline) => {
    while ((deadline ? deadline.timeRemaining() > 2 : true) && run === imageWarmupRun && index < urls.length) {
      const img = new Image();
      img.decoding = 'async';
      img.src = urls[index];
      index += 1;
      if (deadline) break;
    }
    if (run === imageWarmupRun && index < urls.length) {
      if (typeof requestIdleCallback !== 'undefined') {
        requestIdleCallback(loadNext, { timeout: 2000 });
      } else {
        setTimeout(loadNext, 16);
      }
    }
  };
  if (typeof requestIdleCallback !== 'undefined') {
    requestIdleCallback(loadNext, { timeout: 2000 });
  } else {
    setTimeout(loadNext, 16);
  }
}

function updateSelectionControls() {
  els.selectedCount.textContent = `已选 ${state.selected.size} 条`;
  els.copyAI.textContent = state.selected.size > 1 ? '复制组合' : '复制当前并隐藏';
  els.selectionBar.hidden = state.selected.size === 0;
}

async function deleteSelectedItems() {
  const ids = [...state.selected];
  if (!ids.length) return;
  state.selected.clear();
  updateSelectionControls();
  await Promise.all(ids.map((id) => window.clipAPI.deleteItem(id)));
  els.status.textContent = ids.length > 1 ? `已删除 ${ids.length} 条` : '已删除';
  setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
  render();
}

function updateSelectedElement(id) {
  const itemElement = [...els.items.children].find((element) => element.dataset.id === id);
  if (!itemElement) return;
  const selected = state.selected.has(id);
  itemElement.classList.toggle('selected', selected);
  const check = itemElement.querySelector('.check');
  if (check) check.classList.toggle('on', selected);
}

function updateSelection(id) {
  if (state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  updateSelectedElement(id);
  updateSelectionControls();
}

function renderGalleryItem(item) {
  const selected = state.selected.has(item.id);
  const focused = state.keyboardFocusVisible && state.focusedId === item.id;
  const pinned = Boolean(item.pinned);
  const galleryImage = item.thumbnailUrl || item.imageUrl || item.groupImages?.[0]?.thumbnailUrl || item.groupImages?.[0]?.imageUrl;
  const displayTitle = item.favoriteName || kindLabel(item.kind);
  const preview = galleryImage
    ? `<img loading="lazy" decoding="async" fetchpriority="low" src="${galleryImage}" draggable="true" alt="clipboard image" />`
    : `<p>${escapeHtml(item.text || item.html || '空内容')}</p>`;
  const tags = (item.tags || []).map((tag) => `<span>${escapeHtml(tag)}</span>`).join('');
  return `
    <article class="clip-card ${selected ? 'selected' : ''} ${focused ? 'focused' : ''} ${pinned ? 'pinned' : ''}" data-id="${item.id}" data-kind="${item.kind}"${item.kind === 'image' || item.kind === 'imageGroup' ? ' draggable="true"' : ''}>
      <div class="card-top">
        <button class="check ${selected ? 'on' : ''}" data-action="select" title="选择">✓</button>
        <div>
          <strong>${escapeHtml(displayTitle)}</strong>
          <time>${formatTime(item.createdAt)}</time>
        </div>
        <button class="star ${item.favorite ? 'on' : ''}" data-action="favorite" title="收藏">★</button>
      </div>
      <div class="preview">${preview}</div>
      <div class="tags">${tags}</div>
      <div class="card-actions">
        <button data-action="copy" title="复制回系统剪贴板">复制</button>
        <button data-action="view" title="查看完整内容">查看</button>
        <button data-action="pin" title="固定">${item.pinned ? '取消固定' : '固定'}</button>
        <button data-action="delete" title="删除">删除</button>
      </div>
    </article>
  `;
}

function renderListItem(item) {
  const selected = state.selected.has(item.id);
  const focused = state.keyboardFocusVisible && state.focusedId === item.id;
  const pinned = Boolean(item.pinned);
  const rowImage = item.thumbnailUrl || item.imageUrl || item.groupImages?.[0]?.thumbnailUrl || item.groupImages?.[0]?.imageUrl;
  const imageStack = item.kind === 'imageGroup' && item.groupImages?.length
    ? `<div class="image-stack">${item.groupImages.slice(0, 3).map((imageItem) => `<img loading="lazy" decoding="async" fetchpriority="low" src="${imageItem.thumbnailUrl || imageItem.imageUrl}" draggable="true" alt="clipboard image" />`).join('')}</div>`
    : '';
  const image = imageStack || (rowImage
    ? `<img loading="lazy" decoding="async" fetchpriority="low" src="${rowImage}" data-full-src="${item.imageUrl || rowImage}" draggable="true" alt="clipboard image" />`
    : `<div class="list-kind">${kindLabel(item.kind).slice(0, 1)}</div>`);
  const rawText = item.groupText || item.text || item.html || (rowImage ? '图片' : '空内容');
  const text = escapeHtml(rawText);
  const favoriteName = item.favoriteName ? escapeHtml(item.favoriteName) : '';
  const favoriteCategory = item.favorite && item.favoriteCategory ? escapeHtml(item.favoriteCategory) : '';
  const favoriteCategoryPill = favoriteCategory ? `<span class="favorite-category-pill">${favoriteCategory}</span>` : '';
  const meta = [kindLabel(item.kind), ...(item.tags || []).filter((tag) => tag !== item.kind)].filter(Boolean).join(' · ');
  const imageSizeText = item.imageSize?.width && item.imageSize?.height ? `${item.imageSize.width} x ${item.imageSize.height}` : '尺寸未知';
  const imageGroupText = item.groupImages?.length ? `${item.groupImages.length} 张图片` : '组合图片';
  const mainContent =
    item.kind === 'imageGroup'
      ? `<div class="image-row-info"><strong>${favoriteName || '组合图片'}</strong><span>${escapeHtml(imageGroupText)}</span>${favoriteCategoryPill}</div>`
      : item.kind === 'group'
      ? renderGroupPreview(item)
      : item.kind === 'image'
        ? `<div class="image-row-info"><strong>${favoriteName || '图片'}</strong><span>${escapeHtml(imageSizeText)}</span>${favoriteCategoryPill}</div>`
        : `<p>${favoriteName || text}</p><div class="row-meta"><span>${escapeHtml(meta || '剪贴板')}</span>${favoriteCategoryPill}</div>`;
  return `
    <article class="clip-row ${selected ? 'selected' : ''} ${focused ? 'focused' : ''} ${pinned ? 'pinned' : ''}" data-id="${item.id}" data-kind="${item.kind}"${item.kind === 'image' || item.kind === 'imageGroup' ? ' draggable="true"' : ''}>
      <button class="check ${selected ? 'on' : ''}" data-action="select" title="选择">✓</button>
      <time>${formatTime(item.createdAt)}</time>
      <div class="row-thumb">${image}</div>
      <div class="row-main">${mainContent}</div>
      <div class="row-actions">
        <button class="icon-action" data-action="copy" title="复制回系统剪贴板">⧉</button>
        <button class="more-btn" data-action="menu" title="更多">…</button>
      </div>
    </article>
  `;
}

function renderGroupPreview(item) {
  const allBlocks = String(item.groupText || item.text || '')
    .split(/\n\n(?=\d+\.\n)/)
    .map((block) => block.replace(/^(\d+)\.\n/, '$1. ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const blocks = allBlocks.slice(0, 2);
  const count = item.groupCount || allBlocks.length || 0;
  const more = count > blocks.length ? `<em>+ ${count - blocks.length} 条</em>` : '';
  const rows = blocks.map((block) => `<span>${escapeHtml(block)}</span>`).join('');
  const title = item.favoriteName || `组合 · ${count} 条内容`;
  const category = item.favorite && item.favoriteCategory ? `<em>${escapeHtml(item.favoriteCategory)}</em>` : '';
  return `
    <div class="group-preview">
      <strong>${escapeHtml(title)}</strong>
      <div>${rows || '<span>空组合</span>'}${more}</div>
      ${category}
    </div>
  `;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function setItems(items) {
  state.items = items;
  const ids = new Set(items.map((item) => item.id));
  state.selected = new Set([...state.selected].filter((id) => ids.has(id)));
  if (state.detailId && !ids.has(state.detailId)) closeDetail();
  render();
  warmupThumbnailCache(visibleItems());
}

function findItem(id) {
  return state.items.find((item) => item.id === id);
}

function openDetail(id) {
  const item = findItem(id);
  if (!item) return;
  if (item.imageUrl) {
    window.clipAPI.previewImage(id);
    return;
  }
  if (item.kind === 'imageGroup' && item.groupImages?.length) {
    openImageGroupDetail(item);
    return;
  }
  state.detailId = id;
  state.imageFitMode = 'fit';
  state.groupImageIndex = 0;
  els.detailKind.textContent = kindLabel(item.kind);
  els.detailMeta.textContent = `${formatTime(item.createdAt)} · ${(item.tags || []).join(', ') || '无标签'}`;
  els.detailBody.innerHTML = item.imageUrl
    ? `<img src="${item.imageUrl}" alt="clipboard image detail" />`
    : `<pre>${escapeHtml(item.text || item.html || '空内容')}</pre>`;
  const panel = document.querySelector('.detail-panel');
  panel.classList.toggle('image-detail', Boolean(item.imageUrl));
  panel.classList.toggle('actual-size', false);
  els.detailFit.hidden = !item.imageUrl;
  els.detailFit.textContent = '原图';
  els.detailOverlay.hidden = false;
}

function openImageGroupDetail(item, index = 0) {
  state.detailId = item.id;
  state.imageFitMode = 'fit';
  state.groupImageIndex = Math.min(Math.max(index, 0), item.groupImages.length - 1);
  renderImageGroupDetail();
  els.detailOverlay.hidden = false;
}

function renderImageGroupDetail() {
  const item = state.detailId ? findItem(state.detailId) : null;
  if (!item?.groupImages?.length) return;
  const images = item.groupImages;
  const current = images[state.groupImageIndex] || images[0];
  const sizeText = current.imageSize?.width && current.imageSize?.height
    ? `${current.imageSize.width} x ${current.imageSize.height}`
    : '尺寸未知';
  els.detailKind.textContent = '组合图片';
  els.detailMeta.textContent = `${formatTime(item.createdAt)} · ${images.length} 张 · 当前 ${state.groupImageIndex + 1}/${images.length} · ${sizeText}`;
  els.detailBody.innerHTML = `
    <section class="group-viewer">
      <div class="group-stage">
        <button class="group-nav prev" data-group-action="prev" title="上一张">‹</button>
        <img src="${current.imageUrl || current.thumbnailUrl}" alt="group image ${state.groupImageIndex + 1}" />
        <button class="group-nav next" data-group-action="next" title="下一张">›</button>
      </div>
      <div class="group-strip" aria-label="组合图片缩略图">
        ${images.map((image, index) => `
          <button class="${index === state.groupImageIndex ? 'active' : ''}" data-group-index="${index}" title="第 ${index + 1} 张">
            <img src="${image.thumbnailUrl || image.imageUrl}" alt="thumbnail ${index + 1}" />
            <span>${index + 1}</span>
          </button>
        `).join('')}
      </div>
    </section>
  `;
  const panel = document.querySelector('.detail-panel');
  panel.classList.add('image-detail', 'group-image-detail');
  panel.classList.toggle('actual-size', false);
  els.detailFit.hidden = true;
}

function closeContextMenu() {
  state.contextMenuId = null;
  state.categoryContextMenuTarget = null;
  els.contextMenu.hidden = true;
  els.contextMenu.innerHTML = '';
  els.contextMenuBackdrop.hidden = true;
}

function openContextMenu(id, x, y) {
  const item = findItem(id);
  if (!item) return;
  const hasSelectionAction = state.selected.size > 1 && state.selected.has(id);
  const favoriteLabel = item.favorite ? '取消收藏' : '收藏';
  const pinLabel = item.pinned ? '取消固定' : '固定';
  const multiItems = hasSelectionAction
    ? `
      <button data-action="copy-selection">复制选中组合</button>
      <button data-action="paste-selection">复制选中组合并粘贴</button>
      <button class="danger" data-action="delete-selection">删除选中的 ${state.selected.size} 条</button>
      <div class="context-separator"></div>
    `
    : '';

  state.contextMenuId = id;
  els.contextMenu.innerHTML = `
    ${multiItems}
    <button data-action="view">查看</button>
    <button data-action="copy">复制</button>
    <button data-action="copy-paste">复制并粘贴</button>
    <button data-action="favorite">${favoriteLabel}</button>
    <button data-action="edit-favorite">${item.favorite ? '编辑收藏' : '收藏并命名'}</button>
    <button data-action="pin">${pinLabel}</button>
    <div class="context-separator"></div>
    <button class="danger" data-action="delete">删除</button>
  `;
  els.contextMenu.hidden = false;
  els.contextMenuBackdrop.hidden = false;
  els.contextMenu.style.left = `${x}px`;
  els.contextMenu.style.top = `${y}px`;

  requestAnimationFrame(() => {
    const rect = els.contextMenu.getBoundingClientRect();
    const margin = 10;
    const left = Math.min(Math.max(margin, x), window.innerWidth - rect.width - margin);
    const top = Math.min(Math.max(margin, y), window.innerHeight - rect.height - margin);
    els.contextMenu.style.left = `${left}px`;
    els.contextMenu.style.top = `${top}px`;
  });
}

async function runContextAction(action, id) {
  if (!id) return;
  if (action === 'copy-selection' || action === 'paste-selection') {
    const ids = [...state.selected];
    requestImmediateHide();
    state.selected.clear();
    updateSelectionControls();
    render();
    const result = await window.clipAPI.copyGroup(ids, {
      hideAfterCopy: true,
      pasteAfterCopy: action === 'paste-selection'
    });
    if (result) {
      els.status.textContent = result.kind === 'imageGroup'
        ? `已复制 ${result.count} 张图片`
        : action === 'paste-selection'
          ? `已生成组合并粘贴，${result.count} 条`
          : `已复制组合，${result.count} 条`;
      setTimeout(() => (els.status.textContent = '本地保存，不上传'), 2200);
    }
    return;
  }
  if (action === 'delete-selection') {
    await deleteSelectedItems();
    return;
  }
  if (action === 'view') openDetail(id);
  if (action === 'copy') {
    const highlighted = getHighlightedText();
    if (highlighted) {
      await navigator.clipboard.writeText(highlighted);
      await window.clipAPI.hideWindow();
    } else {
      requestImmediateHide();
      await window.clipAPI.copyItem(id, { hideAfterCopy: true, pasteAfterCopy: false });
    }
  }
  if (action === 'copy-paste') {
    const highlighted = getHighlightedText();
    if (highlighted) await window.clipAPI.pasteSelection(highlighted, { hideAfterCopy: true, pasteAfterCopy: true });
    else {
      requestImmediateHide();
      await window.clipAPI.copyItem(id, { hideAfterCopy: true, pasteAfterCopy: true });
    }
  }
  if (action === 'favorite') {
    const isFavorite = await window.clipAPI.favoriteItem(id);
    els.status.textContent = isFavorite ? '已收藏，可在顶部“收藏”里查看' : '已取消收藏';
    setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
  }
  if (action === 'edit-favorite') openFavoriteEditor(id);
  if (action === 'pin') await window.clipAPI.pinItem(id);
  if (action === 'delete') {
    await window.clipAPI.deleteItem(id);
    state.selected.delete(id);
    els.status.textContent = '已删除';
    setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1600);
  }
  if (action === 'copy') {
    els.status.textContent = '已复制回系统剪贴板';
    setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
  }
}

function getHighlightedText() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return '';
  const node = selection.anchorNode;
  if (!node) return '';
  if (els.items.contains(node) || els.detailBody.contains(node)) return selection.toString();
  return '';
}

function hideAfterNativeSelectionCopy() {
  if (!getHighlightedText()) return;
  setTimeout(() => {
    window.clipAPI.hideWindow();
  }, 0);
}

function requestImmediateHide() {
  try {
    window.clipAPI.hideWindow();
  } catch {}
}

async function copySelectedToClipboard() {
  const ids = state.selected.size ? [...state.selected] : [state.focusedId || visibleItems()[0]?.id].filter(Boolean);
  if (!ids.length) return;
  requestImmediateHide();
  state.selected.clear();
  updateSelectionControls();
  render();

  if (ids.length === 1) {
    await window.clipAPI.copyItem(ids[0], { hideAfterCopy: true, pasteAfterCopy: false });
    els.status.textContent = '已复制当前项';
    render();
    setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
    return;
  }

  const result = await window.clipAPI.copyGroup(ids, { hideAfterCopy: true, pasteAfterCopy: false });
  if (!result) return;
  els.status.textContent = result.kind === 'imageGroup' ? `已复制 ${result.count} 张图片` : `已复制组合，${result.count} 条`;
  render();
  setTimeout(() => (els.status.textContent = '本地保存，不上传'), result.kind === 'imageGroup' ? 3200 : 2200);
}

function closeDetail() {
  state.detailId = null;
  state.imageFitMode = 'fit';
  state.groupImageIndex = 0;
  els.detailOverlay.hidden = true;
  els.detailFit.hidden = true;
  els.detailBody.innerHTML = '';
  document.querySelector('.detail-panel')?.classList.remove('image-detail', 'actual-size', 'group-image-detail');
}

function setImageFitMode(mode) {
  const item = state.detailId ? findItem(state.detailId) : null;
  if (!item?.imageUrl) return;
  state.imageFitMode = mode === 'actual' ? 'actual' : 'fit';
  document.querySelector('.detail-panel').classList.toggle('actual-size', state.imageFitMode === 'actual');
  els.detailFit.textContent = state.imageFitMode === 'actual' ? '适应' : '原图';
}

function toggleImageFitMode() {
  setImageFitMode(state.imageFitMode === 'fit' ? 'actual' : 'fit');
}

function formatSyncTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const diff = Date.now() - date.getTime();
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return date.toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function updateFavoriteSyncStatus(sync = {}) {
  if (!els.favoriteSyncStatus) return;
  const loggedIn = Boolean(sync.loggedIn);
  const loginAvailable = Boolean(sync.loginAvailable);
  els.favoriteSyncLoginState.textContent = loggedIn ? '已登录 GitHub' : '未登录 GitHub';
  els.favoriteSyncEnabled.checked = Boolean(sync.enabled);
  els.favoriteSyncEnabled.disabled = !loggedIn;
  els.favoriteSyncLogin.hidden = loggedIn;
  els.favoriteSyncLogin.disabled = !loginAvailable;
  els.favoriteSyncLogout.hidden = !loggedIn;
  els.favoriteSyncNow.disabled = !loggedIn || !sync.enabled || sync.status === 'syncing';

  if (!loggedIn) {
    els.favoriteSyncStatus.textContent = loginAvailable ? '未登录' : '当前版本未启用 GitHub 登录';
    els.favoriteSyncLastSynced.textContent = '从未同步';
    return;
  }

  const labels = {
    syncing: '正在同步...',
    synced: '已同步',
    error: '同步失败',
    idle: sync.enabled ? '已开启' : '已关闭'
  };
  els.favoriteSyncStatus.textContent = labels[sync.status] || labels.idle;
  if (sync.status === 'error' && sync.lastError) {
    els.favoriteSyncStatus.textContent = '同步失败';
  }
  els.favoriteSyncLastSynced.textContent = formatSyncTime(sync.lastSyncedAt) || '从未同步';
}

function lanSyncStatusLabel(sync = {}) {
  if (!sync.enabled) return '未开启';
  const labels = {
    idle: '未开启',
    listening: '等待配对',
    waiting: '等待重连',
    connecting: '正在连接...',
    connected: '已连接',
    error: '出错'
  };
  if (sync.status === 'error' && sync.lastError) return sync.lastError;
  if (sync.lastError && sync.status === 'waiting') return sync.lastError;
  return labels[sync.status] || '就绪';
}

function updateLanSyncStatus(sync = {}) {
  if (!els.lanSyncEnabled) return;
  els.lanSyncEnabled.checked = Boolean(sync.enabled);
  els.lanSyncDeviceState.textContent = sync.deviceName
    ? `${sync.deviceName}${sync.localAddress ? ` · ${sync.localAddress}` : ''}`
    : (sync.enabled ? '已开启' : '未开启');
  els.lanSyncLocalInfo.textContent = sync.localAddress
    ? `${sync.localAddress}:${sync.port || ''}`
    : (sync.enabled ? '获取中…' : '—');
  els.lanSyncPin.textContent = sync.enabled && sync.pairingPin ? sync.pairingPin : (sync.paired ? '已配对' : '—');
  els.lanSyncStatus.textContent = lanSyncStatusLabel(sync);
  els.lanSyncPeer.textContent = sync.peer?.deviceName
    ? `${sync.peer.deviceName}${sync.peer.host ? ` (${sync.peer.host})` : ''}`
    : '无';

  const connected = Boolean(sync.connected);
  els.lanSyncConnect.hidden = connected;
  els.lanSyncDisconnect.hidden = !connected;
  els.lanSyncUnpair.hidden = !sync.paired && !connected;
  els.lanSyncRefreshPin.disabled = !sync.enabled;
  els.lanSyncConnect.disabled = !sync.enabled || connected;
  els.lanSyncHost.disabled = !sync.enabled || connected;
  els.lanSyncPinInput.disabled = !sync.enabled || connected;

  const peers = Array.isArray(sync.peers) ? sync.peers : [];
  if (!peers.length) {
    els.lanSyncPeerList.innerHTML = '<div class="lan-peer-empty">暂无发现其他设备</div>';
  } else {
    els.lanSyncPeerList.innerHTML = peers.map((peer) => `
      <button type="button" class="lan-peer-btn" data-host="${escapeHtml(peer.host)}" data-port="${escapeHtml(String(peer.port || ''))}" data-name="${escapeHtml(peer.deviceName || '')}">
        <span>${escapeHtml(peer.deviceName || 'Mac')}</span>
        <span>${escapeHtml(peer.host || '')}</span>
      </button>
    `).join('');
  }
}

function moveGroupImage(offset) {
  const item = state.detailId ? findItem(state.detailId) : null;
  if (!item?.groupImages?.length) return;
  const count = item.groupImages.length;
  state.groupImageIndex = (state.groupImageIndex + offset + count) % count;
  renderImageGroupDetail();
}

async function openSettings() {
  const current = await window.clipAPI.getSettings();
  els.shortcutOne.value = displayShortcut(current.shortcuts?.[0] || '');
  els.shortcutTwo.value = displayShortcut(current.shortcuts?.[1] || '');
  els.launchAtLogin.checked = Boolean(current.launchAtLogin);
  els.defaultView.value = current.defaultView || 'list';
  updateFavoriteSyncStatus(current.favoriteSync);
  updateLanSyncStatus(current.lanSync || {});
  els.settingsHint.textContent = '格式示例：Command+Shift+V、Command+Control+K、Control+Q';
  els.settingsOverlay.hidden = false;
}

function closeSettings() {
  els.settingsOverlay.hidden = true;
}

function openFavoriteEditor(id) {
  const item = findItem(id);
  if (!item) return;
  const categories = ['默认', ...favoriteCategories().filter((category) => category !== '默认')];
  const currentCategory = item.favoriteCategory || '默认';
  els.favoriteOverlay.dataset.id = id;
  els.favoriteName.value = item.favoriteName || '';
  els.favoriteCategory.innerHTML = categories
    .map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`)
    .join('');
  els.favoriteCategory.value = categories.includes(currentCategory) ? currentCategory : '默认';
  els.newFavoriteCategoryWrap.hidden = true;
  els.newFavoriteCategory.value = '';
  els.newFavoriteCategoryBtn.textContent = '+ 新建分类';
  els.favoriteOverlay.hidden = false;
  requestAnimationFrame(() => {
    els.favoriteName.focus();
    els.favoriteName.select();
  });
}

function closeFavoriteEditor() {
  els.favoriteOverlay.hidden = true;
  els.favoriteOverlay.dataset.id = '';
  els.newFavoriteCategoryWrap.hidden = true;
  els.newFavoriteCategory.value = '';
}

function applyFavoriteMetaLocally(id, favoriteName, favoriteCategory) {
  const item = findItem(id);
  if (!item) return;
  item.favorite = true;
  item.favoriteName = favoriteName;
  item.favoriteCategory = favoriteCategory || '默认';
}

async function saveFavoriteEditor() {
  const id = els.favoriteOverlay.dataset.id;
  if (!id) return;
  const favoriteName = els.favoriteName.value.trim();
  const favoriteCategory = els.newFavoriteCategoryWrap.hidden
    ? (els.favoriteCategory.value || '默认')
    : (els.newFavoriteCategory.value.trim() || els.favoriteCategory.value || '默认');
  applyFavoriteMetaLocally(id, favoriteName, favoriteCategory);
  state.filter = 'favorite';
  state.favoriteCategory = favoriteCategory;
  localStorage.setItem('clipFilter', state.filter);
  localStorage.setItem('clipFavoriteCategory', state.favoriteCategory);
  state.focusedId = id;
  state.keyboardFocusVisible = false;
  closeFavoriteEditor();
  els.status.textContent = '收藏已更新';
  setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1600);
  render();
  await window.clipAPI.updateFavorite(id, { favoriteName, favoriteCategory });
  const latestItems = await window.clipAPI.getHistory();
  state.filter = 'favorite';
  state.favoriteCategory = favoriteCategory;
  localStorage.setItem('clipFilter', state.filter);
  localStorage.setItem('clipFavoriteCategory', state.favoriteCategory);
  state.focusedId = id;
  state.keyboardFocusVisible = false;
  setItems(latestItems);
}

function updateTrashButton(count = 0) {
  if (!els.trashBtn) return;
  els.trashBtn.hidden = count <= 0;
  els.trashBtn.title = count > 0 ? `恢复 ${count} 条刚刚清理的记录` : '没有可恢复记录';
}

function stopMiddlePan() {
  if (!middlePan) return;
  if (middlePan.pointerId != null && middlePan.target?.releasePointerCapture) {
    try {
      middlePan.target.releasePointerCapture(middlePan.pointerId);
    } catch {
      // The pointer may already be released by the browser.
    }
  }
  middlePan = null;
  els.items.classList.remove('middle-panning');
  if (middlePanFrame) {
    cancelAnimationFrame(middlePanFrame);
    middlePanFrame = 0;
  }
}

function runMiddlePan(timestamp) {
  if (!middlePan) {
    middlePanFrame = 0;
    return;
  }
  const dt = middlePan.lastTimestamp ? Math.min(timestamp - middlePan.lastTimestamp, 50) : 16.67;
  middlePan.lastTimestamp = timestamp;

  const distance = middlePan.currentY - middlePan.startY;
  const deadZone = 6;
  const magnitude = Math.max(0, Math.abs(distance) - deadZone);
  // velocity 单位: px/ms，42px/frame ÷ 16.67ms = 2.52px/ms
  const targetSpeed = magnitude > 0 ? Math.sign(distance) * Math.min(2.52, magnitude * 0.0108) : 0;
  const alpha = 1 - Math.pow(0.72, dt / 16.67);
  middlePan.velocity = middlePan.velocity * (1 - alpha) + targetSpeed * alpha;
  if (Math.abs(middlePan.velocity) > 0.006) {
    els.items.scrollTop += middlePan.velocity * dt;
  }
  middlePanFrame = requestAnimationFrame(runMiddlePan);
}

function startMiddlePan(event) {
  if (event.button !== 1) return false;
  event.preventDefault();
  event.stopPropagation();
  if (middlePan) return true;
  middlePan = {
    startY: event.clientY,
    currentY: event.clientY,
    velocity: 0,
    pointerId: event.pointerId,
    target: event.currentTarget,
    lastTimestamp: null
  };
  if (event.pointerId != null && event.currentTarget?.setPointerCapture) {
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Some synthetic mouse events do not support pointer capture.
    }
  }
  els.items.classList.add('middle-panning');
  if (!middlePanFrame) middlePanFrame = requestAnimationFrame(runMiddlePan);
  return true;
}

function updateMiddlePan(event) {
  if (!middlePan) return;
  middlePan.currentY = event.clientY;
}

function endMiddlePan(event) {
  if (!middlePan || (event.button != null && event.button !== 1)) return;
  stopMiddlePan();
}

function markListScrolling() {
  els.items.classList.add('is-scrolling');
  clearTimeout(scrollIdleTimer);
  scrollIdleTimer = setTimeout(() => {
    els.items.classList.remove('is-scrolling');
  }, 140);
}

function rememberClickSelection(id) {
  clickSelectionSnapshot = {
    id,
    wasSelected: state.selected.has(id),
    time: performance.now()
  };
}

function restoreDoubleClickSelection(id) {
  if (
    !clickSelectionSnapshot ||
    clickSelectionSnapshot.id !== id ||
    performance.now() - clickSelectionSnapshot.time > 600
  ) {
    return;
  }
  if (clickSelectionSnapshot.wasSelected) state.selected.add(id);
  else state.selected.delete(id);
  clickSelectionSnapshot = null;
  updateSelectionControls();
  updateSelectedElement(id);
}

function displayShortcut(shortcut) {
  return String(shortcut || '')
    .replace(/CommandOrControl/g, 'Command')
    .replace(/CmdOrCtrl/g, 'Command')
    .replace(/Cmd/g, 'Command')
    .replace(/Alt/g, 'Option');
}

function saveShortcut(shortcut) {
  return String(shortcut || '').trim().replace(/Option/g, 'Alt');
}

function normalizeShortcutKey(event) {
  const aliases = {
    ' ': 'Space',
    Spacebar: 'Space',
    Escape: '',
    Esc: '',
    Backspace: '',
    Delete: '',
    Meta: '',
    Control: '',
    Alt: '',
    Option: '',
    Shift: '',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    '+': 'Plus',
    '=': 'Plus',
    '-': '-',
    '_': '-',
    ',': ',',
    '.': '.',
    '/': '/',
    ';': ';',
    "'": "'",
    '[': '[',
    ']': ']',
    '\\': '\\'
  };
  if (Object.prototype.hasOwnProperty.call(aliases, event.key)) return aliases[event.key];
  if (/^F\d{1,2}$/.test(event.key)) return event.key;
  if (event.code?.startsWith('Digit')) return event.code.replace('Digit', '');
  if (event.code?.startsWith('Numpad')) return event.code.replace('Numpad', 'num');
  if (event.key.length === 1) return event.key.toUpperCase();
  return event.key;
}

function shortcutFromEvent(event) {
  const key = normalizeShortcutKey(event);
  if (!key) return '';
  const parts = [];
  if (event.metaKey) parts.push('Command');
  if (event.ctrlKey) parts.push('Control');
  if (event.altKey) parts.push('Option');
  if (event.shiftKey) parts.push('Shift');
  parts.push(key);
  return [...new Set(parts)].join('+');
}

function bindShortcutRecorder(input) {
  input.addEventListener('focus', () => {
    input.dataset.previousValue = input.value;
    els.settingsHint.textContent = '直接按新的组合键；按 Delete 清空，按 Esc 取消。';
  });

  input.addEventListener('keydown', (event) => {
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Escape') {
      input.value = input.dataset.previousValue || input.value;
      input.blur();
      els.settingsHint.textContent = '已取消修改';
      return;
    }

    if (event.key === 'Backspace' || event.key === 'Delete') {
      input.value = '';
      els.settingsHint.textContent = '已清空，可留空不用这个快捷键。';
      return;
    }

    const shortcut = shortcutFromEvent(event);
    if (!shortcut || shortcut.split('+').length < 2) {
      els.settingsHint.textContent = '请按组合键，例如 Command+Shift+V 或 Command+Control+K。';
      return;
    }

    input.value = shortcut;
    els.settingsHint.textContent = `已录入：${shortcut}`;
  });

  input.addEventListener('blur', () => {
    if (!els.settingsOverlay.hidden) {
      els.settingsHint.textContent = '格式示例：Command+Shift+V、Command+Control+K、Control+Q';
    }
  });
}

document.querySelectorAll('.filter').forEach((button) => {
  button.addEventListener('click', () => {
    setFilter(button.dataset.filter);
  });
});

els.favoriteCategories.addEventListener('contextmenu', (event) => {
  const button = event.target.closest('[data-favorite-category]');
  if (!button || button.dataset.favoriteCategory === '__all__' || button.dataset.favoriteCategory === '默认') return;
  event.preventDefault();
  openCategoryContextMenu(button.dataset.favoriteCategory, event.clientX, event.clientY);
});

els.favoriteCategories.addEventListener('click', (event) => {
  const button = event.target.closest('[data-favorite-category]');
  if (!button) return;
  state.favoriteCategory = button.dataset.favoriteCategory === '__all__' ? 'all' : button.dataset.favoriteCategory || 'all';
  state.focusedId = '';
  state.keyboardFocusVisible = false;
  state.renderLimit = RENDER_PAGE_SIZE;
  localStorage.setItem('clipFilter', state.filter);
  localStorage.setItem('clipFavoriteCategory', state.favoriteCategory);
  render();
});

document.querySelectorAll('.view-mode').forEach((button) => {
  button.addEventListener('click', () => {
    state.view = button.dataset.view;
    localStorage.setItem('clipView', state.view);
    render();
  });
});

els.search.addEventListener('input', (event) => {
  state.query = event.target.value;
  state.renderLimit = RENDER_PAGE_SIZE;
  render();
});

els.clearSearch.addEventListener('click', () => {
  els.search.value = '';
  state.query = '';
  state.renderLimit = RENDER_PAGE_SIZE;
  render();
});

els.items.addEventListener('click', async (event) => {
  closeContextMenu();
  const button = event.target.closest('button');
  const card = event.target.closest('.clip-card, .clip-row');
  if (!card) {
    hideKeyboardFocus();
    return;
  }
  const id = card.dataset.id;
  state.focusedId = id;
  hideKeyboardFocus();

  if (!button) {
    if (event.detail >= 2) {
      event.preventDefault();
      return;
    }
    if (getHighlightedText()) return;
    rememberClickSelection(id);
    updateSelection(id);
    return;
  }

  const action = button.dataset.action;
  if (action === 'select') {
    updateSelection(id);
    return;
  }
  if (action === 'menu') {
    event.stopPropagation();
    const rect = button.getBoundingClientRect();
    openContextMenu(id, rect.right - 168, rect.bottom + 4);
    return;
  }
  const highlighted = action === 'copy' ? getHighlightedText() : '';
  if (highlighted) {
    await navigator.clipboard.writeText(highlighted);
    await window.clipAPI.hideWindow();
    els.status.textContent = '已复制选中内容';
    setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
    render();
    return;
  }
  if (action === 'copy') {
    requestImmediateHide();
    await window.clipAPI.copyItem(id, { hideAfterCopy: true, pasteAfterCopy: false });
  }
  if (action === 'view') openDetail(id);
  if (action === 'favorite') {
    const isFavorite = await window.clipAPI.favoriteItem(id);
    els.status.textContent = isFavorite ? '已收藏，可在顶部“收藏”里查看' : '已取消收藏';
    setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
  }
  if (action === 'pin') await window.clipAPI.pinItem(id);
  if (action === 'delete') await window.clipAPI.deleteItem(id);
  render();
});

els.items.addEventListener('contextmenu', (event) => {
  const card = event.target.closest('.clip-card, .clip-row');
  if (!card) return;
  event.preventDefault();
  openContextMenu(card.dataset.id, event.clientX, event.clientY);
});

els.items.addEventListener('scroll', markListScrolling, { passive: true });

let scrollLoadMoreTimer = null;
els.items.addEventListener('scroll', () => {
  if (state.renderLimit >= (state.filteredCount || 0)) return;
  clearTimeout(scrollLoadMoreTimer);
  scrollLoadMoreTimer = setTimeout(() => {
    const nearBottom = els.items.scrollTop + els.items.clientHeight >= els.items.scrollHeight - 600;
    if (nearBottom && state.renderLimit < state.filteredCount) {
      state.renderLimit += RENDER_PAGE_SIZE;
      render();
    }
  }, 80);
}, { passive: true });

els.items.addEventListener('mousedown', (event) => {
  startMiddlePan(event);
});

els.items.addEventListener('pointerdown', (event) => {
  startMiddlePan(event);
});

els.items.addEventListener('pointermove', updateMiddlePan, { passive: true });
els.items.addEventListener('pointerup', endMiddlePan);
els.items.addEventListener('pointercancel', stopMiddlePan);
els.items.addEventListener('lostpointercapture', stopMiddlePan);

els.items.addEventListener('auxclick', (event) => {
  if (event.button === 1) event.preventDefault();
});

window.addEventListener('mousemove', (event) => {
  updateMiddlePan(event);
}, { passive: true });

window.addEventListener('mouseup', (event) => {
  endMiddlePan(event);
});

window.addEventListener('blur', stopMiddlePan);

els.items.addEventListener('dragstart', (event) => {
  const card = event.target.closest('.clip-card, .clip-row');
  if (!card || (card.dataset.kind !== 'image' && card.dataset.kind !== 'imageGroup')) return;
  event.preventDefault();
  event.stopPropagation();
  const imageIds = state.selected.has(card.dataset.id)
    ? [...state.selected].filter((id) => {
      const item = findItem(id);
      return item?.kind === 'image' || item?.kind === 'imageGroup';
    })
    : [card.dataset.id];
  if (!imageIds.length) return;
  window.clipAPI.startImageDrag(imageIds);
  setTimeout(() => {
    state.selected.clear();
    closeContextMenu();
    updateSelectionControls();
    render();
  }, 600);
});

els.items.addEventListener('dblclick', (event) => {
  if (event.target.closest('button')) return;
  const card = event.target.closest('.clip-card, .clip-row');
  if (!card) return;
  event.preventDefault();
  event.stopPropagation();
  restoreDoubleClickSelection(card.dataset.id);
  openDetail(card.dataset.id);
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('.clip-card, .clip-row') && !event.target.closest('.context-menu')) {
    hideKeyboardFocus();
  }
  if (!els.contextMenu.hidden && !event.target.closest('.context-menu')) closeContextMenu();
});

document.addEventListener('copy', hideAfterNativeSelectionCopy);

els.contextMenu.addEventListener('pointerdown', (event) => {
  event.stopPropagation();
});

els.contextMenuBackdrop.addEventListener('pointerdown', () => {
  closeContextMenu();
});

els.contextMenu.addEventListener('click', async (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  event.stopPropagation();
  if (state.categoryContextMenuTarget) {
    const category = state.categoryContextMenuTarget;
    const categoryAction = button.dataset.categoryAction;
    closeContextMenu();
    if (categoryAction === 'rename') await renameFavoriteCategory(category);
    if (categoryAction === 'delete') await deleteFavoriteCategory(category);
    return;
  }
  const id = state.contextMenuId;
  closeContextMenu();
  await runContextAction(button.dataset.action, id);
  render();
});

els.copyAI.addEventListener('click', async () => {
  await copySelectedToClipboard();
});

els.deleteSelected.addEventListener('click', async () => {
  await deleteSelectedItems();
});

els.trashBtn.addEventListener('click', async () => {
  const restored = await window.clipAPI.restoreTrash();
  els.status.textContent = restored ? `已恢复 ${restored} 条记录` : '没有可恢复记录';
  setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
});

els.clearSelection.addEventListener('click', () => {
  state.selected.clear();
  render();
});

els.settingsBtn.addEventListener('click', openSettings);

bindShortcutRecorder(els.shortcutOne);
bindShortcutRecorder(els.shortcutTwo);

els.settingsClose.addEventListener('click', closeSettings);

els.settingsOverlay.addEventListener('click', (event) => {
  if (event.target === els.settingsOverlay) closeSettings();
});

els.favoriteClose.addEventListener('click', closeFavoriteEditor);

els.favoriteOverlay.addEventListener('click', (event) => {
  if (event.target === els.favoriteOverlay) closeFavoriteEditor();
});

els.newFavoriteCategoryBtn.addEventListener('click', () => {
  const willShow = els.newFavoriteCategoryWrap.hidden;
  els.newFavoriteCategoryWrap.hidden = !willShow;
  els.newFavoriteCategoryBtn.textContent = willShow ? '取消新建' : '+ 新建分类';
  if (willShow) {
    requestAnimationFrame(() => {
      els.newFavoriteCategory.focus();
      els.newFavoriteCategory.select();
    });
  }
});

els.favoriteSave.addEventListener('click', saveFavoriteEditor);

els.favoriteName.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') saveFavoriteEditor();
});

els.favoriteCategory.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') saveFavoriteEditor();
});

els.newFavoriteCategory.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') saveFavoriteEditor();
});

els.settingsSave.addEventListener('click', async () => {
  const displayShortcuts = [els.shortcutOne.value, els.shortcutTwo.value].map((item) => item.trim()).filter(Boolean);
  const shortcuts = displayShortcuts.map(saveShortcut);
  const result = await window.clipAPI.saveSettings({
    shortcuts,
    launchAtLogin: els.launchAtLogin.checked,
    defaultView: els.defaultView.value,
    favoriteSync: {
      enabled: els.favoriteSyncEnabled.checked
    }
  });
  if (result.failedShortcuts?.length) {
    els.settingsHint.textContent = `这些快捷键注册失败：${result.failedShortcuts.map(displayShortcut).join('、')}`;
    return;
  }
  els.shortcutOne.value = displayShortcut(result.settings.shortcuts?.[0] || '');
  els.shortcutTwo.value = displayShortcut(result.settings.shortcuts?.[1] || '');
  updateFavoriteSyncStatus(result.settings.favoriteSync);
  updateLanSyncStatus(result.settings.lanSync || {});
  els.settingsHint.textContent = `已保存：${result.settings.shortcuts.map(displayShortcut).join('、')}`;
  state.view = result.settings.defaultView || state.view;
  localStorage.setItem('clipView', state.view);
  render();
  setTimeout(closeSettings, 450);
});

els.favoriteSyncLogin.addEventListener('click', async () => {
  if (els.favoriteSyncLogin.disabled) {
    els.settingsHint.textContent = '当前版本未启用 GitHub 登录';
    return;
  }
  els.favoriteSyncLogin.disabled = true;
  els.favoriteSyncStatus.textContent = '正在登录...';
  try {
    const result = await window.clipAPI.loginFavorites();
    updateFavoriteSyncStatus(result.settings.favoriteSync);
    els.settingsHint.textContent = '已登录 GitHub，收藏会自动同步';
  } catch (error) {
    els.favoriteSyncStatus.textContent = '登录失败';
    els.settingsHint.textContent = error?.message || '登录失败，请稍后再试';
  } finally {
    els.favoriteSyncLogin.disabled = false;
  }
});

els.favoriteSyncLogout.addEventListener('click', async () => {
  const result = await window.clipAPI.logoutFavorites();
  updateFavoriteSyncStatus(result.settings.favoriteSync);
  els.settingsHint.textContent = '已退出登录';
});

els.favoriteSyncEnabled.addEventListener('change', async () => {
  const result = await window.clipAPI.saveSettings({
    shortcuts: [els.shortcutOne.value, els.shortcutTwo.value].map(saveShortcut).filter(Boolean),
    launchAtLogin: els.launchAtLogin.checked,
    defaultView: els.defaultView.value,
    favoriteSync: {
      enabled: els.favoriteSyncEnabled.checked
    }
  });
  updateFavoriteSyncStatus(result.settings.favoriteSync);
  els.settingsHint.textContent = els.favoriteSyncEnabled.checked ? '自动同步已开启' : '自动同步已关闭';
});

els.favoriteSyncNow.addEventListener('click', async () => {
  els.favoriteSyncNow.disabled = true;
  els.favoriteSyncStatus.textContent = '同步中...';
  try {
    const result = await window.clipAPI.syncFavorites();
    if (result.settings?.favoriteSync) {
      updateFavoriteSyncStatus(result.settings.favoriteSync);
    }
    els.settingsHint.textContent = result.message || '收藏已同步';
  } catch (error) {
    els.favoriteSyncStatus.textContent = '同步失败';
    els.settingsHint.textContent = error?.message || '同步失败，请检查网络';
  } finally {
    els.favoriteSyncNow.disabled = false;
  }
});

els.lanSyncEnabled.addEventListener('change', async () => {
  els.lanSyncEnabled.disabled = true;
  try {
    const result = await window.clipAPI.setLanSyncEnabled(els.lanSyncEnabled.checked);
    updateLanSyncStatus(result.lanSync || result.settings?.lanSync || {});
    els.settingsHint.textContent = els.lanSyncEnabled.checked
      ? '局域网同步已开启，把配对码给另一台 Mac'
      : '局域网同步已关闭';
  } catch (error) {
    els.settingsHint.textContent = error?.message || '无法切换局域网同步';
    els.lanSyncEnabled.checked = !els.lanSyncEnabled.checked;
  } finally {
    els.lanSyncEnabled.disabled = false;
  }
});

els.lanSyncRefreshPin.addEventListener('click', async () => {
  try {
    const result = await window.clipAPI.regenerateLanSyncPin();
    updateLanSyncStatus(result.lanSync || result.settings?.lanSync || {});
    els.settingsHint.textContent = `新配对码：${result.pin || result.lanSync?.pairingPin || ''}`;
  } catch (error) {
    els.settingsHint.textContent = error?.message || '无法刷新配对码';
  }
});

async function connectLanSyncFromInputs(hostOverride) {
  const host = String(hostOverride || els.lanSyncHost.value || '').trim();
  const pin = String(els.lanSyncPinInput.value || '').trim();
  if (!host) {
    els.settingsHint.textContent = '请选择附近设备或填写 IP';
    return;
  }
  if (!pin) {
    els.settingsHint.textContent = '请输入对方配对码';
    return;
  }
  els.lanSyncConnect.disabled = true;
  els.lanSyncStatus.textContent = '正在连接...';
  try {
    const result = await window.clipAPI.connectLanSync({ host, pin });
    updateLanSyncStatus(result.lanSync || result.settings?.lanSync || {});
    if (!result.ok) {
      els.settingsHint.textContent = result.message || '连接失败';
      return;
    }
    els.settingsHint.textContent = '已连接，复制内容会实时同步到对方历史';
  } catch (error) {
    els.settingsHint.textContent = error?.message || '连接失败';
    const status = await window.clipAPI.getLanSyncStatus().catch(() => null);
    if (status) updateLanSyncStatus(status);
  } finally {
    els.lanSyncConnect.disabled = false;
  }
}

els.lanSyncConnect.addEventListener('click', () => connectLanSyncFromInputs());

els.lanSyncPeerList.addEventListener('click', (event) => {
  const button = event.target.closest('.lan-peer-btn');
  if (!button) return;
  els.lanSyncHost.value = button.dataset.host || '';
  connectLanSyncFromInputs(button.dataset.host);
});

els.lanSyncDisconnect.addEventListener('click', async () => {
  const result = await window.clipAPI.disconnectLanSync();
  updateLanSyncStatus(result.lanSync || result.settings?.lanSync || {});
  els.settingsHint.textContent = '已断开连接';
});

els.lanSyncUnpair.addEventListener('click', async () => {
  const result = await window.clipAPI.unpairLanSync();
  updateLanSyncStatus(result.lanSync || result.settings?.lanSync || {});
  els.settingsHint.textContent = '已取消配对';
});

els.detailClose.addEventListener('click', closeDetail);

els.detailOverlay.addEventListener('click', (event) => {
  if (event.target === els.detailOverlay) closeDetail();
});

els.detailFit.addEventListener('click', toggleImageFitMode);

els.detailBody.addEventListener('click', (event) => {
  const groupButton = event.target.closest('[data-group-index], [data-group-action]');
  if (groupButton) {
    const item = state.detailId ? findItem(state.detailId) : null;
    if (!item?.groupImages?.length) return;
    const index = groupButton.dataset.groupIndex;
    const action = groupButton.dataset.groupAction;
    if (index !== undefined) {
      state.groupImageIndex = Number(index);
      renderImageGroupDetail();
    }
    if (action === 'prev') moveGroupImage(-1);
    if (action === 'next') moveGroupImage(1);
    return;
  }
  if (!event.target.matches('img')) return;
  if (event.target.closest('.group-strip')) return;
  clearTimeout(imageClickTimer);
  imageClickTimer = setTimeout(toggleImageFitMode, 180);
});

els.detailBody.addEventListener('dblclick', (event) => {
  if (!event.target.matches('img')) return;
  if (event.target.closest('.group-strip')) return;
  clearTimeout(imageClickTimer);
  setImageFitMode('actual');
});

els.detailCopy.addEventListener('click', async () => {
  if (!state.detailId) return;
  const selection = window.getSelection();
  const selectedText = selection && !selection.isCollapsed && els.detailBody.contains(selection.anchorNode)
    ? selection.toString()
    : '';
  if (selectedText) {
    await navigator.clipboard.writeText(selectedText);
    els.status.textContent = '已复制选中内容';
  } else {
    await window.clipAPI.copyItem(state.detailId, { hideAfterCopy: false, pasteAfterCopy: false });
    els.status.textContent = '详情内容已复制';
  }
  closeDetail();
  await window.clipAPI.hideWindow();
  setTimeout(() => (els.status.textContent = '本地保存，不上传'), 1800);
});

els.detailAI.addEventListener('click', async () => {
  if (!state.detailId) return;
  const output = await window.clipAPI.copyAI([state.detailId], state.mode);
  els.status.textContent = `详情已复制为 ${state.mode.toUpperCase()}，${output.length} 字符`;
  setTimeout(() => (els.status.textContent = '本地保存，不上传'), 2200);
});

document.addEventListener('keydown', (event) => {
  const target = event.target;
  const isTyping = target?.matches?.('input, textarea, select') || target?.isContentEditable;
  if (!els.detailOverlay.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDetail();
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      moveGroupImage(-1);
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      moveGroupImage(1);
    }
    return;
  }
  if (!els.settingsOverlay.hidden) {
    if (event.key === 'Escape') closeSettings();
    return;
  }
  if (!els.favoriteOverlay.hidden) {
    if (event.key === 'Escape') closeFavoriteEditor();
    return;
  }
  if (!isTyping && event.key === 'ArrowLeft') {
    event.preventDefault();
    moveFilter(-1);
    return;
  }
  if (!isTyping && event.key === 'ArrowRight') {
    event.preventDefault();
    moveFilter(1);
    return;
  }
  if (!isTyping && event.key === 'ArrowUp') {
    event.preventDefault();
    moveFocus(-1);
    return;
  }
  if (!isTyping && event.key === 'ArrowDown') {
    event.preventDefault();
    moveFocus(1);
    return;
  }
  if (!isTyping && event.key === 'Enter') {
    event.preventDefault();
    const id = state.focusedId || visibleItems()[0]?.id;
    if (id) openDetail(id);
    return;
  }
  if (!isTyping && event.key === ' ') {
    event.preventDefault();
    const id = state.focusedId || visibleItems()[0]?.id;
    if (id) updateSelection(id);
    return;
  }
  const wantsGroupCopy =
    !isTyping &&
    event.key.toLowerCase() === 'c' &&
    (event.metaKey || event.ctrlKey);

  if (wantsGroupCopy) {
    if (getHighlightedText()) {
      setTimeout(() => window.clipAPI.hideWindow(), 0);
      return;
    }
    event.preventDefault();
    copySelectedToClipboard();
    return;
  }
  if (!isTyping && event.key === 'Escape') {
    event.preventDefault();
    closeContextMenu();
    window.clipAPI.hideWindow();
  }
});

document.addEventListener('visibilitychange', () => {
  imageWarmupRun += 1;
  if (!document.hidden) warmupThumbnailCache(visibleItems());
});

window.clipAPI.onHistoryChanged(setItems);
window.clipAPI.onTrashChanged(updateTrashButton);
window.clipAPI.onCapturePaused((paused) => {
  state.paused = paused;
  render();
});
window.clipAPI.onOpenSettings(openSettings);
window.clipAPI.onWindowShowed(() => { if (!els.detailOverlay.hidden) closeDetail(); });
window.clipAPI.onFavoriteSyncStatus(updateFavoriteSyncStatus);
window.clipAPI.onLanSyncStatus(updateLanSyncStatus);

window.clipAPI.getSettings().then((settings) => {
  if (!localStorage.getItem('clipView')) state.view = settings.defaultView || 'list';
  render();
});
window.clipAPI.getHistory().then(setItems);
window.clipAPI.getTrashCount().then(updateTrashButton);

// ── 新建收藏 ──────────────────────────────────────────────────
let createFavoriteTab = 'text';
let createFavoriteImageDataUrl = null;

function openCreateFavorite() {
  // 重置状态
  createFavoriteTab = 'text';
  createFavoriteImageDataUrl = null;
  els.createFavoriteText.value = '';
  els.createFavoriteName.value = '';
  els.imagePreview.hidden = true;
  els.imagePreview.src = '';
  els.imageUploadHint.hidden = false;
  els.createFavoriteImage.value = '';
  els.createFavoriteTextPane.hidden = false;
  els.createFavoriteImagePane.hidden = true;
  els.createNewCategoryWrap.hidden = true;
  els.createNewCategory.value = '';
  document.querySelectorAll('.create-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === 'text');
  });
  // 填充分类下拉
  const cats = ['默认', ...favoriteCategories().filter((c) => c !== '默认')];
  els.createFavoriteCategory.innerHTML = cats
    .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
    .join('') + '<option value="__new__">+ 新建分类...</option>';
  els.createFavoriteOverlay.hidden = false;
  els.createFavoriteText.focus();
}

function closeCreateFavorite() {
  els.createFavoriteOverlay.hidden = true;
}

document.querySelectorAll('.create-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    createFavoriteTab = btn.dataset.tab;
    document.querySelectorAll('.create-tab').forEach((b) => b.classList.toggle('active', b === btn));
    els.createFavoriteTextPane.hidden = createFavoriteTab !== 'text';
    els.createFavoriteImagePane.hidden = createFavoriteTab !== 'image';
  });
});

els.createFavoriteImage.addEventListener('change', () => {
  const file = els.createFavoriteImage.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    createFavoriteImageDataUrl = e.target.result;
    els.imagePreview.src = createFavoriteImageDataUrl;
    els.imagePreview.hidden = false;
    els.imageUploadHint.hidden = true;
  };
  reader.readAsDataURL(file);
});

els.imageUploadLabel.addEventListener('dragover', (e) => { e.preventDefault(); els.imageUploadLabel.classList.add('drag-over'); });
els.imageUploadLabel.addEventListener('dragleave', () => els.imageUploadLabel.classList.remove('drag-over'));
els.imageUploadLabel.addEventListener('drop', (e) => {
  e.preventDefault();
  els.imageUploadLabel.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (!file || !file.type.startsWith('image/')) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    createFavoriteImageDataUrl = ev.target.result;
    els.imagePreview.src = createFavoriteImageDataUrl;
    els.imagePreview.hidden = false;
    els.imageUploadHint.hidden = true;
  };
  reader.readAsDataURL(file);
});

els.createFavoriteCategory.addEventListener('change', () => {
  const isNew = els.createFavoriteCategory.value === '__new__';
  els.createNewCategoryWrap.hidden = !isNew;
  if (isNew) els.createNewCategory.focus();
});

els.createNewCategoryBtn.addEventListener('click', () => {
  els.createNewCategoryWrap.hidden = false;
  els.createNewCategory.focus();
});

els.createFavoriteSave.addEventListener('click', async () => {
  const text = createFavoriteTab === 'text' ? els.createFavoriteText.value.trim() : '';
  const imageDataUrl = createFavoriteTab === 'image' ? createFavoriteImageDataUrl : null;
  if (!text && !imageDataUrl) {
    els.createFavoriteText.focus();
    return;
  }
  let category = els.createFavoriteCategory.value;
  if (category === '__new__') category = els.createNewCategory.value.trim() || '默认';
  const name = els.createFavoriteName.value.trim();
  els.createFavoriteSave.disabled = true;
  await window.clipAPI.createFavorite({ text, imageDataUrl, name, category });
  els.createFavoriteSave.disabled = false;
  closeCreateFavorite();
});

els.createFavoriteClose.addEventListener('click', closeCreateFavorite);
els.createFavoriteOverlay.addEventListener('click', (e) => { if (e.target === els.createFavoriteOverlay) closeCreateFavorite(); });
els.newFavoriteBtn.addEventListener('click', openCreateFavorite);
els.emptyNewFavoriteBtn.addEventListener('click', openCreateFavorite);
