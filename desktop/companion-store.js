const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HUB_FILENAME = 'miku-companion-hub.json';

function getTodayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeProjectKey(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return '';
  const resolved = path.resolve(dirPath.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function makeId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function getDefaultHubData() {
  return {
    version: 1,
    pomodoro: {
      focusMin: 25,
      shortBreakMin: 5,
      longBreakMin: 15,
      cyclesBeforeLong: 4,
      autoStartNext: false,
      statsDate: getTodayKey(),
      completedToday: 0,
      focusMinutesToday: 0,
    },
    notes: {
      global: {
        text: '',
        todos: [],
        updatedAt: 0,
      },
      projects: {},
    },
    reminders: [],
    windowPresets: [],
    lastOcr: null,
  };
}

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeTodoList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && typeof item.text === 'string' && item.text.trim())
    .slice(0, 120)
    .map((item) => ({
      id: typeof item.id === 'string' && item.id ? item.id : makeId('todo'),
      text: item.text.trim().slice(0, 240),
      done: Boolean(item.done),
      createdAt: Number(item.createdAt) || Date.now(),
    }));
}

function sanitizeNoteBucket(bucket, fallbackMeta = {}) {
  const src = bucket && typeof bucket === 'object' ? bucket : {};
  return {
    ...fallbackMeta,
    text: typeof src.text === 'string' ? src.text.slice(0, 40000) : '',
    todos: sanitizeTodoList(src.todos),
    updatedAt: Number(src.updatedAt) || 0,
  };
}

function sanitizeReminder(rem) {
  if (!rem || typeof rem !== 'object') return null;
  const title = typeof rem.title === 'string' ? rem.title.trim().slice(0, 180) : '';
  const triggerAt = Number(rem.triggerAt);
  if (!title || !Number.isFinite(triggerAt) || triggerAt <= 0) return null;
  const status = ['active', 'fired', 'done'].includes(rem.status) ? rem.status : 'active';
  return {
    id: typeof rem.id === 'string' && rem.id ? rem.id : makeId('rem'),
    title,
    triggerAt,
    repeatDaily: Boolean(rem.repeatDaily),
    status,
    createdAt: Number(rem.createdAt) || Date.now(),
    firedAt: Number(rem.firedAt) || 0,
  };
}

function sanitizeWindowPreset(p) {
  if (!p || typeof p !== 'object') return null;
  const name = typeof p.name === 'string' ? p.name.trim().slice(0, 60) : '';
  const windows = Array.isArray(p.windows)
    ? p.windows
      .filter((w) => w && typeof w.processName === 'string' && w.processName.trim())
      .slice(0, 30)
      .map((w) => ({
        processName: w.processName.trim().slice(0, 80),
        title: typeof w.title === 'string' ? w.title.trim().slice(0, 120) : '',
        className: typeof w.className === 'string' ? w.className.slice(0, 80) : '',
        x: Math.round(Number(w.x) || 0),
        y: Math.round(Number(w.y) || 0),
        width: Math.max(120, Math.round(Number(w.width) || 600)),
        height: Math.max(80, Math.round(Number(w.height) || 400)),
        maximized: Boolean(w.maximized),
      }))
    : [];
  if (!name || windows.length === 0) return null;
  return {
    id: typeof p.id === 'string' && p.id ? p.id : makeId('preset'),
    name,
    windows,
    updatedAt: Number(p.updatedAt) || Date.now(),
  };
}

