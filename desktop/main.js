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
  clipboard,
  protocol,
  net,
} = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const {
  loadConfig,
  saveConfig,
  resolveBrainDirs,
  detectAgyBrainDirs,
  resolveAgyBinary,
  detectAgyBinary,
} = require('./config');
const { AgyTranscriptWatcher } = require('./agy-watcher');
const {
  MikuHookBridge,
  getHookStatus,
  installHook,
  uninstallHook,
  syncHookPathIfInstalled,
} = require('./hook-manager');
const { MiniCmdController } = require('./mini-cmd');

// Register custom asset protocol before app ready so Live2D Cubism 4 loads local models cleanly
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'miku-asset',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const ALLOWED_ASSET_EXTS = new Set([
  '.json', '.moc3', '.png', '.jpg', '.jpeg', '.webp', '.wav', '.mp3', '.ogg', '.svg',
]);

const MASCOT_SIZES = {
  small: { width: 215, height: 265 },
  normal: { width: 275, height: 340 },
  large: { width: 345, height: 425 },
};

const BUBBLE_WIDTH = 405;
const BUBBLE_MAX_HEIGHT = 430;
const BUBBLE_ASK_HEIGHT = 485;
const BUBBLE_COMPACT_HEIGHT = 152;
const BUBBLE_TERMINAL_WIDTH = 680;
const BUBBLE_TERMINAL_HEADER_HEIGHT = 48;
const MINI_CMD_HEIGHT = 430;

let config = null;
let mascotWin = null;
let bubbleWin = null;
let settingsWin = null;
let tray = null;
let watcher = null;
let hookBridge = null;
let miniCmd = null;
let terminalMode = false;
let terminalFullscreen = false;
let terminalCustomPos = null;
let activeHookRequestId = null;
let isQuitting = false;
let currentState = 'idle';
let speakReturnTimer = null;
let autoHideTimer = null;
let cursorTrackTimer = null;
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

