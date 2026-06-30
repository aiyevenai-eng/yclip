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
      const rows = [...document.querySelectorAll('.clip-row')];
      const singleRow = rows[0];
      const doubleRow = rows[1] || rows[0];
      const singleRect = singleRow.getBoundingClientRect();
      const singleBase = {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: singleRect.left + singleRect.width / 2,
        clientY: singleRect.top + singleRect.height / 2
      };
      singleRow.dispatchEvent(new MouseEvent('click', { ...singleBase, detail: 1 }));
      const singleSelectedRows = document.querySelectorAll('.clip-row.selected').length;
      singleRow.dispatchEvent(new MouseEvent('click', { ...singleBase, detail: 1 }));
      const doubleRect = doubleRow.getBoundingClientRect();
      const doubleBase = {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: doubleRect.left + doubleRect.width / 2,
        clientY: doubleRect.top + doubleRect.height / 2
      };
      doubleRow.dispatchEvent(new MouseEvent('click', { ...doubleBase, detail: 1 }));
      doubleRow.dispatchEvent(new MouseEvent('click', { ...doubleBase, detail: 2 }));
      doubleRow.dispatchEvent(new MouseEvent('dblclick', { ...doubleBase, detail: 2 }));
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        singleSelectedRows,
        selectedText: document.querySelector('#selectedCount')?.textContent,
        selectionHidden: document.querySelector('#selectionBar')?.hidden,
        detailHidden: document.querySelector('#detailOverlay')?.hidden,
        selectedRows: document.querySelectorAll('.clip-row.selected').length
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
