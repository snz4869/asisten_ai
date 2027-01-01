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
  clipboard,
  powerMonitor,
  powerSaveBlocker,
  Notification,
  session,
  desktopCapturer,
  safeStorage,
} = require('electron');
const { spawn } = require('child_process');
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
const { OutputTracker } = require('./output-tracker');
const {
  readConversationPrompts,
  extractPromptsFromShellBuffer,
  locatePromptsInBuffer,
  findSinglePromptInBuffer,
  computeNextPromptStep,
} = require('./prompt-jump');
const { guardWebContents } = require('./window-guard');
const {
  MiniCmdController,
  formatDroppedPathsForTerminal,
  normalizeOcrTextForTerminal,
  buildTerminalTabsSnapshot,
  normalizeRestoredTabsSnapshot,
} = require('./mini-cmd');
const { VoiceInputManager } = require('./voice-input');
const { CompanionManager } = require('./companion-manager');
const { captureScreenRegion, cropAndOcr } = require('./snip-ocr');
const { captureDesktopWindows, applyWindowPreset } = require('./windows-workflow');
const { MeetingNotulenManager } = require('./meeting-notulen');
const {
  GoogleCalendarManager,
  parseOAuthClientJson,
  isValidHttpUrl,
} = require('./google-calendar');
const { MikuVoiceEngine, VOICE_PRESETS } = require('./miku-voice');
const {
  getGitChanges,
  getFileDiff,
  stageGitFile,
  unstageGitFile,
  stageAllGitFiles,
  unstageAllGitFiles,
  discardGitFile,
  generateCommitMessage,
  commitGitChanges,
  pushGitChanges,
  getRepoHeadInfo,
  getRollbackHistory,
  getRollbackPreview,
  createCheckpoint,
  restoreCheckpoint,
  deleteCheckpoint,
  rollbackToCommit,
} = require('./git-changes');

const APP_REPO_ROOT = path.resolve(__dirname, '..');
const DESKTOP_DIR = path.resolve(__dirname);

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
  {
    scheme: 'miku-output',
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

const MINI_CMD_SIZES = {
  compact: { width: 600, height: 360, label: 'Compact (600×360)' },
  normal: { width: 680, height: 430, label: 'Normal (680×430)' },
  wide: { width: 880, height: 540, label: 'Lebar (880×540)' },
};

const QUICK_PROMPTS = [
  { label: '/compact — Ringkas konteks chat', text: '/compact', submit: true },
  { label: '/plan — Buat rencana sebelum coding', text: '/plan ', submit: false },
  { label: '/grill-me — Wawancara klarifikasi desain', text: '/grill-me ', submit: false },
  { label: '/boost — Mode analisis & verifikasi mendalam', text: '/boost ', submit: false },
  { label: '/goal — Jalankan target tuntas otomatis', text: '/goal ', submit: false },
  { type: 'separator' },
  { label: 'Review perubahan Git saat ini', text: 'Review semua perubahan Git yang belum di-commit, cek potensi bug dan saran perbaikan.', submit: true },
  { label: 'Jelaskan struktur & alur project ini', text: 'Jelaskan secara ringkas struktur folder dan alur utama project ini.', submit: true },
];

const BUBBLE_TERMINAL_HEADER_HEIGHT = 48;
const BUBBLE_TERMINAL_TAB_HEIGHT = 30;
const BUBBLE_TERMINAL_SEARCH_HEIGHT = 38;
const BUBBLE_TERMINAL_VOICE_HEIGHT = 38;
const BUBBLE_TERMINAL_OUTPUTS_HEIGHT = 30;
const MAX_MINI_CMD_TABS = 8;
const MINI_CMD_BORDER = 2;

const outputTracker = new OutputTracker({ maxItems: 120 });

let config = null;
let mascotWin = null;
let bubbleWin = null;
let settingsWin = null;
let changesWin = null;
let outputsWin = null;
let outputsStripVisible = false;
let outputsInitialized = false;
let promptsFetchInFlight = null;
let cachedPromptsCount = 0;
let cachedPromptsNavLabel = '';
let cachedPromptsPayload = null;
let activePromptStepIndex = -1;
let promptStepInFlight = false;
let promptFeedbackTimer = null;
let promptsPrewarmTimer = null;
let hubWin = null;
let notulenWin = null;
let notulenManager = null;
let calendarManager = null;
const voiceEngine = new MikuVoiceEngine();
let activeVoiceStreamAbort = null;
let activeVoiceStreamId = null;
let chatPrewarmTimer = null;
let chatPrewarmAbort = null;
let chatPrewarmText = '';
let chatPrewarmPromise = null;

function scheduleChatPrewarm(delayMs = 1800) {
  if (chatPrewarmTimer) {
    clearTimeout(chatPrewarmTimer);
    chatPrewarmTimer = null;
  }
  if (!config || config.voiceEnabled === false || privacyMode || (!voiceEngine.isNeuralReady() && !voiceEngine.isPocketReady())) return;
  chatPrewarmTimer = setTimeout(() => {
    chatPrewarmTimer = null;
    if (!companion || privacyMode || activeVoiceStreamAbort || !config || config.voiceEnabled === false) return;
    const nextText = typeof companion.peekNextCompanionChat === 'function' ? companion.peekNextCompanionChat() : '';
    if (!nextText) return;
    if (chatPrewarmAbort) {
      try { chatPrewarmAbort.abort(); } catch (_) {}
    }
    chatPrewarmAbort = new AbortController();
    const ctrl = chatPrewarmAbort;
    chatPrewarmText = nextText;
    const preset = (config && config.voicePreset) || 'miku';
    chatPrewarmPromise = voiceEngine.prewarm({ text: nextText, preset }, ctrl.signal)
      .then(() => {
        if (ctrl.signal.aborted || !companion || privacyMode || activeVoiceStreamAbort) return;
        const nextPat = typeof companion.peekNextHeadpatLine === 'function' ? companion.peekNextHeadpatLine() : '';
        if (!nextPat) return;
        chatPrewarmText = nextPat;
        return voiceEngine.prewarm({ text: nextPat, preset }, ctrl.signal);
      })
      .catch(() => {})
      .finally(() => {
        if (chatPrewarmAbort === ctrl) {
          chatPrewarmAbort = null;
          chatPrewarmText = '';
          chatPrewarmPromise = null;
        }
      });
  }, delayMs);
}
let snipWin = null;
let tray = null;
let watcher = null;
let miniCmd = null;
let companion = null;
let idleCompanionTimer = null;
let startupGreetingTimer = null;
let privacyMode = false;
let privacySavedState = null;
let keepAwakeBlockerId = null;
let activeSnipSession = null;
let snipStarting = false;
let terminalMode = false;
let terminalFullscreen = false;
let terminalSearchOpen = false;
let terminalVoiceOpen = false;
let voiceInput = null;
let terminalTabs = [];
let activeTerminalTabId = '';
let nextTerminalTabSeq = 1;
const restoringTabIds = new Set();
let pendingRestoreSwitchTabId = '';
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
let trayIcons = {};
let activeConversationId = '';
let activeConversationCwd = '';
let awaitingNewConversation = false;
let pendingResumeAfterRestart = null;
let latestTokenUsage = null;
let lastNotifyDoneMs = 0;
let lastNotifyAskMs = 0;
const tokenWarnedLevel = new Map();

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

// Single instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Only bundled desktop pages may load in app windows; drop/navigation to other content is blocked.
app.on('web-contents-created', (_event, contents) => {
  guardWebContents(contents, { roots: [DESKTOP_DIR] });
});

app.on('second-instance', () => {
    if (mascotWin && !mascotWin.isDestroyed()) {
      mascotWin.show();
    }
    openMiniCmdMode();
  });
}

