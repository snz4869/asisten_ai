const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const CONFIG_FILENAME = 'miku-companion-config.json';

function getConfigPath(userDataDir) {
  return path.join(userDataDir, CONFIG_FILENAME);
}

function detectAgyBrainDirs() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain'),
  ];
  const existing = candidates.filter((dir) => fs.existsSync(dir));
  return existing.length > 0 ? existing : [candidates[0]];
}

function detectAgyBinary() {
  const candidates = [];
  if (process.env.AGY_PATH) candidates.push(process.env.AGY_PATH);

  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    candidates.push(path.join(localAppData, 'Programs', 'agy', 'agy.exe'));
    candidates.push(path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'));
    candidates.push(path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.cmd'));
    candidates.push(path.join(home, '.local', 'bin', 'agy.exe'));
    candidates.push(path.join(home, '.agy', 'bin', 'agy.exe'));
    candidates.push(path.join(appData, 'npm', 'agy.cmd'));
  } else {
    candidates.push(path.join(home, '.local', 'bin', 'agy'));
    candidates.push(path.join(home, '.agy', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
    candidates.push('/opt/homebrew/bin/agy');
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }

  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(locator, ['agy'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const matches = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && fs.existsSync(l));
    if (matches.length > 0) {
      const preferredExe = process.platform === 'win32'
        ? matches.find((m) => /\.exe$/i.test(m))
        : null;
      return preferredExe || matches[0];
    }
  } catch (_) {
    // ignore
  }

  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

function getDefaultConfig() {
  return {
    agyBrainDir: '', // Empty = auto-detect (~/.gemini/antigravity-cli/brain)
    agyPath: '', // Empty = auto-detect agy.exe for Mini CMD
    miniCmdCwd: '', // Empty = workspace root; remembered when user picks folder in Mini CMD
    miniCmdRecentCwds: [], // Up to 8 recent workspace directories for quick switching
    miniCmdAutoYes: false, // Launch AGY in Mini CMD with --dangerously-skip-permissions
    miniCmdRemoteControl: false, // Launch AGY in Mini CMD with --remote-control
    miniCmdAutoResume: true, // Auto-resume last AGY conversation
    miniCmdSessionPersist: 'restart', // 'restart' (only on Restart) | 'always' (also across Quit & Reopen)
    miniCmdLastSessions: {}, // Map of normalized cwd -> last AGY conversationId (used when persist === 'always')
    miniCmdSavedTabs: null, // Multi-tab snapshot for quit & reopen when miniCmdSessionPersist === 'always'
    miniCmdSize: 'normal', // 'compact' | 'normal' | 'wide'
    miniCmdCustomPos: null, // { x, y } remembered Mini CMD position when dragged
    miniCmdAgyMode: '', // '' | 'auto' | 'plan' | 'accept-edits'
    miniCmdAgyEffort: '', // '' | 'low' | 'medium' | 'high' | 'max'
    miniCmdVoiceLang: 'id', // 'id' | 'en' | 'auto'
    miniCmdVoiceAutoSubmit: false, // Auto-press Enter after voice transcription
    miniCmdVoiceModel: 'small', // Whisper model for quick voice dictation
    miniCmdFontSize: 16, // Console font height in pixels (10..32)
    miniCmdClickCursor: true, // Click inside Mini CMD input prompt to move caret
    pendingRestartSession: null, // Temporary one-shot handoff across "Restart Miku Companion"
    lastKnownGoodAppCommit: null, // { hash, shortHash, subject, savedAt } last verified stable Miku commit
    avatarMode: 'live2d', // 'live2d' | 'anime2d'
    live2dModelPath: '', // Empty = built-in free VTuber model (assets/live2d/Mao/Mao.model3.json)
    eyeTracking: true,
    notifySound: true, // Soft anime chime when AGY finishes or asks permission
    notifyBubble: true, // Compact floating status bubble above mascot
    voiceEnabled: true, // Neural TTS anime voice + real-time Live2D lip-sync
    voicePreset: 'miku', // 'miku' | 'natural' | 'cheerful'
    voiceCustomStylePath: '', // Optional Supertonic 3 custom voice_style .json path
    voiceVolume: 0.85, // 0.0 - 1.0
    companionGreetings: true, // Contextual time-of-day greetings & AFK/idle companion
    launchAtLogin: false, // Auto-start Miku Companion when Windows starts
    alwaysOnTop: true,
    mascotSize: 'normal', // 'small' | 'normal' | 'large'
    mascotPos: null, // { x, y }
  };
}

function loadConfig(userDataDir) {
  const defaults = getDefaultConfig();
  const cfgPath = getConfigPath(userDataDir);
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      return { ...defaults, ...parsed };
    }
  } catch (err) {
    console.error('[Config] Failed to load config:', err.message);
  }
  return defaults;
}

function saveConfig(userDataDir, config) {
  const cfgPath = getConfigPath(userDataDir);
  try {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    console.error('[Config] Failed to save config:', err.message);
  }
}

function resolveBrainDirs(config) {
  const custom = (config && config.agyBrainDir || '').trim();
  if (custom) {
    if (fs.existsSync(custom)) {
      return {
        dirs: [custom],
        source: 'custom',
        exists: true,
      };
    }
    // Stale path from another device: fall back to local auto-detected brain dirs if available
    const detected = detectAgyBrainDirs();
    if (detected.some((d) => fs.existsSync(d))) {
      return {
        dirs: detected,
        source: 'auto',
        exists: true,
      };
    }
    return {
      dirs: [custom],
      source: 'custom',
      exists: false,
    };
  }
  const detected = detectAgyBrainDirs();
  return {
    dirs: detected,
    source: 'auto',
    exists: detected.some((d) => fs.existsSync(d)),
  };
}

function resolveAgyBinary(config) {
  const custom = (config && config.agyPath || '').trim();
  if (custom) {
    if (fs.existsSync(custom)) {
      return { path: custom, source: 'custom', exists: true };
    }
    // Stale path from another device: fall back to local auto-detected agy binary if available
    const detected = detectAgyBinary();
    if (fs.existsSync(detected)) {
      return { path: detected, source: 'auto', exists: true };
    }
    return { path: custom, source: 'custom', exists: false };
  }
  const detected = detectAgyBinary();
  return { path: detected, source: 'auto', exists: fs.existsSync(detected) };
}

module.exports = {
  detectAgyBrainDirs,
  detectAgyBinary,
  getDefaultConfig,
  loadConfig,
  saveConfig,
  resolveBrainDirs,
  resolveAgyBinary,
};
