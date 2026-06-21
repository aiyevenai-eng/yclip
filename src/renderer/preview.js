let currentItem = null;
let mode = 'fit';
let clickTimer;

const title = document.querySelector('#previewTitle');
const meta = document.querySelector('#previewMeta');
const image = document.querySelector('#previewImage');
const stage = document.querySelector('#imageStage');
const fitBtn = document.querySelector('#fitBtn');
const copyBtn = document.querySelector('#copyBtn');
const closeBtn = document.querySelector('#closeBtn');

function formatTime(value) {
  const date = new Date(value);
  return date.toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function setMode(nextMode) {
  mode = nextMode === 'actual' ? 'actual' : 'fit';
  stage.classList.toggle('actual', mode === 'actual');
  stage.classList.toggle('fit', mode === 'fit');
  fitBtn.textContent = mode === 'fit' ? '原图' : '适应';
}

function toggleMode() {
  setMode(mode === 'fit' ? 'actual' : 'fit');
}

window.previewAPI.onItem((item) => {
  currentItem = item;
  title.textContent = item.title || '图片';
  const size = item.imageSize ? `${item.imageSize.width} x ${item.imageSize.height}` : '图片';
  meta.textContent = `${formatTime(item.createdAt)} · ${size}`;
  image.src = item.imageUrl;
  setMode('fit');
});

fitBtn.addEventListener('click', toggleMode);
copyBtn.addEventListener('click', async () => {
  if (currentItem) await window.previewAPI.copy(currentItem.id);
});
closeBtn.addEventListener('click', () => window.previewAPI.close());

image.addEventListener('click', () => {
  clearTimeout(clickTimer);
  clickTimer = setTimeout(toggleMode, 180);
});

image.addEventListener('dblclick', () => {
  clearTimeout(clickTimer);
  setMode('actual');
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.previewAPI.close();
  if (event.key === ' ') {
    event.preventDefault();
    toggleMode();
  }
});
