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
  protocol,
  net,
  shell,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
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
const { MiniCmdController } = require('./mini-cmd');
const {
  getGitChanges,
  getFileDiff,
  commitGitChanges,
  pushGitChanges,
} = require('./git-changes');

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

const BUBBLE_TERMINAL_WIDTH = 680;
const BUBBLE_TERMINAL_HEADER_HEIGHT = 48;
const MINI_CMD_HEIGHT = 430;
const MINI_CMD_BORDER = 2;

let config = null;
let mascotWin = null;
let bubbleWin = null;
let settingsWin = null;
let changesWin = null;
let tray = null;
let watcher = null;
let miniCmd = null;
let terminalMode = false;
let terminalFullscreen = false;
let terminalCustomPos = null;
let isQuitting = false;
let currentState = 'idle';
let speakReturnTimer = null;
let demoTimers = [];
let cursorTrackTimer = null;
let changesPollTimer = null;
let changesPollBusy = false;
let gitActionBusy = false;
let lastChangesSummary = null;
let lastChangesKey = '';
let latestHeaderPayload = null;
let trayIcon = null;
let activeConversationId = '';
let activeConversationCwd = '';
let awaitingNewConversation = false;
let pendingResumeAfterRestart = null;
let latestTokenUsage = null;

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

// Single instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mascotWin && !mascotWin.isDestroyed()) {
      mascotWin.show();
    }
    openMiniCmdMode();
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
  if (miniCmd) miniCmd.setTheme(payload.theme);
  if (bubbleWin && !bubbleWin.isDestroyed() && latestHeaderPayload) {
    latestHeaderPayload = {
      ...latestHeaderPayload,
      title: `${payload.assistantName} // MINI CMD`,
      theme: payload.theme,
      assistantName: payload.assistantName,
    };
    bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
  }
  if (changesWin && !changesWin.isDestroyed() && lastChangesSummary) {
    lastChangesSummary = {
      ...lastChangesSummary,
      theme: payload.theme,
      assistantName: payload.assistantName,
    };
    changesWin.webContents.send('changes:update', lastChangesSummary);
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

function clearDemoTimers() {
  for (const t of demoTimers) clearTimeout(t);
  demoTimers = [];
}

function getMiniCmdCwd() {
  const saved = (config && config.miniCmdCwd || '').trim();
  if (saved && fs.existsSync(saved)) return saved;
  return path.resolve(__dirname, '..');
}

function isValidConversationId(id) {
  return typeof id === 'string' && CONVERSATION_ID_RE.test(id.trim());
}

function normalizeCwdKey(dirPath) {
  const resolved = path.resolve(dirPath || getMiniCmdCwd());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function conversationExistsInBrain(convId) {
  if (!isValidConversationId(convId)) return false;
  const resolved = resolveBrainDirs(config);
  return resolved.dirs.some((dir) => {
    try {
      return fs.existsSync(path.join(dir, convId.trim()));
    } catch (_) {
      return false;
    }
  });
}

function rememberConversationId(convId, cwd = null) {
  if (!isValidConversationId(convId)) return;
  activeConversationId = convId.trim();
  activeConversationCwd = cwd || (miniCmd && miniCmd.cwd) || getMiniCmdCwd();
  awaitingNewConversation = false;
}

function clearActiveConversation() {
  activeConversationId = '';
  activeConversationCwd = '';
  pendingResumeAfterRestart = null;
  latestTokenUsage = null;
}

function emitTokenUsageToBubble(usage) {
  latestTokenUsage = usage || null;
  if (latestHeaderPayload) {
    latestHeaderPayload = {
      ...latestHeaderPayload,
      tokenUsage: latestTokenUsage,
    };
    if (bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
    }
  }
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
    };
  }

  const width = BUBBLE_TERMINAL_WIDTH;
  const b = MINI_CMD_BORDER;
  const totalH = headerH + MINI_CMD_HEIGHT + b;

  const makeDockedRects = (x, y) => ({
    headerRect: { x, y, width, height: totalH },
    cmdDipRect: { x: x + b, y: y + headerH, width: width - b * 2, height: MINI_CMD_HEIGHT },
  });

  if (terminalCustomPos) {
    const display = screen.getDisplayNearestPoint({
      x: terminalCustomPos.x + width / 2,
      y: terminalCustomPos.y + headerH / 2,
    });
    const wa = display.workArea;
    const x = Math.round(Math.max(wa.x, Math.min(terminalCustomPos.x, wa.x + wa.width - width)));
    const y = Math.round(Math.max(wa.y, Math.min(terminalCustomPos.y, wa.y + wa.height - totalH)));
    return makeDockedRects(x, y);
  }

  if (mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible()) {
    const mb = mascotWin.getBounds();
    const display = screen.getDisplayNearestPoint({ x: mb.x + mb.width / 2, y: mb.y + mb.height / 2 });
    const wa = display.workArea;
    const gap = 8;
    let x = mb.x - width - gap;
    if (x < wa.x + 8) {
      x = mb.x + mb.width + gap;
    }
    if (x + width > wa.x + wa.width - 8) {
      x = wa.x + wa.width - width - 8;
    }
    if (x < wa.x + 8) x = wa.x + 8;

    let y = mb.y + mb.height - totalH - 10;
    if (y < wa.y + 8) y = wa.y + 8;
    if (y + totalH > wa.y + wa.height - 8) y = wa.y + wa.height - totalH - 8;

    return makeDockedRects(Math.round(x), Math.round(y));
  }

  const wa = screen.getPrimaryDisplay().workArea;
  const x = Math.round(wa.x + (wa.width - width) / 2);
  const y = Math.round(wa.y + (wa.height - totalH) / 2);
  return makeDockedRects(x, y);
}

