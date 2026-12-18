// OpenMix desktop app (Electron): runs the bridge server inside the app and shows the UI in a window.
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const path = require('path');
const { start, lanAddresses } = require('./server.js');

let win, port;

function phoneAddresses() {
  const ips = lanAddresses();
  return ips.length ? ips.map((ip) => `http://${ip}:${port}`).join('\n') : '(no network connection found)';
}

function buildMenu() {
  const template = [
    { label: app.name, submenu: [
      { label: 'Phone / tablet address…', accelerator: 'CmdOrCtrl+Shift+A', click: () =>
        dialog.showMessageBox(win, { type: 'info', message: 'Open this address on a phone or tablet on the same network:', detail: phoneAddresses() }) },
      { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' } ] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'toggleDevTools' }] },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  port = await start(3000);
  buildMenu();
  win = new BrowserWindow({ width: 1280, height: 800, minWidth: 700, minHeight: 480, backgroundColor: '#0e1116', title: 'OpenMix',
    webPreferences: { contextIsolation: true } });
  win.loadURL(`http://localhost:${port}`);
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

app.whenReady().then(createWindow).catch((e) => { dialog.showErrorBox('OpenMix could not start', String(e.message || e)); app.quit(); });
app.on('window-all-closed', () => app.quit());
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0 && port) createWindow(); });
