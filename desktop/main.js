const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  Tray,
  screen,
  dialog,
  globalShortcut,
  nativeImage,
  shell,
} = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { pathToFileURL } = require('url');

const { loadConfig, saveConfig, resolveBrainDirs, detectAgyBrainDirs } = require('./config');
const { AgyTranscriptWatcher } = require('./agy-watcher');

const MASCOT_SIZES = {
  small: { width: 175, height: 195 },
  normal: { width: 225, height: 245 },
  large: { width: 285, height: 305 },
};

const BUBBLE_WIDTH = 390;
const BUBBLE_MAX_HEIGHT = 420;
const BUBBLE_COMPACT_HEIGHT = 148;

let config = null;
let mascotWin = null;
let bubbleWin = null;
let settingsWin = null;
let tray = null;
let watcher = null;
let isQuitting = false;
let currentState = 'idle';
let speakReturnTimer = null;
let autoHideTimer = null;
let latestBubblePayload = null;
let trayIcon = null;

// Single instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mascotWin && !mascotWin.isDestroyed()) {
      mascotWin.show();
    }
    showBubbleWithLatest();
  });
}

function createMikuTrayIcon() {
  const size = 32;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      let r = 0, g = 0, b = 0, a = 0;

      if (dist <= 14.8) {
        r = 10; g = 18; b = 36; a = 248;
        if (dist >= 11.8 && dist <= 14.4) {
          r = 0; g = 240; b = 255; a = 255;
        }
        if (dist >= 8.2 && dist <= 10.2 && Math.abs(dx) > 5.5) {
          r = 255; g = 60; b = 175; a = 255;
        }
        if (dist <= 5.2) {
          r = 0; g = 235; b = 225; a = 255;
        }
        if (dist <= 2.3) {
          r = 255; g = 255; b = 255; a = 255;
        }
      }

      const idx = rowStart + 1 + x * 4;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = a;
    }
  }

  function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);

  return nativeImage.createFromBuffer(png);
}

function getSpriteUrls() {
  const animeDir = path.join(__dirname, '..', 'assets', 'anime');
  const idle = path.join(animeDir, 'miku_idle.png');
  const thinking = path.join(animeDir, 'miku_thinking.png');
  const speaking = path.join(animeDir, 'miku_speaking.png');
  const asking = path.join(animeDir, 'miku_asking.png');
  const fallbackIdle = fs.existsSync(idle) ? pathToFileURL(idle).href : '';

  return {
    idle: fallbackIdle,
    thinking: fs.existsSync(thinking) ? pathToFileURL(thinking).href : fallbackIdle,
    speaking: fs.existsSync(speaking) ? pathToFileURL(speaking).href : fallbackIdle,
    asking: fs.existsSync(asking) ? pathToFileURL(asking).href : fallbackIdle,
  };
}

function getMascotDimensions() {
  return MASCOT_SIZES[config.mascotSize] || MASCOT_SIZES.normal;
}

function clampToWorkArea(x, y, width, height) {
  const display = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) });
  const wa = display.workArea;
  const clampedX = Math.max(wa.x - Math.floor(width * 0.2), Math.min(x, wa.x + wa.width - Math.floor(width * 0.8)));
  const clampedY = Math.max(wa.y, Math.min(y, wa.y + wa.height - Math.floor(height * 0.85)));
  return { x: Math.round(clampedX), y: Math.round(clampedY) };
}

function getInitialMascotPosition(width, height) {
  const wa = screen.getPrimaryDisplay().workArea;
  if (config.mascotPos && typeof config.mascotPos.x === 'number' && typeof config.mascotPos.y === 'number') {
    return clampToWorkArea(config.mascotPos.x, config.mascotPos.y, width, height);
  }
  return {
    x: wa.x + wa.width - width - 24,
    y: wa.y + wa.height - height - 8,
  };
}

function setMascotState(state, statusText = '') {
  currentState = state;
  if (mascotWin && !mascotWin.isDestroyed()) {
    mascotWin.webContents.send('miku:state', { state, statusText });
  }
}