function loadHubData(userDataDir) {
  const defaults = getDefaultHubData();
  if (!userDataDir) return defaults;
  const filePath = path.join(userDataDir, HUB_FILENAME);
  try {
    if (!fs.existsSync(filePath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const pomoSrc = (raw && raw.pomodoro) || {};
    const today = getTodayKey();
    const sameDay = pomoSrc.statsDate === today;

    const projects = {};
    const rawProjects = (raw && raw.notes && raw.notes.projects) || {};
    if (rawProjects && typeof rawProjects === 'object') {
      for (const [k, v] of Object.entries(rawProjects)) {
        if (!k || !v || typeof v !== 'object') continue;
        projects[k] = sanitizeNoteBucket(v, {
          cwd: typeof v.cwd === 'string' ? v.cwd : k,
          name: typeof v.name === 'string' ? v.name : path.basename(v.cwd || k),
        });
      }
    }

    const reminders = Array.isArray(raw && raw.reminders)
      ? raw.reminders.map(sanitizeReminder).filter(Boolean).slice(0, 80)
      : [];

    const windowPresets = Array.isArray(raw && raw.windowPresets)
      ? raw.windowPresets.map(sanitizeWindowPreset).filter(Boolean).slice(0, 15)
      : [];

    const rawOcr = raw && raw.lastOcr && typeof raw.lastOcr === 'object' ? raw.lastOcr : null;
    const lastOcr = rawOcr && typeof rawOcr.text === 'string'
      ? {
          text: rawOcr.text.slice(0, 20000),
          lineCount: Number(rawOcr.lineCount) || 0,
          language: typeof rawOcr.language === 'string' ? rawOcr.language : '',
          timestamp: Number(rawOcr.timestamp) || 0,
        }
      : null;

    return {
      version: 1,
      pomodoro: {
        focusMin: clampInt(pomoSrc.focusMin, 1, 120, 25),
        shortBreakMin: clampInt(pomoSrc.shortBreakMin, 1, 60, 5),
        longBreakMin: clampInt(pomoSrc.longBreakMin, 1, 90, 15),
        cyclesBeforeLong: clampInt(pomoSrc.cyclesBeforeLong, 2, 8, 4),
        autoStartNext: Boolean(pomoSrc.autoStartNext),
        statsDate: today,
        completedToday: sameDay ? clampInt(pomoSrc.completedToday, 0, 999, 0) : 0,
        focusMinutesToday: sameDay ? clampInt(pomoSrc.focusMinutesToday, 0, 99999, 0) : 0,
      },
      notes: {
        global: sanitizeNoteBucket(raw && raw.notes && raw.notes.global),
        projects,
      },
      reminders,
      windowPresets,
      lastOcr,
    };
  } catch (err) {
    console.error('[HubStore] Failed to load hub data:', err.message);
    return defaults;
  }
}

function saveHubData(userDataDir, data) {
  if (!userDataDir || !data) return;
  const filePath = path.join(userDataDir, HUB_FILENAME);
  try {
    // Keep at most 30 most recently updated project notes
    if (data.notes && data.notes.projects && typeof data.notes.projects === 'object') {
      const entries = Object.entries(data.notes.projects);
      if (entries.length > 30) {
        entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
        data.notes.projects = Object.fromEntries(entries.slice(0, 30));
      }
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('[HubStore] Failed to save hub data:', err.message);
  }
}

/**
 * Parse natural quick reminder input:
 * - "15m meeting standup" / "15 menit minum" / "2j cek deploy" / "1h30m review PR" / "30s tes"
 * - "17:00 push & pulang" / "jam 09.30 daily" / "pukul 14:15 call"
 * Returns { ok, title, triggerAt, parsedKind } or { ok: false, error }.
 */
function parseQuickReminderInput(rawText, nowMs = Date.now()) {
  const input = String(rawText || '').trim();
  if (!input) return { ok: false, error: 'Masukkan teks pengingat terlebih dahulu.' };

  // 1. Compound duration prefix: e.g., "1j30m ...", "1h 15m ..."
  const compoundRe = /^(?:dalam\s+|in\s+)?(\d{1,2})\s*(?:j|jam|h|hr|hrs|hour|hours)\s*(\d{1,2})\s*(?:m|min|mins|menit|mnt)\b[\s:,-]*(.*)$/i;
  const compMatch = input.match(compoundRe);
  if (compMatch) {
    const hrs = Number(compMatch[1]);
    const mins = Number(compMatch[2]);
    const totalMs = (hrs * 60 + mins) * 60 * 1000;
    if (totalMs > 0) {
      const title = (compMatch[3] || '').trim() || `Pengingat ${hrs}j ${mins}m`;
      return { ok: true, title, triggerAt: nowMs + totalMs, parsedKind: 'duration' };
    }
  }

  // 2. Single duration prefix: e.g., "15m meeting", "20 menit istirahat", "1j cek build", "30s test"
  const durRe = /^(?:dalam\s+|in\s+)?(\d{1,4})\s*(s|sec|detik|dtk|m|min|mins|menit|mnt|j|jam|h|hr|hrs|hour|hours)\b[\s:,-]*(.*)$/i;
  const durMatch = input.match(durRe);
  if (durMatch) {
    const amount = Number(durMatch[1]);
    const unit = durMatch[2].toLowerCase();
    let multMs = 60 * 1000;
    if (unit.startsWith('s') || unit.startsWith('d')) multMs = 1000;
    else if (unit.startsWith('j') || unit.startsWith('h')) multMs = 60 * 60 * 1000;
    const totalMs = amount * multMs;
    if (totalMs > 0 && totalMs <= 7 * 24 * 60 * 60 * 1000) {
      const title = (durMatch[3] || '').trim() || `Pengingat ${amount}${unit[0]}`;
      return { ok: true, title, triggerAt: nowMs + totalMs, parsedKind: 'duration' };
    }
  }

  // 3. Clock time prefix: "17:00 push kode", "jam 09.30 standup", "pukul 14:15 call"
  const clockRe = /^(?:jam\s+|pukul\s+|at\s+)?(\d{1,2})[:.](\d{2})\b[\s:,-]*(.*)$/i;
  const clockMatch = input.match(clockRe);
  if (clockMatch) {
    const hh = Number(clockMatch[1]);
    const mm = Number(clockMatch[2]);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      const target = new Date(nowMs);
      target.setSeconds(0, 0);
      target.setHours(hh, mm, 0, 0);
      if (target.getTime() <= nowMs + 5000) {
        target.setDate(target.getDate() + 1);
      }
      const padH = String(hh).padStart(2, '0');
      const padM = String(mm).padStart(2, '0');
      const title = (clockMatch[3] || '').trim() || `Alarm ${padH}:${padM}`;
      return { ok: true, title, triggerAt: target.getTime(), parsedKind: 'clock' };
    }
  }

  return {
    ok: false,
    error: 'Format waktu belum dikenali. Contoh: "15m meeting", "1j cek deploy", atau "17:00 push kode".',
  };
}

module.exports = {
  HUB_FILENAME,
  getTodayKey,
  normalizeProjectKey,
  makeId,
  getDefaultHubData,
  loadHubData,
  saveHubData,
  parseQuickReminderInput,
  clampInt,
};
