const { app, BrowserWindow } = require('electron');
const path = require('path');

async function waitForRows(window) {
  for (let i = 0; i < 80; i += 1) {
    const state = await window.webContents.executeJavaScript(
      `({
        rows: document.querySelectorAll(".clip-row").length,
        cards: document.querySelectorAll(".clip-card").length,
        count: document.querySelector("#countText")?.textContent,
        emptyHidden: document.querySelector("#emptyState")?.hidden,
        body: document.body.innerText.slice(0, 240)
      })`,
      true
    );
    if (state.rows > 100) return state.rows;
    if (i === 20 || i === 60) console.log('waiting for rows', state);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('rows did not render');
}

async function runScrollProbe(window) {
  return window.webContents.executeJavaScript(`
    (async () => {
      const items = document.querySelector('#items');
      items.scrollTop = 0;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const frames = [];
      let last = performance.now();
      for (let i = 0; i < 140; i += 1) {
        items.scrollTop += 90;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const now = performance.now();
        frames.push(now - last);
        last = now;
      }
      const sorted = [...frames].sort((a, b) => a - b);
      const avg = frames.reduce((sum, value) => sum + value, 0) / frames.length;
      const max = Math.max(...frames);
      const p95 = sorted[Math.floor(sorted.length * 0.95)];
      const longFrames = frames.filter((value) => value > 24).length;
      return {
        rows: document.querySelectorAll('.clip-row').length,
        scrollHeight: items.scrollHeight,
        clientHeight: items.clientHeight,
        avg,
        p95,
        max,
        longFrames
      };
    })()
  `, true);
}

async function runMiddlePanProbe(window) {
  return window.webContents.executeJavaScript(`
    (async () => {
      const items = document.querySelector('#items');
      const rect = items.getBoundingClientRect();
      const startY = rect.top + rect.height * 0.38;
      items.scrollTop = 0;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const frames = [];
      let last = performance.now();
      items.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 1,
        clientX: rect.left + rect.width / 2,
        clientY: startY
      }));
      for (let i = 0; i < 140; i += 1) {
        window.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true,
          button: 1,
          clientX: rect.left + rect.width / 2,
          clientY: startY + Math.min(280, i * 4)
        }));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const now = performance.now();
        frames.push(now - last);
        last = now;
      }
      window.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true,
        button: 1,
        clientX: rect.left + rect.width / 2,
        clientY: startY + 280
      }));
      const sorted = [...frames].sort((a, b) => a - b);
      const avg = frames.reduce((sum, value) => sum + value, 0) / frames.length;
      const max = Math.max(...frames);
      const p95 = sorted[Math.floor(sorted.length * 0.95)];
      const longFrames = frames.filter((value) => value > 24).length;
      return {
        rows: document.querySelectorAll('.clip-row').length,
        scrollTop: items.scrollTop,
        avg,
        p95,
        max,
        longFrames
      };
    })()
  `, true);
}

async function runNativeMiddlePanProbe(window) {
  const rect = await window.webContents.executeJavaScript(`
    (() => {
      const items = document.querySelector('#items');
      const rect = items.getBoundingClientRect();
      items.scrollTop = 0;
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    })()
  `, true);
  const x = Math.round(rect.left + rect.width / 2);
  const startY = Math.round(rect.top + rect.height * 0.38);
  const frames = [];
  let last = Date.now();
  window.webContents.sendInputEvent({ type: 'mouseDown', button: 'middle', x, y: startY, clickCount: 1 });
  for (let i = 0; i < 140; i += 1) {
    window.webContents.sendInputEvent({
      type: 'mouseMove',
      button: 'middle',
      x,
      y: Math.round(startY + Math.min(280, i * 4))
    });
    await new Promise((resolve) => setTimeout(resolve, 4));
    const now = Date.now();
    frames.push(now - last);
    last = now;
  }
  window.webContents.sendInputEvent({ type: 'mouseUp', button: 'middle', x, y: startY + 280, clickCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const state = await window.webContents.executeJavaScript(`
    (() => {
      const items = document.querySelector('#items');
      return {
        rows: document.querySelectorAll('.clip-row').length,
        scrollTop: items.scrollTop,
        panning: items.classList.contains('middle-panning')
      };
    })()
  `, true);
  const sorted = [...frames].sort((a, b) => a - b);
  const avg = frames.reduce((sum, value) => sum + value, 0) / frames.length;
  const max = Math.max(...frames);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  const longFrames = frames.filter((value) => value > 24).length;
  return { ...state, avg, p95, max, longFrames };
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: 1120,
    height: 760,
    show: true,
    transparent: true,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'scroll-test-preload.js'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false
    }
  });

  window.webContents.on('console-message', (_event, level, message) => {
    console.log('renderer console', level, message);
  });

  await window.loadFile(path.join(__dirname, '../src/renderer/index.html'));
  const rows = await waitForRows(window);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const wheelLike = await runScrollProbe(window);
  const middlePan = await runMiddlePanProbe(window);
  const nativeMiddlePan = await runNativeMiddlePanProbe(window);
  console.log(JSON.stringify({ rowsLoaded: rows, wheelLike, middlePan, nativeMiddlePan }, null, 2));
  window.close();
  app.quit();
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