function scheduleAutoHide(overrideMs) {
  if (autoHideTimer) {
    clearTimeout(autoHideTimer);
    autoHideTimer = null;
  }
  const ms = typeof overrideMs === 'number'
    ? overrideMs
    : (config.autoHideBubbleSec > 0 ? config.autoHideBubbleSec * 1000 : 0);

  if (ms > 0) {
    autoHideTimer = setTimeout(() => {
      if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
        bubbleWin.hide();
      }
    }, ms);
  }
}

function positionBubbleNearMascot(isCompact = false) {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  const targetHeight = isCompact ? BUBBLE_COMPACT_HEIGHT : BUBBLE_MAX_HEIGHT;
  const targetWidth = BUBBLE_WIDTH;

  if (mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible()) {
    const mb = mascotWin.getBounds();
    const display = screen.getDisplayNearestPoint({ x: mb.x + mb.width / 2, y: mb.y + mb.height / 2 });
    const wa = display.workArea;

    // Prefer placing bubble cleanly to the left of Miku (aligned toward her head/upper body)
    const gap = 8;
    let x = mb.x - targetWidth - gap;
    let side = 'left';
    if (x < wa.x + 8) {
      x = mb.x + mb.width + gap;
      side = 'right';
    }
    if (x + targetWidth > wa.x + wa.width - 8) {
      x = wa.x + wa.width - targetWidth - 10;
    }

    let y = mb.y + mb.height - targetHeight - 16;
    if (y < wa.y + 8) y = wa.y + 8;
    if (y + targetHeight > wa.y + wa.height - 8) {
      y = wa.y + wa.height - targetHeight - 8;
    }

    bubbleWin.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: targetWidth,
      height: targetHeight,
    });

    return side;
  }

  bubbleWin.setSize(targetWidth, targetHeight);
  bubbleWin.center();
  return 'left';
}

function showBubble(payload, { compact = false, autoHideMs = null } = {}) {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  const side = positionBubbleNearMascot(compact);
  const fullPayload = {
    ...payload,
    side,
    history: watcher ? watcher.getHistory() : [],
  };
  latestBubblePayload = fullPayload;
  bubbleWin.webContents.send('bubble:update', fullPayload);
  if (!bubbleWin.isVisible()) {
    bubbleWin.showInactive();
  }
  if (autoHideMs !== null) {
    scheduleAutoHide(autoHideMs);
  } else {
    scheduleAutoHide();
  }
}

function showBubbleWithLatest() {
  const latest = watcher ? watcher.getLatestResponse() : null;
  if (latest) {
    showBubble(
      {
        mode: 'response',
        prompt: latest.prompt,
        response: latest.response,
        timestamp: latest.timestamp,
      },
      { compact: false }
    );
  } else {
    showBubble(
      {
        mode: 'info',
        title: 'MIKU Companion Siap!',
        text: 'Kirim prompt di AGY CLI kamu — jawaban AGY akan otomatis muncul di bubble chat ini.',
      },
      { compact: true, autoHideMs: 6000 }
    );
  }
}

function toggleBubbleWindow() {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  if (bubbleWin.isVisible()) {
    bubbleWin.hide();
  } else {
    showBubbleWithLatest();
  }
}