function createMikuTrayIcon(state = 'idle') {
  const palettes = {
    idle: { ring: [0, 240, 255], side: [255, 60, 175], core: [0, 235, 225] },
    thinking: { ring: [255, 200, 56], side: [244, 152, 66], core: [255, 215, 90] },
    asking: { ring: [255, 78, 138], side: [244, 188, 102], core: [255, 110, 165] },
    speaking: { ring: [74, 222, 128], side: [56, 189, 248], core: [110, 235, 160] },
  };
  const pal = palettes[state] || palettes.idle;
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
          [r, g, b] = pal.ring; a = 255;
        }
        if (dist >= 8.2 && dist <= 10.2 && Math.abs(dx) > 5.5) {
          [r, g, b] = pal.side; a = 255;
        }
        if (dist <= 5.2) {
          [r, g, b] = pal.core; a = 255;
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
    notifySound: config.notifySound !== false,
    notifyBubble: config.notifyBubble !== false,
    voiceEnabled: config.voiceEnabled !== false,
    voicePreset: VOICE_PRESETS[config.voicePreset] ? config.voicePreset : 'miku',
    voiceVolume: Number.isFinite(Number(config.voiceVolume)) ? Math.max(0, Math.min(1, Number(config.voiceVolume))) : 0.85,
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
  if (outputsWin && !outputsWin.isDestroyed()) {
    outputsWin.webContents.send('outputs:update', buildOutputsPayload());
  }
  if (notulenWin && !notulenWin.isDestroyed()) {
    notulenWin.webContents.send('miku:avatar-config', payload);
  }
  pushHubState();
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

function registerOutputProtocol() {
  protocol.handle('miku-output', async (request) => {
    try {
      const u = new URL(request.url);
      const rawPath = u.searchParams.get('path') || '';
      if (!rawPath) return new Response('Bad Request', { status: 400 });
      const resolved = path.resolve(rawPath);
      if (!outputTracker.isAllowedPath(resolved)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const res = await net.fetch(pathToFileURL(resolved).href);
      const headers = new Headers(res.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    } catch (_) {
      return new Response('Bad Request', { status: 400 });
    }
  });
}

function getOutputsContext() {
  const cwd = getMiniCmdCwd();
  const brainDirs = config ? resolveBrainDirs(config).dirs : [];
  const conversationId = (watcher && watcher.getLatestConversationId()) || activeConversationId || '';
  return { cwd, brainDirs, conversationId };
}

function buildOutputsPayload(snapshot) {
  const { theme, assistantName } = getActiveThemeInfo();
  const ctx = getOutputsContext();
  outputTracker.setContext(ctx);
  const snap = snapshot || outputTracker.getSnapshot(ctx.cwd);
  return {
    ...snap,
    theme,
    assistantName,
  };
}

function getBubbleOutputsFields() {
  const ctx = getOutputsContext();
  outputTracker.setContext(ctx);
  const snap = outputTracker.getSnapshot(ctx.cwd);
  const recentOutputs = snap.items.slice(0, 4).map((it) => ({
    path: it.path,
    name: it.name,
    category: it.category,
    ext: it.ext,
    mediaUrl: it.mediaUrl,
    unread: Boolean(it.unread),
  }));
  return {
    outputsCount: snap.totalCount,
    outputsUnreadCount: snap.unreadCount,
    recentOutputs,
    outputsStripVisible: Boolean(outputsStripVisible && recentOutputs.length > 0),
  };
}

function refreshOutputs({ scanWorkspace = false, scanArtifacts = true, autoShowStrip = false, forceEmit = false } = {}) {
  const ctx = getOutputsContext();
  outputTracker.setContext(ctx);
  let changed = false;
  if (scanArtifacts && ctx.conversationId) {
    if (outputTracker.scanArtifactDir(ctx.brainDirs, ctx.conversationId, { markUnread: false })) {
      changed = true;
    }
  }
  if (scanWorkspace && ctx.cwd) {
    if (outputTracker.scanWorkspaceRecent(ctx.cwd, { markUnread: false })) {
      changed = true;
    }
  }
  if (lastChangesSummary && Array.isArray(lastChangesSummary.files) && lastChangesSummary.files.length > 0) {
    if (outputTracker.ingestGitChanges(lastChangesSummary.repoRoot || ctx.cwd, lastChangesSummary.files)) {
      changed = true;
    }
  }
  const snap = outputTracker.getSnapshot(ctx.cwd);
  let stripChanged = false;
  if (autoShowStrip && snap.items.length > 0 && terminalMode && !outputsStripVisible) {
    outputsStripVisible = true;
    stripChanged = true;
  }
  if (outputsWin && !outputsWin.isDestroyed() && (changed || forceEmit)) {
    outputsWin.webContents.send('outputs:update', buildOutputsPayload(snap));
  }
  if ((changed || stripChanged || forceEmit) && bubbleWin && !bubbleWin.isDestroyed() && latestHeaderPayload) {
    const fields = {
      outputsCount: snap.totalCount,
      outputsUnreadCount: snap.unreadCount,
      recentOutputs: snap.items.slice(0, 4).map((it) => ({
        path: it.path,
        name: it.name,
        category: it.category,
        ext: it.ext,
        mediaUrl: it.mediaUrl,
        unread: Boolean(it.unread),
      })),
      outputsStripVisible: Boolean(outputsStripVisible && snap.items.length > 0),
    };
    latestHeaderPayload = { ...latestHeaderPayload, ...fields };
    bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
  }
  if (stripChanged && terminalMode) {
    syncTerminalBounds({ focus: false });
  }
  return snap;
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

function emitMascotEvent(payload) {
  if (privacyMode) return;
  if (!payload || !mascotWin || mascotWin.isDestroyed()) return;
  mascotWin.webContents.send('miku:event', {
    sound: config ? config.notifySound !== false : true,
    ...payload,
  });
}

function setMascotState(state, statusText = '') {
  currentState = state;
  if (mascotWin && !mascotWin.isDestroyed()) {
    mascotWin.webContents.send('miku:state', { state, statusText });
  }
  if (tray) {
    const icon = trayIcons[state] || trayIcons.idle || trayIcon;
    if (icon) tray.setImage(icon);
    if (privacyMode) {
      tray.setToolTip('MIKU Companion — Privacy Mode AKTIF (Ctrl+Shift+B untuk tampilkan)');
      return;
    }
    const stateLabel = state === 'thinking'
      ? (statusText || 'Sedang berpikir...')
      : state === 'asking'
        ? (statusText || 'Butuh konfirmasi!')
        : state === 'speaking'
          ? (statusText || 'Respon baru!')
          : 'Siap';
    const awakeSuffix = isKeepAwakeActive() ? ' • Keep Awake' : '';
    tray.setToolTip(`MIKU Companion — ${stateLabel}${awakeSuffix} (Ctrl+Shift+M)`);
  }
}

function applyLaunchAtLogin(enabled) {
  try {
    const appRoot = path.resolve(__dirname, '..');
    if (process.platform === 'win32') {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enabled),
        path: process.execPath,
        args: app.isPackaged ? [] : [appRoot],
      });
    } else {
      app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    }
  } catch (err) {
    console.error('[LoginItem] Failed to update auto-start:', err.message);
  }
}

function clearDemoTimers() {
  for (const t of demoTimers) clearTimeout(t);
  demoTimers = [];
}

function getMiniCmdDimensions() {
  const key = (config && config.miniCmdSize) || 'normal';
  return MINI_CMD_SIZES[key] || MINI_CMD_SIZES.normal;
}

function getActiveTerminalTab() {
  if (terminalTabs.length === 0) return null;
  return terminalTabs.find((t) => t.id === activeTerminalTabId) || terminalTabs[0];
}

function getMiniCmdCwd() {
  if (terminalMode) {
    const activeTab = getActiveTerminalTab();
    if (activeTab && activeTab.cwd && fs.existsSync(activeTab.cwd)) {
      return activeTab.cwd;
    }
  }
  const saved = (config && config.miniCmdCwd || '').trim();
  if (saved && fs.existsSync(saved)) return saved;
  return path.resolve(__dirname, '..');
}

function serializeTabsForBubble() {
  const nameCounts = new Map();
  for (const tab of terminalTabs) {
    const base = path.basename(tab.cwd || '') || tab.cwd || 'Terminal';
    nameCounts.set(base, (nameCounts.get(base) || 0) + 1);
  }
  return terminalTabs.map((tab) => {
    const cwdName = path.basename(tab.cwd || '') || tab.cwd || 'Terminal';
    const label = tab.title
      ? tab.title
      : ((nameCounts.get(cwdName) || 0) > 1 ? `${cwdName} · ${tab.seq}` : cwdName);
    return {
      id: tab.id,
      label,
      cwd: tab.cwd,
      cwdName,
      shellType: tab.shellType || 'agy',
      hasCustomTitle: Boolean(tab.title),
      active: tab.id === activeTerminalTabId,
      loading: Boolean(tab.loading),
      autoYes: Boolean(tab.autoYes),
      remoteControl: Boolean(tab.remoteControl),
    };
  });
}

function buildBubblePayload(overrides = {}) {
  const { theme, assistantName } = getActiveThemeInfo();
  const activeTab = getActiveTerminalTab();
  const activeCwd = (activeTab && activeTab.cwd) || getMiniCmdCwd();
  return {
    title: `${assistantName} // MINI CMD`,
    cwd: activeCwd,
    cwdName: path.basename(activeCwd) || activeCwd,
    shellType: activeTab ? (activeTab.shellType || 'agy') : 'agy',
    loading: activeTab ? Boolean(activeTab.loading) : false,
    fullscreen: terminalFullscreen,
    searchOpen: terminalSearchOpen,
    voiceOpen: terminalVoiceOpen,
    voiceLang: (config && config.miniCmdVoiceLang) || 'id',
    voiceAutoSubmit: Boolean(config && config.miniCmdVoiceAutoSubmit),
    autoYes: activeTab ? Boolean(activeTab.autoYes) : Boolean(config.miniCmdAutoYes),
    remoteControl: activeTab ? Boolean(activeTab.remoteControl) : Boolean(config.miniCmdRemoteControl),
    agyMode: activeTab ? (activeTab.agyMode || '') : ((config && config.miniCmdAgyMode) || ''),
    agyEffort: activeTab ? (activeTab.agyEffort || '') : ((config && config.miniCmdAgyEffort) || ''),
    miniCmdSize: (config && config.miniCmdSize) || 'normal',
    fontSize: (config && Number(config.miniCmdFontSize)) || 16,
    clickToMoveCursor: config ? config.miniCmdClickCursor !== false : true,
    tabs: serializeTabsForBubble(),
    activeTabId: activeTab ? activeTab.id : '',
    canAddTab: terminalTabs.length < MAX_MINI_CMD_TABS,
    changesCount: (lastChangesSummary && lastChangesSummary.cwd === activeCwd && lastChangesSummary.isRepo)
      ? lastChangesSummary.totalCount
      : 0,
    ...getBubbleOutputsFields(),
    promptsCount: cachedPromptsCount,
    promptsNavLabel: cachedPromptsNavLabel,
    tokenUsage: latestTokenUsage,
    theme,
    assistantName,
    ...overrides,
  };
}

function emitBubbleState(overrides = {}) {
  const payload = buildBubblePayload(overrides);
  latestHeaderPayload = payload;
  if (bubbleWin && !bubbleWin.isDestroyed()) {
    bubbleWin.webContents.send('bubble:update', payload);
  }
  return payload;
}

function recordRecentCwd(dirPath) {
  if (!config || !dirPath || !fs.existsSync(dirPath)) return;
  const resolved = path.resolve(dirPath);
  const key = normalizeCwdKey(resolved);
  const existing = Array.isArray(config.miniCmdRecentCwds) ? config.miniCmdRecentCwds : [];
  const next = [resolved, ...existing.filter((p) => p && normalizeCwdKey(p) !== key && fs.existsSync(p))].slice(0, 8);
  config.miniCmdRecentCwds = next;
  saveConfig(app.getPath('userData'), config);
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

function getSavedConversationId(cwd) {
  const sessions = (config && config.miniCmdLastSessions && typeof config.miniCmdLastSessions === 'object')
    ? config.miniCmdLastSessions
    : {};
  const id = sessions[normalizeCwdKey(cwd)];
  return isValidConversationId(id) ? id.trim() : '';
}

function rememberConversationId(convId, cwd = null) {
  if (!isValidConversationId(convId)) return;
  const cleanId = convId.trim();
  const activeTab = getActiveTerminalTab();
  const targetCwd = cwd || (activeTab && activeTab.cwd) || (miniCmd && miniCmd.cwd) || getMiniCmdCwd();
  activeConversationId = cleanId;
  activeConversationCwd = targetCwd;
  awaitingNewConversation = false;
  if (activeTab && normalizeCwdKey(activeTab.cwd) === normalizeCwdKey(targetCwd)) {
    activeTab.conversationId = cleanId;
    activeTab.awaitingNewConversation = false;
  }

  if (config && config.miniCmdSessionPersist === 'always') {
    const key = normalizeCwdKey(targetCwd);
    const sessions = (config.miniCmdLastSessions && typeof config.miniCmdLastSessions === 'object')
      ? { ...config.miniCmdLastSessions }
      : {};
    if (sessions[key] !== cleanId) {
      delete sessions[key];
      sessions[key] = cleanId;
      const keys = Object.keys(sessions);
      if (keys.length > 20) {
        for (const oldKey of keys.slice(0, keys.length - 20)) {
          delete sessions[oldKey];
        }
      }
      config.miniCmdLastSessions = sessions;
      saveConfig(app.getPath('userData'), config);
    }
  }
}

function clearActiveConversation(cwd = null) {
  activeConversationId = '';
  activeConversationCwd = '';
  pendingResumeAfterRestart = null;
  latestTokenUsage = null;
  if (config && config.miniCmdLastSessions && typeof config.miniCmdLastSessions === 'object') {
    const key = normalizeCwdKey(cwd || getMiniCmdCwd());
    if (config.miniCmdLastSessions[key]) {
      const sessions = { ...config.miniCmdLastSessions };
      delete sessions[key];
      config.miniCmdLastSessions = sessions;
      saveConfig(app.getPath('userData'), config);
    }
  }
}

function formatRelativeTime(ms) {
  const diffSec = Math.max(0, Math.floor((Date.now() - (Number(ms) || 0)) / 1000));
  if (diffSec < 60) return 'baru saja';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m lalu`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}j lalu`;
  const days = Math.floor(hrs / 24);
  return `${days}h lalu`;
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
  const tabH = BUBBLE_TERMINAL_TAB_HEIGHT;
  const searchH = terminalSearchOpen ? BUBBLE_TERMINAL_SEARCH_HEIGHT : 0;
  const voiceH = terminalVoiceOpen ? BUBBLE_TERMINAL_VOICE_HEIGHT : 0;
  const outputsH = outputsStripVisible ? BUBBLE_TERMINAL_OUTPUTS_HEIGHT : 0;
  const extraBarH = searchH + voiceH + outputsH;
  const headerH = BUBBLE_TERMINAL_HEADER_HEIGHT + tabH + extraBarH;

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

  const { width, height: cmdHeight } = getMiniCmdDimensions();
  const b = MINI_CMD_BORDER;
  const totalH = BUBBLE_TERMINAL_HEADER_HEIGHT + tabH + cmdHeight + b;

  const makeDockedRects = (x, y) => ({
    headerRect: { x, y, width, height: totalH },
    cmdDipRect: { x: x + b, y: y + headerH, width: width - b * 2, height: Math.max(120, cmdHeight - extraBarH) },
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

function ensureVoiceInputManager() {
  if (!voiceInput) {
    voiceInput = new VoiceInputManager({
      onStatus: (st) => {
        if (bubbleWin && !bubbleWin.isDestroyed()) {
          bubbleWin.webContents.send('bubble:voice-status', st);
        }
      },
    });
  }
  return voiceInput;
}

function ensureMiniCmdController() {
  if (miniCmd) return miniCmd;
  miniCmd = new MiniCmdController({
    onTabExited: (tabId) => handleMiniCmdTabExited(tabId),
    onExited: () => {
      terminalTabs = [];
      activeTerminalTabId = '';
      if (!terminalMode) return;
      terminalMode = false;
      terminalFullscreen = false;
      terminalSearchOpen = false;
      terminalVoiceOpen = false;
      if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
      updateGitChangesPolling();
      refreshTrayMenu();
    },
    onSearchShortcut: () => openMiniCmdSearch(),
    onTabShortcut: (action, index) => handleMiniCmdTabShortcut(action, index),
    onVoiceShortcut: () => toggleMiniCmdVoice(),
    onZoomShortcut: (action) => zoomMiniCmdFont(action),
  });
  return miniCmd;
}

function handleMiniCmdTabShortcut(action, index = -1) {
  if (!terminalMode) return;
  if (action === 'new') createMiniCmdTab({ shellType: 'agy', newSession: true });
  else if (action === 'close') closeMiniCmdTab();
  else if (action === 'next') cycleMiniCmdTab(1);
  else if (action === 'prev') cycleMiniCmdTab(-1);
  else if (action === 'index') switchMiniCmdTabByIndex(index);
}

function switchMiniCmdTabByIndex(index) {
  if (!Number.isInteger(index) || index < 0 || index >= terminalTabs.length) return { ok: false };
  return switchMiniCmdTab(terminalTabs[index].id);
}

function renameMiniCmdTab(tabId, title) {
  const target = terminalTabs.find((t) => t.id === tabId);
  if (!target) return { ok: false };
  const cleaned = typeof title === 'string'
    ? title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40)
    : '';
  target.title = cleaned;
  emitBubbleState();
  return { ok: true, title: cleaned };
}

function duplicateMiniCmdTab(tabId = '') {
  const src = (tabId && terminalTabs.find((t) => t.id === tabId)) || getActiveTerminalTab();
  if (!src) return createMiniCmdTab({ shellType: 'agy', newSession: true });
  return createMiniCmdTab({
    cwd: src.cwd,
    shellType: src.shellType || 'agy',
    newSession: true,
  });
}

async function closeOtherMiniCmdTabs(keepTabId) {
  if (!terminalTabs.some((t) => t.id === keepTabId)) return { ok: false };
  const toClose = terminalTabs.filter((t) => t.id !== keepTabId).map((t) => t.id);
  for (const tid of toClose) {
    if (miniCmd) await miniCmd.closeTab(tid).catch(() => {});
  }
  terminalTabs = terminalTabs.filter((t) => t.id === keepTabId);
  if (activeTerminalTabId !== keepTabId) {
    await switchMiniCmdTab(keepTabId);
  } else {
    emitBubbleState();
  }
  return { ok: true, remaining: terminalTabs.length };
}

function makeTerminalTabEntry({ cwd, title = '', id = '', shellType = 'agy' } = {}) {
  const seq = nextTerminalTabSeq++;
  const safeShell = ['agy', 'powershell', 'cmd'].includes(shellType) ? shellType : 'agy';
  return {
    id: id || `tab-${seq}`,
    seq,
    shellType: safeShell,
    title: typeof title === 'string' ? title : '',
    cwd: cwd && fs.existsSync(cwd) ? cwd : getMiniCmdCwd(),
    autoYes: safeShell === 'agy' ? Boolean(config.miniCmdAutoYes) : false,
    remoteControl: safeShell === 'agy' ? Boolean(config.miniCmdRemoteControl) : false,
    agyMode: safeShell === 'agy' ? ((config && config.miniCmdAgyMode) || '') : '',
    agyEffort: safeShell === 'agy' ? ((config && config.miniCmdAgyEffort) || '') : '',
    conversationId: '',
    awaitingNewConversation: false,
    loading: false,
    hasSession: false,
  };
}

async function createMiniCmdTab({ cwd = null, shellType = 'agy', newSession = true, resume = false, conversationId = '', title = '' } = {}) {
  if (terminalTabs.length >= MAX_MINI_CMD_TABS) {
    emitMascotEvent({ type: 'info', text: `Maksimal ${MAX_MINI_CMD_TABS} tab Mini CMD.` });
    return { ok: false, error: `Maksimal ${MAX_MINI_CMD_TABS} tab.` };
  }
  if (terminalSearchOpen) {
    terminalSearchOpen = false;
  }
  if (terminalVoiceOpen) {
    terminalVoiceOpen = false;
  }
  const safeShell = ['agy', 'powershell', 'cmd'].includes(shellType) ? shellType : 'agy';
  const activeTab = getActiveTerminalTab();
  const targetCwd = (cwd && fs.existsSync(cwd))
    ? cwd
    : ((activeTab && activeTab.cwd && fs.existsSync(activeTab.cwd)) ? activeTab.cwd : getMiniCmdCwd());
  const tab = makeTerminalTabEntry({ cwd: targetCwd, title, shellType: safeShell });
  terminalTabs.push(tab);
  activeTerminalTabId = tab.id;
  return openMiniCmdMode({
    tabId: tab.id,
    shellType: safeShell,
    restart: true,
    cwd: targetCwd,
    newSession: safeShell === 'agy' ? newSession : false,
    resume: safeShell === 'agy' ? resume : false,
    conversationId: safeShell === 'agy' ? conversationId : '',
  });
}

async function switchMiniCmdTab(tabId) {
  const target = terminalTabs.find((t) => t.id === tabId);
  if (!target) return { ok: false };
  if (!terminalMode || !bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  if (miniCmd && !miniCmd.tabs.has(target.id)) {
    if (restoringTabIds.has(target.id)) {
      pendingRestoreSwitchTabId = target.id;
      activeTerminalTabId = target.id;
      emitBubbleState();
      return { ok: true, pending: true };
    }
    if (terminalSearchOpen) terminalSearchOpen = false;
    if (terminalVoiceOpen) terminalVoiceOpen = false;
    return openMiniCmdMode({
      tabId: target.id,
      shellType: target.shellType || 'agy',
      cwd: target.cwd,
      autoYes: Boolean(target.autoYes),
      remoteControl: Boolean(target.remoteControl),
      agyMode: target.agyMode || '',
      agyEffort: target.agyEffort || '',
      resume: Boolean(target.conversationId || target._restoreContinueLast),
      conversationId: target.conversationId || '',
      continueLast: Boolean(target._restoreContinueLast),
    });
  }
  if (target.id === activeTerminalTabId && miniCmd && miniCmd.activeTabId === target.id) {
    const { headerRect, cmdDipRect } = computeTerminalLayout();
    bubbleWin.setBounds(headerRect);
    if (miniCmd) await miniCmd.show({ tabId: target.id, rect: dipToPhysicalRect(cmdDipRect), topmost: Boolean(config.alwaysOnTop), focus: true });
    return { ok: true };
  }
  if (terminalSearchOpen) {
    terminalSearchOpen = false;
  }
  if (terminalVoiceOpen) {
    terminalVoiceOpen = false;
  }
  clearPromptFeedbackTimer();
  activePromptStepIndex = -1;
  cachedPromptsNavLabel = '';
  cachedPromptsPayload = null;
  activeTerminalTabId = target.id;
  activeConversationId = target.conversationId || '';
  activeConversationCwd = target.cwd || '';
  awaitingNewConversation = Boolean(target.awaitingNewConversation);

  const { headerRect, cmdDipRect } = computeTerminalLayout();
  bubbleWin.setBounds(headerRect);
  if (miniCmd) {
    const res = await miniCmd.switchTab(target.id, {
      rect: dipToPhysicalRect(cmdDipRect),
      topmost: Boolean(config.alwaysOnTop),
      focus: true,
    });
    if (!res || !res.alive) {
      await handleMiniCmdTabExited(target.id);
      return { ok: false, alive: false };
    }
  }
  refreshPromptsCount({ emit: false });
  emitBubbleState();
  refreshGitChanges({ forceEmit: true });
  refreshOutputs({ scanWorkspace: true, scanArtifacts: true, forceEmit: true });
  return { ok: true };
}

function cycleMiniCmdTab(delta = 1) {
  if (terminalTabs.length <= 1) return { ok: true };
  const idx = terminalTabs.findIndex((t) => t.id === activeTerminalTabId);
  const baseIdx = idx >= 0 ? idx : 0;
  const len = terminalTabs.length;
  const nextIdx = ((baseIdx + (Number(delta) || 1)) % len + len) % len;
  return switchMiniCmdTab(terminalTabs[nextIdx].id);
}

async function handleMiniCmdTabExited(tabId) {
  const idx = terminalTabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return { ok: true, remaining: terminalTabs.length };
  const wasActive = terminalTabs[idx].id === activeTerminalTabId;
  terminalTabs.splice(idx, 1);
  if (terminalTabs.length === 0) {
    activeTerminalTabId = '';
    terminalMode = false;
    terminalFullscreen = false;
    terminalSearchOpen = false;
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
    updateGitChangesPolling();
    refreshTrayMenu();
    return { ok: true, remaining: 0 };
  }
  if (wasActive) {
    const nextTab = terminalTabs[Math.min(idx, terminalTabs.length - 1)];
    await switchMiniCmdTab(nextTab.id);
  } else {
    emitBubbleState();
  }
  return { ok: true, remaining: terminalTabs.length };
}

async function closeMiniCmdTab(tabId = '') {
  const targetId = tabId || activeTerminalTabId;
  const idx = terminalTabs.findIndex((t) => t.id === targetId);
  if (idx === -1) return { ok: false, remaining: terminalTabs.length };
  const wasActive = terminalTabs[idx].id === activeTerminalTabId;
  terminalTabs.splice(idx, 1);
  if (miniCmd) {
    await miniCmd.closeTab(targetId).catch(() => {});
  }
  if (terminalTabs.length === 0) {
    activeTerminalTabId = '';
    terminalMode = false;
    terminalFullscreen = false;
    terminalSearchOpen = false;
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
    updateGitChangesPolling();
    refreshTrayMenu();
    return { ok: true, remaining: 0 };
  }
  if (wasActive) {
    const nextTab = terminalTabs[Math.min(idx, terminalTabs.length - 1)];
    await switchMiniCmdTab(nextTab.id);
  } else {
    emitBubbleState();
  }
  return { ok: true, remaining: terminalTabs.length };
}

function openMiniCmdSearch() {
  if (!terminalMode || !bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  if (terminalVoiceOpen) {
    terminalVoiceOpen = false;
  }
  if (!terminalSearchOpen) {
    terminalSearchOpen = true;
    syncTerminalBounds({ focus: false });
    emitBubbleState();
  } else {
    emitBubbleState();
  }
  if (!bubbleWin.isVisible()) bubbleWin.show();
  bubbleWin.focus();
  bubbleWin.webContents.send('bubble:search-focus');
  return { ok: true, searchOpen: true };
}

function openMiniCmdVoice({ autoStart = true } = {}) {
  if (!terminalMode || !bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  if (terminalSearchOpen) {
    terminalSearchOpen = false;
    if (miniCmd && miniCmd.hasSession) {
      miniCmd.clearSearch().catch(() => {});
    }
  }
  if (!terminalVoiceOpen) {
    terminalVoiceOpen = true;
    syncTerminalBounds({ focus: false });
  }
  emitBubbleState();
  if (!bubbleWin.isVisible()) bubbleWin.show();
  bubbleWin.focus();
  if (autoStart) {
    bubbleWin.webContents.send('bubble:voice-toggle', { action: 'start' });
  }
  return { ok: true, voiceOpen: true };
}

async function closeMiniCmdVoice({ focusCmd = true } = {}) {
  if (terminalVoiceOpen) {
    terminalVoiceOpen = false;
    emitBubbleState();
    if (terminalMode && bubbleWin && !bubbleWin.isDestroyed()) {
      syncTerminalBounds({ focus: Boolean(focusCmd) });
    }
  }
  return { ok: true, voiceOpen: false };
}

function toggleMiniCmdVoice() {
  if (!terminalMode || !bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  if (!terminalVoiceOpen) {
    return openMiniCmdVoice({ autoStart: true });
  }
  bubbleWin.focus();
  bubbleWin.webContents.send('bubble:voice-toggle', { action: 'toggle' });
  return { ok: true, voiceOpen: true };
}

async function closeMiniCmdSearch({ focusCmd = true } = {}) {
  if (miniCmd && miniCmd.hasSession) {
    await miniCmd.clearSearch().catch(() => {});
  }
  if (terminalSearchOpen) {
    terminalSearchOpen = false;
    if (latestHeaderPayload && bubbleWin && !bubbleWin.isDestroyed()) {
      latestHeaderPayload = { ...latestHeaderPayload, searchOpen: false };
      bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
    }
    if (terminalMode && bubbleWin && !bubbleWin.isDestroyed()) {
      syncTerminalBounds({ focus: Boolean(focusCmd) });
    }
  }
  return { ok: true, searchOpen: false };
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

async function openBackgroundRestoredTab(tab, usedConvIds) {
  if (!tab || !terminalMode || !miniCmd || !bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  if (miniCmd.tabs.has(tab.id) || restoringTabIds.has(tab.id)) return { ok: true };
  if (!terminalTabs.some((t) => t.id === tab.id)) return { ok: false };

  restoringTabIds.add(tab.id);
  try {
    const isAgy = (tab.shellType || 'agy') === 'agy';
    const activeCwd = (tab.cwd && fs.existsSync(tab.cwd)) ? tab.cwd : getMiniCmdCwd();
    let resumeConversationId = '';
    let continueLast = false;
    if (isAgy) {
      if (tab.conversationId && conversationExistsInBrain(tab.conversationId)) {
        resumeConversationId = tab.conversationId;
        usedConvIds.add(resumeConversationId);
      } else if (tab._restoreContinueLast) {
        const latestId = watcher ? watcher.getLatestConversationId() : '';
        if (!latestId || !usedConvIds.has(latestId)) {
          continueLast = true;
          if (latestId) usedConvIds.add(latestId);
        }
      }
    }

    const { cmdDipRect } = computeTerminalLayout();
    const { theme } = getActiveThemeInfo();
    const resolvedAgy = isAgy ? resolveAgyBinary(config) : { path: '' };
    const res = await miniCmd.open({
      tabId: tab.id,
      activate: false,
      shellType: tab.shellType || 'agy',
      cwd: activeCwd,
      agyPath: resolvedAgy.path,
      rect: dipToPhysicalRect(cmdDipRect),
      topmost: Boolean(config.alwaysOnTop),
      restart: true,
      autoYes: isAgy ? Boolean(tab.autoYes) : false,
      remoteControl: isAgy ? Boolean(tab.remoteControl) : false,
      agyMode: isAgy ? (tab.agyMode || '') : '',
      agyEffort: isAgy ? (tab.agyEffort || '') : '',
      resumeConversationId,
      continueLast,
      theme,
      fontSize: (config && Number(config.miniCmdFontSize)) || 16,
      clickToMoveCursor: config ? config.miniCmdClickCursor !== false : true,
      ownerHwnd: getNativeHwndString(bubbleWin),
    });

    if (!terminalTabs.some((t) => t.id === tab.id)) {
      if (res && res.ok) await miniCmd.closeTab(tab.id).catch(() => {});
      return { ok: false };
    }
    if (res && res.ok) {
      tab.cwd = activeCwd;
      tab.loading = false;
      tab.hasSession = true;
      tab._restoreContinueLast = false;
      emitBubbleState();
      return { ok: true };
    }
    const idx = terminalTabs.findIndex((t) => t.id === tab.id);
    if (idx !== -1) terminalTabs.splice(idx, 1);
    emitBubbleState();
    return { ok: false, error: res && res.error };
  } catch (err) {
    const idx = terminalTabs.findIndex((t) => t.id === tab.id);
    if (idx !== -1) terminalTabs.splice(idx, 1);
    emitBubbleState();
    return { ok: false, error: err && err.message };
  } finally {
    restoringTabIds.delete(tab.id);
    if (pendingRestoreSwitchTabId === tab.id) {
      pendingRestoreSwitchTabId = '';
      if (terminalTabs.some((t) => t.id === tab.id)) {
        switchMiniCmdTab(tab.id).catch(() => {});
      }
    }
  }
}

async function restoreMiniCmdTabs(rawSnapshot) {
  if (!bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  const restored = normalizeRestoredTabsSnapshot(rawSnapshot, {
    defaultCwd: getMiniCmdCwd(),
    maxTabs: MAX_MINI_CMD_TABS,
  });
  if (!restored || restored.tabs.length === 0) {
    return openMiniCmdMode();
  }

  ensureMiniCmdController();
  terminalTabs = restored.tabs.map((saved) => {
    const safeCwd = (saved.cwd && fs.existsSync(saved.cwd)) ? saved.cwd : getMiniCmdCwd();
    const entry = makeTerminalTabEntry({
      cwd: safeCwd,
      title: saved.title || '',
      shellType: saved.shellType || 'agy',
    });
    entry.autoYes = entry.shellType === 'agy' ? Boolean(saved.autoYes) : false;
    entry.remoteControl = entry.shellType === 'agy' ? Boolean(saved.remoteControl) : false;
    entry.agyMode = entry.shellType === 'agy' ? (saved.agyMode || '') : '';
    entry.agyEffort = entry.shellType === 'agy' ? (saved.agyEffort || '') : '';
    entry.conversationId = entry.shellType === 'agy' ? (saved.conversationId || '') : '';
    entry._restoreContinueLast = entry.shellType === 'agy' && !entry.conversationId && Boolean(saved.continueLast);
    entry.loading = true;
    entry.hasSession = false;
    return entry;
  });

  const activeTab = terminalTabs[restored.activeIndex] || terminalTabs[0];
  activeTerminalTabId = activeTab.id;

  const usedConvIds = new Set();
  for (const t of terminalTabs) {
    if (t.shellType === 'agy' && t.conversationId && conversationExistsInBrain(t.conversationId)) {
      usedConvIds.add(t.conversationId);
    }
  }

  const activeRes = await openMiniCmdMode({
    tabId: activeTab.id,
    shellType: activeTab.shellType,
    cwd: activeTab.cwd,
    autoYes: activeTab.autoYes,
    remoteControl: activeTab.remoteControl,
    agyMode: activeTab.agyMode,
    agyEffort: activeTab.agyEffort,
    resume: Boolean(activeTab.conversationId || activeTab._restoreContinueLast),
    conversationId: activeTab.conversationId,
    continueLast: Boolean(activeTab._restoreContinueLast),
  });
  activeTab._restoreContinueLast = false;

  if (!terminalMode || !activeRes || !activeRes.ok) {
    return activeRes;
  }

  const bgTabs = terminalTabs.filter((t) => t.id !== activeTab.id);
  for (const tab of bgTabs) {
    if (!terminalMode) break;
    if (!terminalTabs.some((t) => t.id === tab.id)) continue;
    await openBackgroundRestoredTab(tab, usedConvIds);
  }
  return activeRes;
}

async function openMiniCmdMode({
  tabId = '',
  shellType = '',
  restart = false,
  cwd = null,
  autoYes = null,
  remoteControl = null,
  agyMode = null,
  agyEffort = null,
  resume = false,
  newSession = false,
  conversationId = '',
  continueLast = false,
} = {}) {
  if (!bubbleWin || bubbleWin.isDestroyed()) return { ok: false };
  if (
    terminalTabs.length === 0 &&
    !tabId &&
    !newSession &&
    !restart &&
    pendingResumeAfterRestart &&
    Array.isArray(pendingResumeAfterRestart.tabs) &&
    pendingResumeAfterRestart.tabs.length > 0
  ) {
    const deferredSnap = pendingResumeAfterRestart;
    pendingResumeAfterRestart = null;
    return restoreMiniCmdTabs(deferredSnap);
  }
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
  if (typeof remoteControl === 'boolean') {
    config.miniCmdRemoteControl = remoteControl;
    configChanged = true;
  }
  if (configChanged) {
    saveConfig(app.getPath('userData'), config);
  }

  const ctrl = ensureMiniCmdController();

  // Resolve or create the target tab entry so other open tabs are never disturbed.
  let targetTab = tabId
    ? terminalTabs.find((t) => t.id === tabId)
    : getActiveTerminalTab();
  if (!targetTab) {
    targetTab = makeTerminalTabEntry({
      cwd: (cwd && fs.existsSync(cwd)) ? cwd : getMiniCmdCwd(),
      id: tabId || '',
      shellType: ['agy', 'powershell', 'cmd'].includes(shellType) ? shellType : 'agy',
    });
    terminalTabs.push(targetTab);
  }
  activeTerminalTabId = targetTab.id;

  const resolvedShellType = ['agy', 'powershell', 'cmd'].includes(shellType)
    ? shellType
    : (targetTab.shellType || 'agy');
  const isAgyTab = resolvedShellType === 'agy';

  const activeCwd = (cwd && fs.existsSync(cwd))
    ? cwd
    : ((targetTab.cwd && fs.existsSync(targetTab.cwd)) ? targetTab.cwd : getMiniCmdCwd());
  recordRecentCwd(activeCwd);
  const activeAutoYes = isAgyTab ? (typeof autoYes === 'boolean' ? autoYes : Boolean(config.miniCmdAutoYes)) : false;
  const activeRemoteControl = isAgyTab ? (typeof remoteControl === 'boolean' ? remoteControl : Boolean(config.miniCmdRemoteControl)) : false;
  const activeAgyMode = isAgyTab
    ? (typeof agyMode === 'string' ? agyMode : ((config && config.miniCmdAgyMode) || ''))
    : '';
  const activeAgyEffort = isAgyTab
    ? (typeof agyEffort === 'string' ? agyEffort : ((config && config.miniCmdAgyEffort) || ''))
    : '';
  const { theme } = getActiveThemeInfo();
  const existingCtrlTab = ctrl.tabs.get(targetTab.id);

  let resumeConversationId = '';
  let shouldContinueLast = false;
  if (!isAgyTab) {
    targetTab.awaitingNewConversation = false;
    awaitingNewConversation = false;
  } else if (newSession) {
    // Only clear persisted last session when resetting the sole existing tab; parallel new tabs must preserve it.
    if (existingCtrlTab || terminalTabs.length <= 1) {
      clearActiveConversation(activeCwd);
    } else {
      activeConversationId = '';
      activeConversationCwd = '';
      latestTokenUsage = null;
    }
    targetTab.conversationId = '';
    targetTab.awaitingNewConversation = true;
    awaitingNewConversation = true;
  } else {
    targetTab.awaitingNewConversation = false;
    awaitingNewConversation = false;
    // Consume one-shot deferred resume if user restarted while Mini CMD was hidden
    let deferred = null;
    if (!existingCtrlTab && pendingResumeAfterRestart) {
      if (!pendingResumeAfterRestart.cwd || normalizeCwdKey(pendingResumeAfterRestart.cwd) === normalizeCwdKey(activeCwd)) {
        deferred = pendingResumeAfterRestart;
      }
      pendingResumeAfterRestart = null;
    }

    const persistAlways = config.miniCmdAutoResume !== false && config.miniCmdSessionPersist === 'always';
    const wantsResume = Boolean(resume || deferred || (!existingCtrlTab && terminalTabs.length === 1 && persistAlways));
    if (wantsResume) {
      const activeForCwd = (targetTab.conversationId && normalizeCwdKey(targetTab.cwd) === normalizeCwdKey(activeCwd))
        ? targetTab.conversationId
        : ((activeConversationId && normalizeCwdKey(activeConversationCwd) === normalizeCwdKey(activeCwd)) ? activeConversationId : '');
      const savedForCwd = persistAlways ? getSavedConversationId(activeCwd) : '';
      const candidate = (isValidConversationId(conversationId) ? conversationId.trim() : '')
        || (deferred && isValidConversationId(deferred.conversationId) ? deferred.conversationId.trim() : '')
        || activeForCwd
        || savedForCwd;

      if (candidate && conversationExistsInBrain(candidate)) {
        resumeConversationId = candidate;
        targetTab.conversationId = candidate;
        activeConversationId = candidate;
        activeConversationCwd = activeCwd;
      } else if (continueLast || (deferred && deferred.continueLast)) {
        shouldContinueLast = true;
      }
    }
  }

  const willSpawnFreshProcess =
    !existingCtrlTab ||
    shouldRestart ||
    existingCtrlTab.shellType !== resolvedShellType ||
    existingCtrlTab.cwd !== activeCwd ||
    existingCtrlTab.autoYes !== activeAutoYes ||
    existingCtrlTab.remoteControl !== activeRemoteControl ||
    existingCtrlTab.agyMode !== activeAgyMode ||
    existingCtrlTab.agyEffort !== activeAgyEffort;
  if (isAgyTab && newSession) {
    latestTokenUsage = null;
  } else if (isAgyTab && resumeConversationId && watcher) {
    latestTokenUsage = watcher.getConversationUsage(resumeConversationId) || latestTokenUsage;
  } else if (isAgyTab && shouldContinueLast && watcher) {
    latestTokenUsage = watcher.getConversationUsage(watcher.getLatestConversationId()) || latestTokenUsage;
  } else if (isAgyTab && willSpawnFreshProcess) {
    latestTokenUsage = null;
  }

  if (willSpawnFreshProcess) {
    terminalSearchOpen = false;
    terminalVoiceOpen = false;
    cachedPromptsPayload = null;
    activePromptStepIndex = -1;
    cachedPromptsNavLabel = '';
  }

  targetTab.shellType = resolvedShellType;
  targetTab.cwd = activeCwd;
  targetTab.autoYes = activeAutoYes;
  targetTab.remoteControl = activeRemoteControl;
  targetTab.agyMode = activeAgyMode;
  targetTab.agyEffort = activeAgyEffort;
  targetTab.loading = willSpawnFreshProcess;

  const { headerRect, cmdDipRect } = computeTerminalLayout();
  terminalMode = true;
  bubbleWin.setBounds(headerRect);
  emitBubbleState({ loading: willSpawnFreshProcess });
  if (!bubbleWin.isVisible()) bubbleWin.show();
  updateGitChangesPolling();
  refreshGitChanges({ forceEmit: true });
  refreshOutputs({ scanWorkspace: true, scanArtifacts: true, forceEmit: true });
  refreshPromptsCount({ emit: true });
  refreshTrayMenu();

  const resolvedAgy = isAgyTab ? resolveAgyBinary(config) : { path: '' };
  let res;
  try {
    res = await ctrl.open({
      tabId: targetTab.id,
      activate: true,
      shellType: resolvedShellType,
      cwd: activeCwd,
      agyPath: resolvedAgy.path,
      rect: dipToPhysicalRect(cmdDipRect),
      topmost: Boolean(config.alwaysOnTop),
      restart: shouldRestart,
      autoYes: activeAutoYes,
      remoteControl: activeRemoteControl,
      agyMode: activeAgyMode,
      agyEffort: activeAgyEffort,
      resumeConversationId,
      continueLast: shouldContinueLast,
      theme,
      fontSize: (config && Number(config.miniCmdFontSize)) || 16,
      clickToMoveCursor: config ? config.miniCmdClickCursor !== false : true,
      ownerHwnd: getNativeHwndString(bubbleWin),
    });
  } catch (err) {
    res = { ok: false, error: (err && err.message) || 'Tidak dapat menjalankan jendela CMD.' };
  }

  if (!terminalMode) {
    await ctrl.hide();
    return { ok: false };
  }

  if (!res || !res.ok) {
    const failedIdx = terminalTabs.findIndex((t) => t.id === targetTab.id);
    if (failedIdx !== -1 && !targetTab.hasSession) {
      terminalTabs.splice(failedIdx, 1);
    } else {
      targetTab.loading = false;
    }
    if (terminalTabs.length > 0) {
      const fallbackTab = terminalTabs[Math.max(0, failedIdx - 1)] || terminalTabs[0];
      await switchMiniCmdTab(fallbackTab.id);
      dialog.showErrorBox('Gagal membuka Tab Baru', (res && res.error) || 'Tidak dapat menjalankan jendela CMD.');
      return { ok: false, error: (res && res.error) || 'Tidak dapat menjalankan jendela CMD.' };
    }

    activeTerminalTabId = '';
    terminalMode = false;
    terminalFullscreen = false;
    terminalSearchOpen = false;
    terminalVoiceOpen = false;
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
    updateGitChangesPolling();
    refreshTrayMenu();
    const errMsg = (res && res.error) || 'Tidak dapat menjalankan jendela CMD.';
    const stableLabel = config && config.lastKnownGoodAppCommit && config.lastKnownGoodAppCommit.shortHash
      ? `Rollback Miku (${config.lastKnownGoodAppCommit.shortHash})`
      : 'Rollback Miku ke Versi Sebelumnya';
    const choice = await dialog.showMessageBox({
      type: 'error',
      title: 'Gagal membuka Mini CMD',
      message: 'Mini CMD gagal dibuka.',
      detail: `${errMsg}\n\nKamu bisa langsung membuka CMD standar (fallback) agar tetap bisa memakai AGY, atau rollback Miku ke versi stabil sebelumnya.`,
      buttons: ['Buka CMD Fallback (Standar)', stableLabel, 'Tutup'],
      defaultId: 0,
      cancelId: 2,
    });
    if (choice.response === 0) {
      openFallbackCmd({
        cwd: activeCwd,
        autoYes: activeAutoYes,
        remoteControl: activeRemoteControl,
        agyMode: activeAgyMode,
        agyEffort: activeAgyEffort,
        resumeConversationId,
        continueLast: shouldContinueLast,
      });
    } else if (choice.response === 1) {
      await rollbackMikuCompanion();
    }
    return { ok: false, error: errMsg };
  }

  targetTab.loading = false;
  targetTab.hasSession = true;
  recordKnownGoodAppCommit();
  emitBubbleState({ loading: false });
  return { ok: true, tabId: targetTab.id };
}

function hideMiniCmd() {
  if (terminalMode) {
    terminalMode = false;
    terminalFullscreen = false;
    terminalSearchOpen = false;
    terminalVoiceOpen = false;
    if (miniCmd) {
      miniCmd.clearSearch().catch(() => {});
      miniCmd.hide();
    }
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
  const { width, height } = getMiniCmdDimensions();
  bubbleWin = new BrowserWindow({
    width,
    height: BUBBLE_TERMINAL_HEADER_HEIGHT + BUBBLE_TERMINAL_TAB_HEIGHT + height + MINI_CMD_BORDER,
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
    width: 480,
    height: 640,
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

    if (Array.isArray(payload.files) && payload.files.length > 0) {
      const ctx = getOutputsContext();
      outputTracker.setContext(ctx);
      if (outputTracker.ingestGitChanges(payload.repoRoot || ctx.cwd, payload.files)) {
        refreshOutputs({ autoShowStrip: false, forceEmit: true });
      }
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

function openFallbackCmd({
  cwd = null,
  autoYes = null,
  remoteControl = null,
  agyMode = null,
  agyEffort = null,
  resumeConversationId = '',
  continueLast = false,
} = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'CMD Fallback hanya didukung di Windows.' };
  }
  try {
    const activeCwd = (cwd && fs.existsSync(cwd)) ? cwd : getMiniCmdCwd();
    const resolvedAgy = resolveAgyBinary(config);
    const useAutoYes = typeof autoYes === 'boolean' ? autoYes : Boolean(config && config.miniCmdAutoYes);
    const useRemoteControl = typeof remoteControl === 'boolean' ? remoteControl : Boolean(config && config.miniCmdRemoteControl);
    const useMode = agyMode !== null ? agyMode : ((config && config.miniCmdAgyMode) || '');
    const useEffort = agyEffort !== null ? agyEffort : ((config && config.miniCmdAgyEffort) || '');

    const flags = [];
    if (useAutoYes) flags.push('--dangerously-skip-permissions');
    if (useRemoteControl) flags.push('--remote-control');
    if (['auto', 'plan', 'accept-edits'].includes(useMode)) flags.push(`--mode ${useMode}`);
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(useEffort)) flags.push(`--effort ${useEffort}`);
    if (isValidConversationId(resumeConversationId)) {
      flags.push(`--conversation ${resumeConversationId.trim()}`);
    } else if (continueLast) {
      flags.push('--continue');
    }

    const cleanAgyPath = (resolvedAgy.path || '').trim().replace(/^"+|"+$/g, '');
    const flagStr = flags.length ? ' ' + flags.join(' ') : '';
    const cmdInner = cleanAgyPath
      ? `title MIKU Fallback CMD & call %MIKU_CMD_AGY_Q%${flagStr}`
      : 'title MIKU Fallback CMD';

    const child = spawn('conhost.exe', [`cmd.exe /k "${cmdInner}"`], {
      cwd: activeCwd,
      env: {
        ...process.env,
        MIKU_IN_MINI_CMD: '1',
        MIKU_CMD_AGY: cleanAgyPath,
        MIKU_CMD_AGY_Q: cleanAgyPath ? `"${cleanAgyPath}"` : '',
      },
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    });
    child.unref();
    return { ok: true, cwd: activeCwd };
  } catch (err) {
    return { ok: false, error: err.message || 'Gagal membuka CMD fallback.' };
  }
}

async function recordKnownGoodAppCommit({ forceIfEmpty = false } = {}) {
  try {
    if (!config) return;
    const info = await getRepoHeadInfo(APP_REPO_ROOT);
    if (!info || !info.ok || !info.hash) return;
    const prev = config.lastKnownGoodAppCommit;
    if (info.isDirty) {
      // Never overwrite a verified commit while working tree is dirty; only seed if empty.
      if (!forceIfEmpty || (prev && prev.hash)) return;
    }
    if (prev && prev.hash === info.hash) return;
    config.lastKnownGoodAppCommit = {
      hash: info.hash,
      shortHash: info.shortHash,
      subject: info.subject || '',
      savedAt: Date.now(),
    };
    saveConfig(app.getPath('userData'), config);
    refreshTrayMenu();
  } catch (_) {
    // ignore
  }
}

async function createQuickCheckpoint(cwd = null) {
  const targetCwd = cwd || getMiniCmdCwd();
  const res = await createCheckpoint(targetCwd, {});
  if (res && res.ok) {
    emitMascotEvent({
      type: 'celebrate',
      text: res.message || 'Checkpoint tersimpan!',
    });
    await refreshGitChanges({ forceEmit: true });
  } else {
    dialog.showMessageBox({
      type: res && res.clean ? 'info' : 'warning',
      title: 'Checkpoint Git',
      message: (res && res.error) || 'Tidak dapat membuat checkpoint.',
    });
  }
  return res;
}

async function rollbackMikuCompanion() {
  const history = await getRollbackHistory(APP_REPO_ROOT, { commitLimit: 8, stashLimit: 5 });
  if (!history || !history.ok || !history.commits || history.commits.length === 0) {
    dialog.showErrorBox(
      'Rollback Miku Tidak Tersedia',
      (history && history.error) || 'Folder Miku Companion bukan repository Git atau belum memiliki riwayat commit.'
    );
    return { ok: false };
  }

  const head = history.commits[0];
  const savedGood = config && config.lastKnownGoodAppCommit;
  let target = null;

  if (savedGood && savedGood.hash) {
    const found = history.commits.find((c) => c.hash === savedGood.hash);
    if (found && (found.hash !== head.hash || history.hasChanges)) {
      target = { hash: found.hash, shortHash: found.shortHash, subject: found.subject, source: 'versi stabil terakhir' };
    } else if (savedGood.hash !== head.hash) {
      target = { hash: savedGood.hash, shortHash: savedGood.shortHash, subject: savedGood.subject || '', source: 'versi stabil terakhir' };
    }
  }
  if (!target) {
    if (history.hasChanges) {
      target = { hash: head.hash, shortHash: head.shortHash, subject: head.subject, source: 'commit HEAD saat ini (batalkan perubahan lokal)' };
    } else if (history.commits.length >= 2) {
      const prev = history.commits[1];
      target = { hash: prev.hash, shortHash: prev.shortHash, subject: prev.subject, source: 'commit sebelumnya (HEAD~1)' };
    }
  }

  if (!target) {
    dialog.showMessageBox({
      type: 'info',
      title: 'Rollback Miku Companion',
      message: 'Belum ada commit sebelumnya untuk di-rollback.',
      detail: `Saat ini berada di commit awal ${head.shortHash} dan working tree bersih.`,
    });
    return { ok: false };
  }

  const dirtyNote = history.hasChanges
    ? `\n• Ada ${history.dirtyCount} file belum di-commit — akan di-backup otomatis ke Git Stash sebelum rollback.`
    : '\n• Working tree saat ini bersih.';

  const choice = await dialog.showMessageBox({
    type: 'warning',
    title: 'Rollback Miku Companion',
    message: `Kembalikan Miku ke ${target.shortHash} (${target.source})?`,
    detail:
      `Target: ${target.shortHash} — ${target.subject || '(tanpa pesan)'}\n` +
      `Saat ini: ${head.shortHash} (${history.branch})${dirtyNote}\n\n` +
      'Pilih "Kembalikan File & Restart (Aman)" untuk mengembalikan isi file tanpa mengubah riwayat commit Git, atau "Reset Branch & Restart" untuk memindahkan HEAD ke commit tersebut.',
    buttons: [
      'Kembalikan File & Restart (Aman)',
      'Reset Branch & Restart',
      'Pilih Manual di Panel Rollback',
      'Batal',
    ],
    defaultId: 0,
    cancelId: 3,
  });

  if (choice.response === 3) return { ok: false, canceled: true };
  if (choice.response === 2) {
    config.miniCmdCwd = APP_REPO_ROOT;
    saveConfig(app.getPath('userData'), config);
    openChangesWindow({ tab: 'rollback' });
    return { ok: true, openedPanel: true };
  }

  const mode = choice.response === 1 ? 'reset' : 'restore';
  const res = await rollbackToCommit(APP_REPO_ROOT, { commitHash: target.hash, mode });
  if (!res || !res.ok) {
    dialog.showErrorBox('Rollback Gagal', (res && res.error) || 'Gagal melakukan rollback Miku.');
    return res || { ok: false };
  }

  await dialog.showMessageBox({
    type: 'info',
    title: 'Rollback Berhasil',
    message: res.message || `Miku berhasil dikembalikan ke ${target.shortHash}.`,
    detail: 'Miku Companion akan di-restart sekarang untuk memuat ulang kode yang sudah dipulihkan.',
    buttons: ['Restart Sekarang'],
  });
  restartApp();
  return res;
}

function openChangesWindow({ tab = '' } = {}) {
  if (changesWin && !changesWin.isDestroyed()) {
    changesWin.show();
    changesWin.focus();
    if (tab) {
      changesWin.webContents.send('changes:select-tab', tab);
    }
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
  if (tab) {
    changesWin.webContents.once('did-finish-load', () => {
      if (changesWin && !changesWin.isDestroyed()) {
        changesWin.webContents.send('changes:select-tab', tab);
      }
    });
  }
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

function openOutputsWindow({ filePath = '' } = {}) {
  const targetPath = filePath && typeof filePath === 'string' ? path.resolve(filePath) : '';
  if (targetPath) {
    outputTracker.setContext(getOutputsContext());
    outputTracker.markRead(targetPath);
  }
  const doScan = !outputsInitialized;
  outputsInitialized = true;
  refreshOutputs({ scanWorkspace: doScan, scanArtifacts: true, forceEmit: true });

  if (outputsWin && !outputsWin.isDestroyed()) {
    if (outputsWin.isMinimized()) outputsWin.restore();
    outputsWin.show();
    outputsWin.focus();
    outputsWin.webContents.send('outputs:update', buildOutputsPayload());
    if (targetPath) {
      outputsWin.webContents.send('outputs:select-file', targetPath);
    }
    return { ok: true };
  }

  outputsWin = new BrowserWindow({
    width: 980,
    height: 660,
    minWidth: 700,
    minHeight: 440,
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

  outputsWin.loadFile(path.join(__dirname, 'outputs.html'));
  outputsWin.webContents.once('did-finish-load', () => {
    if (outputsWin && !outputsWin.isDestroyed()) {
      outputsWin.webContents.send('outputs:update', buildOutputsPayload());
      if (targetPath) {
        outputsWin.webContents.send('outputs:select-file', targetPath);
      }
    }
  });
  outputsWin.on('closed', () => {
    outputsWin = null;
  });
  return { ok: true };
}

function toggleOutputsWindow() {
  if (outputsWin && !outputsWin.isDestroyed() && outputsWin.isVisible()) {
    outputsWin.close();
  } else {
    openOutputsWindow();
  }
}

async function fetchActiveTabPromptsPayload() {
  const { theme, assistantName } = getActiveThemeInfo();
  const activeTab = getActiveTerminalTab();
  const shellType = activeTab ? (activeTab.shellType || 'agy') : 'agy';
  const tabLabel = activeTab ? (activeTab.title || path.basename(activeTab.cwd || '') || shellType.toUpperCase()) : 'AGY';
  const convId = (activeTab && activeTab.conversationId) || activeConversationId || (watcher && watcher.getLatestConversationId()) || '';

  let bufferText = '';
  if (miniCmd && miniCmd.hasSession) {
    try {
      const readPromise = miniCmd.readOutput({ lastLines: 0 });
      const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve({ ok: false, text: '' }), 5000));
      const bufRes = await Promise.race([readPromise, timeoutPromise]);
      if (bufRes && bufRes.ok && typeof bufRes.text === 'string') {
        bufferText = bufRes.text;
      }
    } catch (_) {}
  }
  const bufferLineCount = bufferText ? bufferText.split(/\r?\n/).length : 0;

  let items = [];
  let bufferFallbackItems = [];
  if (shellType === 'agy' && convId) {
    const brainDirs = config ? resolveBrainDirs(config).dirs : [];
    const transcriptPrompts = readConversationPrompts(brainDirs, convId, { includeReplies: false, readFullTranscript: false });
    if (transcriptPrompts.length > 0) {
      items = locatePromptsInBuffer(transcriptPrompts, bufferText);
      if (items.every((it) => !it.inBuffer) && bufferText.trim()) {
        bufferFallbackItems = extractPromptsFromShellBuffer(bufferText, 'agy');
      }
    } else if (bufferText) {
      items = extractPromptsFromShellBuffer(bufferText, 'agy');
    }
  } else if (bufferText) {
    items = extractPromptsFromShellBuffer(bufferText, shellType);
  }

  const inBufferCount = items.reduce((acc, it) => acc + (it.inBuffer ? 1 : 0), 0);
  const countChanged = cachedPromptsCount !== items.length;
  cachedPromptsCount = items.length;
  if (countChanged && bubbleWin && !bubbleWin.isDestroyed() && latestHeaderPayload) {
    latestHeaderPayload = {
      ...latestHeaderPayload,
      promptsCount: cachedPromptsCount,
      promptsNavLabel: cachedPromptsNavLabel,
    };
    bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
  }
  const payload = {
    ok: true,
    items,
    bufferFallbackItems,
    totalCount: items.length,
    inBufferCount,
    locating: false,
    activePromptIndex: activePromptStepIndex,
    bufferLineCount,
    bufferText,
    tabLabel,
    shellType,
    conversationId: convId,
    theme,
    assistantName,
  };
  if (items.length > 0 || bufferFallbackItems.length > 0) {
    cachedPromptsPayload = {
      tabId: activeTab ? activeTab.id : '',
      convId,
      capturedAt: Date.now(),
      bufferLineCount,
      bufferText,
      payload,
    };
  }
  return payload;
}

function getActiveTabPromptsPayload() {
  if (promptsFetchInFlight) return promptsFetchInFlight;
  const p = fetchActiveTabPromptsPayload().finally(() => {
    if (promptsFetchInFlight === p) promptsFetchInFlight = null;
  });
  promptsFetchInFlight = p;
  return p;
}

function refreshPromptsCount({ emit = true } = {}) {
  const activeTab = getActiveTerminalTab();
  const shellType = activeTab ? (activeTab.shellType || 'agy') : 'agy';
  const convId = (activeTab && activeTab.conversationId) || activeConversationId || (watcher && watcher.getLatestConversationId()) || '';
  let nextCount = 0;
  if (shellType === 'agy' && convId && config) {
    const brainDirs = resolveBrainDirs(config).dirs;
    nextCount = readConversationPrompts(brainDirs, convId, { includeReplies: false, readFullTranscript: false }).length;
  } else {
    nextCount = cachedPromptsCount;
  }
  const changed = nextCount !== cachedPromptsCount;
  cachedPromptsCount = nextCount;
  if (emit && changed && bubbleWin && !bubbleWin.isDestroyed() && latestHeaderPayload) {
    latestHeaderPayload = {
      ...latestHeaderPayload,
      promptsCount: cachedPromptsCount,
      promptsNavLabel: cachedPromptsNavLabel,
    };
    bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
  }
  return nextCount;
}

async function stepActiveTabPrompt(delta = -1) {
  if (!miniCmd || !miniCmd.hasSession) {
    return { ok: false, scrolled: false, error: 'Terminal belum aktif.' };
  }
  if (promptStepInFlight) {
    return { ok: true, busy: true };
  }
  promptStepInFlight = true;
  try {
    const activeTab = getActiveTerminalTab();
    const curTabId = activeTab ? activeTab.id : '';
    const curConvId = (activeTab && activeTab.conversationId) || activeConversationId || (watcher && watcher.getLatestConversationId()) || '';
    let payload = null;
    let bufferLineCount = 0;

    if (
      cachedPromptsPayload
      && cachedPromptsPayload.tabId === curTabId
      && cachedPromptsPayload.convId === curConvId
      && (Date.now() - cachedPromptsPayload.capturedAt) < 60000
      && cachedPromptsPayload.payload
      && cachedPromptsPayload.payload.inBufferCount > 0
    ) {
      payload = cachedPromptsPayload.payload;
      bufferLineCount = cachedPromptsPayload.bufferLineCount || 0;
    } else {
      payload = await getActiveTabPromptsPayload();
      bufferLineCount = payload.bufferLineCount || 0;
    }

    let inBuf = (payload.items || []).filter((it) => it.inBuffer);
    let usingBufferFallback = false;
    if (inBuf.length === 0 && Array.isArray(payload.bufferFallbackItems) && payload.bufferFallbackItems.length > 0) {
      inBuf = payload.bufferFallbackItems;
      usingBufferFallback = true;
    }
    if (inBuf.length === 0) {
      const pageRes = await miniCmd.scrollByPage(delta < 0 ? -1 : 1);
      return {
        ok: true,
        scrolled: Boolean(pageRes && pageRes.scrolled),
        paged: true,
        label: '',
        count: payload.totalCount,
        inBufferCount: 0,
      };
    }

    const totalForLabel = usingBufferFallback ? inBuf.length : payload.totalCount;
    const step = computeNextPromptStep(inBuf, activePromptStepIndex, delta, { bufferLineCount });
    if (step.action === 'bottom') {
      const res = await miniCmd.scrollToBottom();
      clearPromptFeedbackTimer();
      activePromptStepIndex = -1;
      cachedPromptsNavLabel = '';
      emitBubbleState();
      return {
        ok: true,
        scrolled: Boolean(res && res.scrolled),
        atBottom: true,
        label: '',
        count: totalForLabel,
        inBufferCount: inBuf.length,
      };
    }
    if (step.action !== 'jump' || !step.item) {
      return { ok: false, scrolled: false, error: 'Prompt tidak ditemukan.' };
    }

    const target = step.item;
    const res = await miniCmd.scrollToRow(target.row, {
      col: target.col || 0,
      len: target.len || 0,
      topMargin: 2,
    });
    clearPromptFeedbackTimer();
    activePromptStepIndex = target.index;
    cachedPromptsCount = payload.totalCount;
    cachedPromptsNavLabel = `#${target.index}/${totalForLabel}`;
    emitBubbleState();
    return {
      ok: true,
      scrolled: Boolean(res && res.scrolled),
      index: target.index,
      totalCount: totalForLabel,
      label: cachedPromptsNavLabel,
      count: totalForLabel,
      inBufferCount: inBuf.length,
    };
  } catch (err) {
    console.error('[Prompts] stepActiveTabPrompt error:', err);
    return {
      ok: false,
      scrolled: false,
      error: (err && err.message) ? err.message : 'Step gagal',
    };
  } finally {
    promptStepInFlight = false;
  }
}

function truncatePromptSnippet(text, maxLen = 58) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function escapeMenuLabel(text) {
  return String(text || '').replace(/&/g, '&&');
}

function clearPromptFeedbackTimer() {
  if (promptFeedbackTimer) {
    clearTimeout(promptFeedbackTimer);
    promptFeedbackTimer = null;
  }
}

function showPromptNavFeedback(message, durationMs = 2400) {
  clearPromptFeedbackTimer();
  const prevLabel = cachedPromptsNavLabel;
  cachedPromptsNavLabel = message;
  emitBubbleState();
  promptFeedbackTimer = setTimeout(() => {
    promptFeedbackTimer = null;
    cachedPromptsNavLabel = activePromptStepIndex > 0 ? prevLabel : '';
    emitBubbleState();
  }, durationMs);
}

async function jumpToPromptItem(item, totalCount) {
  if (!item || !miniCmd || !miniCmd.hasSession) return { ok: false, scrolled: false };
  const row = Number(item.row);
  if (!Number.isFinite(row) || row < 0) return { ok: false, scrolled: false };
  const res = await miniCmd.scrollToRow(row, {
    col: Number(item.col) || 0,
    len: Number(item.len) || 0,
    topMargin: 2,
  });
  if (Number.isInteger(item.index) && item.index > 0) {
    clearPromptFeedbackTimer();
    activePromptStepIndex = item.index;
    const labelTotal = Number(totalCount) || cachedPromptsCount || item.index;
    cachedPromptsNavLabel = `#${item.index}/${labelTotal}`;
    emitBubbleState();
  }
  return res;
}

async function jumpToPromptBySelection(selectedItem, totalForLabel) {
  if (!selectedItem || !miniCmd || !miniCmd.hasSession) return;
  const activeTab = getActiveTerminalTab();
  const curTabId = activeTab ? activeTab.id : '';
  const curConvId = (activeTab && activeTab.conversationId) || activeConversationId || (watcher && watcher.getLatestConversationId()) || '';

  let located = null;
  let effectiveTotal = Number(totalForLabel) || 0;

  if (
    cachedPromptsPayload
    && cachedPromptsPayload.tabId === curTabId
    && cachedPromptsPayload.convId === curConvId
    && (Date.now() - cachedPromptsPayload.capturedAt) < 8000
    && selectedItem.inBuffer
    && Number.isFinite(Number(selectedItem.row))
    && Number(selectedItem.row) >= 0
  ) {
    located = selectedItem;
  } else {
    const fresh = await getActiveTabPromptsPayload();
    const freshItems = Array.isArray(fresh && fresh.items) ? fresh.items : [];
    const freshFallback = Array.isArray(fresh && fresh.bufferFallbackItems) ? fresh.bufferFallbackItems : [];
    if (!effectiveTotal) effectiveTotal = Number(fresh && fresh.totalCount) || freshItems.length || freshFallback.length;

    const matchItem = (arr) => arr.find((it) => it && it.inBuffer && Number(it.row) >= 0 && it.index === selectedItem.index && it.text === selectedItem.text)
      || arr.find((it) => it && it.inBuffer && Number(it.row) >= 0 && it.text === selectedItem.text)
      || arr.find((it) => it && it.inBuffer && Number(it.row) >= 0 && it.index === selectedItem.index);

    located = matchItem(freshItems) || matchItem(freshFallback) || null;
    if (located && !freshItems.some((it) => it && it.inBuffer) && freshFallback.length > 0) {
      effectiveTotal = freshFallback.length;
    }

    if (!located && fresh && fresh.bufferText) {
      const hit = findSinglePromptInBuffer(selectedItem.text, fresh.bufferText);
      if (hit && Number.isFinite(hit.row) && hit.row >= 0) {
        located = { ...selectedItem, ...hit, inBuffer: true };
      }
    }
  }

  if (located && Number.isFinite(Number(located.row)) && Number(located.row) >= 0) {
    await jumpToPromptItem(located, effectiveTotal || cachedPromptsCount || located.index);
    return;
  }

  clipboard.writeText(String(selectedItem.text || ''));
  showPromptNavFeedback('Disalin (luar buffer)', 2500);
}

async function showPromptsMenu(parentWin = null, anchor = null) {
  const win = parentWin && !parentWin.isDestroyed()
    ? parentWin
    : (bubbleWin && !bubbleWin.isDestroyed() ? bubbleWin : mascotWin);
  if (!win || win.isDestroyed()) return;

  const activeTab = getActiveTerminalTab();
  const shellType = activeTab ? (activeTab.shellType || 'agy') : 'agy';
  const curTabId = activeTab ? activeTab.id : '';
  const curConvId = (activeTab && activeTab.conversationId) || activeConversationId || (watcher && watcher.getLatestConversationId()) || '';

  const cacheAge = cachedPromptsPayload ? (Date.now() - cachedPromptsPayload.capturedAt) : Infinity;
  const cachedMatches = Boolean(
    cachedPromptsPayload
    && cachedPromptsPayload.tabId === curTabId
    && cachedPromptsPayload.convId === curConvId
    && cacheAge < 60000
    && cachedPromptsPayload.payload
  );

  let list = [];
  let hasBufferScan = false;
  let usingBufferFallback = false;
  let totalForLabel = 0;

  if (shellType === 'agy' && curConvId && config) {
    const brainDirs = resolveBrainDirs(config).dirs;
    const transcriptPrompts = readConversationPrompts(brainDirs, curConvId, { includeReplies: false, readFullTranscript: false });
    if (transcriptPrompts.length > 0) {
      if (cachedMatches) {
        const cp = cachedPromptsPayload.payload;
        const cpItems = Array.isArray(cp.items) ? cp.items : [];
        const cpFallback = Array.isArray(cp.bufferFallbackItems) ? cp.bufferFallbackItems : [];
        const cpHasInBuf = cpItems.some((it) => it && it.inBuffer);
        hasBufferScan = true;
        if (!cpHasInBuf && cpFallback.length > 0) {
          list = cpFallback;
          usingBufferFallback = true;
        } else {
          const byKey = new Map();
          for (const it of cpItems) {
            if (it) byKey.set(`${it.index}|${it.text}`, it);
          }
          list = transcriptPrompts.map((tp) => {
            const hit = byKey.get(`${tp.index}|${tp.text}`);
            return hit ? { ...tp, row: hit.row, col: hit.col, len: hit.len, inBuffer: hit.inBuffer } : { ...tp, row: -1, col: 0, len: 0, inBuffer: false };
          });
        }
      } else {
        list = transcriptPrompts.map((tp) => ({ ...tp, row: -1, col: 0, len: 0, inBuffer: false }));
      }
      totalForLabel = usingBufferFallback ? list.length : transcriptPrompts.length;
      if (!cachedMatches || cacheAge > 10000) {
        getActiveTabPromptsPayload().catch(() => {});
      }
    } else if (cachedMatches && cacheAge < 30000) {
      const cp = cachedPromptsPayload.payload;
      list = Array.isArray(cp.items) ? cp.items : [];
      hasBufferScan = true;
      totalForLabel = Number(cp.totalCount) || list.length;
      if (cacheAge > 10000) getActiveTabPromptsPayload().catch(() => {});
    } else {
      const payload = await getActiveTabPromptsPayload();
      list = Array.isArray(payload && payload.items) ? payload.items : [];
      hasBufferScan = true;
      totalForLabel = Number(payload && payload.totalCount) || list.length;
    }
  } else if (cachedMatches && cacheAge < 30000) {
    const cp = cachedPromptsPayload.payload;
    list = Array.isArray(cp.items) ? cp.items : [];
    hasBufferScan = true;
    totalForLabel = Number(cp.totalCount) || list.length;
    if (cacheAge > 10000) getActiveTabPromptsPayload().catch(() => {});
  } else {
    const payload = await getActiveTabPromptsPayload();
    list = Array.isArray(payload && payload.items) ? payload.items : [];
    hasBufferScan = true;
    totalForLabel = Number(payload && payload.totalCount) || list.length;
  }

  if (!win || win.isDestroyed()) return;

  if (!usingBufferFallback && list.length !== cachedPromptsCount) {
    cachedPromptsCount = list.length;
    if (bubbleWin && !bubbleWin.isDestroyed() && latestHeaderPayload) {
      latestHeaderPayload = {
        ...latestHeaderPayload,
        promptsCount: cachedPromptsCount,
        promptsNavLabel: cachedPromptsNavLabel,
      };
      bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
    }
  }

  const buildItemEntry = (item) => {
    const snippet = truncatePromptSnippet(item.text || '(Prompt kosong)');
    const suffix = (hasBufferScan && !item.inBuffer) ? '  [luar buffer · salin]' : '';
    return {
      label: escapeMenuLabel(`#${item.index}  ${snippet}${suffix}`),
      type: 'radio',
      checked: Boolean(activePromptStepIndex > 0 && item.index === activePromptStepIndex),
      click: () => {
        setTimeout(() => {
          jumpToPromptBySelection(item, totalForLabel).catch(() => {});
        }, 35);
      },
    };
  };

  const template = [
    { label: escapeMenuLabel(`Daftar Chat / Prompt (${list.length})`), enabled: false },
    {
      label: '↓ Kembali ke Bawah (Chat Terbaru)',
      enabled: Boolean(miniCmd && miniCmd.hasSession),
      click: () => {
        if (!miniCmd || !miniCmd.hasSession) return;
        miniCmd.scrollToBottom().catch(() => {});
        clearPromptFeedbackTimer();
        activePromptStepIndex = -1;
        cachedPromptsNavLabel = '';
        emitBubbleState();
      },
    },
    {
      label: '▲ Prompt Sebelumnya',
      enabled: Boolean(miniCmd && miniCmd.hasSession),
      click: () => { stepActiveTabPrompt(-1).catch(() => {}); },
    },
    {
      label: '▼ Prompt Berikutnya',
      enabled: Boolean(miniCmd && miniCmd.hasSession),
      click: () => { stepActiveTabPrompt(1).catch(() => {}); },
    },
    { type: 'separator' },
  ];

  if (list.length === 0) {
    template.push({ label: '(Belum ada prompt terdeteksi)', enabled: false });
  } else if (list.length > 25) {
    const splitAt = list.length - 25;
    const older = list.slice(0, splitAt);
    const recent = list.slice(splitAt);
    template.push({
      label: `Prompt Lebih Lama (#${older[0].index}..#${older[older.length - 1].index})`,
      submenu: older.map(buildItemEntry),
    });
    template.push({ type: 'separator' });
    for (const item of recent) {
      template.push(buildItemEntry(item));
    }
  } else {
    for (const item of list) {
      template.push(buildItemEntry(item));
    }
  }

  const popupOpts = { window: win };
  if (
    anchor
    && typeof anchor === 'object'
    && Number.isFinite(Number(anchor.x))
    && Number.isFinite(Number(anchor.y))
  ) {
    popupOpts.x = Math.max(0, Math.round(Number(anchor.x)));
    popupOpts.y = Math.max(0, Math.round(Number(anchor.y)));
  }
  Menu.buildFromTemplate(template).popup(popupOpts);
}

function getEnrichedHubState() {
  if (!companion) return null;
  const { theme, assistantName } = getActiveThemeInfo();
  return {
    ...companion.getHubSnapshot(getMiniCmdCwd()),
    theme,
    assistantName,
    workflow: {
      privacyMode: Boolean(privacyMode),
      keepAwake: isKeepAwakeActive(),
    },
    calendar: calendarManager ? calendarManager.getSnapshot() : null,
  };
}

function pushHubState() {
  const payload = getEnrichedHubState();
  if (!payload) return;
  if (hubWin && !hubWin.isDestroyed()) {
    hubWin.webContents.send('hub:update', payload);
  }
}

function pushPomodoroTick(pomo) {
  if (!pomo) return;
  if (mascotWin && !mascotWin.isDestroyed()) {
    mascotWin.webContents.send('hub:pomodoro-tick', pomo);
  }
  if (hubWin && !hubWin.isDestroyed()) {
    hubWin.webContents.send('hub:pomodoro-tick', pomo);
  }
}

function showDesktopNotification({ title, body, onClickTab = '' }) {
  if (privacyMode) return;
  try {
    if (Notification && typeof Notification.isSupported === 'function' && Notification.isSupported()) {
      const n = new Notification({
        title: title || 'MIKU Companion',
        body: body || '',
        silent: config && config.notifySound === false,
      });
      if (onClickTab) {
        n.on('click', () => openHubWindow({ tab: onClickTab }));
      }
      n.show();
    }
  } catch (_) {
    // ignore OS notification error
  }
}

function openHubWindow({ tab = '' } = {}) {
  if (hubWin && !hubWin.isDestroyed()) {
    hubWin.show();
    hubWin.focus();
    if (tab) hubWin.webContents.send('hub:select-tab', tab);
    pushHubState();
    return;
  }

  hubWin = new BrowserWindow({
    width: 520,
    height: 630,
    minWidth: 440,
    minHeight: 490,
    resizable: true,
    frame: false,
    backgroundColor: '#131632',
    icon: trayIcon,
    alwaysOnTop: Boolean(config.alwaysOnTop),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  hubWin.loadFile(path.join(__dirname, 'hub.html'));
  hubWin.webContents.once('did-finish-load', () => {
    if (hubWin && !hubWin.isDestroyed()) {
      if (tab) hubWin.webContents.send('hub:select-tab', tab);
      pushHubState();
    }
  });
  hubWin.on('closed', () => {
    hubWin = null;
  });
}

function toggleHubWindow(tab = '') {
  if (hubWin && !hubWin.isDestroyed() && hubWin.isVisible()) {
    if (tab) {
      hubWin.webContents.send('hub:select-tab', tab);
      hubWin.focus();
    } else {
      hubWin.close();
    }
  } else {
    openHubWindow({ tab });
  }
}

// ---- Meeting Notulen (System Audio Loopback + Mic -> Whisper Offline -> AGY) ----

function ensureNotulenManager() {
  if (!notulenManager) {
    notulenManager = new MeetingNotulenManager({
      baseDir: path.join(app.getPath('userData'), 'meeting-notulen'),
      getAgyPath: () => resolveAgyBinary(config),
      getWorkspaceCwd: () => getMiniCmdCwd(),
      onProgress: (payload) => {
        if (notulenWin && !notulenWin.isDestroyed()) {
          notulenWin.webContents.send('notulen:progress', payload);
        }
      },
    });
  }
  return notulenManager;
}

function openNotulenWindow() {
  ensureNotulenManager();
  if (notulenWin && !notulenWin.isDestroyed()) {
    if (notulenWin.isMinimized()) notulenWin.restore();
    notulenWin.show();
    notulenWin.focus();
    notulenWin.moveTop();
    return;
  }

  notulenWin = new BrowserWindow({
    width: 470,
    height: 640,
    minWidth: 400,
    minHeight: 500,
    resizable: true,
    frame: false,
    backgroundColor: '#131632',
    icon: trayIcon,
    alwaysOnTop: Boolean(config.alwaysOnTop),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  notulenWin.loadFile(path.join(__dirname, 'notulen.html'));
  notulenWin.on('closed', () => {
    notulenWin = null;
  });
}

function toggleNotulenWindow() {
  if (notulenWin && !notulenWin.isDestroyed() && notulenWin.isVisible()) {
    notulenWin.close();
  } else {
    openNotulenWindow();
  }
}

// ---- Workflow Windows & Privacy (Privacy Mode / Keep Awake / Presets / Quick Snip + OCR) ----

function isKeepAwakeActive() {
  return keepAwakeBlockerId !== null && powerSaveBlocker.isStarted(keepAwakeBlockerId);
}

function setKeepAwake(enabled, { silent = false } = {}) {
  const want = Boolean(enabled);
  if (want && !isKeepAwakeActive()) {
    keepAwakeBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    if (!silent) {
      emitMascotEvent({ type: 'greeting', text: '☕ Keep Awake aktif — layar tidak akan sleep', sound: false });
    }
  } else if (!want && keepAwakeBlockerId !== null) {
    try {
      if (powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
        powerSaveBlocker.stop(keepAwakeBlockerId);
      }
    } catch (_) {}
    keepAwakeBlockerId = null;
    if (!silent) {
      emitMascotEvent({ type: 'idle-nudge', text: '🌙 Keep Awake dimatikan', sound: false });
    }
  }
  setMascotState(currentState);
  pushHubState();
  refreshTrayMenu();
  return { ok: true, keepAwake: isKeepAwakeActive() };
}

function toggleKeepAwake() {
  return setKeepAwake(!isKeepAwakeActive());
}

function restoreMascotWindow() {
  if (privacyMode || !mascotWin || mascotWin.isDestroyed()) return;
  mascotWin.showInactive();
  if (config && config.alwaysOnTop) {
    mascotWin.setAlwaysOnTop(true, 'floating');
  }
  mascotWin.moveTop();
}

function setPrivacyMode(enabled) {
  const next = Boolean(enabled);
  if (next === privacyMode) return { ok: true, privacyMode };

  if (next) {
    privacyMode = true;
    privacySavedState = {
      mascotVisible: Boolean(mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible()),
      miniCmdVisible: Boolean(terminalMode && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()),
      hubVisible: Boolean(hubWin && !hubWin.isDestroyed() && hubWin.isVisible()),
      notulenVisible: Boolean(notulenWin && !notulenWin.isDestroyed() && notulenWin.isVisible()),
      changesVisible: Boolean(changesWin && !changesWin.isDestroyed() && changesWin.isVisible()),
      outputsVisible: Boolean(outputsWin && !outputsWin.isDestroyed() && outputsWin.isVisible()),
      settingsVisible: Boolean(settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible()),
    };
    if (snipWin && !snipWin.isDestroyed()) snipWin.close();
    if (mascotWin && !mascotWin.isDestroyed()) {
      mascotWin.webContents.send('miku:event', { type: 'voice-stop' });
      mascotWin.hide();
    }
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
    if (miniCmd && miniCmd.hasSession) miniCmd.hide();
    if (hubWin && !hubWin.isDestroyed()) hubWin.hide();
    if (notulenWin && !notulenWin.isDestroyed()) notulenWin.hide();
    if (changesWin && !changesWin.isDestroyed()) changesWin.hide();
    if (outputsWin && !outputsWin.isDestroyed()) outputsWin.hide();
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.hide();
  } else {
    privacyMode = false;
    const saved = privacySavedState || { mascotVisible: true };
    privacySavedState = null;
    if (saved.mascotVisible && mascotWin && !mascotWin.isDestroyed()) restoreMascotWindow();
    if (saved.miniCmdVisible && terminalMode && bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.show();
      syncTerminalBounds({ show: true, focus: false });
    }
    if (saved.hubVisible && hubWin && !hubWin.isDestroyed()) hubWin.show();
    if (saved.notulenVisible && notulenWin && !notulenWin.isDestroyed()) notulenWin.show();
    if (saved.changesVisible && changesWin && !changesWin.isDestroyed()) changesWin.show();
    if (saved.outputsVisible && outputsWin && !outputsWin.isDestroyed()) outputsWin.show();
    if (saved.settingsVisible && settingsWin && !settingsWin.isDestroyed()) settingsWin.show();
  }

  setMascotState(currentState);
  pushHubState();
  refreshTrayMenu();
  return { ok: true, privacyMode };
}

function togglePrivacyMode() {
  return setPrivacyMode(!privacyMode);
}

function getOwnExcludePids() {
  const pids = new Set([process.pid]);
  try {
    for (const m of app.getAppMetrics()) {
      if (m && m.pid) pids.add(m.pid);
    }
  } catch (_) {}
  return Array.from(pids);
}

async function saveCurrentWindowPreset({ id = '', name = '' } = {}) {
  if (!companion) return { ok: false, error: 'Companion belum siap.' };
  const cap = await captureDesktopWindows({ excludePids: getOwnExcludePids() });
  if (!cap || !cap.ok) {
    return { ok: false, error: (cap && cap.error) || 'Gagal membaca jendela aktif.' };
  }
  const saved = companion.saveWindowPreset({ id, name, windows: cap.windows || [] });
  if (!saved.ok) return saved;
  emitMascotEvent({
    type: 'celebrate',
    text: `💾 Preset "${saved.preset.name}" disimpan (${saved.preset.windows.length} jendela)`,
  });
  return { ok: true, preset: saved.preset, windowCount: saved.preset.windows.length };
}

async function restoreSavedWindowPreset(id) {
  if (!companion) return { ok: false, error: 'Companion belum siap.' };
  const preset = companion.getWindowPreset(id);
  if (!preset) return { ok: false, error: 'Preset tidak ditemukan.' };
  const res = await applyWindowPreset(preset.windows, { excludePids: getOwnExcludePids() });
  if (res && res.ok) {
    emitMascotEvent({
      type: 'celebrate',
      text: `⚡ Layout "${preset.name}" dipulihkan (${res.restoredCount}/${res.totalCount})`,
    });
  }
  return res || { ok: false, error: 'Gagal memulihkan preset.' };
}

function restoreAfterSnip(sess) {
  if (!sess || privacyMode) return;
  const doRestore = () => {
    if (privacyMode) return;
    if (sess.hadHub && hubWin && !hubWin.isDestroyed()) {
      hubWin.showInactive();
      if (config && config.alwaysOnTop) hubWin.setAlwaysOnTop(true);
    }
    if (sess.hadMascot) {
      restoreMascotWindow();
    }
    if (terminalMode && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      syncTerminalBounds({ show: false, focus: false });
    }
  };
  doRestore();
  setTimeout(doRestore, 140);
}

function cleanupSnipSession({ restoreWindows = true } = {}) {
  const sess = activeSnipSession;
  activeSnipSession = null;
  const winToDestroy = snipWin;
  snipWin = null;
  if (winToDestroy && !winToDestroy.isDestroyed()) {
    try { winToDestroy.hide(); } catch (_) {}
    try { winToDestroy.destroy(); } catch (_) {}
  }
  if (sess && restoreWindows) {
    restoreAfterSnip(sess);
  }
  if (sess && sess.fullPath) {
    try { if (fs.existsSync(sess.fullPath)) fs.unlinkSync(sess.fullPath); } catch (_) {}
  }
}

async function startQuickSnip(defaultMode = 'ocr') {
  if (snipStarting || activeSnipSession || (snipWin && !snipWin.isDestroyed())) return { ok: false };
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Quick Snip + OCR Offline hanya didukung di Windows.' };
  }

  snipStarting = true;
  let hadMascot = false;
  let hadHub = false;
  try {
    const cursorPt = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPt) || screen.getPrimaryDisplay();
    const dipBounds = display.bounds;
    const physRect = typeof screen.dipToScreenRect === 'function'
      ? screen.dipToScreenRect(null, dipBounds)
      : {
          x: Math.round(dipBounds.x * (display.scaleFactor || 1)),
          y: Math.round(dipBounds.y * (display.scaleFactor || 1)),
          width: Math.round(dipBounds.width * (display.scaleFactor || 1)),
          height: Math.round(dipBounds.height * (display.scaleFactor || 1)),
        };

    hadMascot = Boolean(!privacyMode && mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible());
    hadHub = Boolean(!privacyMode && hubWin && !hubWin.isDestroyed() && hubWin.isVisible());
    if (hadMascot) mascotWin.hide();
    if (hadHub) hubWin.hide();

    await new Promise((r) => setTimeout(r, 90));

    const fullPath = path.join(os.tmpdir(), `miku-snip-full-${Date.now()}.png`);
    const cap = await captureScreenRegion({
      x: physRect.x,
      y: physRect.y,
      width: physRect.width,
      height: physRect.height,
      outPath: fullPath,
    });

    if (!cap || !cap.ok) {
      restoreAfterSnip({ hadMascot, hadHub });
      emitMascotEvent({ type: 'idle-nudge', text: `Snip gagal: ${(cap && cap.error) || 'tidak bisa capture layar'}` });
      return { ok: false, error: cap && cap.error };
    }

    activeSnipSession = {
      fullPath,
      imageWidth: cap.width,
      imageHeight: cap.height,
      hadMascot,
      hadHub,
    };

    const { theme } = getActiveThemeInfo();
    snipWin = new BrowserWindow({
      x: dipBounds.x,
      y: dipBounds.y,
      width: dipBounds.width,
      height: dipBounds.height,
      frame: false,
      transparent: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      fullscreenable: false,
      backgroundColor: '#0A0E1E',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    snipWin.setAlwaysOnTop(true, 'screen-saver');
    snipWin.loadFile(path.join(__dirname, 'snip.html'));
    snipWin.webContents.once('did-finish-load', () => {
      if (snipWin && !snipWin.isDestroyed()) {
        snipWin.webContents.send('snip:init', {
          theme,
          defaultMode: ['ocr', 'ocr-note', 'ocr-cmd', 'image', 'image-cmd'].includes(defaultMode) ? defaultMode : 'ocr',
          imageUrl: toMikuAssetUrl(fullPath),
          imageWidth: cap.width,
          imageHeight: cap.height,
        });
        snipWin.focus();
      }
    });
    snipWin.on('closed', () => {
      snipWin = null;
      if (activeSnipSession) {
        cleanupSnipSession({ restoreWindows: true });
      }
    });

    return { ok: true };
  } catch (err) {
    restoreAfterSnip({ hadMascot, hadHub });
    return { ok: false, error: err && err.message };
  } finally {
    snipStarting = false;
  }
}

function savePersistentSnipImage(srcPath) {
  const dir = path.join(app.getPath('userData'), 'snips');
  fs.mkdirSync(dir, { recursive: true });
  const destPath = path.join(dir, `snip-${Date.now()}.png`);
  fs.copyFileSync(srcPath, destPath);
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => /^snip-\d+\.png$/.test(f))
      .sort();
    if (files.length > 30) {
      for (const old of files.slice(0, files.length - 30)) {
        try { fs.unlinkSync(path.join(dir, old)); } catch (_) {}
      }
    }
  } catch (_) {}
  return destPath;
}

async function sendDroppedFilesToMiniCmd(filePaths) {
  const formatted = formatDroppedPathsForTerminal(filePaths);
  if (!formatted) return { ok: false, count: 0 };
  if (!terminalMode) await openMiniCmdMode();
  if (!miniCmd || !miniCmd.hasSession) return { ok: false, count: 0 };
  syncTerminalBounds({ focus: true });
  const res = await miniCmd.sendText(formatted, { submit: false });
  return { ok: Boolean(res && res.ok), count: Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === 'string' && p.trim()).length : 0 };
}

async function sendOcrTextToMiniCmd(rawText) {
  const normalized = normalizeOcrTextForTerminal(rawText);
  if (!normalized) return { ok: false };
  if (!terminalMode) await openMiniCmdMode();
  if (!miniCmd || !miniCmd.hasSession) return { ok: false };
  syncTerminalBounds({ focus: true });
  return miniCmd.sendText(normalized, { submit: false });
}

async function handleSnipSubmit(sel) {
  const sess = activeSnipSession;
  if (!sess || !sel) {
    cleanupSnipSession({ restoreWindows: true });
    return;
  }
  activeSnipSession = null;
  const winToDestroy = snipWin;
  snipWin = null;
  if (winToDestroy && !winToDestroy.isDestroyed()) {
    try { winToDestroy.hide(); } catch (_) {}
    try { winToDestroy.destroy(); } catch (_) {}
  }

  restoreAfterSnip(sess);

  const cropX = Math.max(0, Math.round((Number(sel.rx) || 0) * sess.imageWidth));
  const cropY = Math.max(0, Math.round((Number(sel.ry) || 0) * sess.imageHeight));
  const cropW = Math.max(2, Math.round((Number(sel.rw) || 0) * sess.imageWidth));
  const cropH = Math.max(2, Math.round((Number(sel.rh) || 0) * sess.imageHeight));
  const mode = sel.mode || 'ocr';
  const cropPath = path.join(os.tmpdir(), `miku-snip-crop-${Date.now()}.png`);

  try {
    const isImageMode = mode === 'image' || mode === 'image-cmd';
    const res = await cropAndOcr({
      sourcePath: sess.fullPath,
      x: cropX,
      y: cropY,
      width: cropW,
      height: cropH,
      outCropPath: cropPath,
      doOcr: !isImageMode,
    });

    if (!res || !res.ok) {
      emitMascotEvent({ type: 'idle-nudge', text: `OCR gagal: ${(res && res.error) || 'error'}` });
      return;
    }

    if (isImageMode) {
      const img = nativeImage.createFromPath(res.cropPath);
      if (!img.isEmpty()) {
        clipboard.writeImage(img);
        if (mode === 'image-cmd') {
          try {
            const savedPath = savePersistentSnipImage(res.cropPath);
            if (!terminalMode) await openMiniCmdMode();
            else syncTerminalBounds({ focus: true });
            if (miniCmd && miniCmd.hasSession) {
              await miniCmd.sendText(formatDroppedPathsForTerminal([savedPath]), { submit: false });
            }
            emitMascotEvent({ type: 'celebrate', text: '📎 Screenshot masuk ke Terminal!' });
          } catch (err) {
            emitMascotEvent({ type: 'idle-nudge', text: `Gagal kirim gambar: ${err.message}` });
          }
        } else {
          emitMascotEvent({ type: 'celebrate', text: `📷 Screenshot (${res.width}×${res.height}) disalin!` });
        }
      }
      return;
    }

    const cleanText = String(res.text || '').trim();
    if (!cleanText) {
      emitMascotEvent({ type: 'idle-nudge', text: '🔍 Tidak ada teks terdeteksi di area yang dipilih.' });
      return;
    }

    clipboard.writeText(cleanText);
    if (companion) {
      companion.recordOcrResult({
        text: cleanText,
        lineCount: res.lineCount,
        language: res.language,
      });
      if (mode === 'ocr-note') {
        companion.appendTextToActiveNote({
          scope: 'project',
          cwd: getMiniCmdCwd(),
          text: cleanText,
        });
      }
    }

    if (mode === 'ocr-cmd') {
      await sendOcrTextToMiniCmd(cleanText);
    }

    const oneLine = cleanText.replace(/\s+/g, ' ');
    const snippet = oneLine.length > 38 ? oneLine.slice(0, 36) + '…' : oneLine;
    const msg = mode === 'ocr-cmd'
      ? `⌨ OCR masuk ke Terminal: "${snippet}"`
      : mode === 'ocr-note'
        ? `📝 OCR disalin & masuk Note: "${snippet}"`
        : `🔍 OCR disalin: "${snippet}"`;
    emitMascotEvent({ type: 'celebrate', text: msg });
  } finally {
    try { if (sess.fullPath && fs.existsSync(sess.fullPath)) fs.unlinkSync(sess.fullPath); } catch (_) {}
    try { if (fs.existsSync(cropPath)) fs.unlinkSync(cropPath); } catch (_) {}
  }
}

let lastAmbientMood = '';

function syncAmbientMood(idleSec = 0) {
  if (!mascotWin || mascotWin.isDestroyed() || privacyMode) return;
  const hour = new Date().getHours();
  const isLateNight = hour >= 22 || hour < 5;
  const isPomoRunning = Boolean(companion && companion.pomo && companion.pomo.status === 'running');
  const nextMood = (currentState === 'idle' && !isPomoRunning && (isLateNight || idleSec >= 180))
    ? 'sleepy'
    : 'normal';
  if (nextMood !== lastAmbientMood) {
    lastAmbientMood = nextMood;
    emitMascotEvent({ type: 'ambient-mood', mood: nextMood, sound: false });
  }
}

function triggerMaoAction(actionId = 'wave') {
  if (privacyMode || !mascotWin || mascotWin.isDestroyed()) return;
  const line = companion && typeof companion.composeActionLine === 'function'
    ? companion.composeActionLine(actionId).text
    : '';
  emitMascotEvent({
    type: 'mao-action',
    actionId,
    text: line,
  });
}

function startCompanionManager() {
  if (companion) companion.stop();
  companion = new CompanionManager({
    userDataDir: app.getPath('userData'),
    getActiveCwd: () => getMiniCmdCwd(),
    getLiveContext: () => {
      let nextCalendarEvent = null;
      if (calendarManager && typeof calendarManager.getSnapshot === 'function') {
        try {
          const snap = calendarManager.getSnapshot();
          if (snap && snap.connected && snap.nextEvent) {
            nextCalendarEvent = snap.nextEvent;
          }
        } catch (_) {}
      }
      return { nextCalendarEvent };
    },
    onHubChange: () => {
      pushHubState();
      refreshTrayMenu();
    },
    onPomodoroTick: (pomo) => {
      pushPomodoroTick(pomo);
    },
    onPomodoroComplete: ({ finishedPhase, nextPhase, snapshot }) => {
      const { assistantName } = getActiveThemeInfo();
      const text = companion && typeof companion.composePomodoroDone === 'function'
        ? companion.composePomodoroDone({ finishedPhase, nextPhase })
        : (finishedPhase === 'focus'
          ? 'Sesi fokus selesai! Yuk istirahat sebentar dan minum air dulu ya.'
          : 'Istirahat selesai! Siap lanjut sesi fokus berikutnya?');
      emitMascotEvent({ type: 'pomodoro-done', text });
      showDesktopNotification({
        title: `${assistantName} — Pomodoro`,
        body: text,
        onClickTab: 'pomodoro',
      });
      pushPomodoroTick(snapshot);
      refreshTrayMenu();
    },
    onReminderFired: (rem) => {
      const text = `⏰ ${rem.title}`;
      if (!privacyMode && mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible()) {
        try { mascotWin.moveTop(); } catch (_) {}
      }
      emitMascotEvent({ type: 'reminder', text, reminderId: rem.id });
      refreshTrayMenu();
    },
    onCompanionMessage: ({ kind, text }) => {
      if (!text) return;
      if (kind === 'idle-nudge') {
        emitMascotEvent({ type: 'idle-nudge', text, sound: false });
      } else {
        let finalText = text;
        if (kind === 'greeting' && calendarManager) {
          const calSummary = calendarManager.getGreetingSummary();
          if (calSummary) finalText = `${text}\n${calSummary}`;
        }
        emitMascotEvent({ type: 'greeting', text: finalText });
      }
    },
  });
  companion.start();

  if (idleCompanionTimer) clearInterval(idleCompanionTimer);
  idleCompanionTimer = setInterval(() => {
    if (!companion || !config || config.companionGreetings === false) return;
    try {
      const idleSec = powerMonitor.getSystemIdleTime();
      const isBusy = currentState === 'thinking' || currentState === 'asking';
      syncAmbientMood(idleSec);
      companion.checkIdleCompanion(idleSec, {
        enabled: config.companionGreetings !== false,
        isBusy,
      });
    } catch (_) {
      // ignore
    }
  }, 5000);
}

function startCalendarManager() {
  if (calendarManager) calendarManager.stop();
  calendarManager = new GoogleCalendarManager({
    userDataDir: app.getPath('userData'),
    safeStorage,
    openExternal: (url) => {
      if (isValidHttpUrl(url)) shell.openExternal(url).catch(() => {});
    },
    onChange: () => {
      pushHubState();
      refreshTrayMenu();
    },
    onEventAlert: (ev, minutesLeft) => {
      const { assistantName } = getActiveThemeInfo();
      const clock = `${String(new Date(ev.startMs).getHours()).padStart(2, '0')}:${String(new Date(ev.startMs).getMinutes()).padStart(2, '0')}`;
      const whenTxt = minutesLeft <= 0 ? 'dimulai sekarang' : `dalam ${minutesLeft} menit (${clock})`;
      const text = `📅 ${ev.title} — ${whenTxt}`;
      if (!privacyMode && mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible()) {
        try { mascotWin.moveTop(); } catch (_) {}
      }
      emitMascotEvent({
        type: 'calendar-alert',
        text,
        meetLink: ev.meetLink || '',
        eventId: ev.id,
      });
      showDesktopNotification({
        title: `${assistantName} — Google Calendar`,
        body: text,
        onClickTab: 'calendar',
      });
    },
  });
  calendarManager.start();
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
      activePromptStepIndex = -1;
      cachedPromptsNavLabel = '';
      cachedPromptsPayload = null;
      setTimeout(() => {
        refreshPromptsCount({ emit: true });
      }, 150);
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
      const askMsg = item.isPermission ? 'Butuh konfirmasi izin!' : 'Ada pertanyaan nih!';
      setMascotState('asking', askMsg);
      const now = Date.now();
      if (now - lastNotifyAskMs > 2000) {
        lastNotifyAskMs = now;
        emitMascotEvent({ type: 'ask', text: askMsg });
      }
    },
    onResponseReceived: (item) => {
      trackWatcherConversation(item);
      clearDemoTimers();
      setMascotState('speaking', 'Respon baru!');
      if (terminalMode || (changesWin && !changesWin.isDestroyed())) {
        refreshGitChanges();
      }
      cachedPromptsPayload = null;
      refreshPromptsCount({ emit: true });
      if (terminalMode && miniCmd && miniCmd.hasSession) {
        if (promptsPrewarmTimer) clearTimeout(promptsPrewarmTimer);
        promptsPrewarmTimer = setTimeout(() => {
          promptsPrewarmTimer = null;
          if (terminalMode && miniCmd && miniCmd.hasSession) {
            getActiveTabPromptsPayload().catch(() => {});
          }
        }, 450);
      }
      const now = Date.now();
      if (!item.hasToolCalls && now - lastNotifyDoneMs > 2500) {
        lastNotifyDoneMs = now;
        const cnt = lastChangesSummary && lastChangesSummary.isRepo ? lastChangesSummary.totalCount : 0;
        const doneText = cnt > 0 ? `Selesai! ${cnt} file berubah` : 'Respon AGY selesai!';
        emitMascotEvent({ type: 'done', text: doneText });
      }
      if (speakReturnTimer) clearTimeout(speakReturnTimer);
      speakReturnTimer = setTimeout(() => {
        setMascotState('idle', '');
      }, 5500);
    },
    onFilesDetected: ({ conversationId, toolCalls, text, isSeed }) => {
      const ctx = getOutputsContext();
      if (conversationId) ctx.conversationId = conversationId;
      outputTracker.setContext(ctx);
      let anyChanged = false;
      const markUnread = !isSeed;
      if (Array.isArray(toolCalls)) {
        for (const tc of toolCalls) {
          if (outputTracker.ingestToolCall(tc, { baseCwd: ctx.cwd, conversationId, markUnread })) {
            anyChanged = true;
          }
        }
      }
      if (text) {
        if (outputTracker.ingestText(text, { baseCwd: ctx.cwd, conversationId, markUnread })) {
          anyChanged = true;
        }
      }
      if (!isSeed && conversationId) {
        if (outputTracker.scanArtifactDir(ctx.brainDirs, conversationId, { markUnread: true })) {
          anyChanged = true;
        }
      }
      if (anyChanged && !isSeed) {
        refreshOutputs({ autoShowStrip: true, forceEmit: true });
      }
    },
    onUsageUpdate: (usage) => {
      if (!usage) return;
      if (miniCmd && miniCmd.hasSession) {
        trackWatcherConversation(usage);
        emitTokenUsageToBubble(usage);
        const pct = Number(usage.contextPercent) || 0;
        const convKey = usage.conversationId || 'default';
        const prevLevel = tokenWarnedLevel.get(convKey) || 0;
        const nextLevel = pct >= 92 ? 92 : (pct >= 80 ? 80 : 0);
        if (nextLevel > prevLevel) {
          tokenWarnedLevel.set(convKey, nextLevel);
          emitMascotEvent({
            type: 'token-warn',
            text: `Context ${pct.toFixed(0)}% — klik untuk /compact`,
          });
        } else if (pct < 70 && prevLevel > 0) {
          tokenWarnedLevel.set(convKey, 0);
        }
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
  if (outputsWin && !outputsWin.isDestroyed()) outputsWin.setAlwaysOnTop(config.alwaysOnTop);
  if (hubWin && !hubWin.isDestroyed()) hubWin.setAlwaysOnTop(config.alwaysOnTop);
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
    mascotWin.setBounds({ x: Math.round(pos.x), y: Math.round(pos.y), width, height });
    mascotWin.show();
    if (terminalMode && !terminalFullscreen && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      terminalCustomPos = null;
      syncTerminalBounds();
    }
  }
}

function restartApp() {
  isQuitting = true;
  if (config && config.miniCmdAutoResume !== false) {
    let snap = null;
    if (terminalTabs.length > 0) {
      snap = buildTerminalTabsSnapshot({
        tabs: terminalTabs,
        activeTabId: activeTerminalTabId,
        openMiniCmd: Boolean(terminalMode),
        wasFullscreen: Boolean(terminalFullscreen),
        maxTabs: MAX_MINI_CMD_TABS,
      });
    } else if (pendingResumeAfterRestart) {
      snap = normalizeRestoredTabsSnapshot(pendingResumeAfterRestart, {
        defaultCwd: getMiniCmdCwd(),
        maxTabs: MAX_MINI_CMD_TABS,
      });
      if (snap) {
        snap.openMiniCmd = Boolean(terminalMode);
        snap.wasFullscreen = Boolean(terminalFullscreen);
        snap.savedAt = Date.now();
      }
    }
    config.pendingRestartSession = snap || null;
    if (config.miniCmdSessionPersist === 'always' && snap) {
      config.miniCmdSavedTabs = snap;
    }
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

function openMiniGameWindow(gameId = '') {
  const gameDir = path.join(APP_REPO_ROOT, 'mini-game');
  if (!fs.existsSync(gameDir)) {
    dialog.showErrorBox('MIKU MINI ARCADE', `Folder mini-game tidak ditemukan:\n${gameDir}`);
    return;
  }
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = gameId ? [gameDir, `--game=${gameId}`] : [gameDir];
    const child = spawn(process.execPath, args, {
      cwd: APP_REPO_ROOT,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  } catch (err) {
    console.error('[MiniGame] Failed to launch:', err);
    dialog.showErrorBox('MIKU MINI ARCADE', `Gagal membuka mini arcade:\n${err.message}`);
  }
}

function buildMenuTemplate() {
  const mascotVisible = mascotWin && !mascotWin.isDestroyed() && mascotWin.isVisible();
  const pendingChanges = lastChangesSummary && lastChangesSummary.isRepo ? lastChangesSummary.totalCount : 0;
  const pomoSnap = companion ? companion.getPomodoroSnapshot() : null;
  const hubSnap = companion ? companion.getHubSnapshot(getMiniCmdCwd()) : null;
  const calSnap = calendarManager ? calendarManager.getSnapshot() : null;
  const savedPresets = (hubSnap && Array.isArray(hubSnap.windowPresets)) ? hubSnap.windowPresets : [];
  const { assistantName } = getActiveThemeInfo();
  const pomoMenuLabel = pomoSnap && pomoSnap.status !== 'idle'
    ? `Pomodoro (${pomoSnap.status === 'paused' ? 'Jeda ' : ''}${String(Math.floor(pomoSnap.remainingSec / 60)).padStart(2, '0')}:${String(pomoSnap.remainingSec % 60).padStart(2, '0')})`
    : 'Pomodoro';
  const calMenuLabel = calSnap && calSnap.connected
    ? (calSnap.todayCount > 0
      ? `📅 Google Calendar — ${calSnap.todayCount} jadwal hari ini (Ctrl+Shift+K)`
      : '📅 Google Calendar — Terhubung (Ctrl+Shift+K)')
    : '📅 Google Calendar (Ctrl+Shift+K)';
  const hubBadgeParts = [];
  if (pomoSnap && pomoSnap.status !== 'idle') {
    hubBadgeParts.push(
      `🍅 ${pomoSnap.status === 'paused' ? 'Jeda ' : ''}${String(Math.floor(pomoSnap.remainingSec / 60)).padStart(2, '0')}:${String(pomoSnap.remainingSec % 60).padStart(2, '0')}`
    );
  }
  if (calSnap && calSnap.connected && calSnap.todayCount > 0) {
    hubBadgeParts.push(`📅 ${calSnap.todayCount}`);
  }
  const hubMenuLabel = hubBadgeParts.length > 0
    ? `📋 Companion Hub (${hubBadgeParts.join(' · ')})`
    : '📋 Companion Hub & Produktivitas';

  return [
    // 1. Interaksi Mao
    {
      label: `💬 Ngobrol sama ${assistantName}`,
      click: () => {
        if (companion) {
          companion.triggerCompanionChat();
          scheduleChatPrewarm(1800);
        }
      },
    },
    {
      label: `✨ Aksi & Ekspresi ${assistantName}`,
      submenu: [
        {
          label: `☀️ Sapa ${assistantName} (Kontekstual)`,
          click: () => {
            if (companion) companion.triggerContextualGreeting({ force: true });
          },
        },
        { type: 'separator' },
        { label: '👋 Lambaian Tangan', click: () => triggerMaoAction('wave') },
        { label: '😊 Angguk Ceria', click: () => triggerMaoAction('nod') },
        { label: '♪ Goyang Santai', click: () => triggerMaoAction('dance') },
        { type: 'separator' },
        { label: '🐇 Sihir Kelinci', click: () => triggerMaoAction('magic-rabbit') },
        { label: '💚 Sihir Hati Heal', click: () => triggerMaoAction('magic-heart') },
        { label: '💥 Sihir Gagal Lucu', click: () => triggerMaoAction('magic-fail') },
        { type: 'separator' },
        { label: '😳 Malu / Merona', click: () => triggerMaoAction('shy') },
        { label: '😤 Ngambek Lucu', click: () => triggerMaoAction('pout') },
        { label: '💤 Menguap / Ngantuk', click: () => triggerMaoAction('sleepy') },
      ],
    },
    {
      label: `🔊 Suara ${assistantName} (TTS + Lip-Sync)`,
      type: 'checkbox',
      checked: config.voiceEnabled !== false,
      click: (item) => {
        config.voiceEnabled = Boolean(item.checked);
        saveConfig(app.getPath('userData'), config);
        broadcastAvatarConfig();
        if (!config.voiceEnabled && mascotWin && !mascotWin.isDestroyed()) {
          mascotWin.webContents.send('miku:event', { type: 'voice-stop' });
        }
        refreshTrayMenu();
      },
    },
    { type: 'separator' },

    // 2. Produktivitas & Coding
    {
      label: terminalMode
        ? '💻 Sembunyikan Mini Terminal AGY (Ctrl+Shift+M)'
        : '💻 Buka Mini Terminal AGY (Ctrl+Shift+M)',
      click: () => toggleMiniCmd(),
    },
    ...(terminalMode
      ? [
          {
            label: terminalFullscreen ? '🗗 Keluar Fullscreen Mini CMD' : '🗖 Fullscreen Mini CMD',
            click: () => toggleMiniCmdFullscreen(),
          },
        ]
      : []),
    {
      label: hubMenuLabel,
      submenu: [
        {
          label: '📋 Buka Companion Hub (Ctrl+Shift+H)',
          click: () => openHubWindow(),
        },
        {
          label: calMenuLabel,
          click: () => openHubWindow({ tab: 'calendar' }),
        },
        {
          label: '📝 Quick Note & Todo (Ctrl+Shift+N)',
          click: () => openHubWindow({ tab: 'notes' }),
        },
        {
          label: '⏰ Pengingat & Alarm...',
          click: () => openHubWindow({ tab: 'reminders' }),
        },
        { type: 'separator' },
        {
          label: `🍅 ${pomoMenuLabel}`,
          submenu: [
            {
              label: pomoSnap && pomoSnap.status === 'running' ? '⏸ Jeda Pomodoro' : '▶ Mulai / Lanjutkan Pomodoro',
              click: () => { if (companion) companion.togglePomodoro(); },
            },
            {
              label: '☕ Mulai Istirahat (5m)',
              click: () => { if (companion) companion.startPomodoro('short_break'); },
            },
            {
              label: '↺ Reset Pomodoro',
              click: () => { if (companion) companion.resetPomodoro(); },
            },
            { type: 'separator' },
            {
              label: 'Buka Tab Pomodoro...',
              click: () => openHubWindow({ tab: 'pomodoro' }),
            },
          ],
        },
      ],
    },
    {
      label: pendingChanges > 0
        ? `🔀 Perubahan Git — ${pendingChanges} file (Ctrl+Shift+G)`
        : '🔀 Perubahan Git (Ctrl+Shift+G)',
      click: () => toggleChangesWindow(),
    },
    {
      label: '🖼️ Hasil Kerja / Preview File (Ctrl+Shift+V)',
      click: () => toggleOutputsWindow(),
    },
    {
      label: '🧭 Daftar Chat / Prompt (Ctrl+Shift+J)',
      click: () => { showPromptsMenu().catch(() => {}); },
    },
    {
      label: '🎙️ Notulen Meeting (Ctrl+Shift+L)',
      click: () => openNotulenWindow(),
    },
    { type: 'separator' },

    // 3. Tools & Hiburan
    {
      label: '🛠️ Tools & Workflow',
      submenu: [
        {
          label: '🔍 Quick Snip & OCR Offline (Ctrl+Shift+O)',
          click: () => startQuickSnip('ocr'),
        },
        {
          label: '📷 Snip Gambar ke Clipboard',
          click: () => startQuickSnip('image'),
        },
        { type: 'separator' },
        {
          label: '☕ Keep Awake (Cegah Windows Sleep)',
          type: 'checkbox',
          checked: isKeepAwakeActive(),
          click: () => toggleKeepAwake(),
        },
        { type: 'separator' },
        ...(savedPresets.length > 0
          ? savedPresets.slice(0, 8).map((p) => ({
              label: `▶ Pulihkan Layout: ${p.name}`,
              click: () => restoreSavedWindowPreset(p.id),
            }))
          : [{ label: '(Belum ada Workspace Preset)', enabled: false }]),
        { type: 'separator' },
        {
          label: 'Kelola Workspace Presets...',
          click: () => openHubWindow({ tab: 'workflow' }),
        },
      ],
    },
    {
      label: '🎮 Mini Arcade (Ctrl+Alt+G)',
      submenu: [
        {
          label: '🕹️ Buka Arcade Hub (Semua Game)',
          click: () => openMiniGameWindow(),
        },
        { type: 'separator' },
        {
          label: '🎹 Neon Rhythm 4K (D F J K)',
          click: () => openMiniGameWindow('rhythm'),
        },
        {
          label: '⌨️ Dev Typing Rush (WPM Trainer)',
          click: () => openMiniGameWindow('typing'),
        },
        {
          label: '🎵 Miku Beat Dash (Arcade)',
          click: () => openMiniGameWindow('beat-dash'),
        },
      ],
    },
    { type: 'separator' },

    // 4. Tampilan & Pengaturan
    {
      label: '🎭 Tampilan Mascot',
      submenu: [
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
          label: 'Ukuran Mascot',
          submenu: [
            { label: 'Kecil', type: 'radio', checked: config.mascotSize === 'small', click: () => applyMascotSize('small') },
            { label: 'Normal', type: 'radio', checked: config.mascotSize === 'normal', click: () => applyMascotSize('normal') },
            { label: 'Besar', type: 'radio', checked: config.mascotSize === 'large', click: () => applyMascotSize('large') },
          ],
        },
        {
          label: 'Selalu di Atas (Always on Top)',
          type: 'checkbox',
          checked: Boolean(config.alwaysOnTop),
          click: (item) => applyAlwaysOnTop(item.checked),
        },
        { type: 'separator' },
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
      ],
    },
    {
      label: privacyMode
        ? '🙈 Keluar Privacy Mode (Ctrl+Shift+B)'
        : '🙈 Privacy Mode / Boss Key (Ctrl+Shift+B)',
      type: 'checkbox',
      checked: Boolean(privacyMode),
      click: () => togglePrivacyMode(),
    },
    {
      label: '⚙️ Pengaturan Companion & Path AGY...',
      click: () => openSettingsWindow(),
    },
    { type: 'separator' },

    // 5. Sistem
    {
      label: '🛡️ Recovery & Rollback',
      submenu: [
        {
          label: 'Buka Panel Rollback & Checkpoint',
          click: () => openChangesWindow({ tab: 'rollback' }),
        },
        {
          label: 'Buat Checkpoint Cepat (Folder Aktif)',
          click: () => createQuickCheckpoint(),
        },
        {
          label: 'Buka CMD Fallback (Standar, Tanpa Dock)',
          click: () => {
            const r = openFallbackCmd();
            if (!r.ok) dialog.showErrorBox('Gagal Membuka CMD Fallback', r.error || 'Terjadi kesalahan.');
          },
        },
        { type: 'separator' },
        {
          label: config && config.lastKnownGoodAppCommit && config.lastKnownGoodAppCommit.shortHash
            ? `Rollback Miku ke Versi Stabil (${config.lastKnownGoodAppCommit.shortHash})`
            : 'Rollback Miku ke Versi Sebelumnya...',
          click: () => rollbackMikuCompanion(),
        },
      ],
    },
    {
      label: '🔄 Restart Miku Companion',
      click: () => restartApp(),
    },
    {
      label: '❌ Keluar',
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

function applyMiniCmdSize(sizeKey) {
  if (!MINI_CMD_SIZES[sizeKey]) return;
  config.miniCmdSize = sizeKey;
  saveConfig(app.getPath('userData'), config);
  if (terminalMode && !terminalFullscreen) {
    syncTerminalBounds({ focus: true });
  }
  if (latestHeaderPayload) {
    latestHeaderPayload = { ...latestHeaderPayload, miniCmdSize: sizeKey };
    if (bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
    }
  }
  refreshTrayMenu();
}

async function applyMiniCmdFontSize(nextSize) {
  const clamped = Math.max(10, Math.min(32, Math.round(Number(nextSize) || 16)));
  config.miniCmdFontSize = clamped;
  saveConfig(app.getPath('userData'), config);
  if (miniCmd && miniCmd.hasSession) {
    await miniCmd.setFontSize(clamped);
  }
  emitBubbleState();
  emitMascotEvent({ type: 'info', text: `🔎 Font terminal: ${clamped}px` });
  return { ok: true, fontSize: clamped };
}

function zoomMiniCmdFont(action) {
  const cur = (config && Number(config.miniCmdFontSize)) || 16;
  if (action === 'in') return applyMiniCmdFontSize(cur + 2);
  if (action === 'out') return applyMiniCmdFontSize(cur - 2);
  return applyMiniCmdFontSize(16);
}

async function copyMiniCmdOutput({ lastLines = 0 } = {}) {
  if (!miniCmd || !miniCmd.hasSession) return { ok: false, error: 'Mini CMD belum terbuka.' };
  const res = await miniCmd.readOutput({ lastLines });
  if (!res || !res.ok) return { ok: false, error: 'Gagal membaca output terminal.' };
  clipboard.writeText(res.text || '');
  const label = lastLines > 0 ? `${res.lineCount} baris terakhir` : `${res.lineCount} baris output`;
  emitMascotEvent({ type: 'celebrate', text: `📋 Disalin ${label} terminal!` });
  return { ok: true, lineCount: res.lineCount };
}

async function exportMiniCmdOutput() {
  if (!miniCmd || !miniCmd.hasSession) return { ok: false, error: 'Mini CMD belum terbuka.' };
  const res = await miniCmd.readOutput({ lastLines: 0 });
  if (!res || !res.ok) return { ok: false, error: 'Gagal membaca output terminal.' };
  const cwdName = (path.basename(getMiniCmdCwd()) || 'terminal').replace(/[^a-zA-Z0-9_-]+/g, '-');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const parent = (bubbleWin && !bubbleWin.isDestroyed()) ? bubbleWin : mascotWin;
  const pick = await dialog.showSaveDialog(parent, {
    title: 'Export Output Terminal ke .txt',
    defaultPath: path.join(getMiniCmdCwd(), `terminal-${cwdName}-${stamp}.txt`),
    filters: [{ name: 'Text File', extensions: ['txt', 'log'] }],
  });
  if (pick.canceled || !pick.filePath) return { canceled: true };
  fs.writeFileSync(pick.filePath, res.text || '', 'utf8');
  emitMascotEvent({ type: 'celebrate', text: `💾 Output diekspor ke ${path.basename(pick.filePath)}` });
  return { ok: true, path: pick.filePath, lineCount: res.lineCount };
}

async function setMiniCmdClickCursor(enabled) {
  const next = Boolean(enabled);
  config.miniCmdClickCursor = next;
  saveConfig(app.getPath('userData'), config);
  if (miniCmd && miniCmd.hasSession) {
    await miniCmd.setClickMoveCursor(next);
  }
  emitBubbleState();
  return { ok: true, enabled: next };
}

async function applyAgyPreset({ agyMode, agyEffort } = {}) {
  let changed = false;
  if (agyMode !== undefined && agyMode !== config.miniCmdAgyMode) {
    config.miniCmdAgyMode = ['auto', 'plan', 'accept-edits'].includes(agyMode) ? agyMode : '';
    changed = true;
  }
  if (agyEffort !== undefined && agyEffort !== config.miniCmdAgyEffort) {
    config.miniCmdAgyEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(agyEffort) ? agyEffort : '';
    changed = true;
  }
  if (!changed) return;
  saveConfig(app.getPath('userData'), config);
  if (terminalMode) {
    await openMiniCmdMode({
      restart: true,
      resume: config.miniCmdAutoResume !== false,
      continueLast: config.miniCmdAutoResume !== false,
    });
  } else if (latestHeaderPayload) {
    latestHeaderPayload = {
      ...latestHeaderPayload,
      agyMode: config.miniCmdAgyMode,
      agyEffort: config.miniCmdAgyEffort,
    };
    if (bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
    }
  }
}

async function switchMiniCmdCwd(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) return { canceled: true };
  recordRecentCwd(targetDir);
  if (terminalMode) {
    await openMiniCmdMode({ restart: true, cwd: targetDir });
  } else {
    config.miniCmdCwd = targetDir;
    saveConfig(app.getPath('userData'), config);
  }
  await refreshGitChanges({ forceEmit: true });
  pushHubState();
  return { canceled: false, path: targetDir };
}

async function pickMiniCmdCwdDialog(parentOverride = null) {
  const parent = parentOverride
    || ((changesWin && !changesWin.isDestroyed() && changesWin.isFocused())
      ? changesWin
      : (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible() ? bubbleWin : mascotWin));
  const res = await dialog.showOpenDialog(parent, {
    title: 'Pilih Folder Kerja untuk Mini Terminal & Git Changes',
    defaultPath: getMiniCmdCwd(),
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths[0]) return { canceled: true };
  return switchMiniCmdCwd(res.filePaths[0]);
}

function showCwdMenu(parentWin = null) {
  const win = parentWin || (bubbleWin && !bubbleWin.isDestroyed() ? bubbleWin : mascotWin);
  if (!win || win.isDestroyed()) return;
  const activeCwd = getMiniCmdCwd();
  const activeKey = normalizeCwdKey(activeCwd);
  const recent = (Array.isArray(config.miniCmdRecentCwds) ? config.miniCmdRecentCwds : [])
    .filter((p) => p && fs.existsSync(p));
  if (!recent.some((p) => normalizeCwdKey(p) === activeKey)) {
    recent.unshift(activeCwd);
  }

  const template = [
    { label: 'Folder Proyek Terakhir', enabled: false },
    ...recent.slice(0, 8).map((dir) => {
      const name = path.basename(dir) || dir;
      const shortPath = dir.length > 44 ? '…' + dir.slice(-42) : dir;
      return {
        label: `${name}  —  ${shortPath}`,
        type: 'radio',
        checked: normalizeCwdKey(dir) === activeKey,
        click: () => {
          if (normalizeCwdKey(dir) !== activeKey) {
            switchMiniCmdCwd(dir);
          }
        },
      };
    }),
    { type: 'separator' },
    {
      label: 'Pilih Folder Lain... (Browse)',
      click: () => pickMiniCmdCwdDialog(win),
    },
    {
      label: 'Buka Folder di Tab Baru...',
      enabled: terminalTabs.length < MAX_MINI_CMD_TABS,
      click: async () => {
        const res = await dialog.showOpenDialog(win, {
          title: 'Pilih Folder untuk Tab Mini CMD Baru',
          defaultPath: getMiniCmdCwd(),
          properties: ['openDirectory'],
        });
        if (!res.canceled && res.filePaths[0]) {
          await createMiniCmdTab({ cwd: res.filePaths[0], newSession: true });
        }
      },
    },
    ...(recent.length > 1
      ? [
          {
            label: 'Bersihkan Riwayat Folder',
            click: () => {
              config.miniCmdRecentCwds = [activeCwd];
              saveConfig(app.getPath('userData'), config);
            },
          },
        ]
      : []),
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
}

function showSessionsMenu(parentWin = null) {
  const win = parentWin || (bubbleWin && !bubbleWin.isDestroyed() ? bubbleWin : mascotWin);
  if (!win || win.isDestroyed()) return;
  const sessions = watcher ? watcher.listRecentConversations(12) : [];
  const activeId = activeConversationId || '';

  const template = [
    { label: 'Riwayat Sesi Chat AGY', enabled: false },
    {
      label: '+ Tab Baru (Chat Baru)',
      enabled: terminalTabs.length < MAX_MINI_CMD_TABS,
      click: () => createMiniCmdTab({ newSession: true }),
    },
    {
      label: '↻ Chat Baru di Tab Ini',
      click: () => openMiniCmdMode({ tabId: activeTerminalTabId, restart: true, newSession: true }),
    },
    ...(sessions.length > 0
      ? [
          {
            label: 'Buka Riwayat di Tab Baru',
            enabled: terminalTabs.length < MAX_MINI_CMD_TABS,
            submenu: sessions.map((s) => ({
              label: `${s.title}  (${formatRelativeTime(s.mtimeMs)})`.replace(/&/g, '&&'),
              click: () => createMiniCmdTab({
                newSession: false,
                resume: true,
                conversationId: s.id,
              }),
            })),
          },
        ]
      : []),
    { type: 'separator' },
  ];

  if (sessions.length === 0) {
    template.push({ label: '(Belum ada riwayat percakapan)', enabled: false });
  } else {
    for (const s of sessions) {
      const timeTag = formatRelativeTime(s.mtimeMs);
      const label = `${s.title}  (${timeTag})`;
      template.push({
        label: label.replace(/&/g, '&&'),
        type: 'radio',
        checked: Boolean(activeId && activeId === s.id),
        click: () => {
          openMiniCmdMode({
            tabId: activeTerminalTabId,
            restart: true,
            resume: true,
            conversationId: s.id,
          });
        },
      });
    }
  }

  Menu.buildFromTemplate(template).popup({ window: win });
}

function showNewTabMenu(parentWin = null) {
  const win = parentWin || (bubbleWin && !bubbleWin.isDestroyed() ? bubbleWin : mascotWin);
  if (!win || win.isDestroyed()) return;
  const canAdd = terminalTabs.length < MAX_MINI_CMD_TABS;
  const template = [
    {
      label: '✦ Tab AGY Baru (Ctrl+Shift+T)',
      enabled: canAdd,
      click: () => createMiniCmdTab({ shellType: 'agy', newSession: true }),
    },
    {
      label: '❯_ Tab PowerShell Baru',
      enabled: canAdd,
      click: () => createMiniCmdTab({ shellType: 'powershell', newSession: true }),
    },
    {
      label: '>_ Tab CMD Baru',
      enabled: canAdd,
      click: () => createMiniCmdTab({ shellType: 'cmd', newSession: true }),
    },
    { type: 'separator' },
    {
      label: 'Buka Folder di Tab Baru...',
      enabled: canAdd,
      click: async () => {
        const res = await dialog.showOpenDialog(win, {
          title: 'Pilih Folder untuk Tab Mini CMD Baru',
          defaultPath: getMiniCmdCwd(),
          properties: ['openDirectory'],
        });
        if (!res.canceled && res.filePaths[0]) {
          await createMiniCmdTab({ cwd: res.filePaths[0], shellType: 'agy', newSession: true });
        }
      },
    },
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
}

function showTabContextMenu(parentWin = null, tabId = '') {
  const win = parentWin || (bubbleWin && !bubbleWin.isDestroyed() ? bubbleWin : mascotWin);
  if (!win || win.isDestroyed()) return;
  const target = (tabId && terminalTabs.find((t) => t.id === tabId)) || getActiveTerminalTab();
  if (!target) return;
  const canAdd = terminalTabs.length < MAX_MINI_CMD_TABS;
  const template = [
    {
      label: 'Ganti Nama Tab',
      click: () => {
        if (bubbleWin && !bubbleWin.isDestroyed()) {
          bubbleWin.focus();
          bubbleWin.webContents.send('bubble:tab-rename', target.id);
        }
      },
    },
    {
      label: 'Duplikat Tab',
      enabled: canAdd,
      click: () => duplicateMiniCmdTab(target.id),
    },
    { type: 'separator' },
    {
      label: '✦ Tab AGY Baru',
      enabled: canAdd,
      click: () => createMiniCmdTab({ shellType: 'agy', newSession: true }),
    },
    {
      label: '❯_ Tab PowerShell Baru',
      enabled: canAdd,
      click: () => createMiniCmdTab({ shellType: 'powershell', newSession: true }),
    },
    {
      label: '>_ Tab CMD Baru',
      enabled: canAdd,
      click: () => createMiniCmdTab({ shellType: 'cmd', newSession: true }),
    },
    { type: 'separator' },
    {
      label: 'Tutup Tab Ini (Ctrl+Shift+W)',
      click: () => closeMiniCmdTab(target.id),
    },
    {
      label: 'Tutup Tab Lainnya',
      enabled: terminalTabs.length > 1,
      click: () => closeOtherMiniCmdTabs(target.id),
    },
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
}

function showToolsMenu(parentWin = null) {
  const win = parentWin || (bubbleWin && !bubbleWin.isDestroyed() ? bubbleWin : mascotWin);
  if (!win || win.isDestroyed()) return;
  const curSize = config.miniCmdSize || 'normal';
  const curMode = config.miniCmdAgyMode || '';
  const curEffort = config.miniCmdAgyEffort || '';

  const template = [
    { label: 'Quick Prompts (Kirim ke Mini CMD)', enabled: false },
    ...QUICK_PROMPTS.map((item) =>
      item.type === 'separator'
        ? { type: 'separator' }
        : {
            label: item.label,
            enabled: Boolean(miniCmd && miniCmd.hasSession),
            click: async () => {
              if (!terminalMode) await openMiniCmdMode();
              if (miniCmd && miniCmd.hasSession) {
                await miniCmd.sendText(item.text, { submit: item.submit !== false });
              }
            },
          }
    ),
    { type: 'separator' },
    {
      label: 'Tab Baru (Ctrl+Shift+T)',
      enabled: terminalTabs.length < MAX_MINI_CMD_TABS,
      click: () => createMiniCmdTab({ newSession: true }),
    },
    {
      label: 'Tab PowerShell Baru',
      enabled: terminalTabs.length < MAX_MINI_CMD_TABS,
      click: () => createMiniCmdTab({ shellType: 'powershell', newSession: true }),
    },
    {
      label: 'Tab CMD Baru',
      enabled: terminalTabs.length < MAX_MINI_CMD_TABS,
      click: () => createMiniCmdTab({ shellType: 'cmd', newSession: true }),
    },
    { type: 'separator' },
    {
      label: 'Quick Snip OCR → Terminal',
      click: () => startQuickSnip('ocr-cmd'),
    },
    {
      label: 'Quick Snip Gambar → Terminal',
      click: () => startQuickSnip('image-cmd'),
    },
    {
      label: 'Voice Input (Ctrl+Alt+M)',
      enabled: Boolean(miniCmd && miniCmd.hasSession),
      click: () => toggleMiniCmdVoice(),
    },
    {
      label: 'Cari Teks di Terminal (Ctrl+F)',
      enabled: Boolean(miniCmd && miniCmd.hasSession),
      click: () => openMiniCmdSearch(),
    },
    {
      label: '🖼️ Hasil Kerja / Preview File (Ctrl+Shift+V)',
      click: () => toggleOutputsWindow(),
    },
    {
      label: '🧭 Daftar Chat / Prompt (Ctrl+Shift+J)',
      click: () => { showPromptsMenu().catch(() => {}); },
    },
    {
      label: 'Restart AGY (Lanjutkan Chat Terakhir)',
      click: () => openMiniCmdMode({ restart: true, resume: true, continueLast: true }),
    },
    { type: 'separator' },
    {
      label: 'Ukuran Mini CMD',
      submenu: [
        ...Object.entries(MINI_CMD_SIZES).map(([key, info]) => ({
          label: info.label,
          type: 'radio',
          checked: curSize === key,
          click: () => applyMiniCmdSize(key),
        })),
        { type: 'separator' },
        {
          label: 'Reset Posisi Mini CMD',
          click: () => {
            terminalCustomPos = null;
            config.miniCmdCustomPos = null;
            saveConfig(app.getPath('userData'), config);
            if (terminalMode && !terminalFullscreen) syncTerminalBounds({ focus: true });
          },
        },
      ],
    },
    {
      label: `Ukuran Font (${(config && Number(config.miniCmdFontSize)) || 16}px)`,
      submenu: [
        { label: 'Perbesar Font (Ctrl++)', click: () => zoomMiniCmdFont('in') },
        { label: 'Perkecil Font (Ctrl+-)', click: () => zoomMiniCmdFont('out') },
        { label: 'Reset Font 16px (Ctrl+0)', click: () => zoomMiniCmdFont('reset') },
      ],
    },
    {
      label: 'Output Terminal',
      enabled: Boolean(miniCmd && miniCmd.hasSession),
      submenu: [
        { label: 'Salin Semua Output', click: () => copyMiniCmdOutput({ lastLines: 0 }) },
        { label: 'Salin 100 Baris Terakhir', click: () => copyMiniCmdOutput({ lastLines: 100 }) },
        { type: 'separator' },
        { label: 'Export Output ke .txt...', click: () => exportMiniCmdOutput() },
      ],
    },
    {
      label: 'Klik Mouse Pindah Kursor Input',
      type: 'checkbox',
      checked: config ? config.miniCmdClickCursor !== false : true,
      click: (item) => setMiniCmdClickCursor(item.checked),
    },
    {
      label: `Mode AGY${curMode ? ` (${curMode})` : ''}`,
      submenu: [
        { label: 'Default (AGY)', type: 'radio', checked: curMode === '', click: () => applyAgyPreset({ agyMode: '' }) },
        { label: 'Auto', type: 'radio', checked: curMode === 'auto', click: () => applyAgyPreset({ agyMode: 'auto' }) },
        { label: 'Plan', type: 'radio', checked: curMode === 'plan', click: () => applyAgyPreset({ agyMode: 'plan' }) },
        { label: 'Accept Edits', type: 'radio', checked: curMode === 'accept-edits', click: () => applyAgyPreset({ agyMode: 'accept-edits' }) },
      ],
    },
    {
      label: `Effort AGY${curEffort ? ` (${curEffort})` : ''}`,
      submenu: [
        { label: 'Default (AGY)', type: 'radio', checked: curEffort === '', click: () => applyAgyPreset({ agyEffort: '' }) },
        { label: 'Low', type: 'radio', checked: curEffort === 'low', click: () => applyAgyPreset({ agyEffort: 'low' }) },
        { label: 'Medium', type: 'radio', checked: curEffort === 'medium', click: () => applyAgyPreset({ agyEffort: 'medium' }) },
        { label: 'High', type: 'radio', checked: curEffort === 'high', click: () => applyAgyPreset({ agyEffort: 'high' }) },
        { label: 'Max', type: 'radio', checked: curEffort === 'max', click: () => applyAgyPreset({ agyEffort: 'max' }) },
      ],
    },
  ];

  Menu.buildFromTemplate(template).popup({ window: win });
}

function createTray(icon) {
  tray = new Tray(icon);
  tray.setToolTip('MIKU Anime Companion & Mini CMD untuk AGY CLI (Ctrl+Shift+M)');
  refreshTrayMenu();
  tray.on('click', () => {
    if (privacyMode) {
      tray.popUpContextMenu();
    } else {
      toggleMiniCmd();
    }
  });
}

function setupIPC() {
  ipcMain.handle('miku:get-sprites', () => getSpriteUrls());
  ipcMain.handle('miku:get-avatar-config', () => getAvatarConfigPayload());

  ipcMain.on('minicmd:toggle', () => toggleMiniCmd());
  ipcMain.on('minicmd:hide', () => hideMiniCmd());
  ipcMain.handle('minicmd:open', (_, opts) => openMiniCmdMode(opts || {}));
  ipcMain.handle('minicmd:tab-new', (_, opts) => createMiniCmdTab(opts || {}));
  ipcMain.handle('minicmd:tab-switch', (_, tabId) => switchMiniCmdTab(String(tabId || '')));
  ipcMain.handle('minicmd:tab-switch-index', (_, index) => switchMiniCmdTabByIndex(Number(index)));
  ipcMain.handle('minicmd:tab-rename', (_, payload) => {
    const tabId = payload && typeof payload.tabId === 'string' ? payload.tabId : '';
    const title = payload && typeof payload.title === 'string' ? payload.title : '';
    return renameMiniCmdTab(tabId, title);
  });
  ipcMain.handle('minicmd:tab-close', (_, tabId) => closeMiniCmdTab(String(tabId || '')));
  ipcMain.handle('minicmd:tab-cycle', (_, delta) => cycleMiniCmdTab(Number(delta) || 1));
  ipcMain.on('minicmd:show-new-tab-menu', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    showNewTabMenu(win);
  });
  ipcMain.on('minicmd:show-tab-menu', (e, tabId) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    showTabContextMenu(win, String(tabId || ''));
  });
  ipcMain.handle('minicmd:drop-files', (_, paths) => sendDroppedFilesToMiniCmd(paths));
  ipcMain.handle('minicmd:send-ocr', (_, text) => sendOcrTextToMiniCmd(text));
  ipcMain.handle('minicmd:pick-cwd', () => pickMiniCmdCwdDialog());
  ipcMain.on('minicmd:show-cwd-menu', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    showCwdMenu(win);
  });
  ipcMain.on('minicmd:show-sessions-menu', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    showSessionsMenu(win);
  });
  ipcMain.on('minicmd:show-tools-menu', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    showToolsMenu(win);
  });
  ipcMain.handle('minicmd:send-text', async (_, payload) => {
    const text = payload && typeof payload.text === 'string' ? payload.text : '';
    const submit = payload && payload.submit !== false;
    if (!text) return { ok: false };
    if (!terminalMode) await openMiniCmdMode();
    if (!miniCmd || !miniCmd.hasSession) return { ok: false };
    return miniCmd.sendText(text, { submit });
  });
  ipcMain.handle('minicmd:search-open', () => openMiniCmdSearch());
  ipcMain.handle('minicmd:search-close', () => closeMiniCmdSearch({ focusCmd: true }));
  ipcMain.handle('minicmd:search', (_, payload) => {
    if (!miniCmd || !miniCmd.hasSession) return { ok: false, alive: false, count: 0, index: -1 };
    const query = payload && typeof payload.query === 'string' ? payload.query : '';
    const caseSensitive = Boolean(payload && payload.caseSensitive);
    const regex = Boolean(payload && payload.regex);
    return miniCmd.search(query, { caseSensitive, regex });
  });
  ipcMain.handle('minicmd:search-nav', (_, delta) => {
    if (!miniCmd || !miniCmd.hasSession) return { ok: false, alive: false, count: 0, index: -1 };
    return miniCmd.navigateSearch(Number(delta) || 1);
  });
  ipcMain.handle('minicmd:search-clear', () => {
    if (!miniCmd || !miniCmd.hasSession) return { ok: true, alive: false };
    return miniCmd.clearSearch();
  });
  ipcMain.handle('minicmd:voice-open', () => openMiniCmdVoice({ autoStart: true }));
  ipcMain.handle('minicmd:voice-toggle', () => toggleMiniCmdVoice());
  ipcMain.handle('minicmd:voice-close', () => closeMiniCmdVoice({ focusCmd: true }));
  ipcMain.handle('minicmd:voice-env', () => ({
    ...ensureVoiceInputManager().getEnvironment(),
    lang: (config && config.miniCmdVoiceLang) || 'id',
    autoSubmit: Boolean(config && config.miniCmdVoiceAutoSubmit),
  }));
  ipcMain.handle('minicmd:voice-set-prefs', (_, partial) => {
    if (partial && typeof partial === 'object') {
      if (['id', 'en', 'auto'].includes(partial.lang)) {
        config.miniCmdVoiceLang = partial.lang;
      }
      if (typeof partial.autoSubmit === 'boolean') {
        config.miniCmdVoiceAutoSubmit = partial.autoSubmit;
      }
      saveConfig(app.getPath('userData'), config);
      emitBubbleState();
    }
    return {
      ok: true,
      lang: (config && config.miniCmdVoiceLang) || 'id',
      autoSubmit: Boolean(config && config.miniCmdVoiceAutoSubmit),
    };
  });
  ipcMain.handle('minicmd:voice-transcribe', async (_, payload) => {
    const p = payload || {};
    const lang = ['id', 'en', 'auto'].includes(p.language) ? p.language : ((config && config.miniCmdVoiceLang) || 'id');
    const autoSubmit = typeof p.autoSubmit === 'boolean' ? p.autoSubmit : Boolean(config && config.miniCmdVoiceAutoSubmit);
    const model = (config && config.miniCmdVoiceModel) || 'small';
    const sampleRate = Number(p.sampleRate) || 16000;
    const res = await ensureVoiceInputManager().transcribePcm(p.pcmBytes, { sampleRate, language: lang, model });
    if (!res || !res.ok) {
      return {
        ok: false,
        text: '',
        needsWhisper: Boolean(res && res.needsWhisper),
        engine: (res && res.engine) || 'none',
        warning: (res && res.warning) || '',
        error: (res && res.error) || 'Gagal mentranskrip suara.',
      };
    }
    const cleanText = normalizeOcrTextForTerminal(res.text || '');
    if (!cleanText) {
      return {
        ok: false,
        text: '',
        engine: res.engine,
        warning: res.warning || '',
        error: res.warning || 'Tidak ada ucapan terdeteksi — coba bicara lebih dekat ke mikrofon.',
      };
    }
    await closeMiniCmdVoice({ focusCmd: true });
    if (miniCmd && miniCmd.hasSession) {
      await miniCmd.sendText(cleanText, { submit: autoSubmit });
    }
    const snippet = cleanText.length > 38 ? cleanText.slice(0, 36) + '…' : cleanText;
    emitMascotEvent({ type: 'celebrate', text: `🎤 "${snippet}"` });
    return {
      ok: true,
      text: cleanText,
      engine: res.engine,
      warning: res.warning || '',
    };
  });
  ipcMain.handle('minicmd:voice-install-whisper', async () => {
    try {
      const mgr = ensureNotulenManager();
      const res = await mgr.installWhisper();
      ensureVoiceInputManager().invalidateEnv();
      const env = ensureVoiceInputManager().getEnvironment({ forceRefresh: true });
      return { ok: Boolean(res && res.ok), env, error: (res && res.error) || '' };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Gagal memasang faster-whisper.' };
    }
  });
  ipcMain.handle('minicmd:zoom-font', (_, action) => zoomMiniCmdFont(String(action || 'reset')));
  ipcMain.handle('minicmd:copy-output', (_, opts) => copyMiniCmdOutput(opts || {}));
  ipcMain.handle('minicmd:export-output', () => exportMiniCmdOutput());
  ipcMain.handle('minicmd:set-click-cursor', (_, enabled) => setMiniCmdClickCursor(enabled));

  ipcMain.on('changes:toggle', () => toggleChangesWindow());
  ipcMain.on('changes:close', () => {
    if (changesWin && !changesWin.isDestroyed()) changesWin.close();
  });

  // Output Files & In-App Preview Window
  ipcMain.handle('outputs:open', (_, payload) => {
    const filePath = payload && typeof payload === 'object' ? payload.filePath : payload;
    return openOutputsWindow({ filePath: String(filePath || '') });
  });
  ipcMain.on('outputs:toggle', () => toggleOutputsWindow());
  ipcMain.on('outputs:close', () => {
    if (outputsWin && !outputsWin.isDestroyed()) outputsWin.close();
  });
  ipcMain.handle('outputs:list', (_, payload) => {
    const rescan = Boolean(payload && payload.rescan);
    const shouldScanWorkspace = rescan || !outputsInitialized;
    outputsInitialized = true;
    const snap = refreshOutputs({ scanWorkspace: shouldScanWorkspace, scanArtifacts: true, forceEmit: false });
    return { ok: true, ...buildOutputsPayload(snap) };
  });
  ipcMain.handle('outputs:read-preview', (_, payload) => {
    const filePath = payload && typeof payload === 'object' ? payload.filePath : payload;
    const target = String(filePath || '');
    const ctx = getOutputsContext();
    outputTracker.setContext(ctx);
    const res = outputTracker.readPreview(target);
    if (res && res.ok && outputTracker.markRead(target)) {
      refreshOutputs({ autoShowStrip: false, forceEmit: true });
    }
    return res;
  });
  ipcMain.handle('outputs:copy-image', (_, payload) => {
    const filePath = payload && typeof payload === 'object' ? payload.filePath : payload;
    if (!filePath || typeof filePath !== 'string') return { ok: false, error: 'Path tidak valid.' };
    const resolved = path.resolve(filePath);
    if (!outputTracker.isAllowedPath(resolved) || !fs.existsSync(resolved)) {
      return { ok: false, error: 'File tidak diizinkan atau tidak ditemukan.' };
    }
    try {
      const img = nativeImage.createFromPath(resolved);
      if (img.isEmpty()) return { ok: false, error: 'Gagal memuat gambar ke clipboard.' };
      clipboard.writeImage(img);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('outputs:copy-text', (_, payload) => {
    const text = payload && typeof payload === 'object' ? payload.text : payload;
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });
  ipcMain.handle('outputs:open-external', async (_, payload) => {
    const filePath = payload && typeof payload === 'object' ? payload.filePath : payload;
    if (!filePath || typeof filePath !== 'string') return { ok: false, error: 'Path tidak valid.' };
    const resolved = path.resolve(filePath);
    if (!outputTracker.isAllowedPath(resolved) || !fs.existsSync(resolved)) {
      return { ok: false, error: 'File tidak diizinkan atau tidak ditemukan.' };
    }
    const err = await shell.openPath(resolved);
    return err ? { ok: false, error: err } : { ok: true };
  });
  ipcMain.on('outputs:reveal', (_, payload) => {
    const filePath = payload && typeof payload === 'object' ? payload.filePath : payload;
    if (!filePath || typeof filePath !== 'string') return;
    const resolved = path.resolve(filePath);
    if (!outputTracker.isAllowedPath(resolved)) return;
    if (fs.existsSync(resolved)) {
      shell.showItemInFolder(resolved);
    } else {
      const parentDir = path.dirname(resolved);
      if (fs.existsSync(parentDir)) shell.openPath(parentDir);
    }
  });
  ipcMain.on('outputs:dismiss-strip', () => {
    if (!outputsStripVisible) return;
    outputsStripVisible = false;
    emitBubbleState();
    if (terminalMode) syncTerminalBounds({ focus: false });
  });
  ipcMain.handle('outputs:mark-all-read', () => {
    outputTracker.markAllRead();
    refreshOutputs({ autoShowStrip: false, forceEmit: true });
    return { ok: true };
  });

  // Prompt Jump / Chat Navigator dropdown
  ipcMain.on('prompts:show-menu', (evt, anchor) => {
    const win = BrowserWindow.fromWebContents(evt.sender) || bubbleWin || mascotWin;
    showPromptsMenu(win, anchor).catch(() => {});
  });
  ipcMain.handle('prompts:step', (_, payload) => {
    const raw = payload && typeof payload === 'object' ? Number(payload.delta) : Number(payload);
    return stepActiveTabPrompt(raw > 0 ? 1 : -1);
  });
  ipcMain.handle('prompts:scroll-bottom', async (_, payload) => {
    if (!miniCmd || !miniCmd.hasSession) return { ok: false, scrolled: false };
    const res = await miniCmd.scrollToBottom();
    clearPromptFeedbackTimer();
    activePromptStepIndex = -1;
    cachedPromptsNavLabel = '';
    emitBubbleState();
    if (payload && payload.focusTerminal && terminalMode) {
      syncTerminalBounds({ focus: true });
    }
    return res;
  });
  ipcMain.handle('changes:get-status', () => refreshGitChanges({ forceEmit: true }));
  ipcMain.handle('changes:get-diff', (_, payload) => {
    const { filePath, status } = payload || {};
    return getFileDiff(getMiniCmdCwd(), filePath, { status });
  });
  ipcMain.handle('changes:stage-file', async (_, filePath) => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      return await stageGitFile(getMiniCmdCwd(), filePath);
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:unstage-file', async (_, filePath) => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      return await unstageGitFile(getMiniCmdCwd(), filePath);
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:stage-all', async () => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      return await stageAllGitFiles(getMiniCmdCwd());
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:unstage-all', async () => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      return await unstageAllGitFiles(getMiniCmdCwd());
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:discard-file', async (_, payload) => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      const { filePath, status } = payload || {};
      return await discardGitFile(getMiniCmdCwd(), filePath, { status });
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:generate-commit-msg', () => generateCommitMessage(getMiniCmdCwd()));
  ipcMain.handle('changes:commit', async (_, payload) => {
    if (gitActionBusy) {
      return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    }
    gitActionBusy = true;
    try {
      const res = await commitGitChanges(getMiniCmdCwd(), payload || {});
      if (res && res.ok) {
        emitMascotEvent({
          type: 'celebrate',
          text: res.pushed ? 'Commit & Push berhasil! ✨' : 'Commit berhasil! ✨',
        });
      }
      return res;
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('minicmd:open-fallback', () => openFallbackCmd());
  ipcMain.handle('changes:get-rollback-history', () => getRollbackHistory(getMiniCmdCwd()));
  ipcMain.handle('changes:get-rollback-preview', (_, payload) => getRollbackPreview(getMiniCmdCwd(), payload || {}));
  ipcMain.handle('changes:create-checkpoint', async (_, payload) => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      const res = await createCheckpoint(getMiniCmdCwd(), payload || {});
      if (res && res.ok) {
        emitMascotEvent({ type: 'celebrate', text: 'Checkpoint tersimpan aman! ✨' });
      }
      return res;
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:restore-checkpoint', async (_, payload) => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      const res = await restoreCheckpoint(getMiniCmdCwd(), payload || {});
      if (res && res.ok) {
        emitMascotEvent({ type: 'celebrate', text: 'Checkpoint berhasil dipulihkan!' });
      }
      return res;
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:delete-checkpoint', async (_, payload) => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      return await deleteCheckpoint(getMiniCmdCwd(), payload || {});
    } finally {
      gitActionBusy = false;
      await refreshGitChanges({ forceEmit: true });
    }
  });
  ipcMain.handle('changes:rollback-commit', async (_, payload) => {
    if (gitActionBusy) return { ok: false, error: 'Operasi Git lain sedang berjalan.' };
    gitActionBusy = true;
    try {
      const res = await rollbackToCommit(getMiniCmdCwd(), payload || {});
      if (res && res.ok) {
        emitMascotEvent({ type: 'celebrate', text: `Rollback ke ${res.shortHash || 'commit'} selesai!` });
      }
      return res;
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
      const res = await pushGitChanges(getMiniCmdCwd());
      if (res && res.ok) {
        emitMascotEvent({
          type: 'celebrate',
          text: 'Push ke remote berhasil! ✨',
        });
      }
      return res;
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
        tabId: activeTerminalTabId,
        restart: true,
        autoYes: next,
        resume: config.miniCmdAutoResume !== false,
        continueLast: config.miniCmdAutoResume !== false,
      });
    }
    return { ok: true, autoYes: next };
  });
  ipcMain.handle('minicmd:set-remote-control', async (_, enabled) => {
    const next = Boolean(enabled);
    config.miniCmdRemoteControl = next;
    saveConfig(app.getPath('userData'), config);
    if (terminalMode) {
      return openMiniCmdMode({
        tabId: activeTerminalTabId,
        restart: true,
        remoteControl: next,
        resume: config.miniCmdAutoResume !== false,
        continueLast: config.miniCmdAutoResume !== false,
      });
    }
    return { ok: true, remoteControl: next };
  });
  ipcMain.handle('minicmd:toggle-fullscreen', () => toggleMiniCmdFullscreen());
  ipcMain.on('minicmd:drag', (_, { dx, dy }) => {
    if (!terminalMode || terminalFullscreen || !bubbleWin || bubbleWin.isDestroyed()) return;
    const b = bubbleWin.getBounds();
    terminalCustomPos = { x: b.x + Math.round(dx || 0), y: b.y + Math.round(dy || 0) };
    syncTerminalBounds();
  });
  ipcMain.on('minicmd:drag-end', () => {
    if (!terminalCustomPos) return;
    config.miniCmdCustomPos = { x: terminalCustomPos.x, y: terminalCustomPos.y };
    saveConfig(app.getPath('userData'), config);
  });

  ipcMain.on('miku:move-mascot', (_, { x, y }) => {
    if (!mascotWin || mascotWin.isDestroyed()) return;
    const { width, height } = getMascotDimensions();
    mascotWin.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
    if (terminalMode && !terminalFullscreen && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      terminalCustomPos = null;
      syncTerminalBounds();
    }
  });

  ipcMain.on('miku:save-mascot-pos', () => {
    if (!mascotWin || mascotWin.isDestroyed()) return;
    const [x, y] = mascotWin.getPosition();
    config.mascotPos = { x, y };
    if (terminalCustomPos === null && config.miniCmdCustomPos) {
      config.miniCmdCustomPos = null;
    }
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

  ipcMain.handle('bubble:get-data', () => buildBubblePayload());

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
    const prevCmdSize = config.miniCmdSize;
    const prevAgyMode = config.miniCmdAgyMode;
    const prevAgyEffort = config.miniCmdAgyEffort;
    const prevBrainDir = config.agyBrainDir;
    const prevAvatarMode = config.avatarMode;
    const prevLive2dPath = config.live2dModelPath;
    const prevEyeTracking = config.eyeTracking;
    const prevNotifySound = config.notifySound;
    const prevNotifyBubble = config.notifyBubble;
    const prevVoiceEnabled = config.voiceEnabled;
    const prevVoicePreset = config.voicePreset;
    const prevVoiceCustomStylePath = config.voiceCustomStylePath;
    const prevVoiceVolume = config.voiceVolume;
    const prevLaunchAtLogin = config.launchAtLogin;
    config = { ...config, ...partial };
    saveConfig(app.getPath('userData'), config);

    if (partial.alwaysOnTop !== undefined && partial.alwaysOnTop !== prevAlwaysOnTop) {
      applyAlwaysOnTop(partial.alwaysOnTop);
    }
    if (partial.mascotSize !== undefined && partial.mascotSize !== prevSize) {
      applyMascotSize(partial.mascotSize);
    }
    if (partial.miniCmdSize !== undefined && partial.miniCmdSize !== prevCmdSize) {
      applyMiniCmdSize(partial.miniCmdSize);
    }
    if (
      (partial.miniCmdAgyMode !== undefined && partial.miniCmdAgyMode !== prevAgyMode) ||
      (partial.miniCmdAgyEffort !== undefined && partial.miniCmdAgyEffort !== prevAgyEffort)
    ) {
      if (latestHeaderPayload) {
        latestHeaderPayload = {
          ...latestHeaderPayload,
          agyMode: config.miniCmdAgyMode || '',
          agyEffort: config.miniCmdAgyEffort || '',
        };
        if (bubbleWin && !bubbleWin.isDestroyed()) {
          bubbleWin.webContents.send('bubble:update', latestHeaderPayload);
        }
      }
    }
    if (partial.launchAtLogin !== undefined && partial.launchAtLogin !== prevLaunchAtLogin) {
      applyLaunchAtLogin(partial.launchAtLogin);
    }
    if (partial.agyBrainDir !== undefined && partial.agyBrainDir !== prevBrainDir && watcher) {
      const resolved = resolveBrainDirs(config);
      watcher.setDirs(resolved.dirs);
    }
    if (
      partial.avatarMode !== prevAvatarMode ||
      partial.live2dModelPath !== prevLive2dPath ||
      partial.eyeTracking !== prevEyeTracking ||
      partial.notifySound !== prevNotifySound ||
      partial.notifyBubble !== prevNotifyBubble ||
      partial.voiceEnabled !== prevVoiceEnabled ||
      partial.voicePreset !== prevVoicePreset ||
      partial.voiceCustomStylePath !== prevVoiceCustomStylePath ||
      partial.voiceVolume !== prevVoiceVolume
    ) {
      if (partial.voiceCustomStylePath !== undefined && partial.voiceCustomStylePath !== prevVoiceCustomStylePath) {
        voiceEngine.setCustomStylePath(config.voiceCustomStylePath || '');
        scheduleChatPrewarm(1200);
      }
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

  ipcMain.handle('settings:browse-voice-style', async () => {
    const result = await dialog.showOpenDialog(settingsWin || mascotWin, {
      title: 'Pilih file Custom Voice Style Supertonic 3 (.json)',
      properties: ['openFile'],
      filters: [{ name: 'Supertonic Voice Style JSON', extensions: ['json'] }, { name: 'All Files', extensions: ['*'] }],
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

  ipcMain.handle('companion:headpat-line', () => {
    if (!companion || typeof companion.triggerHeadpatLine !== 'function') {
      return { text: 'Ehehe, makasih ya sudah elus kepala aku! Jadi makin semangat nih nemenin kamu.' };
    }
    const res = companion.triggerHeadpatLine();
    scheduleChatPrewarm(2200);
    return res;
  });

  ipcMain.handle('companion:mao-action', (_, actionId) => {
    const id = String(actionId || 'wave');
    const text = companion && typeof companion.composeActionLine === 'function'
      ? companion.composeActionLine(id).text
      : '';
    return { actionId: id, text };
  });

  ipcMain.handle('voice:synthesize', async (_, payload) => {
    if (privacyMode) return { ok: false, muted: true };
    const { text = '', preset } = payload || {};
    const activePreset = preset || (config && config.voicePreset) || 'miku';
    return voiceEngine.synthesize({ text, preset: activePreset });
  });

  ipcMain.on('voice:stream-cancel', (_, requestId) => {
    if (activeVoiceStreamAbort && (!requestId || requestId === activeVoiceStreamId)) {
      try { activeVoiceStreamAbort.abort(); } catch (_) {}
      activeVoiceStreamAbort = null;
      activeVoiceStreamId = null;
    }
  });

  ipcMain.on('voice:stream-start', async (event, payload) => {
    const { requestId, text = '', preset } = payload || {};
    // If background prewarm is ALREADY synthesizing this exact text, await it instead of wasting work!
    if (chatPrewarmAbort && chatPrewarmPromise && chatPrewarmText === text) {
      try { await chatPrewarmPromise; } catch (_) {}
    } else if (chatPrewarmAbort) {
      try { chatPrewarmAbort.abort(); } catch (_) {}
      chatPrewarmAbort = null;
      chatPrewarmText = '';
      chatPrewarmPromise = null;
    }
    if (activeVoiceStreamAbort) {
      try { activeVoiceStreamAbort.abort(); } catch (_) {}
      activeVoiceStreamAbort = null;
    }
    if (privacyMode) {
      if (!event.sender.isDestroyed()) {
        event.sender.send('voice:stream-done', { requestId, ok: false, muted: true });
      }
      return;
    }

    const controller = new AbortController();
    activeVoiceStreamAbort = controller;
    activeVoiceStreamId = requestId;
    const activePreset = preset || (config && config.voicePreset) || 'miku';

    try {
      const res = await voiceEngine.synthesizeStream(
        { text, preset: activePreset },
        (chunk) => {
          if (controller.signal.aborted || event.sender.isDestroyed()) return;
          event.sender.send('voice:stream-chunk', { requestId, ...chunk });
        },
        controller.signal
      );
      if (!event.sender.isDestroyed()) {
        event.sender.send('voice:stream-done', { requestId, ...res });
      }
    } catch (err) {
      if (!event.sender.isDestroyed()) {
        event.sender.send('voice:stream-done', {
          requestId,
          ok: false,
          error: err.message || 'Gagal memutar suara.',
        });
      }
    } finally {
      if (activeVoiceStreamAbort === controller) {
        activeVoiceStreamAbort = null;
        activeVoiceStreamId = null;
      }
    }
  });

  ipcMain.on('settings:test-voice', (_, payload) => {
    if (privacyMode) return;
    const preset = (payload && payload.preset) || (config && config.voicePreset) || 'miku';
    const volume = payload && payload.volume !== undefined ? Number(payload.volume) : (config ? config.voiceVolume : 0.85);
    if (payload && payload.customStylePath !== undefined) {
      voiceEngine.setCustomStylePath(payload.customStylePath || '');
    }
    const { assistantName } = getActiveThemeInfo();
    const sampleText = preset === 'jp_vibe'
      ? `Halo! Aku ${assistantName}, teman desktop kamu. Kalau hari ini sibuk, pelan-pelan aja ya, semua jadwal dan tugasmu siap aku temani dengan senang hati!`
      : `Hai! Aku ${assistantName}, teman desktop kamu. Kalau hari ini terasa capek, istirahat sebentar juga tidak apa-apa kok. Semua tugas dan jadwalmu siap aku temani pelan-pelan ya!`;
    emitMascotEvent({
      type: 'voice-test',
      text: sampleText,
      preset,
      volume,
      sound: false,
    });
  });

  ipcMain.on('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
  });

  // Companion Hub IPC
  ipcMain.on('hub:open', (_, tab) => openHubWindow({ tab: tab || '' }));
  ipcMain.on('hub:toggle', (_, tab) => toggleHubWindow(tab || ''));
  ipcMain.on('hub:close', () => {
    if (hubWin && !hubWin.isDestroyed()) hubWin.close();
  });
  ipcMain.handle('hub:get-state', () => getEnrichedHubState());
  ipcMain.handle('hub:pomodoro-action', (_, payload) => {
    if (!companion) return null;
    const { action, phase } = payload || {};
    if (action === 'start') return companion.startPomodoro(phase || null);
    if (action === 'pause') return companion.pausePomodoro();
    if (action === 'toggle') return companion.togglePomodoro();
    if (action === 'reset') return companion.resetPomodoro(phase || null);
    if (action === 'skip') return companion.skipPomodoroPhase();
    return companion.getPomodoroSnapshot();
  });
  ipcMain.handle('hub:pomodoro-settings', (_, partial) => (
    companion ? companion.updatePomodoroSettings(partial || {}) : null
  ));
  ipcMain.handle('hub:note-save', (_, payload) => (
    companion ? companion.saveNoteText({ ...(payload || {}), cwd: getMiniCmdCwd() }) : { ok: false }
  ));
  ipcMain.handle('hub:todo-add', (_, payload) => (
    companion ? companion.addTodo({ ...(payload || {}), cwd: getMiniCmdCwd() }) : { ok: false }
  ));
  ipcMain.handle('hub:todo-toggle', (_, payload) => (
    companion ? companion.toggleTodo({ ...(payload || {}), cwd: getMiniCmdCwd() }) : { ok: false }
  ));
  ipcMain.handle('hub:todo-delete', (_, payload) => (
    companion ? companion.deleteTodo({ ...(payload || {}), cwd: getMiniCmdCwd() }) : { ok: false }
  ));
  ipcMain.handle('hub:todo-clear-done', (_, payload) => (
    companion ? companion.clearDoneTodos({ ...(payload || {}), cwd: getMiniCmdCwd() }) : { ok: false }
  ));
  ipcMain.handle('hub:reminder-add', (_, payload) => (
    companion ? companion.addReminder(payload || {}) : { ok: false }
  ));
  ipcMain.handle('hub:reminder-snooze', (_, payload) => {
    if (!companion || !payload) return { ok: false };
    const res = companion.snoozeReminder(payload.id, payload.minutes);
    if (res && res.ok) emitMascotEvent({ type: 'reminder-clear', reminderId: payload.id, sound: false });
    return res;
  });
  ipcMain.handle('hub:reminder-dismiss', (_, id) => {
    if (!companion) return { ok: false };
    const res = companion.dismissReminder(id);
    if (res && res.ok) emitMascotEvent({ type: 'reminder-clear', reminderId: id, sound: false });
    return res;
  });
  ipcMain.handle('hub:reminder-delete', (_, id) => {
    if (!companion) return { ok: false };
    const res = companion.deleteReminder(id);
    if (res && res.ok) emitMascotEvent({ type: 'reminder-clear', reminderId: id, sound: false });
    return res;
  });
  ipcMain.handle('hub:reminder-clear-done', () => (
    companion ? companion.clearDoneReminders() : { ok: false }
  ));

  // Google Calendar IPC (Hybrid iCal URL + OAuth 2.0)
  ipcMain.handle('calendar:save-ical', (_, payload) => (
    calendarManager ? calendarManager.saveIcalUrl(payload || {}) : { ok: false, error: 'Calendar belum siap.' }
  ));
  ipcMain.handle('calendar:disconnect-ical', () => (
    calendarManager ? calendarManager.disconnectIcal() : { ok: false }
  ));
  ipcMain.handle('calendar:import-oauth-json', async () => {
    const parentWin = (hubWin && !hubWin.isDestroyed()) ? hubWin : null;
    const res = await dialog.showOpenDialog(parentWin, {
      title: 'Pilih File client_secret_*.json dari Google Cloud Console',
      properties: ['openFile'],
      filters: [{ name: 'Google OAuth JSON', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { ok: false, canceled: true };
    }
    try {
      const raw = fs.readFileSync(res.filePaths[0], 'utf8');
      const parsed = parseOAuthClientJson(raw);
      return { ok: true, ...parsed };
    } catch (err) {
      return { ok: false, error: err.message || 'Gagal membaca file OAuth JSON.' };
    }
  });
  ipcMain.handle('calendar:start-oauth', (_, payload) => (
    calendarManager ? calendarManager.startOAuth(payload || {}) : { ok: false, error: 'Calendar belum siap.' }
  ));
  ipcMain.handle('calendar:cancel-oauth', () => {
    if (calendarManager) calendarManager.cancelOAuth();
    return { ok: true };
  });
  ipcMain.handle('calendar:disconnect-oauth', () => (
    calendarManager ? calendarManager.disconnectOAuth() : { ok: false }
  ));
  ipcMain.handle('calendar:update-settings', (_, payload) => (
    calendarManager ? calendarManager.updateSettings(payload || {}) : { ok: false }
  ));
  ipcMain.handle('calendar:sync', () => (
    calendarManager ? calendarManager.syncEvents() : { ok: false, error: 'Calendar belum siap.' }
  ));
  ipcMain.handle('calendar:create-event', (_, payload) => (
    calendarManager ? calendarManager.createEvent(payload || {}) : { ok: false, error: 'Calendar belum siap.' }
  ));
  ipcMain.handle('calendar:delete-event', (_, eventId) => (
    calendarManager ? calendarManager.deleteEvent(eventId) : { ok: false, error: 'Calendar belum siap.' }
  ));
  ipcMain.handle('calendar:open-url', (_, url) => {
    if (!isValidHttpUrl(url)) return { ok: false, error: 'URL tidak valid.' };
    shell.openExternal(String(url).trim()).catch(() => {});
    return { ok: true };
  });

  // Quick Snip + OCR Offline & Workflow IPC
  ipcMain.on('snip:start', (_, defaultMode) => {
    startQuickSnip(defaultMode || 'ocr');
  });
  ipcMain.on('snip:submit', (_, sel) => {
    handleSnipSubmit(sel);
  });
  ipcMain.on('snip:cancel', () => {
    cleanupSnipSession({ restoreWindows: true });
  });
  ipcMain.handle('workflow:toggle-privacy', () => togglePrivacyMode());
  ipcMain.handle('workflow:toggle-keep-awake', () => toggleKeepAwake());
  ipcMain.handle('workflow:save-preset', (_, payload) => saveCurrentWindowPreset(payload || {}));
  ipcMain.handle('workflow:apply-preset', (_, id) => restoreSavedWindowPreset(id));
  ipcMain.handle('workflow:delete-preset', (_, id) => (
    companion ? companion.deleteWindowPreset(id) : { ok: false }
  ));
  ipcMain.handle('workflow:ocr-to-note', (_, payload) => {
    if (!companion || !payload || !payload.text) return { ok: false };
    return companion.appendTextToActiveNote({
      scope: payload.scope || 'project',
      cwd: getMiniCmdCwd(),
      text: payload.text,
    });
  });

  // Meeting Notulen IPC
  ipcMain.on('notulen:open', () => openNotulenWindow());
  ipcMain.on('notulen:toggle', () => toggleNotulenWindow());
  ipcMain.on('notulen:close', () => {
    if (notulenWin && !notulenWin.isDestroyed()) notulenWin.close();
  });
  ipcMain.on('notulen:minimize', () => {
    if (notulenWin && !notulenWin.isDestroyed()) notulenWin.minimize();
  });
  ipcMain.handle('notulen:toggle-pin', () => {
    if (!notulenWin || notulenWin.isDestroyed()) return { ok: false, pinned: false };
    const next = !notulenWin.isAlwaysOnTop();
    notulenWin.setAlwaysOnTop(next);
    return { ok: true, pinned: next };
  });
  ipcMain.handle('notulen:get-env', () => {
    const mgr = ensureNotulenManager();
    const pinned = Boolean(notulenWin && !notulenWin.isDestroyed() && notulenWin.isAlwaysOnTop());
    return { ...mgr.getEnvironment(), pinned };
  });
  ipcMain.handle('notulen:install-whisper', async () => {
    const mgr = ensureNotulenManager();
    return mgr.installWhisper();
  });
  ipcMain.handle('notulen:start-rec', (_, payload) => {
    const mgr = ensureNotulenManager();
    const res = mgr.startRecording(payload || {});
    if (res && res.ok) {
      emitMascotEvent({ type: 'greeting', text: '🎙️ Merekam audio meeting (Sistem + Mic)...', sound: false });
    }
    return res;
  });
  ipcMain.on('notulen:append-chunk', (_, chunk) => {
    if (notulenManager) notulenManager.appendPcmChunk(chunk);
  });
  ipcMain.handle('notulen:stop-rec', () => {
    if (!notulenManager) return { ok: false, error: 'Recorder belum aktif.' };
    return notulenManager.stopRecording();
  });
  ipcMain.handle('notulen:import-file', async (_, payload) => {
    const parent = (notulenWin && !notulenWin.isDestroyed()) ? notulenWin : mascotWin;
    const picked = await dialog.showOpenDialog(parent, {
      title: 'Pilih File Rekaman Audio / Video Meeting',
      properties: ['openFile'],
      filters: [
        { name: 'Audio / Video', extensions: ['wav', 'mp3', 'm4a', 'ogg', 'webm', 'mp4', 'mkv', 'flac'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
    const mgr = ensureNotulenManager();
    return mgr.createSessionFromFile({
      filePath: picked.filePaths[0],
      title: (payload && payload.title) || '',
    });
  });
  ipcMain.handle('notulen:process', async (_, payload) => {
    const mgr = ensureNotulenManager();
    const res = await mgr.processSession(payload || {});
    if (res && res.ok) {
      emitMascotEvent({ type: 'celebrate', text: '📝 Notulen meeting selesai dibuat!' });
    }
    return res;
  });
  ipcMain.handle('notulen:cancel', () => {
    return notulenManager ? notulenManager.cancelProcessing() : { ok: false };
  });
  ipcMain.handle('notulen:list', () => {
    return ensureNotulenManager().listSessions(30);
  });
  ipcMain.handle('notulen:get', (_, id) => {
    return ensureNotulenManager().getSession(id);
  });
  ipcMain.handle('notulen:delete', (_, id) => {
    return ensureNotulenManager().deleteSession(id);
  });
  ipcMain.on('notulen:open-folder', (_, id) => {
    const mgr = ensureNotulenManager();
    const target = id ? path.join(mgr.baseDir, path.basename(id)) : mgr.baseDir;
    if (fs.existsSync(target)) shell.openPath(target);
  });
  ipcMain.handle('notulen:send-to-hub', (_, payload) => {
    if (!companion || !payload || !payload.text) return { ok: false };
    return companion.appendTextToActiveNote({
      scope: 'project',
      cwd: getMiniCmdCwd(),
      text: payload.text,
    });
  });
}

app.whenReady().then(() => {
  config = loadConfig(app.getPath('userData'));
  if (
    config.miniCmdCustomPos &&
    typeof config.miniCmdCustomPos.x === 'number' &&
    typeof config.miniCmdCustomPos.y === 'number'
  ) {
    terminalCustomPos = { x: config.miniCmdCustomPos.x, y: config.miniCmdCustomPos.y };
  }
  const pendingRestart = config.pendingRestartSession;
  if (pendingRestart) {
    config.pendingRestartSession = null;
    saveConfig(app.getPath('userData'), config);
  }
  trayIcons = {
    idle: createMikuTrayIcon('idle'),
    thinking: createMikuTrayIcon('thinking'),
    asking: createMikuTrayIcon('asking'),
    speaking: createMikuTrayIcon('speaking'),
  };
  trayIcon = trayIcons.idle;
  if (config.launchAtLogin) {
    applyLaunchAtLogin(true);
  }

  cleanupLegacyHook();
  registerAssetProtocol();
  registerOutputProtocol();
  // Enable native Windows WASAPI system audio loopback capture for Meeting Notulen
  try {
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        if (sources && sources.length > 0) {
          callback({ video: sources[0], audio: 'loopback' });
        } else {
          callback({});
        }
      } catch (err) {
        console.error('[Notulen] DisplayMedia handler error:', err.message);
        callback({});
      }
    });
  } catch (err) {
    console.error('[Notulen] Failed to register DisplayMedia handler:', err.message);
  }
  setupIPC();
  createMascotWindow();
  createBubbleWindow();
  createTray(trayIcon);
  startAgyWatcher();
  startCompanionManager();
  startCalendarManager();
  startCursorTracking();
  voiceEngine.setCacheDir(path.join(app.getPath('userData'), 'cache', 'voice-v5'));
  voiceEngine.setPocketModelDir(path.join(app.getPath('userData'), 'models', 'pocket-tts-id'));
  voiceEngine.setModelDir(path.join(app.getPath('userData'), 'models', 'supertonic-3'));
  voiceEngine.setCustomStylePath(config.voiceCustomStylePath || '');
  if (config.voiceEnabled !== false && (voiceEngine.isPocketReady() || voiceEngine.isNeuralReady())) {
    voiceEngine.preload().then((ok) => {
      if (ok) scheduleChatPrewarm(2000);
    }).catch((err) => {
      console.error('[Voice] Neural preload error:', err.message);
    });
  }
  recordKnownGoodAppCommit({ forceIfEmpty: true });

  if (config.companionGreetings !== false) {
    startupGreetingTimer = setTimeout(() => {
      startupGreetingTimer = null;
      if (companion && currentState === 'idle') {
        companion.triggerContextualGreeting();
      }
    }, 2800);
  }

  if (
    pendingRestart &&
    config.miniCmdAutoResume !== false &&
    Date.now() - (pendingRestart.savedAt || 0) < 60000
  ) {
    const restored = normalizeRestoredTabsSnapshot(pendingRestart, {
      defaultCwd: getMiniCmdCwd(),
      maxTabs: MAX_MINI_CMD_TABS,
    });
    if (restored) {
      if (pendingRestart.openMiniCmd && bubbleWin && !bubbleWin.isDestroyed()) {
        bubbleWin.webContents.once('did-finish-load', () => {
          terminalFullscreen = Boolean(restored.wasFullscreen);
          restoreMiniCmdTabs(restored);
        });
      } else {
        // Mini CMD was hidden with active tabs before restart: restore all once opened next.
        pendingResumeAfterRestart = restored;
      }
    }
  } else if (
    config.miniCmdAutoResume !== false &&
    config.miniCmdSessionPersist === 'always' &&
    config.miniCmdSavedTabs
  ) {
    const restored = normalizeRestoredTabsSnapshot(config.miniCmdSavedTabs, {
      defaultCwd: getMiniCmdCwd(),
      maxTabs: MAX_MINI_CMD_TABS,
    });
    if (restored) {
      pendingResumeAfterRestart = restored;
    }
  }

  try {
    globalShortcut.register('CommandOrControl+Shift+M', () => {
      toggleMiniCmd();
    });
    globalShortcut.register('CommandOrControl+Shift+G', () => {
      toggleChangesWindow();
    });
    globalShortcut.register('CommandOrControl+Shift+V', () => {
      toggleOutputsWindow();
    });
    globalShortcut.register('CommandOrControl+Shift+J', () => {
      showPromptsMenu().catch(() => {});
    });
    globalShortcut.register('CommandOrControl+Shift+H', () => {
      toggleHubWindow();
    });
    globalShortcut.register('CommandOrControl+Shift+N', () => {
      toggleHubWindow('notes');
    });
    globalShortcut.register('CommandOrControl+Shift+K', () => {
      toggleHubWindow('calendar');
    });
    globalShortcut.register('CommandOrControl+Shift+O', () => {
      startQuickSnip('ocr');
    });
    globalShortcut.register('CommandOrControl+Shift+L', () => {
      toggleNotulenWindow();
    });
    globalShortcut.register('CommandOrControl+Alt+G', () => {
      openMiniGameWindow();
    });
    globalShortcut.register('CommandOrControl+Shift+B', () => {
      togglePrivacyMode();
    });
    globalShortcut.register('CommandOrControl+Shift+P', () => {
      if (terminalMode && bubbleWin && !bubbleWin.isDestroyed()) {
        showToolsMenu(bubbleWin);
      } else {
        openMiniCmdMode().then(() => {
          if (bubbleWin && !bubbleWin.isDestroyed()) showToolsMenu(bubbleWin);
        });
      }
    });
  } catch (err) {
    console.error('[Shortcut] Failed to register global shortcuts:', err.message);
  }
});

let handlingFatalError = false;
process.on('uncaughtException', (err) => {
  console.error('[Miku Recovery] Uncaught exception:', err);
  if (handlingFatalError || !app.isReady()) return;
  handlingFatalError = true;
  try {
    const msg = (err && (err.message || String(err))) || 'Terjadi error tak terduga.';
    const idx = dialog.showMessageBoxSync({
      type: 'error',
      title: 'Miku Companion — Error Terdeteksi',
      message: 'Terjadi error pada Miku Companion.',
      detail: `${msg}\n\nKamu bisa melakukan rollback ke versi stabil sebelumnya, membuka CMD Fallback, atau me-restart aplikasi.`,
      buttons: ['Rollback Miku ke Versi Stabil', 'Buka CMD Fallback', 'Restart Miku', 'Abaikan'],
      defaultId: 0,
      cancelId: 3,
    });
    if (idx === 0) {
      rollbackMikuCompanion().finally(() => { handlingFatalError = false; });
      return;
    }
    if (idx === 1) {
      openFallbackCmd();
    } else if (idx === 2) {
      restartApp();
      return;
    }
  } catch (_) {
    // ignore
  }
  handlingFatalError = false;
});

app.on('will-quit', () => {
  if (
    config &&
    config.miniCmdAutoResume !== false &&
    config.miniCmdSessionPersist === 'always' &&
    !config.pendingRestartSession &&
    terminalTabs.length > 0
  ) {
    const snap = buildTerminalTabsSnapshot({
      tabs: terminalTabs,
      activeTabId: activeTerminalTabId,
      openMiniCmd: false,
      wasFullscreen: false,
      maxTabs: MAX_MINI_CMD_TABS,
    });
    if (snap) {
      config.miniCmdSavedTabs = snap;
      saveConfig(app.getPath('userData'), config);
    }
  }
  clearDemoTimers();
  globalShortcut.unregisterAll();
  if (cursorTrackTimer) clearInterval(cursorTrackTimer);
  if (changesPollTimer) clearInterval(changesPollTimer);
  if (idleCompanionTimer) clearInterval(idleCompanionTimer);
  if (startupGreetingTimer) clearTimeout(startupGreetingTimer);
  if (keepAwakeBlockerId !== null) {
    try {
      if (powerSaveBlocker.isStarted(keepAwakeBlockerId)) powerSaveBlocker.stop(keepAwakeBlockerId);
    } catch (_) {}
    keepAwakeBlockerId = null;
  }
  cleanupSnipSession({ restoreWindows: false });
  if (notulenManager) {
    try { notulenManager.stopRecording(); } catch (_) {}
    try { notulenManager.cancelProcessing(); } catch (_) {}
  }
  if (calendarManager) calendarManager.stop();
  if (companion) companion.stop();
  if (watcher) watcher.stop();
  if (miniCmd) miniCmd.dispose();
  if (voiceInput) voiceInput.dispose();
  if (voiceEngine && typeof voiceEngine.shutdown === 'function') voiceEngine.shutdown();
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
