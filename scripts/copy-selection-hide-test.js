const { app, BrowserWindow } = require('electron');
const path = require('path');

async function waitForRows(window) {
  for (let i = 0; i < 80; i += 1) {
    const rows = await window.webContents.executeJavaScript(
      `document.querySelectorAll('.clip-row').length`,
      true
    );
    if (rows > 0) return rows;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('rows did not render');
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

  await window.loadFile(path.join(__dirname, '../src/renderer/index.html'));
  const rows = await waitForRows(window);
  const result = await window.webContents.executeJavaScript(`
    (async () => {
      const textNode = [...document.querySelectorAll('.clip-row .row-main p')]
        .map((node) => node.firstChild)
        .find(Boolean);
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        selectedText: selection.toString().slice(0, 80),
        hideCalls: await window.clipAPI.getHideCount()
      };
    })()
  `, true);
  console.log(JSON.stringify({ rows, ...result }, null, 2));
  window.close();
  app.quit();
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