function createMascotWindow() {
  const { width, height } = getMascotDimensions();
  const pos = getInitialMascotPosition(width, height);

  mascotWin = new BrowserWindow({
    width,
    height,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: Boolean(config.alwaysOnTop),
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (config.alwaysOnTop) {
    mascotWin.setAlwaysOnTop(true, 'floating');
  }

  mascotWin.loadFile(path.join(__dirname, 'mascot.html'));
  mascotWin.on('closed', () => {
    mascotWin = null;
  });
}

function createBubbleWindow() {
  bubbleWin = new BrowserWindow({
    width: BUBBLE_WIDTH,
    height: BUBBLE_MAX_HEIGHT,
    transparent: true,
    frame: false,
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: Boolean(config.alwaysOnTop),
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (config.alwaysOnTop) {
    bubbleWin.setAlwaysOnTop(true, 'floating');
  }

  bubbleWin.loadFile(path.join(__dirname, 'bubble.html'));
  bubbleWin.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      bubbleWin.hide();
    }
  });
  bubbleWin.on('closed', () => {
    bubbleWin = null;
  });
}

function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }

  settingsWin = new BrowserWindow({
    width: 440,
    height: 490,
    resizable: false,
    frame: false,
    backgroundColor: '#0A1022',
    icon: trayIcon,
    alwaysOnTop: Boolean(config.alwaysOnTop),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  settingsWin.on('closed', () => {
    settingsWin = null;
  });
}

function startAgyWatcher() {
  const resolved = resolveBrainDirs(config);
  watcher = new AgyTranscriptWatcher({
    dirs: resolved.dirs,
    onPromptSubmitted: ({ prompt, timestamp }) => {
      if (speakReturnTimer) {
        clearTimeout(speakReturnTimer);
        speakReturnTimer = null;
      }
      setMascotState('thinking', 'Memproses...');
      showBubble(
        {
          mode: 'thinking',
          title: 'AGY CLI sedang memproses...',
          prompt,
          text: 'Menganalisis prompt kamu di AGY CLI...',
          timestamp,
        },
        { compact: true, autoHideMs: 0 }
      );
    },
    onToolActivity: ({ label }) => {
      setMascotState('thinking', label);
      if (config.showToolStatus && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
        if (latestBubblePayload && latestBubblePayload.mode === 'thinking') {
          showBubble(
            {
              ...latestBubblePayload,
              text: label,
            },
            { compact: true, autoHideMs: 0 }
          );
        }
      }
    },
    onQuestionAsked: (item) => {
      if (speakReturnTimer) {
        clearTimeout(speakReturnTimer);
        speakReturnTimer = null;
      }
      setMascotState('asking', item.isPermission ? 'Butuh konfirmasi!' : 'Ada pertanyaan!');
      showBubble(
        {
          mode: 'asking',
          title: item.isPermission ? 'MIKU // BUTUH KONFIRMASI' : 'MIKU // PERTANYAAN AGY',
          prompt: item.prompt,
          response: item.response,
          timestamp: item.timestamp,
        },
        { compact: false, autoHideMs: 0 }
      );
    },
    onResponseReceived: (item) => {
      setMascotState('speaking', 'Respon baru!');
      showBubble(
        {
          mode: 'response',
          prompt: item.prompt,
          response: item.response,
          timestamp: item.timestamp,
        },
        { compact: false }
      );

      if (speakReturnTimer) clearTimeout(speakReturnTimer);
      speakReturnTimer = setTimeout(() => {
        setMascotState('idle', '');
      }, 5500);
    },
  });
  watcher.start();
}

function applyAlwaysOnTop(val) {
  config.alwaysOnTop = Boolean(val);
  saveConfig(app.getPath('userData'), config);
  if (mascotWin && !mascotWin.isDestroyed()) mascotWin.setAlwaysOnTop(config.alwaysOnTop, 'floating');
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.setAlwaysOnTop(config.alwaysOnTop, 'floating');
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setAlwaysOnTop(config.alwaysOnTop);
  refreshTrayMenu();
}

function applyMascotSize(sizeKey) {
  if (!MASCOT_SIZES[sizeKey]) return;
  config.mascotSize = sizeKey;
  saveConfig(app.getPath('userData'), config);

  if (mascotWin && !mascotWin.isDestroyed()) {
    const { width, height } = MASCOT_SIZES[sizeKey];
    const oldBounds = mascotWin.getBounds();
    const newX = oldBounds.x + (oldBounds.width - width);
    const newY = oldBounds.y + (oldBounds.height - height);
    const clamped = clampToWorkArea(newX, newY, width, height);
    mascotWin.setBounds({ x: clamped.x, y: clamped.y, width, height });
    config.mascotPos = clamped;
    saveConfig(app.getPath('userData'), config);
    if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      positionBubbleNearMascot(latestBubblePayload && latestBubblePayload.mode !== 'response');
    }
  }
  refreshTrayMenu();
}

function resetMascotPosition() {
  config.mascotPos = null;
  saveConfig(app.getPath('userData'), config);
  if (mascotWin && !mascotWin.isDestroyed()) {
    const { width, height } = getMascotDimensions();
    const pos = getInitialMascotPosition(width, height);
    mascotWin.setPosition(pos.x, pos.y);
    mascotWin.show();
    if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      positionBubbleNearMascot(latestBubblePayload && latestBubblePayload.mode !== 'response');
    }
  }
}