function getNativeHwndString(win) {
  if (!win || win.isDestroyed() || typeof win.getNativeWindowHandle !== 'function') return '';
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || !buf.length) return '';
    if (buf.length >= 8 && typeof buf.readBigInt64LE === 'function') {
      return buf.readBigInt64LE(0).toString();
    }
    return String(buf.readInt32LE(0));
  } catch (_) {
    return '';
  }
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
      if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
      updateGitChangesPolling();
      refreshTrayMenu();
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
  if (latestHeaderPayload) {
    latestHeaderPayload = { ...latestHeaderPayload, fullscreen: terminalFullscreen };
    bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
  }
  refreshTrayMenu();
  return { ok: true, fullscreen: terminalFullscreen };
}

async function openMiniCmdMode({
  restart = false,
  cwd = null,
  autoYes = null,
  resume = false,
  newSession = false,
  conversationId = '',
  continueLast = false,
} = {}) {
  if (!bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  const shouldRestart = Boolean(restart || newSession);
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

  const ctrl = ensureMiniCmdController();
  const activeCwd = getMiniCmdCwd();
  const activeAutoYes = Boolean(config.miniCmdAutoYes);
  const { theme, assistantName } = getActiveThemeInfo();
  const { headerRect, cmdDipRect } = computeTerminalLayout();

  let resumeConversationId = '';
  let shouldContinueLast = false;
  if (newSession) {
    clearActiveConversation();
    awaitingNewConversation = true;
  } else {
    awaitingNewConversation = false;
    // Consume one-shot deferred resume if user restarted while Mini CMD was hidden
    let deferred = null;
    if (!ctrl.hasSession && pendingResumeAfterRestart) {
      if (!pendingResumeAfterRestart.cwd || normalizeCwdKey(pendingResumeAfterRestart.cwd) === normalizeCwdKey(activeCwd)) {
        deferred = pendingResumeAfterRestart;
      }
      pendingResumeAfterRestart = null;
    }

    const wantsResume = Boolean(resume || deferred);
    if (wantsResume) {
      const activeForCwd = (activeConversationId && normalizeCwdKey(activeConversationCwd) === normalizeCwdKey(activeCwd))
        ? activeConversationId
        : '';
      const candidate = (isValidConversationId(conversationId) ? conversationId.trim() : '')
        || (deferred && isValidConversationId(deferred.conversationId) ? deferred.conversationId.trim() : '')
        || activeForCwd;

      if (candidate && conversationExistsInBrain(candidate)) {
        resumeConversationId = candidate;
        activeConversationId = candidate;
        activeConversationCwd = activeCwd;
      } else if (continueLast || (deferred && deferred.continueLast)) {
        shouldContinueLast = true;
      }
    }
  }

  const willSpawnFreshProcess = !ctrl.hasSession || shouldRestart || ctrl.cwd !== activeCwd || ctrl.autoYes !== activeAutoYes;
  if (newSession) {
    latestTokenUsage = null;
  } else if (resumeConversationId && watcher) {
    latestTokenUsage = watcher.getConversationUsage(resumeConversationId) || latestTokenUsage;
  } else if (shouldContinueLast && watcher) {
    latestTokenUsage = watcher.getConversationUsage(watcher.getLatestConversationId()) || latestTokenUsage;
  } else if (willSpawnFreshProcess) {
    latestTokenUsage = null;
  }

  terminalMode = true;
  bubbleWin.setBounds(headerRect);
  const headerPayload = {
    title: `${assistantName} // MINI CMD`,
    cwd: activeCwd,
    cwdName: path.basename(activeCwd) || activeCwd,
    loading: !ctrl.hasSession || shouldRestart || ctrl.autoYes !== activeAutoYes,
    fullscreen: terminalFullscreen,
    autoYes: activeAutoYes,
    changesCount: (lastChangesSummary && lastChangesSummary.cwd === activeCwd && lastChangesSummary.isRepo)
      ? lastChangesSummary.totalCount
      : 0,
    tokenUsage: latestTokenUsage,
    theme,
    assistantName,
  };
  latestHeaderPayload = headerPayload;
  bubbleWin.webContents.send('bubble:update', headerPayload);
  if (!bubbleWin.isVisible()) bubbleWin.show();
  updateGitChangesPolling();
  refreshGitChanges({ forceEmit: true });
  refreshTrayMenu();

  const resolvedAgy = resolveAgyBinary(config);
  const res = await ctrl.open({
    cwd: activeCwd,
    agyPath: resolvedAgy.path,
    rect: dipToPhysicalRect(cmdDipRect),
    topmost: Boolean(config.alwaysOnTop),
    restart: shouldRestart,
    autoYes: activeAutoYes,
    resumeConversationId,
    continueLast: shouldContinueLast,
    theme,
    ownerHwnd: getNativeHwndString(bubbleWin),
  });

  if (!terminalMode) {
    await ctrl.hide();
    return { ok: false };
  }

  if (!res || !res.ok) {
    terminalMode = false;
    terminalFullscreen = false;
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
    updateGitChangesPolling();
    refreshTrayMenu();
    dialog.showErrorBox(
      'Gagal membuka Mini CMD',
      (res && res.error) || 'Tidak dapat menjalankan jendela CMD.'
    );
    return { ok: false, error: res && res.error };
  }

  const readyPayload = {
    ...headerPayload,
    loading: false,
    fullscreen: terminalFullscreen,
    autoYes: Boolean(config.miniCmdAutoYes),
    changesCount: (lastChangesSummary && lastChangesSummary.cwd === activeCwd && lastChangesSummary.isRepo)
      ? lastChangesSummary.totalCount
      : 0,
    tokenUsage: latestTokenUsage,
  };
  latestHeaderPayload = readyPayload;
  if (bubbleWin && !bubbleWin.isDestroyed()) {
    bubbleWin.webContents.send('bubble:update', readyPayload);
  }
  return { ok: true };
}

function hideMiniCmd() {
  if (terminalMode) {
    terminalMode = false;
    terminalFullscreen = false;
    if (miniCmd) miniCmd.hide();
    updateGitChangesPolling();
    refreshTrayMenu();
  }
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
}

function toggleMiniCmd() {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  if (terminalMode && bubbleWin.isVisible()) {
    hideMiniCmd();
  } else {
    openMiniCmdMode();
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
    width: BUBBLE_TERMINAL_WIDTH,
    height: BUBBLE_TERMINAL_HEADER_HEIGHT + MINI_CMD_HEIGHT + MINI_CMD_BORDER,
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
      hideMiniCmd();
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
    height: 550,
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

async function refreshGitChanges({ forceEmit = false } = {}) {
  if (changesPollBusy || gitActionBusy) return lastChangesSummary;
  changesPollBusy = true;
  try {
    const activeCwd = getMiniCmdCwd();
    const { theme, assistantName } = getActiveThemeInfo();
    const res = await getGitChanges(activeCwd);
    const payload = {
      ...res,
      cwd: activeCwd,
      cwdName: path.basename(activeCwd) || activeCwd,
      theme,
      assistantName,
    };

    const prevCount = lastChangesSummary && lastChangesSummary.isRepo ? lastChangesSummary.totalCount : 0;
    const nextCount = payload.isRepo ? payload.totalCount : 0;
    const key = JSON.stringify({
      cwd: activeCwd,
      isRepo: payload.isRepo,
      branch: payload.branch,
      upstream: payload.upstream || '',
      ahead: payload.ahead || 0,
      behind: payload.behind || 0,
      hasRemote: Boolean(payload.hasRemote),
      files: (payload.files || []).map((f) => [f.path, f.status, f.staged, f.additions, f.deletions, f.isBinary]),
    });

    lastChangesSummary = payload;
    const changed = key !== lastChangesKey;
    lastChangesKey = key;

    if ((changed || forceEmit) && bubbleWin && !bubbleWin.isDestroyed() && latestHeaderPayload) {
      latestHeaderPayload = {
        ...latestHeaderPayload,
        changesCount: nextCount,
      };
      bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
    }

    if ((changed || forceEmit) && changesWin && !changesWin.isDestroyed()) {
      changesWin.webContents.send('changes:update', payload);
    }

    if (prevCount !== nextCount) {
      refreshTrayMenu();
    }

    return payload;
  } catch (err) {
    return lastChangesSummary || { isRepo: false, error: err.message, files: [], totalCount: 0 };
  } finally {
    changesPollBusy = false;
  }
}

function updateGitChangesPolling() {
  const shouldPoll = Boolean(
    terminalMode || (changesWin && !changesWin.isDestroyed() && changesWin.isVisible())
  );
  if (shouldPoll && !changesPollTimer) {
    changesPollTimer = setInterval(() => {
      refreshGitChanges();
    }, 2000);
  } else if (!shouldPoll && changesPollTimer) {
    clearInterval(changesPollTimer);
    changesPollTimer = null;
  }
}

function openChangesWindow() {
  if (changesWin && !changesWin.isDestroyed()) {
    changesWin.show();
    changesWin.focus();
    updateGitChangesPolling();
    refreshGitChanges({ forceEmit: true });
    return;
  }

  changesWin = new BrowserWindow({
    width: 940,
    height: 620,
    minWidth: 660,
    minHeight: 420,
    resizable: true,
    frame: false,
    backgroundColor: '#0F1228',
    icon: trayIcon,
    alwaysOnTop: Boolean(config.alwaysOnTop),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  changesWin.loadFile(path.join(__dirname, 'changes.html'));
  changesWin.on('closed', () => {
    changesWin = null;
    updateGitChangesPolling();
  });

  updateGitChangesPolling();
  refreshGitChanges({ forceEmit: true });
}

function toggleChangesWindow() {
  if (changesWin && !changesWin.isDestroyed() && changesWin.isVisible()) {
    changesWin.close();
  } else {
    openChangesWindow();
  }
}

function startAgyWatcher() {
  const resolved = resolveBrainDirs(config);
  const trackWatcherConversation = (payload) => {
    const convId = payload && payload.conversationId;
    if (convId && miniCmd && miniCmd.hasSession) {
      rememberConversationId(convId, miniCmd.cwd || getMiniCmdCwd());
    }
  };
  watcher = new AgyTranscriptWatcher({
    dirs: resolved.dirs,
    onPromptSubmitted: (item) => {
      trackWatcherConversation(item);
      clearDemoTimers();
      if (speakReturnTimer) {
        clearTimeout(speakReturnTimer);
        speakReturnTimer = null;
      }
      setMascotState('thinking', 'Memproses...');
    },
    onToolActivity: (item) => {
      trackWatcherConversation(item);
      setMascotState('thinking', item.label);
      if (terminalMode || (changesWin && !changesWin.isDestroyed())) {
        refreshGitChanges();
      }
    },
    onQuestionAsked: (item) => {
      trackWatcherConversation(item);
      clearDemoTimers();
      if (speakReturnTimer) {
        clearTimeout(speakReturnTimer);
        speakReturnTimer = null;
      }
      setMascotState('asking', item.isPermission ? 'Butuh konfirmasi!' : 'Ada pertanyaan!');
    },
    onResponseReceived: (item) => {
      trackWatcherConversation(item);
      clearDemoTimers();
      setMascotState('speaking', 'Respon baru!');
      if (terminalMode || (changesWin && !changesWin.isDestroyed())) {
        refreshGitChanges();
      }
      if (speakReturnTimer) clearTimeout(speakReturnTimer);
      speakReturnTimer = setTimeout(() => {
        setMascotState('idle', '');
      }, 5500);
    },
    onUsageUpdate: (usage) => {
      if (!usage) return;
      if (miniCmd && miniCmd.hasSession) {
        trackWatcherConversation(usage);
        emitTokenUsageToBubble(usage);
      }
    },
  });
  watcher.start();
}

// Clean up any legacy miku-companion hook entries / bridge files from older versions
function cleanupLegacyHook() {
  const home = os.homedir();
  const hooksPaths = [
    path.join(home, '.gemini', 'antigravity-cli', 'hooks.json'),
    path.join(home, '.gemini', 'config', 'hooks.json'),
    path.join(__dirname, '..', '.agents', 'hooks.json'),
  ];
  for (const hPath of hooksPaths) {
    try {
      if (!fs.existsSync(hPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(hPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed['miku-companion']) {
        delete parsed['miku-companion'];
        if (Object.keys(parsed).length === 0) {
          fs.unlinkSync(hPath);
        } else {
          fs.writeFileSync(hPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
        }
      }
    } catch (_) {
      // ignore
    }
  }

  const bridgePaths = [
    path.join(home, '.gemini', 'antigravity-cli', 'miku-bridge.json'),
    path.join(home, '.gemini', 'config', 'miku-bridge.json'),
    path.join(__dirname, '.bridge.json'),
  ];
  for (const bPath of bridgePaths) {
    try {
      if (fs.existsSync(bPath)) fs.unlinkSync(bPath);
    } catch (_) {
      // ignore
    }
  }
}

function applyAlwaysOnTop(val) {
  config.alwaysOnTop = Boolean(val);
  saveConfig(app.getPath('userData'), config);
  if (mascotWin && !mascotWin.isDestroyed()) mascotWin.setAlwaysOnTop(config.alwaysOnTop, 'floating');
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.setAlwaysOnTop(config.alwaysOnTop, 'floating');
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setAlwaysOnTop(config.alwaysOnTop);
  if (changesWin && !changesWin.isDestroyed()) changesWin.setAlwaysOnTop(config.alwaysOnTop);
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
    if (terminalMode && !terminalFullscreen && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      terminalCustomPos = null;
      syncTerminalBounds();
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
    if (terminalMode && !terminalFullscreen && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      terminalCustomPos = null;
      syncTerminalBounds();
    }
  }
}

function restartApp() {
  isQuitting = true;
  const activeCwd = (miniCmd && miniCmd.cwd) || (pendingResumeAfterRestart && pendingResumeAfterRestart.cwd) || getMiniCmdCwd();
  const hadSession = Boolean((miniCmd && miniCmd.hasSession) || pendingResumeAfterRestart);
  if (config && config.miniCmdAutoResume !== false && (terminalMode || hadSession)) {
    const activeForCwd = (activeConversationId && normalizeCwdKey(activeConversationCwd) === normalizeCwdKey(activeCwd))
      ? activeConversationId
      : '';
    const deferredConvId = (pendingResumeAfterRestart && isValidConversationId(pendingResumeAfterRestart.conversationId))
      ? pendingResumeAfterRestart.conversationId.trim()
      : '';
    const convId = activeForCwd || deferredConvId;
    config.pendingRestartSession = {
      openMiniCmd: Boolean(terminalMode),
      wasFullscreen: Boolean(terminalFullscreen),
      cwd: activeCwd,
      conversationId: convId || '',
      continueLast: !convId && !awaitingNewConversation,
      savedAt: Date.now(),
    };
    saveConfig(app.getPath('userData'), config);
  } else if (config && config.pendingRestartSession) {
    config.pendingRestartSession = null;
    saveConfig(app.getPath('userData'), config);
  }
  if (watcher) watcher.stop();
  // Release lock before relaunch so the new instance doesn't collide with this exiting process.
  app.releaseSingleInstanceLock();
  app.relaunch();
  app.quit();
}

function buildMenuTemplate() {
  const mascotVisible = mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible();
  const pendingChanges = lastChangesSummary && lastChangesSummary.isRepo ? lastChangesSummary.totalCount : 0;

  return [
    {
      label: terminalMode
        ? 'Sembunyikan Mini Terminal AGY (Ctrl+Shift+M)'
        : 'Buka Mini Terminal AGY (Ctrl+Shift+M)',
      click: () => toggleMiniCmd(),
    },
    {
      label: pendingChanges > 0
        ? `Lihat Perubahan Git — ${pendingChanges} file (Ctrl+Shift+G)`
        : 'Lihat Perubahan Git (Ctrl+Shift+G)',
      click: () => toggleChangesWindow(),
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
          hideMiniCmd();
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
  tray.setToolTip('MIKU Anime Companion & Mini CMD untuk AGY CLI (Ctrl+Shift+M)');
  refreshTrayMenu();
  tray.on('click', () => toggleMiniCmd());
}

function setupIPC() {
  ipcMain.handle('miku:get-sprites', () => getSpriteUrls());
  ipcMain.handle('miku:get-avatar-config', () => getAvatarConfigPayload());

  ipcMain.on('minicmd:toggle', () => toggleMiniCmd());
  ipcMain.on('minicmd:hide', () => hideMiniCmd());
  ipcMain.handle('minicmd:open', (_, opts) => openMiniCmdMode(opts || {}));
  ipcMain.handle('minicmd:pick-cwd', async () => {
    const parent = (changesWin && !changesWin.isDestroyed() && changesWin.isFocused())
      ? changesWin
      : (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible() ? bubbleWin : mascotWin);
    const res = await dialog.showOpenDialog(parent, {
      title: 'Pilih Folder Kerja untuk Mini Terminal & Git Changes',
      defaultPath: getMiniCmdCwd(),
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    const picked = res.filePaths[0];
    if (terminalMode) {
      await openMiniCmdMode({ restart: true, cwd: picked });
    } else {
      config.miniCmdCwd = picked;
      saveConfig(app.getPath('userData'), config);
    }
    await refreshGitChanges({ forceEmit: true });
    return { canceled: false, path: picked };
  });

  ipcMain.on('changes:toggle', () => toggleChangesWindow());
  ipcMain.on('changes:close', () => {
    if (changesWin && !changesWin.isDestroyed()) changesWin.close();
  });
  ipcMain.handle('changes:get-status', () => refreshGitChanges({ forceEmit: true }));
  ipcMain.handle('changes:get-diff', (_, payload) => {
    const { filePath, status } = payload || {};
    return getFileDiff(getMiniCmdCwd(), filePath, { status });
  });
  ipcMain.handle('changes:commit', async (_, payload) => {
    if (gitActionBusy) {
      return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    }
    gitActionBusy = true;
    try {
      return await commitGitChanges(getMiniCmdCwd(), payload || {});
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:push', async () => {
    if (gitActionBusy) {
      return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    }
    gitActionBusy = true;
    try {
      return await pushGitChanges(getMiniCmdCwd());
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.on('changes:reveal-file', (_, absPath) => {
    if (!absPath || typeof absPath !== 'string') return;
    const baseDir = (lastChangesSummary && lastChangesSummary.repoRoot) || getMiniCmdCwd();
    const resolvedTarget = path.resolve(absPath);
    const rel = path.relative(path.resolve(baseDir), resolvedTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return;
    if (fs.existsSync(resolvedTarget)) {
      shell.showItemInFolder(resolvedTarget);
    } else {
      const parentDir = path.dirname(resolvedTarget);
      if (fs.existsSync(parentDir)) shell.openPath(parentDir);
    }
  });
  ipcMain.handle('minicmd:set-autoyes', async (_, enabled) => {
    const next = Boolean(enabled);
    config.miniCmdAutoYes = next;
    saveConfig(app.getPath('userData'), config);
    if (terminalMode) {
      return openMiniCmdMode({
        restart: true,
        autoYes: next,
        resume: config.miniCmdAutoResume !== false,
        continueLast: config.miniCmdAutoResume !== false,
      });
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
    if (terminalMode && !terminalFullscreen && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      terminalCustomPos = null;
      syncTerminalBounds();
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
    if (latestHeaderPayload) {
      return { ...latestHeaderPayload, theme, assistantName };
    }
    const activeCwd = getMiniCmdCwd();
    return {
      title: `${assistantName} // MINI CMD`,
      cwd: activeCwd,
      cwdName: path.basename(activeCwd) || activeCwd,
      loading: false,
      fullscreen: terminalFullscreen,
      autoYes: Boolean(config.miniCmdAutoYes),
      changesCount: (lastChangesSummary && lastChangesSummary.cwd === activeCwd && lastChangesSummary.isRepo)
        ? lastChangesSummary.totalCount
        : 0,
      tokenUsage: latestTokenUsage,
      theme,
      assistantName,
    };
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

  ipcMain.on('settings:demo-mascot', () => {
    clearDemoTimers();
    if (speakReturnTimer) {
      clearTimeout(speakReturnTimer);
      speakReturnTimer = null;
    }
    setMascotState('thinking', 'Tes mode berpikir...');
    demoTimers.push(setTimeout(() => setMascotState('asking', 'Ada pertanyaan!'), 1400));
    demoTimers.push(setTimeout(() => setMascotState('speaking', 'Respon baru!'), 2800));
    demoTimers.push(setTimeout(() => setMascotState('idle', ''), 4800));
  });

  ipcMain.on('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
  });
}

app.whenReady().then(() => {
  config = loadConfig(app.getPath('userData'));
  const pendingRestart = config.pendingRestartSession;
  if (pendingRestart) {
    config.pendingRestartSession = null;
    saveConfig(app.getPath('userData'), config);
  }
  trayIcon = createMikuTrayIcon();

  cleanupLegacyHook();
  registerAssetProtocol();
  setupIPC();
  createMascotWindow();
  createBubbleWindow();
  createTray(trayIcon);
  startAgyWatcher();
  startCursorTracking();

  if (
    pendingRestart &&
    config.miniCmdAutoResume !== false &&
    Date.now() - (pendingRestart.savedAt || 0) < 60000
  ) {
    if (pendingRestart.openMiniCmd && bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.webContents.once('did-finish-load', () => {
        terminalFullscreen = Boolean(pendingRestart.wasFullscreen);
        openMiniCmdMode({
          cwd: pendingRestart.cwd || null,
          resume: true,
          conversationId: pendingRestart.conversationId || '',
          continueLast: Boolean(pendingRestart.continueLast),
        });
      });
    } else {
      // Mini CMD was hidden with an active session before restart: resume once when opened next.
      pendingResumeAfterRestart = {
        cwd: pendingRestart.cwd || '',
        conversationId: pendingRestart.conversationId || '',
        continueLast: Boolean(pendingRestart.continueLast),
      };
    }
  }

  try {
    globalShortcut.register('CommandOrControl+Shift+M', () => {
      toggleMiniCmd();
    });
    globalShortcut.register('CommandOrControl+Shift+G', () => {
      toggleChangesWindow();
    });
  } catch (err) {
    console.error('[Shortcut] Failed to register global shortcuts:', err.message);
  }
});

app.on('will-quit', () => {
  clearDemoTimers();
  globalShortcut.unregisterAll();
  if (cursorTrackTimer) clearInterval(cursorTrackTimer);
  if (changesPollTimer) clearInterval(changesPollTimer);
  if (watcher) watcher.stop();
  if (miniCmd) miniCmd.dispose();
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
