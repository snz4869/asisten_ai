const fs = require('fs');
const path = require('path');
const os = require('os');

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

function getDefaultConfig() {
  return {
    agyBrainDir: '', // Empty = auto-detect (~/.gemini/antigravity-cli/brain) for any device
    alwaysOnTop: true,
    mascotSize: 'normal', // 'small' | 'normal' | 'large'
    mascotPos: null, // { x, y }
    autoHideBubbleSec: 0, // 0 = stay open until dismissed/clicked, or seconds (e.g. 15, 30)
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

module.exports = {
  detectAgyBrainDirs,
  getDefaultConfig,
  loadConfig,
  saveConfig,
  resolveBrainDirs,
};