function buildMenuTemplate() {
  const mascotVisible = mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible();
  const bubbleVisible = bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible();

  return [
    {
      label: bubbleVisible ? 'Sembunyikan Bubble Response (Ctrl+Shift+M)' : 'Lihat Response AGY Terakhir (Ctrl+Shift+M)',
      click: () => toggleBubbleWindow(),
    },
    {
      label: 'Pengaturan Companion & Path AGY...',
      click: () => openSettingsWindow(),
    },
    { type: 'separator' },
    {
      label: 'Selalu di Atas (Always on Top)',
      type: 'checkbox',
      checked: Boolean(config.alwaysOnTop),
      click: (item) => applyAlwaysOnTop(item.checked),
    },
    {
      label: 'Ukuran Mascot',
      submenu: [
        { label: 'Kecil', type: 'radio', checked: config.mascotSize === 'small', click: () => applyMascotSize('small') },
        { label: 'Normal', type: 'radio', checked: config.mascotSize === 'normal', click: () => applyMascotSize('normal') },
        { label: 'Besar', type: 'radio', checked: config.mascotSize === 'large', click: () => applyMascotSize('large') },
      ],
    },
    {
      label: mascotVisible ? 'Sembunyikan Mascot' : 'Tampilkan Mascot',
      click: () => {
        if (!mascotWin || mascotWin.isDestroyed()) return;
        if (mascotWin.isVisible()) {
          mascotWin.hide();
          if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
        } else {
          mascotWin.show();
        }
        refreshTrayMenu();
      },
    },
    {
      label: 'Reset Posisi Mascot',
      click: () => resetMascotPosition(),
    },
    { type: 'separator' },
    {
      label: 'Keluar dari Miku Companion',
      click: () => {
        isQuitting = true;
        if (watcher) watcher.stop();
        app.quit();
      },
    },
  ];
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
}

function createTray(icon) {
  tray = new Tray(icon);
  tray.setToolTip('MIKU Anime Companion untuk AGY CLI (Ctrl+Shift+M)');
  refreshTrayMenu();
  tray.on('click', () => toggleBubbleWindow());
}

