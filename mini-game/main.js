const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');
const { guardWebContents } = require('../desktop/window-guard');

// Isolate profile/cache from Miku-Desktop so there are zero LOCK/cache conflicts
app.setPath('userData', path.join(app.getPath('appData'), 'miku-beat-dash-mini'));

let win = null;

const GAME_FILES = {
  lobby: path.join(__dirname, 'arcade.html'),
  rhythm: path.join(__dirname, 'rhythm-tap.html'),
  typing: path.join(__dirname, 'typing-rush.html'),
  'beat-dash': path.join(__dirname, '..', 'miku-beat-dash.html')
};

// In-window navigation is limited to the bundled game pages.
app.on('web-contents-created', (_event, contents) => {
  guardWebContents(contents, { files: Object.values(GAME_FILES) });
});

function resolveInitialTarget(argv) {
  const arg = (argv || []).find((a) => typeof a === 'string' && a.startsWith('--game='));
  const gameId = arg ? arg.slice('--game='.length).trim() : '';
  return GAME_FILES[gameId] || GAME_FILES.lobby;
}

// Single-instance lock: launching again focuses the existing mini window (and switches game if requested)
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (win) {
      const arg = (argv || []).find((a) => typeof a === 'string' && a.startsWith('--game='));
      if (arg) {
        const gameId = arg.slice('--game='.length).trim();
        if (GAME_FILES[gameId]) win.loadFile(GAME_FILES[gameId]);
      }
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
    title: 'MIKU MINI ARCADE',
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

  win.loadFile(resolveInitialTarget(process.argv));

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

ipcMain.on('mini:openGame', (_event, gameId) => {
  if (!win || win.isDestroyed()) return;
  const target = GAME_FILES[gameId];
  if (target) win.loadFile(target);
});

ipcMain.on('mini:openLobby', () => {
  if (!win || win.isDestroyed()) return;
  win.loadFile(GAME_FILES.lobby);
});

if (gotLock) {
  app.whenReady().then(createWindow);
}

app.on('window-all-closed', () => {
  app.quit();
});
