const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');

// Isolate profile/cache from Miku-Desktop so there are zero LOCK/cache conflicts
app.setPath('userData', path.join(app.getPath('appData'), 'miku-beat-dash-mini'));

let win = null;

// Single-instance lock: double-clicking again focuses the existing mini window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.moveTop();
    }
  });
}

function showAndFocus() {
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) win.show();
  win.focus();
  win.moveTop();
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const width = 460;
  const height = 600;
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(workArea.y + (workArea.height - height) / 2);

  win = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: 380,
    minHeight: 480,
    frame: false,
    resizable: true,
    show: false,
    alwaysOnTop: false,
    backgroundColor: '#070914',
    title: 'MIKU BEAT DASH // Mini Frame',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.setMenuBarVisibility(false);

  win.once('ready-to-show', showAndFocus);
  win.webContents.once('did-finish-load', () => {
    setTimeout(showAndFocus, 80);
  });

  win.loadFile(path.join(__dirname, '..', 'miku-beat-dash.html'));

  win.on('closed', () => {
    win = null;
  });
}

ipcMain.on('mini:minimize', () => {
  if (win) win.minimize();
});

ipcMain.on('mini:close', () => {
  if (win) win.close();
});

ipcMain.handle('mini:togglePin', () => {
  if (!win) return false;
  const next = !win.isAlwaysOnTop();
  win.setAlwaysOnTop(next);
  return next;
});

if (gotLock) {
  app.whenReady().then(createWindow);
}

app.on('window-all-closed', () => {
  app.quit();
});