function setupIPC() {
  ipcMain.handle('miku:get-sprites', () => getSpriteUrls());

  ipcMain.on('miku:toggle-bubble', () => toggleBubbleWindow());
  ipcMain.on('miku:hide-bubble', () => {
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
    if (currentState === 'asking') {
      setMascotState('idle', '');
    }
  });

  ipcMain.on('miku:move-mascot', (_, { x, y }) => {
    if (!mascotWin || mascotWin.isDestroyed()) return;
    mascotWin.setPosition(Math.round(x), Math.round(y));
    if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      const isCompact = latestBubblePayload && (latestBubblePayload.mode === 'thinking' || latestBubblePayload.mode === 'info');
      positionBubbleNearMascot(Boolean(isCompact));
    }
  });

  ipcMain.on('miku:save-mascot-pos', () => {
    if (!mascotWin || mascotWin.isDestroyed()) return;
    const [x, y] = mascotWin.getPosition();
    config.mascotPos = { x, y };
    saveConfig(app.getPath('userData'), config);
  });

  ipcMain.on('miku:set-ignore-mouse', (_, ignore) => {
    if (!mascotWin || mascotWin.isDestroyed()) return;
    mascotWin.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
  });

  ipcMain.on('miku:show-mascot-menu', () => {
    if (!mascotWin || mascotWin.isDestroyed()) return;
    const menu = Menu.buildFromTemplate(buildMenuTemplate());
    menu.popup({ window: mascotWin });
  });

  ipcMain.handle('bubble:get-data', () => {
    if (latestBubblePayload) return latestBubblePayload;
    const latest = watcher ? watcher.getLatestResponse() : null;
    if (latest) {
      return {
        mode: 'response',
        prompt: latest.prompt,
        response: latest.response,
        timestamp: latest.timestamp,
        history: watcher.getHistory(),
      };
    }
    return {
      mode: 'info',
      title: 'MIKU Companion Siap!',
      text: 'Kirim prompt di AGY CLI kamu — jawaban AGY akan otomatis muncul di bubble chat ini.',
      history: [],
    };
  });

  ipcMain.handle('settings:get', () => {
    const resolved = resolveBrainDirs(config);
    return {
      ...config,
      resolvedDirs: resolved.dirs,
      resolvedSource: resolved.source,
      resolvedExists: resolved.exists,
      currentState,
    };
  });

  ipcMain.handle('settings:save', (_, partial) => {
    const prevAlwaysOnTop = config.alwaysOnTop;
    const prevSize = config.mascotSize;
    const prevBrainDir = config.agyBrainDir;
    config = { ...config, ...partial };
    saveConfig(app.getPath('userData'), config);

    if (partial.alwaysOnTop !== undefined && partial.alwaysOnTop !== prevAlwaysOnTop) {
      applyAlwaysOnTop(partial.alwaysOnTop);
    }
    if (partial.mascotSize !== undefined && partial.mascotSize !== prevSize) {
      applyMascotSize(partial.mascotSize);
    }
    if (partial.agyBrainDir !== undefined && partial.agyBrainDir !== prevBrainDir && watcher) {
      const resolved = resolveBrainDirs(config);
      watcher.setDirs(resolved.dirs);
    }

    const resolved = resolveBrainDirs(config);
    return {
      ...config,
      resolvedDirs: resolved.dirs,
      resolvedSource: resolved.source,
      resolvedExists: resolved.exists,
    };
  });

  ipcMain.handle('settings:browse-brain', async () => {
    const result = await dialog.showOpenDialog(settingsWin || mascotWin, {
      title: 'Pilih Folder Brain AGY CLI (contoh: .gemini\\antigravity-cli\\brain)',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('settings:detect-brain', () => {
    const dirs = detectAgyBrainDirs();
    return { dirs, exists: dirs.some((d) => fs.existsSync(d)) };
  });

  ipcMain.on('settings:demo-bubble', () => {
    if (speakReturnTimer) {
      clearTimeout(speakReturnTimer);
      speakReturnTimer = null;
    }
    setMascotState('thinking', 'Tes mode berpikir...');
    showBubble(
      {
        mode: 'thinking',
        title: 'AGY CLI sedang memproses...',
        prompt: 'Halo Miku, tes semua 4 mode ekspresi!',
        text: 'Mengecek respon AGY CLI...',
      },
      { compact: true, autoHideMs: 0 }
    );
    setTimeout(() => {
      setMascotState('asking', 'Ada pertanyaan!');
      showBubble(
        {
          mode: 'asking',
          title: 'MIKU // PERTANYAAN & KONFIRMASI',
          prompt: 'Halo Miku, tes semua 4 mode ekspresi!',
          response: 'Mode ke-4 (**Konfirmasi / Pertanyaan**) aktif!\n\nApakah gaya ekspresi bertanyaku yang ini sudah pas menurut kamu?',
          timestamp: new Date().toISOString(),
        },
        { compact: false, autoHideMs: 0 }
      );
    }, 1700);
    setTimeout(() => {
      setMascotState('speaking', 'Respon baru!');
      showBubble(
        {
          mode: 'response',
          prompt: 'Halo Miku, tes semua 4 mode ekspresi!',
          response:
            'Yeay! Semua 4 mode (**Idle**, **Memproses**, **Pertanyaan/Konfirmasi**, dan **Hasil Akhir**) sudah aktif untuk menemani **AGY CLI** kamu~',
          timestamp: new Date().toISOString(),
        },
        { compact: false }
      );
      speakReturnTimer = setTimeout(() => setMascotState('idle', ''), 4500);
    }, 4400);
  });

  ipcMain.on('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
  });

  ipcMain.on('app:open-external', (_, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
  });
}

app.whenReady().then(() => {
  config = loadConfig(app.getPath('userData'));
  trayIcon = createMikuTrayIcon();

  setupIPC();
  createMascotWindow();
  createBubbleWindow();
  createTray(trayIcon);
  startAgyWatcher();

  try {
    globalShortcut.register('CommandOrControl+Shift+M', () => {
      toggleBubbleWindow();
    });
  } catch (err) {
    console.error('[Shortcut] Failed to register Ctrl+Shift+M:', err.message);
  }

  // Friendly startup greeting bubble
  setTimeout(() => {
    showBubble(
      {
        mode: 'info',
        title: 'MIKU Companion Aktif!',
        text: 'Aku siap menemani AGY CLI kamu~ Submit prompt di AGY CLI dan jawabannya bakal muncul di sini.',
      },
      { compact: true, autoHideMs: 5500 }
    );
  }, 900);
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (watcher) watcher.stop();
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
