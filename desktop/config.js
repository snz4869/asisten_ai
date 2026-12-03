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

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    candidates.push(path.join(localAppData, 'Programs', 'agy', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }

  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(locator, ['agy'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const first = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  } catch (_) {
    // ignore
  }

  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

function getDefaultConfig() {
  return {
    agyBrainDir: '', // Empty = auto-detect (~/.gemini/antigravity-cli/brain)
    agyPath: '', // Empty = auto-detect agy.exe for replying to questions/confirmations
    miniCmdCwd: '', // Empty = workspace root; remembered when user picks folder in Mini CMD
    avatarMode: 'live2d', // 'live2d' | 'anime2d'
    live2dModelPath: '', // Empty = built-in free VTuber model (assets/live2d/Mao/Mao.model3.json)
    eyeTracking: true,
    alwaysOnTop: true,
    mascotSize: 'normal', // 'small' | 'normal' | 'large'
    mascotPos: null, // { x, y }
    autoHideBubbleSec: 0,
    showToolStatus: true,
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
    return {
      dirs: [custom],
      source: 'custom',
      exists: fs.existsSync(custom),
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
    return { path: custom, source: 'custom', exists: fs.existsSync(custom) };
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