function toMikuAssetUrl(absFilePath) {
  const normalized = path.resolve(absFilePath).replace(/\\/g, '/').replace(/^\/+/, '');
  const encoded = normalized
    .split('/')
    .map((seg, i) => (i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `miku-asset://local/${encoded}`;
}

function getDefaultLive2dModelPath() {
  return path.join(__dirname, '..', 'assets', 'live2d', 'Mao', 'Mao.model3.json');
}

function resolveLive2dModel() {
  const custom = (config && config.live2dModelPath || '').trim();
  if (custom && fs.existsSync(custom)) {
    return { path: custom, source: 'custom', exists: true, url: toMikuAssetUrl(custom) };
  }
  const builtIn = getDefaultLive2dModelPath();
  const exists = fs.existsSync(builtIn);
  return {
    path: builtIn,
    source: 'builtin',
    exists,
    url: exists ? toMikuAssetUrl(builtIn) : '',
  };
}

function getActiveThemeInfo() {
  if (!config || config.avatarMode === 'anime2d') {
    return { theme: 'miku', assistantName: 'MIKU' };
  }
  const model = resolveLive2dModel();
  const baseName = path.basename(model.path || '', '.model3.json').replace(/\.json$/i, '').trim();
  if (/miku/i.test(baseName)) {
    return { theme: 'miku', assistantName: 'MIKU' };
  }
  const displayName = baseName ? baseName.toUpperCase() : 'MAO';
  return { theme: 'mao', assistantName: displayName };
}

function getAvatarConfigPayload() {
  const model = resolveLive2dModel();
  const { theme, assistantName } = getActiveThemeInfo();
  return {
    avatarMode: config.avatarMode === 'anime2d' ? 'anime2d' : 'live2d',
    live2dModelUrl: model.url,
    live2dModelPath: model.path,
    live2dModelExists: model.exists,
    eyeTracking: config.eyeTracking !== false,
    theme,
    assistantName,
    sprites: getSpriteUrls(),
  };
}

function broadcastAvatarConfig() {
  const payload = getAvatarConfigPayload();
  if (mascotWin && !mascotWin.isDestroyed()) {
    mascotWin.webContents.send('miku:avatar-config', payload);
  }
  if (bubbleWin && !bubbleWin.isDestroyed()) {
    if (latestBubblePayload) {
      latestBubblePayload = {
        ...latestBubblePayload,
        theme: payload.theme,
        assistantName: payload.assistantName,
      };
      bubbleWin.webContents.send('bubble:update', latestBubblePayload);
    }
  }
}

function startCursorTracking() {
  if (cursorTrackTimer) clearInterval(cursorTrackTimer);
  let lastX = -9999;
  let lastY = -9999;

  cursorTrackTimer = setInterval(() => {
    if (!config || config.avatarMode !== 'live2d' || config.eyeTracking === false) return;
    if (!mascotWin || mascotWin.isDestroyed() || !mascotWin.isVisible()) return;

    const pt = screen.getCursorScreenPoint();
    if (Math.abs(pt.x - lastX) < 3 && Math.abs(pt.y - lastY) < 3) return;
    lastX = pt.x;
    lastY = pt.y;

    const mb = mascotWin.getBounds();
    // Relative cursor coordinates inside mascot window space (can extend outside bounds)
    mascotWin.webContents.send('miku:cursor', {
      x: pt.x - mb.x,
      y: pt.y - mb.y,
      winW: mb.width,
      winH: mb.height,
    });
  }, 45);
}

function registerAssetProtocol() {
  protocol.handle('miku-asset', (request) => {
    try {
      const u = new URL(request.url);
      let filePath = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(filePath)) {
        filePath = filePath.slice(1);
      }
      const ext = path.extname(filePath).toLowerCase();
      if (!ALLOWED_ASSET_EXTS.has(ext) || !fs.existsSync(filePath)) {
        return new Response('Not Found', { status: 404 });
      }
      return net.fetch(pathToFileURL(filePath).href);
    } catch (_) {
      return new Response('Bad Request', { status: 400 });
    }
  });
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

function positionBubbleNearMascot(sizeMode = 'normal') {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  const targetHeight = sizeMode === 'compact'
    ? BUBBLE_COMPACT_HEIGHT
    : sizeMode === 'asking'
      ? BUBBLE_ASK_HEIGHT
      : BUBBLE_MAX_HEIGHT;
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

function showBubble(payload, { compact = false, sizeMode = null, autoHideMs = null } = {}) {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  if (terminalMode) {
    terminalMode = false;
    terminalFullscreen = false;
    if (miniCmd) miniCmd.hide();
    refreshTrayMenu();
  }
  const resolvedSize = sizeMode || (compact ? 'compact' : payload.mode === 'asking' ? 'asking' : 'normal');
  const side = positionBubbleNearMascot(resolvedSize);
  const { theme, assistantName } = getActiveThemeInfo();
  const fullPayload = {
    ...payload,
    theme,
    assistantName,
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
  // Preserve active live thinking or asking bubble if user hid and reopened it
  if (currentState === 'thinking' && latestBubblePayload && latestBubblePayload.mode === 'thinking') {
    showBubble(latestBubblePayload, { compact: true, autoHideMs: 0 });
    return;
  }
  if (currentState === 'asking' && latestBubblePayload && latestBubblePayload.mode === 'asking') {
    showBubble(latestBubblePayload, { sizeMode: 'asking', autoHideMs: 0 });
    return;
  }

  const latest = watcher ? watcher.getLatestResponse() : null;
  const { assistantName } = getActiveThemeInfo();
  if (latest) {
    const isAsk = Boolean(latest.isQuestion);
    showBubble(
      {
        mode: isAsk ? 'asking' : 'response',
        title: isAsk ? `${assistantName} // PERTANYAAN & KONFIRMASI` : `${assistantName} // AGY RESPONSE`,
        conversationId: latest.conversationId,
        prompt: latest.prompt,
        response: latest.response,
        sourceType: latest.sourceType || (isAsk ? 'text_question' : 'response'),
        choices: latest.choices || [],
        timestamp: latest.timestamp,
      },
      { sizeMode: isAsk ? 'asking' : 'normal', autoHideMs: isAsk ? 0 : null }
    );
  } else {
    showBubble(
      {
        mode: 'info',
        title: `${assistantName} Companion Siap!`,
        text: 'Kirim prompt di AGY CLI kamu — jawaban AGY akan otomatis muncul di bubble chat ini.',
      },
      { compact: true, autoHideMs: 6000 }
    );
  }
}

function getMiniCmdCwd() {
  const saved = (config && config.miniCmdCwd || '').trim();
  if (saved && fs.existsSync(saved)) return saved;
  return path.resolve(__dirname, '..');
}

function computeTerminalLayout() {
  const headerH = BUBBLE_TERMINAL_HEADER_HEIGHT;

  if (terminalFullscreen) {
    const display = (bubbleWin && !bubbleWin.isDestroyed())
      ? screen.getDisplayMatching(bubbleWin.getBounds())
      : (mascotWin && !mascotWin.isDestroyed())
        ? screen.getDisplayMatching(mascotWin.getBounds())
        : screen.getPrimaryDisplay();
    const wa = display.workArea;
    const cmdH = Math.max(120, wa.height - headerH);
    return {
      headerRect: { x: wa.x, y: wa.y, width: wa.width, height: headerH },
      cmdDipRect: { x: wa.x, y: wa.y + headerH, width: wa.width, height: cmdH },
      side: 'left',
    };
  }

  const width = BUBBLE_TERMINAL_WIDTH;
  const totalH = headerH + MINI_CMD_HEIGHT;

  if (terminalCustomPos) {
    const display = screen.getDisplayNearestPoint({
      x: terminalCustomPos.x + width / 2,
      y: terminalCustomPos.y + headerH / 2,
    });
    const wa = display.workArea;
    const x = Math.round(Math.max(wa.x, Math.min(terminalCustomPos.x, wa.x + wa.width - width)));
    const y = Math.round(Math.max(wa.y, Math.min(terminalCustomPos.y, wa.y + wa.height - totalH)));
    return {
      headerRect: { x, y, width, height: headerH },
      cmdDipRect: { x, y: y + headerH, width, height: MINI_CMD_HEIGHT },
      side: 'left',
    };
  }

  if (mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible()) {
    const mb = mascotWin.getBounds();
    const display = screen.getDisplayNearestPoint({ x: mb.x + mb.width / 2, y: mb.y + mb.height / 2 });
    const wa = display.workArea;
    const gap = 8;
    let x = mb.x - width - gap;
    let side = 'left';
    if (x < wa.x + 8) {
      x = mb.x + mb.width + gap;
      side = 'right';
    }
    if (x + width > wa.x + wa.width - 8) {
      x = wa.x + wa.width - width - 8;
    }
    if (x < wa.x + 8) x = wa.x + 8;

    let y = mb.y + mb.height - totalH - 10;
    if (y < wa.y + 8) y = wa.y + 8;
    if (y + totalH > wa.y + wa.height - 8) y = wa.y + wa.height - totalH - 8;

    x = Math.round(x);
    y = Math.round(y);
    return {
      headerRect: { x, y, width, height: headerH },
      cmdDipRect: { x, y: y + headerH, width, height: MINI_CMD_HEIGHT },
      side,
    };
  }

  const wa = screen.getPrimaryDisplay().workArea;
  const x = Math.round(wa.x + (wa.width - width) / 2);
  const y = Math.round(wa.y + (wa.height - totalH) / 2);
  return {
    headerRect: { x, y, width, height: headerH },
    cmdDipRect: { x, y: y + headerH, width, height: MINI_CMD_HEIGHT },
    side: 'left',
  };
}

function dipToPhysicalRect(dipRect) {
  if (bubbleWin && !bubbleWin.isDestroyed() && typeof screen.dipToScreenRect === 'function') {
    return screen.dipToScreenRect(bubbleWin, dipRect);
  }
  const d = screen.getDisplayNearestPoint({ x: dipRect.x, y: dipRect.y });
  const s = d ? d.scaleFactor : 1;
  return {
    x: Math.round(dipRect.x * s),
    y: Math.round(dipRect.y * s),
    width: Math.round(dipRect.width * s),
    height: Math.round(dipRect.height * s),
  };
}

function ensureMiniCmdController() {
  if (miniCmd) return miniCmd;
  miniCmd = new MiniCmdController({
    onExited: () => {
      if (!terminalMode) return;
      terminalMode = false;
      terminalFullscreen = false;
      refreshTrayMenu();
      const { assistantName } = getActiveThemeInfo();
      showBubble(
        {
          mode: 'info',
          title: `${assistantName} // Mini Terminal Ditutup`,
          text: 'Sesi CMD selesai. Klik tombol CMD di kanan atas untuk membuka lagi kapan saja.',
        },
        { compact: true, autoHideMs: 4000 }
      );
    },
  });
  return miniCmd;
}

function syncTerminalBounds({ show = false, focus = false } = {}) {
  if (!terminalMode || !bubbleWin || bubbleWin.isDestroyed()) return;
  const { headerRect, cmdDipRect } = computeTerminalLayout();
  bubbleWin.setBounds(headerRect);
  if (miniCmd) {
    const rect = dipToPhysicalRect(cmdDipRect);
    const topmost = Boolean(config.alwaysOnTop);
    if (focus) {
      miniCmd.show({ rect, topmost, focus: true });
    } else {
      miniCmd.move({ rect, topmost, show });
    }
  }
}

function toggleMiniCmdFullscreen(forceState) {
  if (!terminalMode || !bubbleWin || bubbleWin.isDestroyed()) {
    return { ok: false, fullscreen: false };
  }
  terminalFullscreen = typeof forceState === 'boolean' ? forceState : !terminalFullscreen;
  syncTerminalBounds({ focus: true });
  if (latestBubblePayload && latestBubblePayload.mode === 'terminal') {
    latestBubblePayload = { ...latestBubblePayload, fullscreen: terminalFullscreen };
    bubbleWin.webContents.send('bubble:update', latestBubblePayload);
  }
  refreshTrayMenu();
  return { ok: true, fullscreen: terminalFullscreen };
}

async function openMiniCmdMode({ restart = false, cwd = null, autoYes = null } = {}) {
  if (!bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  let configChanged = false;
  if (cwd && fs.existsSync(cwd)) {
    config.miniCmdCwd = cwd;
    configChanged = true;
  }
  if (typeof autoYes === 'boolean') {
    config.miniCmdAutoYes = autoYes;
    configChanged = true;
  }
  if (configChanged) {
    saveConfig(app.getPath('userData'), config);
  }
  if (autoHideTimer) {
    clearTimeout(autoHideTimer);
    autoHideTimer = null;
  }

  const ctrl = ensureMiniCmdController();
  const activeCwd = getMiniCmdCwd();
  const activeAutoYes = Boolean(config.miniCmdAutoYes);
  const { theme, assistantName } = getActiveThemeInfo();
  const { headerRect, cmdDipRect, side } = computeTerminalLayout();

  terminalMode = true;
  bubbleWin.setBounds(headerRect);
  const headerPayload = {
    mode: 'terminal',
    title: `${assistantName} // MINI CMD`,
    cwd: activeCwd,
    cwdName: path.basename(activeCwd) || activeCwd,
    loading: !ctrl.hasSession || restart || ctrl.autoYes !== activeAutoYes,
    fullscreen: terminalFullscreen,
    autoYes: activeAutoYes,
    theme,
    assistantName,
    side,
  };
  latestBubblePayload = headerPayload;
  bubbleWin.webContents.send('bubble:update', headerPayload);
  if (!bubbleWin.isVisible()) bubbleWin.show();
  refreshTrayMenu();

  const resolvedAgy = resolveAgyBinary(config);
  const res = await ctrl.open({
    cwd: activeCwd,
    agyPath: resolvedAgy.path,
    rect: dipToPhysicalRect(cmdDipRect),
    topmost: Boolean(config.alwaysOnTop),
    restart,
    autoYes: activeAutoYes,
  });

  if (!terminalMode) {
    await ctrl.hide();
    return { ok: false };
  }

  if (!res || !res.ok) {
    terminalMode = false;
    terminalFullscreen = false;
    refreshTrayMenu();
    showBubble(
      {
        mode: 'info',
        title: 'Gagal membuka Mini CMD',
        text: (res && res.error) || 'Tidak dapat menjalankan jendela CMD.',
      },
      { compact: true, autoHideMs: 5500 }
    );
    return { ok: false, error: res && res.error };
  }

  const readyPayload = {
    ...headerPayload,
    loading: false,
    fullscreen: terminalFullscreen,
    autoYes: Boolean(config.miniCmdAutoYes),
  };
  latestBubblePayload = readyPayload;
  if (bubbleWin && !bubbleWin.isDestroyed()) {
    bubbleWin.webContents.send('bubble:update', readyPayload);
  }
  return { ok: true };
}

function exitMiniCmdToChat() {
  if (terminalMode) {
    terminalMode = false;
    terminalFullscreen = false;
    if (miniCmd) miniCmd.hide();
    refreshTrayMenu();
  }
  latestBubblePayload = null;
  showBubbleWithLatest();
}

function hideBubbleAndCmd() {
  if (terminalMode) {
    terminalMode = false;
    terminalFullscreen = false;
    if (miniCmd) miniCmd.hide();
    refreshTrayMenu();
  }
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
  if (activeHookRequestId && hookBridge) {
    hookBridge.resolveAllAsAsk(); // dismissed = decide everything in the CLI
  }
  if (currentState === 'asking') {
    setMascotState('idle', '');
  }
}

function toggleBubbleWindow() {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  if (bubbleWin.isVisible()) {
    hideBubbleAndCmd();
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
      hideBubbleAndCmd();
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
    width: 465,
    height: 675,
    resizable: true,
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
      if (terminalMode) return;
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
      if (terminalMode) return;
      if (config.showToolStatus && latestBubblePayload && latestBubblePayload.mode === 'thinking') {
        latestBubblePayload = {
          ...latestBubblePayload,
          text: label,
        };
        if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
          showBubble(latestBubblePayload, { compact: true, autoHideMs: 0 });
        }
      }
    },
    onQuestionAsked: (item) => {
      if (speakReturnTimer) {
        clearTimeout(speakReturnTimer);
        speakReturnTimer = null;
      }
      // A live hook confirmation is on screen; the watcher's clipboard-only copy must not cover it.
      if (activeHookRequestId) {
        return;
      }
      const { assistantName } = getActiveThemeInfo();
      setMascotState('asking', item.isPermission ? 'Butuh konfirmasi!' : 'Ada pertanyaan!');
      if (terminalMode) return;
      showBubble(
        {
          mode: 'asking',
          title: item.isPermission ? `${assistantName} // BUTUH KONFIRMASI` : `${assistantName} // PERTANYAAN AGY`,
          conversationId: item.conversationId,
          prompt: item.prompt,
          response: item.response,
          sourceType: item.sourceType || 'text_question',
          choices: item.choices || [],
          timestamp: item.timestamp,
        },
        { sizeMode: 'asking', autoHideMs: 0 }
      );
    },
    onResponseReceived: (item) => {
      if (activeHookRequestId) return; // keep the pending confirmation visible; reply stays in history
      setMascotState('speaking', 'Respon baru!');
      if (!terminalMode) {
        showBubble(
          {
            mode: 'response',
            prompt: item.prompt,
            response: item.response,
            timestamp: item.timestamp,
          },
          { compact: false }
        );
      }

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
  if (miniCmd) miniCmd.setTopmost(config.alwaysOnTop);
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
      if (terminalMode) {
        if (!terminalFullscreen) {
          terminalCustomPos = null;
          syncTerminalBounds();
        }
      } else {
        positionBubbleNearMascot(currentBubbleSizeMode());
      }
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
      if (terminalMode) {
        if (!terminalFullscreen) {
          terminalCustomPos = null;
          syncTerminalBounds();
        }
      } else {
        positionBubbleNearMascot(currentBubbleSizeMode());
      }
    }
  }
}

function currentBubbleSizeMode() {
  if (!latestBubblePayload) return 'normal';
  if (latestBubblePayload.mode === 'thinking' || latestBubblePayload.mode === 'info') return 'compact';
  if (latestBubblePayload.mode === 'asking') return 'asking';
  return 'normal';
}

function sendReplyToAgy({ conversationId, text }) {
  const resolvedAgy = resolveAgyBinary(config);
  setMascotState('thinking', 'Mengirim pilihan...');
  showBubble(
    {
      mode: 'thinking',
      title: 'Mengirim jawaban ke AGY CLI...',
      prompt: text,
      text: 'Melanjutkan percakapan AGY CLI dengan pilihan kamu...',
      timestamp: new Date().toISOString(),
    },
    { compact: true, autoHideMs: 0 }
  );

  const args = ['--conversation', conversationId, '-p', text, '--output-format', 'stream-json'];
  const needsShell =
    process.platform === 'win32' &&
    (/\.(cmd|bat)$/i.test(resolvedAgy.path) || !path.isAbsolute(resolvedAgy.path));
  let child;
  try {
    if (needsShell) {
      const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
      child = spawn(q(resolvedAgy.path), args.map(q), {
        shell: true,
        windowsHide: true,
        env: { ...process.env },
      });
    } else {
      child = spawn(resolvedAgy.path, args, {
        shell: false,
        windowsHide: true,
        env: { ...process.env },
      });
    }
  } catch (err) {
    setMascotState('idle', '');
    showBubble(
      {
        mode: 'info',
        title: 'Gagal mengirim ke AGY CLI',
        text: `Tidak bisa menjalankan "${resolvedAgy.path}": ${err.message}. Atur path agy.exe lewat Pengaturan.`,
      },
      { compact: true, autoHideMs: 7000 }
    );
    return;
  }

  let stderrBuf = '';
  child.stderr.on('data', (c) => {
    stderrBuf += c.toString('utf8');
  });

  child.on('error', (err) => {
    setMascotState('idle', '');
    showBubble(
      {
        mode: 'info',
        title: 'AGY CLI tidak ditemukan',
        text: `File "${resolvedAgy.path}" tidak ditemukan (${err.message}). Buka Pengaturan untuk memilih path agy.exe.`,
      },
      { compact: true, autoHideMs: 7000 }
    );
  });

  child.on('close', (code) => {
    if (code !== 0 && currentState === 'thinking') {
      setMascotState('idle', '');
      showBubble(
        {
          mode: 'info',
          title: `AGY berhenti (kode ${code})`,
          text: stderrBuf.trim() || 'Gagal melanjutkan percakapan AGY CLI.',
        },
        { compact: true, autoHideMs: 7000 }
      );
    }
  });
}

function restartApp() {
  isQuitting = true;
  if (watcher) watcher.stop();
  // Release lock before relaunch so the new instance doesn't collide with this exiting process.
  app.releaseSingleInstanceLock();
  app.relaunch();
  app.quit();
}

function buildMenuTemplate() {
  const mascotVisible = mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible();
  const bubbleVisible = bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible();

  return [
    {
      label: terminalMode ? 'Sembunyikan Mini Terminal AGY' : 'Buka Mini Terminal AGY (CMD)',
      click: () => {
        if (terminalMode) hideBubbleAndCmd();
        else openMiniCmdMode();
      },
    },
    ...(terminalMode
      ? [
          {
            label: terminalFullscreen ? 'Keluar Fullscreen Mini CMD' : 'Fullscreen Mini CMD',
            click: () => toggleMiniCmdFullscreen(),
          },
        ]
      : []),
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
      label: 'Mode Karakter',
      submenu: [
        {
          label: 'Live2D VTuber (Bergerak Penuh)',
          type: 'radio',
          checked: (config.avatarMode || 'live2d') === 'live2d',
          click: () => {
            config.avatarMode = 'live2d';
            saveConfig(app.getPath('userData'), config);
            broadcastAvatarConfig();
            refreshTrayMenu();
          },
        },
        {
          label: 'Anime Miku 2D (4 Ekspresi)',
          type: 'radio',
          checked: config.avatarMode === 'anime2d',
          click: () => {
            config.avatarMode = 'anime2d';
            saveConfig(app.getPath('userData'), config);
            broadcastAvatarConfig();
            refreshTrayMenu();
          },
        },
      ],
    },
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
          hideBubbleAndCmd();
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
      label: 'Restart Miku Companion',
      click: () => restartApp(),
    },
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
  ipcMain.handle('miku:get-avatar-config', () => getAvatarConfigPayload());

  ipcMain.on('miku:toggle-bubble', () => toggleBubbleWindow());
  ipcMain.on('miku:hide-bubble', () => hideBubbleAndCmd());

  ipcMain.handle('minicmd:open', (_, opts) => openMiniCmdMode(opts || {}));
  ipcMain.handle('minicmd:to-chat', () => {
    exitMiniCmdToChat();
    return { ok: true };
  });
  ipcMain.handle('minicmd:pick-cwd', async () => {
    const res = await dialog.showOpenDialog(bubbleWin, {
      title: 'Pilih Folder Kerja untuk Mini Terminal AGY',
      defaultPath: getMiniCmdCwd(),
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    const picked = res.filePaths[0];
    await openMiniCmdMode({ restart: true, cwd: picked });
    return { canceled: false, path: picked };
  });
  ipcMain.handle('minicmd:set-autoyes', async (_, enabled) => {
    const next = Boolean(enabled);
    config.miniCmdAutoYes = next;
    saveConfig(app.getPath('userData'), config);
    if (terminalMode) {
      return openMiniCmdMode({ restart: true, autoYes: next });
    }
    return { ok: true, autoYes: next };
  });
  ipcMain.handle('minicmd:toggle-fullscreen', () => toggleMiniCmdFullscreen());
  ipcMain.on('minicmd:drag', (_, { dx, dy }) => {
    if (!terminalMode || terminalFullscreen || !bubbleWin || bubbleWin.isDestroyed()) return;
    const b = bubbleWin.getBounds();
    terminalCustomPos = { x: b.x + Math.round(dx || 0), y: b.y + Math.round(dy || 0) };
    syncTerminalBounds();
  });

  ipcMain.on('miku:move-mascot', (_, { x, y }) => {
    if (!mascotWin || mascotWin.isDestroyed()) return;
    mascotWin.setPosition(Math.round(x), Math.round(y));
    if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      if (terminalMode) {
        if (!terminalFullscreen) {
          terminalCustomPos = null;
          syncTerminalBounds();
        }
      } else {
        positionBubbleNearMascot(currentBubbleSizeMode());
      }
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
    const { theme, assistantName } = getActiveThemeInfo();
    if (latestBubblePayload) {
      return { ...latestBubblePayload, theme, assistantName };
    }
    const latest = watcher ? watcher.getLatestResponse() : null;
    if (latest) {
      const isAsk = Boolean(latest.isQuestion);
      return {
        mode: isAsk ? 'asking' : 'response',
        title: isAsk ? `${assistantName} // PERTANYAAN & KONFIRMASI` : `${assistantName} // AGY RESPONSE`,
        conversationId: latest.conversationId,
        prompt: latest.prompt,
        response: latest.response,
        sourceType: latest.sourceType || (isAsk ? 'text_question' : 'response'),
        choices: latest.choices || [],
        timestamp: latest.timestamp,
        theme,
        assistantName,
        history: watcher.getHistory(),
      };
    }
    return {
      mode: 'info',
      title: `${assistantName} Companion Siap!`,
      text: 'Kirim prompt di AGY CLI kamu — jawaban AGY akan otomatis muncul di bubble chat ini.',
      theme,
      assistantName,
      history: [],
    };
  });

  ipcMain.handle('bubble:submit-reply', (_, { conversationId, text, sourceType, requestId }) => {
    const cleanText = String(text || '').trim();
    if (!cleanText) return { ok: false, action: 'empty' };

    if (sourceType === 'hook_question') {
      const targetId = requestId || activeHookRequestId;
      if (!targetId || !hookBridge) {
        return { ok: false, action: 'expired', message: 'Pertanyaan sudah kedaluwarsa / dijawab di CLI.' };
      }
      const resolved =
        cleanText === '__cli__'
          ? hookBridge.resolveRequest(targetId, 'ask')
          : // The hook contract has no "answer" field; a deny reason is how the answer reaches the agent.
            hookBridge.resolveRequest(
              targetId,
              'deny',
              `The user already answered this question via the MIKU Desktop bubble. Their answer: "${cleanText}". Do not ask again; continue using this answer.`
            );
      if (!resolved) {
        return { ok: false, action: 'expired', message: 'Pertanyaan sudah kedaluwarsa / dijawab di CLI.' };
      }
      if (!activeHookRequestId && cleanText !== '__cli__') {
        setMascotState('thinking', 'Mengirim jawaban...');
        showBubble(
          { mode: 'thinking', title: 'Jawaban terkirim ke AGY', prompt: cleanText, text: 'AGY melanjutkan dengan jawaban kamu...' },
          { compact: true, autoHideMs: 0 }
        );
      }
      return { ok: true, action: 'resolved' };
    }

    if (sourceType === 'hook_permission') {
      const targetId = requestId || activeHookRequestId;
      if (targetId && hookBridge) {
        const decision = ['allow', 'deny', 'ask'].includes(cleanText) ? cleanText : 'ask';
        const resolved = hookBridge.resolveRequest(
          targetId,
          decision,
          decision === 'deny' ? 'Ditolak oleh pengguna melalui MIKU Desktop.' : ''
        );
        if (!resolved) {
          return { ok: false, action: 'expired', message: 'Permintaan konfirmasi sudah kedaluwarsa / dijawab di CLI.' };
        }
        // Another queued confirmation is already on screen — don't cover it.
        if (activeHookRequestId) return { ok: true, action: 'resolved' };
        if (decision === 'allow') {
          setMascotState('thinking', 'Menjalankan perintah...');
          showBubble(
            {
              mode: 'thinking',
              title: 'Diizinkan — Menjalankan perintah...',
              prompt: latestBubblePayload?.prompt || '',
              text: 'AGY CLI sedang mengeksekusi perintah yang kamu setujui...',
            },
            { compact: true, autoHideMs: 0 }
          );
        } else if (decision === 'deny') {
          setMascotState('idle', '');
          showBubble(
            {
              mode: 'info',
              title: 'Perintah Ditolak',
              text: 'Perintah dibatalkan sesuai pilihan kamu di Miku.',
            },
            { compact: true, autoHideMs: 2800 }
          );
        } else {
          setMascotState('idle', '');
          if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
        }
        return { ok: true, action: 'resolved' };
      }
      return { ok: false, action: 'expired', message: 'Permintaan konfirmasi sudah kedaluwarsa.' };
    }

    if (sourceType === 'tool_ask_question' || sourceType === 'tool_permission' || sourceType === 'pending_command') {
      if (cleanText.startsWith('copy_cmd:')) {
        const cmd = cleanText.slice('copy_cmd:'.length).trim();
        clipboard.writeText(cmd);
        return {
          ok: true,
          action: 'copied',
          message: 'Perintah disalin ke clipboard! Tempel di terminal AGY CLI jika diperlukan.',
        };
      }
      if (cleanText === 'y') {
        clipboard.writeText('y');
        return {
          ok: true,
          action: 'copied',
          message: 'Pilihan "y" (Izinkan) disalin ke clipboard — silakan tekan Enter / tempel di terminal AGY CLI.',
        };
      }
      if (cleanText === 'n') {
        clipboard.writeText('n');
        return {
          ok: true,
          action: 'copied',
          message: 'Pilihan "n" (Tolak) disalin ke clipboard — silakan tekan Enter / tempel di terminal AGY CLI.',
        };
      }
      clipboard.writeText(cleanText);
      return {
        ok: true,
        action: 'copied',
        message: `Pilihan ("${cleanText}") disalin ke clipboard — silakan tempel di terminal AGY CLI.`,
      };
    }

    if (conversationId === '__demo__') {
      setMascotState('thinking', 'Memproses pilihan demo...');
      showBubble(
        {
          mode: 'thinking',
          title: 'Mengirim pilihan ke AGY CLI...',
          prompt: cleanText,
          text: 'Memproses jawaban demo kamu...',
        },
        { compact: true, autoHideMs: 0 }
      );
      setTimeout(() => {
        setMascotState('speaking', 'Respon baru!');
        showBubble(
          {
            mode: 'response',
            prompt: cleanText,
            response: `Pilihan kamu (**"${cleanText}"**) berhasil diterima langsung dari Miku! Saat AGY asli bertanya atau minta konfirmasi, pilihanmu akan langsung dikirim ke percakapan AGY CLI yang sama~`,
            timestamp: new Date().toISOString(),
          },
          { sizeMode: 'normal' }
        );
        if (speakReturnTimer) clearTimeout(speakReturnTimer);
        speakReturnTimer = setTimeout(() => setMascotState('idle', ''), 4500);
      }, 1200);
      return { ok: true, action: 'sent' };
    }

    if (!conversationId) {
      return { ok: false, action: 'no_conversation', message: 'ID percakapan AGY tidak tersedia.' };
    }

    sendReplyToAgy({ conversationId, text: cleanText });
    return { ok: true, action: 'sent' };
  });

  ipcMain.handle('settings:get', () => {
    const resolved = resolveBrainDirs(config);
    const resolvedAgy = resolveAgyBinary(config);
    const resolvedModel = resolveLive2dModel();
    return {
      ...config,
      resolvedDirs: resolved.dirs,
      resolvedSource: resolved.source,
      resolvedExists: resolved.exists,
      resolvedAgyPath: resolvedAgy.path,
      resolvedAgySource: resolvedAgy.source,
      resolvedAgyExists: resolvedAgy.exists,
      resolvedModelPath: resolvedModel.path,
      resolvedModelSource: resolvedModel.source,
      resolvedModelExists: resolvedModel.exists,
      hookStatus: getHookStatus(),
      currentState,
    };
  });

  ipcMain.handle('settings:save', (_, partial) => {
    const prevAlwaysOnTop = config.alwaysOnTop;
    const prevSize = config.mascotSize;
    const prevBrainDir = config.agyBrainDir;
    const prevAvatarMode = config.avatarMode;
    const prevLive2dPath = config.live2dModelPath;
    const prevEyeTracking = config.eyeTracking;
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
    if (
      partial.avatarMode !== prevAvatarMode ||
      partial.live2dModelPath !== prevLive2dPath ||
      partial.eyeTracking !== prevEyeTracking
    ) {
      broadcastAvatarConfig();
      refreshTrayMenu();
    }

    const resolved = resolveBrainDirs(config);
    const resolvedAgy = resolveAgyBinary(config);
    const resolvedModel = resolveLive2dModel();
    return {
      ...config,
      resolvedDirs: resolved.dirs,
      resolvedSource: resolved.source,
      resolvedExists: resolved.exists,
      resolvedAgyPath: resolvedAgy.path,
      resolvedAgySource: resolvedAgy.source,
      resolvedAgyExists: resolvedAgy.exists,
      resolvedModelPath: resolvedModel.path,
      resolvedModelSource: resolvedModel.source,
      resolvedModelExists: resolvedModel.exists,
      hookStatus: getHookStatus(),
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

  ipcMain.handle('settings:browse-agy', async () => {
    const filters = process.platform === 'win32'
      ? [{ name: 'Executable', extensions: ['exe', 'cmd', 'bat'] }, { name: 'All Files', extensions: ['*'] }]
      : [{ name: 'All Files', extensions: ['*'] }];
    const result = await dialog.showOpenDialog(settingsWin || mascotWin, {
      title: 'Pilih file executable AGY CLI (agy.exe)',
      properties: ['openFile'],
      filters,
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('settings:detect-agy', () => {
    const detected = detectAgyBinary();
    return { path: detected, exists: fs.existsSync(detected) };
  });

  ipcMain.handle('settings:browse-live2d', async () => {
    const result = await dialog.showOpenDialog(settingsWin || mascotWin, {
      title: 'Pilih file model Live2D Cubism 4 (.model3.json)',
      properties: ['openFile'],
      filters: [{ name: 'Live2D Model', extensions: ['json'] }, { name: 'All Files', extensions: ['*'] }],
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('settings:install-hook', () => installHook());
  ipcMain.handle('settings:uninstall-hook', () => uninstallHook());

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
        prompt: 'Halo Miku, tes pilih konfirmasi langsung di bubble!',
        text: 'Mengecek respon AGY CLI...',
      },
      { compact: true, autoHideMs: 0 }
    );
    setTimeout(() => {
      const { assistantName } = getActiveThemeInfo();
      setMascotState('asking', 'Ada pertanyaan!');
      showBubble(
        {
          mode: 'asking',
          title: `${assistantName} // PERTANYAAN & KONFIRMASI`,
          conversationId: '__demo__',
          prompt: 'Halo Miku, tes pilih konfirmasi langsung di bubble!',
          response: 'Sekarang kamu bisa **langsung klik pilihan jawaban** di bawah ini tanpa harus pindah ke terminal!\n\nApakah gaya mode konfirmasi interaktif ini sudah cocok menurut kamu?',
          sourceType: 'text_question',
          choices: [
            { label: '1. Sudah cocok & keren!', value: 'Sudah cocok & keren!' },
            { label: '2. Bagus, lanjutkan!', value: 'Bagus, lanjutkan!' },
          ],
          timestamp: new Date().toISOString(),
        },
        { sizeMode: 'asking', autoHideMs: 0 }
      );
    }, 1500);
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

// Tools AGY may stop and confirm. Anything else gets 'ask' instantly = AGY's normal behaviour.
const HOOK_GATED_TOOLS = new Set([
  'run_command',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const hookQueue = []; // [{ requestId, payload }] — head is the one on screen

function parseHookQuestions(args) {
  try {
    const q = typeof args.questions === 'string' ? JSON.parse(args.questions) : args.questions;
    return Array.isArray(q) ? q : [];
  } catch (_) {
    return [];
  }
}

function showHookQuestion({ requestId, payload }) {
  const questions = parseHookQuestions(payload?.toolCall?.args || {});
  const body = questions
    .map((q, i) => {
      const head = questions.length > 1 ? `**${i + 1}. ${q.question || 'Pertanyaan'}**` : `**${q.question || 'Pertanyaan'}**`;
      const opts = Array.isArray(q.options) ? q.options.map((o) => `- ${o}`).join('\n') : '';
      return opts ? `${head}\n${opts}` : head;
    })
    .join('\n\n');
  const choices =
    questions.length === 1 && Array.isArray(questions[0].options)
      ? questions[0].options.map((opt, idx) => ({ label: `${idx + 1}. ${String(opt).slice(0, 56)}`, value: String(opt) }))
      : [];
  choices.push({ label: '⌨ Jawab di CLI', value: '__cli__', variant: 'neutral' });

  setMascotState('asking', 'Ada pertanyaan!');
  const { assistantName } = getActiveThemeInfo();
  showBubble(
    {
      mode: 'asking',
      title: `${assistantName} // PERTANYAAN AGY`,
      conversationId: payload?.conversationId || '',
      requestId,
      prompt: payload?.lastUserInput || '',
      response: body || 'AGY mengajukan pertanyaan.',
      sourceType: 'hook_question',
      choices,
      timestamp: new Date().toISOString(),
    },
    { sizeMode: 'asking', autoHideMs: 0 }
  );
}

function showHookRequest(item) {
  activeHookRequestId = item.requestId;
  if (item.payload?.toolCall?.name === 'ask_question') showHookQuestion(item);
  else showHookPermission(item);
}

function startHookBridge() {
  hookBridge = new MikuHookBridge({
    onPermissionRequest: ({ requestId, payload }) => {
      const name = payload?.toolCall?.name || '';
      if (!HOOK_GATED_TOOLS.has(name) && name !== 'ask_question') {
        hookBridge.resolveRequest(requestId, 'ask');
        return;
      }
      if (speakReturnTimer) {
        clearTimeout(speakReturnTimer);
        speakReturnTimer = null;
      }
      hookQueue.push({ requestId, payload });
      if (hookQueue.length === 1) showHookRequest(hookQueue[0]);
    },
    onRequestClosed: (requestId) => {
      const idx = hookQueue.findIndex((it) => it.requestId === requestId);
      if (idx === -1) return;
      hookQueue.splice(idx, 1);
      if (idx !== 0) return;
      if (hookQueue.length) {
        showHookRequest(hookQueue[0]);
        return;
      }
      activeHookRequestId = null;
      // Answered in the CLI / timed out: drop the stale prompt from the bubble.
      if (latestBubblePayload?.requestId === requestId) {
        latestBubblePayload = null;
        if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
        setMascotState('idle', '');
      }
    },
  });

  hookBridge.start().catch((err) => {
    console.error('[HookBridge] Failed to start:', err.message);
  });
}

function showHookPermission({ requestId, payload }) {
  const toolName = payload?.toolCall?.name || 'run_command';
  const args = payload?.toolCall?.args || {};
  const summary = args.toolSummary ? `**${args.toolSummary}**\n\n` : '';
  const cwdLine = payload?.cwd ? `\nFolder: \`${payload.cwd}\`` : '';

  let bodyDetail = '';
  let titleSuffix = 'TOOL';
  if (toolName === 'run_command' || args.CommandLine) {
    const cmd = args.CommandLine || args.command || '';
    titleSuffix = 'RUN COMMAND';
    bodyDetail = `AGY CLI ingin menjalankan perintah:\n\`\`\`powershell\n${cmd}\n\`\`\``;
  } else if (toolName === 'write_file' || toolName === 'write_to_file' || args.Path || args.path) {
    const p = args.Path || args.path || '';
    titleSuffix = 'TULIS FILE';
    const preview = typeof args.Content === 'string' ? args.Content.slice(0, 360) : '';
    bodyDetail = `AGY CLI ingin menulis file: \`${p}\`\n\`\`\`\n${preview}${args.Content && args.Content.length > 360 ? '\n...(truncated)' : ''}\n\`\`\``;
  } else if (toolName === 'edit_file' || toolName === 'replace_file_content') {
    const p = args.Path || args.path || '';
    titleSuffix = 'EDIT FILE';
    bodyDetail = `AGY CLI ingin mengedit file: \`${p}\``;
  } else {
    titleSuffix = toolName.toUpperCase();
    bodyDetail = `AGY CLI meminta konfirmasi untuk tool (\`${toolName}\`):\n\`\`\`json\n${JSON.stringify(args, null, 2).slice(0, 400)}\n\`\`\``;
  }

  const bodyMd = `${summary}${bodyDetail}${cwdLine}`;
  setMascotState('asking', 'Konfirmasi izin!');
  const { assistantName } = getActiveThemeInfo();
  showBubble(
    {
      mode: 'asking',
      title: `${assistantName} // KONFIRMASI ${titleSuffix}`,
      conversationId: payload?.conversationId || '',
      requestId,
      prompt: payload?.lastUserInput || '',
      response: bodyMd,
      sourceType: 'hook_permission',
      choices: [
        { label: '✓ Izinkan (Run)', value: 'allow', variant: 'allow' },
        { label: '✕ Tolak', value: 'deny', variant: 'deny' },
        { label: '⌨ Pilih di CLI', value: 'ask', variant: 'neutral' },
      ],
      timestamp: new Date().toISOString(),
    },
    { sizeMode: 'asking', autoHideMs: 0 }
  );
}

app.whenReady().then(() => {
  config = loadConfig(app.getPath('userData'));
  trayIcon = createMikuTrayIcon();

  registerAssetProtocol();
  setupIPC();
  createMascotWindow();
  createBubbleWindow();
  createTray(trayIcon);
  startAgyWatcher();
  try {
    syncHookPathIfInstalled();
  } catch (err) {
    console.error('[HookManager] Failed to sync hook path:', err.message);
  }
  startHookBridge();
  startCursorTracking();

  try {
    globalShortcut.register('CommandOrControl+Shift+M', () => {
      toggleBubbleWindow();
    });
  } catch (err) {
    console.error('[Shortcut] Failed to register Ctrl+Shift+M:', err.message);
  }

  // Friendly startup greeting bubble
  setTimeout(() => {
    const { assistantName } = getActiveThemeInfo();
    showBubble(
      {
        mode: 'info',
        title: `${assistantName} Companion Aktif!`,
        text: 'Aku siap menemani AGY CLI kamu~ Submit prompt di AGY CLI dan jawabannya bakal muncul di sini.',
      },
      { compact: true, autoHideMs: 5500 }
    );
  }, 900);
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (cursorTrackTimer) clearInterval(cursorTrackTimer);
  if (watcher) watcher.stop();
  if (hookBridge) hookBridge.stop();
  if (miniCmd) miniCmd.dispose();
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
