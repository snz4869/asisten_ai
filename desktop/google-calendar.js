const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const STORE_FILENAME = 'miku-google-calendar.json';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_CAL_EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

const MAX_ICS_BYTES = 2 * 1024 * 1024;
const MAX_ICS_EVENTS = 2000;
const MAX_ICS_OCCURRENCES = 5000;
const ICS_FETCH_TIMEOUT_MS = 15000;
const ICS_TOO_BIG_ERROR = `Ukuran file iCal terlalu besar (maks ${Math.round(MAX_ICS_BYTES / 1024)} KB).`;

const DAY_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const MEET_LINK_RE = /https?:\/\/(?:meet\.google\.com\/[a-z0-9-]+|(?:[\w-]+\.)?zoom\.us\/(?:j|my|wc\/join)\/[^\s<>"')]+|teams\.(?:microsoft|live)\.com\/l\/meetup-join\/[^\s<>"')]+|[\w.-]*webex\.com\/[^\s<>"')]+)/i;

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function isValidHttpUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch (_) {
    return false;
  }
}

function extractMeetLink(...texts) {
  for (const t of texts) {
    if (!t || typeof t !== 'string') continue;
    const m = t.match(MEET_LINK_RE);
    if (m) return m[0].replace(/[.,;)]+$/, '');
  }
  return '';
}

// ---- Optional secret encryption via Electron safeStorage ----

function encryptSecret(plain, safeStorage) {
  if (!plain) return '';
  try {
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return { __enc: safeStorage.encryptString(String(plain)).toString('base64') };
    }
  } catch (_) {
    // fallback to plain string if OS keychain unavailable
  }
  return String(plain);
}

function decryptSecret(val, safeStorage) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object' && typeof val.__enc === 'string') {
    try {
      if (safeStorage && typeof safeStorage.decryptString === 'function') {
        return safeStorage.decryptString(Buffer.from(val.__enc, 'base64'));
      }
    } catch (_) {
      return '';
    }
  }
  return '';
}

// ---- Timezone & iCal (RFC 5545) Parser ----

function unescapeIcsText(str) {
  return String(str || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function getTimeZoneOffsetMs(timeZone, utcGuessMs) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = {};
    for (const p of fmt.formatToParts(new Date(utcGuessMs))) {
      if (p.type !== 'literal') parts[p.type] = Number(p.value);
    }
    const asUtc = Date.UTC(
      parts.year,
      (parts.month || 1) - 1,
      parts.day || 1,
      parts.hour === 24 ? 0 : (parts.hour || 0),
      parts.minute || 0,
      parts.second || 0
    );
    return asUtc - utcGuessMs;
  } catch (_) {
    return null;
  }
}

function parseIcsDate(value, params = {}) {
  const clean = String(value || '').trim();
  if (!clean) return null;

  // All-day: YYYYMMDD
  const dateOnly = clean.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly || String(params.VALUE || '').toUpperCase() === 'DATE') {
    const m = dateOnly || clean.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
    return { ms: d.getTime(), allDay: true };
  }

  // Date-time: YYYYMMDDTHHMMSS(Z)?
  const dt = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i);
  if (!dt) return null;
  const [, y, mo, da, hh, mm, ss, zFlag] = dt;
  const Y = Number(y);
  const M = Number(mo) - 1;
  const D = Number(da);
  const H = Number(hh);
  const Mi = Number(mm);
  const S = Number(ss);

  if (zFlag) {
    return { ms: Date.UTC(Y, M, D, H, Mi, S), allDay: false };
  }

  const tzid = params.TZID ? String(params.TZID).replace(/^"|"$/g, '') : '';
  if (tzid) {
    const guessUtc = Date.UTC(Y, M, D, H, Mi, S);
    const offset1 = getTimeZoneOffsetMs(tzid, guessUtc);
    if (offset1 !== null) {
      let resolved = guessUtc - offset1;
      const offset2 = getTimeZoneOffsetMs(tzid, resolved);
      if (offset2 !== null && offset2 !== offset1) {
        resolved = guessUtc - offset2;
      }
      return { ms: resolved, allDay: false };
    }
  }

  // Floating local time
  return { ms: new Date(Y, M, D, H, Mi, S, 0).getTime(), allDay: false };
}

function parseIcsDurationMs(raw) {
  const m = String(raw || '').trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = Number(m[2] || 0);
  const days = Number(m[3] || 0);
  const hrs = Number(m[4] || 0);
  const mins = Number(m[5] || 0);
  const secs = Number(m[6] || 0);
  return sign * (((weeks * 7 + days) * 24 + hrs) * 3600 + mins * 60 + secs) * 1000;
}

function parseRRule(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim().toUpperCase();
    const v = part.slice(idx + 1).trim().toUpperCase();
    out[k] = v;
  }
  return out;
}

// shortcut: covers common Google Calendar RRULE patterns (DAILY/WEEKLY/MONTHLY/YEARLY + INTERVAL/BYDAY/COUNT/UNTIL); exotic rules (e.g. BYSETPOS/BYWEEKNO) upgrade to a full rrule library if needed
function expandRRuleOccurrences(baseStartMs, durationMs, rruleRaw, exdateSet, windowStartMs, windowEndMs) {
  const rule = parseRRule(rruleRaw);
  const freq = rule.FREQ;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) {
    return baseStartMs + durationMs >= windowStartMs && baseStartMs <= windowEndMs ? [baseStartMs] : [];
  }

  const interval = clampInt(rule.INTERVAL || 1, 1, 100, 1);
  const maxCount = rule.COUNT ? clampInt(rule.COUNT, 1, 5000, 5000) : Infinity;
  let untilMs = windowEndMs;
  if (rule.UNTIL) {
    const parsedUntil = parseIcsDate(rule.UNTIL);
    if (parsedUntil) {
      const endOfUntil = parsedUntil.allDay ? parsedUntil.ms + 86400000 - 1 : parsedUntil.ms;
      untilMs = Math.min(untilMs, endOfUntil);
    }
  }
  if (untilMs < windowStartMs - durationMs) return [];

  const results = [];
  const baseDate = new Date(baseStartMs);
  const baseH = baseDate.getHours();
  const baseMi = baseDate.getMinutes();
  const baseS = baseDate.getSeconds();
  const baseDayOfMonth = baseDate.getDate();

  let emittedTotal = 0;
  const maxSteps = 4000;

  const pushIfMatch = (ms) => {
    if (ms < baseStartMs || ms > untilMs) return false;
    emittedTotal += 1;
    if (emittedTotal > maxCount) return false;
    if (ms > windowEndMs) return false;
    if (ms + durationMs >= windowStartMs && !exdateSet.has(ms)) {
      results.push(ms);
    }
    return true;
  };

  if (freq === 'WEEKLY' && rule.BYDAY) {
    const byDays = rule.BYDAY.split(',')
      .map((token) => DAY_MAP[token.replace(/^[+-]?\d+/, '')])
      .filter((d) => d !== undefined)
      .sort((a, b) => a - b);
    if (byDays.length === 0) byDays.push(baseDate.getDay());

    // Align to Sunday of baseDate's week
    const weekStart = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() - baseDate.getDay(), baseH, baseMi, baseS, 0);
    // Fast-forward weekStart close to windowStartMs when COUNT is not set
    if (!Number.isFinite(maxCount) && weekStart.getTime() < windowStartMs - 14 * 86400000) {
      const stepMs = interval * 7 * 86400000;
      const skip = Math.max(0, Math.floor((windowStartMs - 14 * 86400000 - weekStart.getTime()) / stepMs));
      weekStart.setDate(weekStart.getDate() + skip * interval * 7);
    }

    for (let step = 0; step < maxSteps; step++) {
      if (weekStart.getTime() > untilMs || emittedTotal >= maxCount) break;
      for (const dow of byDays) {
        const occ = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + dow, baseH, baseMi, baseS, 0);
        const occMs = occ.getTime();
        if (occMs < baseStartMs) continue;
        if (occMs > untilMs || emittedTotal >= maxCount) break;
        pushIfMatch(occMs);
      }
      weekStart.setDate(weekStart.getDate() + interval * 7);
    }
    return results;
  }

  const cursor = new Date(baseStartMs);
  // Fast-forward DAILY/WEEKLY when no COUNT
  if (!Number.isFinite(maxCount) && (freq === 'DAILY' || freq === 'WEEKLY')) {
    const unitDays = freq === 'WEEKLY' ? 7 : 1;
    const stepMs = interval * unitDays * 86400000;
    if (cursor.getTime() < windowStartMs - durationMs - 2 * 86400000) {
      const skip = Math.max(0, Math.floor((windowStartMs - durationMs - 2 * 86400000 - cursor.getTime()) / stepMs));
      cursor.setDate(cursor.getDate() + skip * interval * unitDays);
    }
  }

  for (let step = 0; step < maxSteps; step++) {
    const ms = cursor.getTime();
    if (ms > untilMs || emittedTotal >= maxCount) break;
    pushIfMatch(ms);

    if (freq === 'DAILY') {
      cursor.setDate(cursor.getDate() + interval);
    } else if (freq === 'WEEKLY') {
      cursor.setDate(cursor.getDate() + interval * 7);
    } else if (freq === 'MONTHLY') {
      const nextMonth = cursor.getMonth() + interval;
      const targetYear = cursor.getFullYear() + Math.floor(nextMonth / 12);
      const targetMonth = ((nextMonth % 12) + 12) % 12;
      const daysInTarget = new Date(targetYear, targetMonth + 1, 0).getDate();
      cursor.setFullYear(targetYear, targetMonth, Math.min(baseDayOfMonth, daysInTarget));
    } else if (freq === 'YEARLY') {
      cursor.setFullYear(cursor.getFullYear() + interval);
    }
  }

  return results;
}

async function readIcsTextLimited(resp, maxBytes) {
  const lenHeader = resp.headers && typeof resp.headers.get === 'function'
    ? Number(resp.headers.get('content-length'))
    : NaN;
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) throw new Error(ICS_TOO_BIG_ERROR);
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error(ICS_TOO_BIG_ERROR);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(ICS_TOO_BIG_ERROR);
  return text;
}

function parseIcsEvents(icsText, windowStartMs, windowEndMs) {
  const unfolded = String(icsText || '').replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  const rawEvents = [];
  let current = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === 'BEGIN:VEVENT') {
      current = rawEvents.length < MAX_ICS_EVENTS ? { exdates: [] } : null;
      continue;
    }
    if (trimmed === 'END:VEVENT') {
      if (current) rawEvents.push(current);
      current = null;
      continue;
    }
    if (!current || !line) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const left = line.slice(0, colonIdx);
    const val = line.slice(colonIdx + 1);
    const [rawName, ...paramParts] = left.split(';');
    const name = rawName.trim().toUpperCase();
    const params = {};
    for (const p of paramParts) {
      const eq = p.indexOf('=');
      if (eq > 0) {
        params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1).trim();
      }
    }

    if (name === 'UID') current.uid = val.trim();
    else if (name === 'SUMMARY') current.summary = unescapeIcsText(val).trim();
    else if (name === 'DESCRIPTION') current.description = unescapeIcsText(val).trim();
    else if (name === 'LOCATION') current.location = unescapeIcsText(val).trim();
    else if (name === 'URL') current.url = val.trim();
    else if (name === 'STATUS') current.status = val.trim().toUpperCase();
    else if (name === 'DTSTART') current.dtstart = parseIcsDate(val, params);
    else if (name === 'DTEND') current.dtend = parseIcsDate(val, params);
    else if (name === 'DURATION') current.durationMs = parseIcsDurationMs(val);
    else if (name === 'RRULE') current.rrule = val.trim();
    else if (name === 'RECURRENCE-ID') current.recurrenceId = parseIcsDate(val, params);
    else if (name === 'EXDATE') {
      for (const item of val.split(',')) {
        const parsed = parseIcsDate(item, params);
        if (parsed) current.exdates.push(parsed.ms);
      }
    }
  }

  // Track RECURRENCE-ID overrides so master RRULE doesn't duplicate overridden/cancelled instances
  const overrideMap = new Map();
  for (const ev of rawEvents) {
    if (ev.uid && ev.recurrenceId) {
      if (!overrideMap.has(ev.uid)) overrideMap.set(ev.uid, new Set());
      overrideMap.get(ev.uid).add(ev.recurrenceId.ms);
    }
  }

  const events = [];
  for (const ev of rawEvents) {
    if (events.length >= MAX_ICS_OCCURRENCES) break;
    if (ev.status === 'CANCELLED' || !ev.dtstart) continue;
    const allDay = Boolean(ev.dtstart.allDay);
    const startMs = ev.dtstart.ms;
    let endMs = ev.dtend ? ev.dtend.ms : 0;
    if (!endMs || endMs <= startMs) {
      if (ev.durationMs > 0) endMs = startMs + ev.durationMs;
      else endMs = startMs + (allDay ? 86400000 : 3600000);
    }
    const durationMs = Math.max(60000, endMs - startMs);
    const title = ev.summary || '(Tanpa Judul)';
    const location = ev.location || '';
    const description = ev.description || '';
    const meetLink = extractMeetLink(ev.url, location, description);

    if (ev.rrule && !ev.recurrenceId) {
      const exSet = new Set(ev.exdates);
      const overrides = overrideMap.get(ev.uid);
      if (overrides) {
        for (const ms of overrides) exSet.add(ms);
      }
      const occs = expandRRuleOccurrences(startMs, durationMs, ev.rrule, exSet, windowStartMs, windowEndMs);
      for (const occStart of occs) {
        if (events.length >= MAX_ICS_OCCURRENCES) break;
        events.push({
          id: `${ev.uid || 'ics'}_${occStart}`,
          title,
          startMs: occStart,
          endMs: occStart + durationMs,
          allDay,
          location,
          description: description.slice(0, 600),
          meetLink,
          htmlLink: '',
          source: 'ical',
          calendarId: 'ical',
        });
      }
    } else if (endMs >= windowStartMs && startMs <= windowEndMs) {
      events.push({
        id: `${ev.uid || 'ics'}_${startMs}`,
        title,
        startMs,
        endMs,
        allDay,
        location,
        description: description.slice(0, 600),
        meetLink,
        htmlLink: '',
        source: 'ical',
        calendarId: 'ical',
      });
    }
  }

  events.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return events.slice(0, 250);
}

// ---- Google API Event Normalization ----

function normalizeGoogleApiEvent(item) {
  if (!item || item.status === 'cancelled' || !item.start) return null;
  let startMs = 0;
  let endMs = 0;
  let allDay = false;

  if (item.start.date) {
    allDay = true;
    const [y, m, d] = item.start.date.split('-').map(Number);
    startMs = new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0).getTime();
    if (item.end && item.end.date) {
      const [ey, em, ed] = item.end.date.split('-').map(Number);
      endMs = new Date(ey, (em || 1) - 1, ed || 1, 0, 0, 0, 0).getTime();
    } else {
      endMs = startMs + 86400000;
    }
  } else if (item.start.dateTime) {
    startMs = Date.parse(item.start.dateTime);
    endMs = item.end && item.end.dateTime ? Date.parse(item.end.dateTime) : startMs + 3600000;
  }

  if (!Number.isFinite(startMs) || startMs <= 0) return null;
  if (!Number.isFinite(endMs) || endMs <= startMs) endMs = startMs + (allDay ? 86400000 : 3600000);

  const confVideo = item.conferenceData && Array.isArray(item.conferenceData.entryPoints)
    ? item.conferenceData.entryPoints.find((ep) => ep && ep.entryPointType === 'video' && ep.uri)
    : null;
  const meetLink =
    (confVideo && confVideo.uri) ||
    item.hangoutLink ||
    extractMeetLink(item.location, item.description);

  return {
    id: String(item.id || `${startMs}`),
    title: String(item.summary || '(Tanpa Judul)').trim(),
    startMs,
    endMs,
    allDay,
    location: String(item.location || '').trim(),
    description: String(item.description || '').trim().slice(0, 600),
    meetLink: String(meetLink || ''),
    htmlLink: String(item.htmlLink || ''),
    source: 'oauth',
    calendarId: 'primary',
  };
}

function parseOAuthClientJson(rawText) {
  const parsed = JSON.parse(String(rawText || ''));
  const block = parsed.installed || parsed.web || parsed;
  const clientId = String(block.client_id || block.clientId || '').trim();
  const clientSecret = String(block.client_secret || block.clientSecret || '').trim();
  if (!clientId) {
    throw new Error('File JSON tidak mengandung client_id OAuth Google yang valid.');
  }
  return {
    clientId,
    clientSecret,
    clientType: parsed.installed ? 'installed' : (parsed.web ? 'web' : 'unknown'),
  };
}

// ---- Main Manager ----

class GoogleCalendarManager {
  constructor({
    userDataDir = '',
    safeStorage = null,
    openExternal = null,
    fetchImpl = null,
    onChange = null,
    onEventAlert = null,
  } = {}) {
    this.userDataDir = userDataDir;
    this.safeStorage = safeStorage;
    this.openExternal = openExternal;
    this.fetch = fetchImpl || globalThis.fetch;
    this.onChange = onChange || (() => {});
    this.onEventAlert = onEventAlert || (() => {});

    this.state = this._loadState();
    this.syncing = false;
    this._syncPromise = null;
    this.lastError = '';
    this.oauthPending = false;
    this._oauthServer = null;
    this._oauthTimeout = null;
    this._syncTimer = null;
    this._alertTimer = null;
  }

  _storePath() {
    return this.userDataDir ? path.join(this.userDataDir, STORE_FILENAME) : '';
  }

  _defaultState() {
    return {
      version: 1,
      icalUrl: '',
      oauth: {
        clientId: '',
        clientSecret: '',
        accessToken: '',
        refreshToken: '',
        expiresAt: 0,
        email: '',
      },
      remindBeforeMin: 10,
      autoSyncMin: 5,
      rangeDays: 60,
      cachedEvents: [],
      lastSyncAt: 0,
      notifiedKeys: {},
    };
  }

  _loadState() {
    const def = this._defaultState();
    const p = this._storePath();
    if (!p || !fs.existsSync(p)) return def;
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const oauthRaw = (raw && raw.oauth) || {};
      const now = Date.now();
      const notifiedKeys = {};
      if (raw && raw.notifiedKeys && typeof raw.notifiedKeys === 'object') {
        for (const [k, ts] of Object.entries(raw.notifiedKeys)) {
          if (Number(ts) && now - Number(ts) < 24 * 3600 * 1000) {
            notifiedKeys[k] = Number(ts);
          }
        }
      }
      return {
        version: 1,
        icalUrl: typeof raw.icalUrl === 'string' ? raw.icalUrl.trim() : '',
        oauth: {
          clientId: String(oauthRaw.clientId || '').trim(),
          clientSecret: decryptSecret(oauthRaw.clientSecret, this.safeStorage),
          accessToken: decryptSecret(oauthRaw.accessToken, this.safeStorage),
          refreshToken: decryptSecret(oauthRaw.refreshToken, this.safeStorage),
          expiresAt: Number(oauthRaw.expiresAt) || 0,
          email: String(oauthRaw.email || '').trim(),
        },
        remindBeforeMin: clampInt(raw.remindBeforeMin, 0, 60, 10),
        autoSyncMin: clampInt(raw.autoSyncMin, 1, 60, 5),
        rangeDays: clampInt(raw.rangeDays, 14, 365, 60),
        cachedEvents: Array.isArray(raw.cachedEvents) ? raw.cachedEvents.slice(0, 250) : [],
        lastSyncAt: Number(raw.lastSyncAt) || 0,
        notifiedKeys,
      };
    } catch (err) {
      console.error('[GoogleCalendar] Failed to load state:', err.message);
      return def;
    }
  }

  _persist() {
    const p = this._storePath();
    if (!p) return;
    try {
      const payload = {
        version: 1,
        icalUrl: this.state.icalUrl,
        oauth: {
          clientId: this.state.oauth.clientId,
          clientSecret: encryptSecret(this.state.oauth.clientSecret, this.safeStorage),
          accessToken: encryptSecret(this.state.oauth.accessToken, this.safeStorage),
          refreshToken: encryptSecret(this.state.oauth.refreshToken, this.safeStorage),
          expiresAt: this.state.oauth.expiresAt,
          email: this.state.oauth.email,
        },
        remindBeforeMin: this.state.remindBeforeMin,
        autoSyncMin: this.state.autoSyncMin,
        rangeDays: this.state.rangeDays,
        cachedEvents: this.state.cachedEvents.slice(0, 250),
        lastSyncAt: this.state.lastSyncAt,
        notifiedKeys: this.state.notifiedKeys,
      };
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
      console.error('[GoogleCalendar] Failed to save state:', err.message);
    }
  }

  getActiveMode() {
    if (this.state.oauth.refreshToken || this.state.oauth.accessToken) return 'oauth';
    if (this.state.icalUrl) return 'ical';
    return 'none';
  }

  start() {
    this.stop();
    this._scheduleSyncTimer();
    this._alertTimer = setInterval(() => this.checkUpcomingAlerts(), 15000);
    if (this.getActiveMode() !== 'none') {
      this.syncEvents().catch(() => {});
    }
  }

  stop() {
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
    if (this._alertTimer) {
      clearInterval(this._alertTimer);
      this._alertTimer = null;
    }
    this.cancelOAuth();
  }

  _scheduleSyncTimer() {
    if (this._syncTimer) clearInterval(this._syncTimer);
    const ms = clampInt(this.state.autoSyncMin, 1, 60, 5) * 60 * 1000;
    this._syncTimer = setInterval(() => {
      if (this.getActiveMode() !== 'none') {
        this.syncEvents().catch(() => {});
      }
    }, ms);
  }

  // ---- iCal Connection ----

  async saveIcalUrl({ icalUrl = '', remindBeforeMin } = {}) {
    const clean = String(icalUrl || '').trim();
    if (!clean) {
      return { ok: false, error: 'Masukkan URL iCal (.ics) Google Calendar terlebih dahulu.' };
    }
    if (!isValidHttpUrl(clean)) {
      return { ok: false, error: 'URL harus diawali https:// atau http://.' };
    }
    if (remindBeforeMin !== undefined) {
      this.state.remindBeforeMin = clampInt(remindBeforeMin, 0, 60, this.state.remindBeforeMin);
    }
    const prevUrl = this.state.icalUrl;
    this.state.icalUrl = clean;
    this._persist();

    // Verify by syncing immediately if not currently overridden by OAuth
    if (this.getActiveMode() === 'ical') {
      const res = await this.syncEvents();
      if (!res.ok) {
        this.state.icalUrl = prevUrl;
        this._persist();
        this.onChange(this.getSnapshot());
        return res;
      }
      return res;
    }

    this.onChange(this.getSnapshot());
    return { ok: true, snapshot: this.getSnapshot() };
  }

  disconnectIcal() {
    this.state.icalUrl = '';
    if (this.getActiveMode() === 'none') {
      this.state.cachedEvents = [];
      this.state.lastSyncAt = 0;
    }
    this.lastError = '';
    this._persist();
    this.onChange(this.getSnapshot());
    return { ok: true, snapshot: this.getSnapshot() };
  }

  // ---- Google OAuth 2.0 Loopback Flow (PKCE) ----

  cancelOAuth() {
    if (this._oauthTimeout) {
      clearTimeout(this._oauthTimeout);
      this._oauthTimeout = null;
    }
    if (this._oauthServer) {
      try { this._oauthServer.close(); } catch (_) {}
      this._oauthServer = null;
    }
    if (this.oauthPending) {
      this.oauthPending = false;
      this.onChange(this.getSnapshot());
    }
  }

  async startOAuth({ clientId = '', clientSecret = '' } = {}) {
    const cid = String(clientId || this.state.oauth.clientId || '').trim();
    const csec = String(clientSecret !== undefined ? clientSecret : this.state.oauth.clientSecret || '').trim();
    if (!cid) {
      return { ok: false, error: 'Masukkan Google OAuth Client ID (Desktop App) atau import file client_secret.json.' };
    }

    this.cancelOAuth();
    this.state.oauth.clientId = cid;
    this.state.oauth.clientSecret = csec;
    this._persist();

    const stateToken = crypto.randomBytes(24).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        this.cancelOAuth();
        this.onChange(this.getSnapshot());
        resolve(result);
      };

      const server = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (reqUrl.pathname !== '/oauth2callback') {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
          }

          const errParam = reqUrl.searchParams.get('error');
          const code = reqUrl.searchParams.get('code');
          const returnedState = reqUrl.searchParams.get('state') || '';

          const stateValid =
            returnedState.length === stateToken.length &&
            crypto.timingSafeEqual(Buffer.from(returnedState), Buffer.from(stateToken));

          if (errParam || !code || !stateValid) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              '<!doctype html><html><body style="font-family:Segoe UI,sans-serif;background:#0A1426;color:#EDF6FF;padding:32px;text-align:center;">' +
              '<h2 style="color:#FF6B8E;">Login Google Calendar Dibatalkan</h2>' +
              '<p>Silakan tutup tab ini dan coba lagi dari Miku Companion.</p></body></html>'
            );
            finish({ ok: false, error: errParam ? `OAuth ditolak: ${errParam}` : 'Validasi OAuth gagal.' });
            return;
          }

          const port = server.address().port;
          const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
          const tokenParams = new URLSearchParams({
            code,
            client_id: cid,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
            code_verifier: codeVerifier,
          });
          if (csec) tokenParams.set('client_secret', csec);

          const tokenResp = await this.fetch(GOOGLE_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: tokenParams.toString(),
          });
          const tokenData = await tokenResp.json().catch(() => ({}));
          if (!tokenResp.ok || !tokenData.access_token) {
            const msg = tokenData.error_description || tokenData.error || `HTTP ${tokenResp.status}`;
            res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              '<!doctype html><html><body style="font-family:Segoe UI,sans-serif;background:#0A1426;color:#EDF6FF;padding:32px;text-align:center;">' +
              '<h2 style="color:#FF6B8E;">Gagal Menukar Token Google</h2>' +
              '<p>Cek kembali Client ID / Client Secret (tipe Desktop App) lalu coba lagi.</p></body></html>'
            );
            finish({ ok: false, error: `Gagal login Google: ${msg}` });
            return;
          }

          this.state.oauth.accessToken = tokenData.access_token;
          if (tokenData.refresh_token) {
            this.state.oauth.refreshToken = tokenData.refresh_token;
          }
          this.state.oauth.expiresAt = Date.now() + (Number(tokenData.expires_in) || 3600) * 1000;

          // Best-effort fetch user email
          try {
            const uResp = await this.fetch(GOOGLE_USERINFO_URL, {
              headers: { Authorization: `Bearer ${this.state.oauth.accessToken}` },
            });
            if (uResp.ok) {
              const uData = await uResp.json();
              if (uData && uData.email) this.state.oauth.email = String(uData.email);
            }
          } catch (_) {
            // optional
          }

          this.lastError = '';
          this._persist();

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            '<!doctype html><html><body style="font-family:Segoe UI,sans-serif;background:#0A1426;color:#EDF6FF;padding:36px;text-align:center;">' +
            '<h2 style="color:#00E8FF;">✨ Google Calendar Terhubung ke Miku!</h2>' +
            '<p>Tab ini boleh ditutup dan kembali ke jendela Miku Companion.</p></body></html>'
          );

          await this.syncEvents().catch(() => {});
          finish({ ok: true, email: this.state.oauth.email, snapshot: this.getSnapshot() });
        } catch (err) {
          try {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('OAuth callback error');
          } catch (_) {}
          finish({ ok: false, error: `Error OAuth: ${err.message}` });
        }
      });

      server.on('error', (err) => {
        finish({ ok: false, error: `Gagal membuka callback lokal: ${err.message}` });
      });

      server.listen(0, '127.0.0.1', () => {
        this._oauthServer = server;
        this.oauthPending = true;
        this.onChange(this.getSnapshot());

        const port = server.address().port;
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
        const authUrl = new URL(GOOGLE_AUTH_URL);
        authUrl.searchParams.set('client_id', cid);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', GOOGLE_SCOPES);
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'consent');
        authUrl.searchParams.set('state', stateToken);
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');

        this._oauthTimeout = setTimeout(() => {
          finish({ ok: false, error: 'Login Google timeout (3 menit). Silakan coba lagi.' });
        }, 180000);

        if (typeof this.openExternal === 'function') {
          this.openExternal(authUrl.toString());
        }
      });
    });
  }

  async _ensureValidAccessToken() {
    const { accessToken, refreshToken, expiresAt, clientId, clientSecret } = this.state.oauth;
    if (accessToken && expiresAt > Date.now() + 60000) {
      return accessToken;
    }
    if (!refreshToken || !clientId) {
      throw new Error('Sesi Google Calendar berakhir. Silakan login ulang dengan Google.');
    }

    const body = new URLSearchParams({
      client_id: clientId,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    if (clientSecret) body.set('client_secret', clientSecret);

    const resp = await this.fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.access_token) {
      if (data.error === 'invalid_grant') {
        this.state.oauth.accessToken = '';
        this.state.oauth.refreshToken = '';
        this.state.oauth.expiresAt = 0;
        this._persist();
        throw new Error('Akses Google Calendar dicabut atau kadaluarsa. Silakan login ulang.');
      }
      throw new Error(data.error_description || data.error || `Gagal refresh token (HTTP ${resp.status})`);
    }

    this.state.oauth.accessToken = data.access_token;
    this.state.oauth.expiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    this._persist();
    return this.state.oauth.accessToken;
  }

  async disconnectOAuth() {
    this.cancelOAuth();
    const token = this.state.oauth.refreshToken || this.state.oauth.accessToken;
    if (token) {
      try {
        await this.fetch(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(token)}`, { method: 'POST' });
      } catch (_) {
        // best effort revoke
      }
    }
    this.state.oauth.accessToken = '';
    this.state.oauth.refreshToken = '';
    this.state.oauth.expiresAt = 0;
    this.state.oauth.email = '';
    this.lastError = '';
    if (this.getActiveMode() === 'none') {
      this.state.cachedEvents = [];
      this.state.lastSyncAt = 0;
    }
    this._persist();
    this.onChange(this.getSnapshot());
    if (this.getActiveMode() === 'ical') {
      await this.syncEvents().catch(() => {});
    }
    return { ok: true, snapshot: this.getSnapshot() };
  }

  updateSettings({ remindBeforeMin, autoSyncMin, rangeDays } = {}) {
    let rangeChanged = false;
    if (remindBeforeMin !== undefined) {
      this.state.remindBeforeMin = clampInt(remindBeforeMin, 0, 60, this.state.remindBeforeMin);
    }
    if (autoSyncMin !== undefined) {
      this.state.autoSyncMin = clampInt(autoSyncMin, 1, 60, this.state.autoSyncMin);
      this._scheduleSyncTimer();
    }
    if (rangeDays !== undefined) {
      const nextRange = clampInt(rangeDays, 14, 365, this.state.rangeDays);
      if (nextRange !== this.state.rangeDays) {
        this.state.rangeDays = nextRange;
        rangeChanged = true;
      }
    }
    this._persist();
    this.onChange(this.getSnapshot());
    if (rangeChanged && this.getActiveMode() !== 'none') {
      return this.syncEvents({ waitIfBusy: true });
    }
    return { ok: true, snapshot: this.getSnapshot() };
  }

  _mergeEventIntoCache(ev) {
    if (!ev || !ev.id) return;
    const filtered = this.state.cachedEvents.filter((item) => item.id !== ev.id);
    filtered.push(ev);
    filtered.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    this.state.cachedEvents = filtered.slice(0, 250);
  }

  // ---- Sync Events (OAuth or iCal) ----

  async syncEvents({ waitIfBusy = false } = {}) {
    const mode = this.getActiveMode();
    if (mode === 'none') {
      return { ok: false, error: 'Google Calendar belum terhubung.' };
    }
    if (this.syncing) {
      if (!waitIfBusy || !this._syncPromise) {
        return { ok: true, snapshot: this.getSnapshot() };
      }
      await this._syncPromise.catch(() => {});
    }

    const run = (async () => {
      this.syncing = true;
      this.onChange(this.getSnapshot());

      try {
        const now = new Date();
        const rangeDays = clampInt(this.state.rangeDays, 14, 365, 60);
        const windowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const windowEnd = new Date(windowStart.getTime() + rangeDays * 86400000);
        let events = [];

        if (mode === 'oauth') {
          const token = await this._ensureValidAccessToken();
          const url = new URL(GOOGLE_CAL_EVENTS_URL);
          url.searchParams.set('singleEvents', 'true');
          url.searchParams.set('orderBy', 'startTime');
          url.searchParams.set('timeMin', windowStart.toISOString());
          url.searchParams.set('timeMax', windowEnd.toISOString());
          url.searchParams.set('maxResults', '250');

          const resp = await this.fetch(url.toString(), {
            headers: { Authorization: `Bearer ${token}` },
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) {
            const msg = (data.error && data.error.message) || `HTTP ${resp.status}`;
            throw new Error(`Google Calendar API error: ${msg}`);
          }
          events = (Array.isArray(data.items) ? data.items : [])
            .map(normalizeGoogleApiEvent)
            .filter(Boolean);
        } else {
          const controller = new AbortController();
          const fetchTimer = setTimeout(() => controller.abort(), ICS_FETCH_TIMEOUT_MS);
          let text;
          try {
            const resp = await this.fetch(this.state.icalUrl, {
              headers: { Accept: 'text/calendar, text/plain, */*' },
              signal: controller.signal,
            });
            if (!resp.ok) {
              throw new Error(`Gagal memuat URL iCal (HTTP ${resp.status}). Pastikan link rahasia iCal benar.`);
            }
            text = await readIcsTextLimited(resp, MAX_ICS_BYTES);
          } catch (err) {
            if (err && err.name === 'AbortError') {
              throw new Error(`Permintaan URL iCal melebihi batas waktu ${ICS_FETCH_TIMEOUT_MS / 1000} detik.`);
            }
            throw err;
          } finally {
            clearTimeout(fetchTimer);
          }
          if (!/BEGIN:VCALENDAR/i.test(text)) {
            throw new Error('URL tidak mengembalikan file kalender iCal (.ics) yang valid.');
          }
          events = parseIcsEvents(text, windowStart.getTime(), windowEnd.getTime());
        }

        this.state.cachedEvents = events.slice(0, 250);
        this.state.lastSyncAt = Date.now();
        this.lastError = '';
        this._persist();
        this.checkUpcomingAlerts();
        return { ok: true, count: events.length, snapshot: this.getSnapshot() };
      } catch (err) {
        this.lastError = err.message || 'Gagal sinkronisasi Google Calendar.';
        return { ok: false, error: this.lastError, snapshot: this.getSnapshot() };
      } finally {
        this.syncing = false;
        this._syncPromise = null;
        this.onChange(this.getSnapshot());
      }
    })();

    this._syncPromise = run;
    return run;
  }

  // ---- Write Operations (OAuth only) ----

  async createEvent({
    title = '',
    date = '',
    startTime = '09:00',
    endTime = '10:00',
    allDay = false,
    location = '',
    description = '',
    addGoogleMeet = false,
  } = {}) {
    if (this.getActiveMode() !== 'oauth') {
      return { ok: false, error: 'Menambah acara butuh koneksi Google OAuth 2.0.' };
    }
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return { ok: false, error: 'Judul acara tidak boleh kosong.' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '').trim())) {
      return { ok: false, error: 'Pilih tanggal acara yang valid (YYYY-MM-DD).' };
    }

    try {
      const token = await this._ensureValidAccessToken();
      const [y, m, d] = date.split('-').map(Number);
      const body = {
        summary: cleanTitle.slice(0, 200),
        location: String(location || '').trim().slice(0, 240) || undefined,
        description: String(description || '').trim().slice(0, 1000) || undefined,
      };

      if (allDay) {
        const nextDay = new Date(y, m - 1, d + 1);
        const endDateStr = `${nextDay.getFullYear()}-${String(nextDay.getMonth() + 1).padStart(2, '0')}-${String(nextDay.getDate()).padStart(2, '0')}`;
        body.start = { date };
        body.end = { date: endDateStr };
      } else {
        const [sh, sm] = String(startTime || '09:00').split(':').map(Number);
        const [eh, em] = String(endTime || '10:00').split(':').map(Number);
        const startDt = new Date(y, m - 1, d, sh || 0, sm || 0, 0, 0);
        let endDt = new Date(y, m - 1, d, eh || 0, em || 0, 0, 0);
        if (endDt.getTime() <= startDt.getTime()) {
          endDt = new Date(startDt.getTime() + 3600000);
        }
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
        body.start = { dateTime: startDt.toISOString(), timeZone: tz };
        body.end = { dateTime: endDt.toISOString(), timeZone: tz };
      }

      const url = new URL(GOOGLE_CAL_EVENTS_URL);
      if (addGoogleMeet) {
        url.searchParams.set('conferenceDataVersion', '1');
        body.conferenceData = {
          createRequest: {
            requestId: `miku_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        };
      }

      const resp = await this.fetch(url.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const msg = (data.error && data.error.message) || `HTTP ${resp.status}`;
        return { ok: false, error: `Gagal membuat acara: ${msg}` };
      }

      const created = normalizeGoogleApiEvent(data);
      let note = '';
      if (created) {
        const now = new Date();
        const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
        const daysAhead = Math.ceil((created.startMs - todayStartMs) / 86400000);

        // Auto-expand view window if the new event is further ahead (within 1 year) so user sees it right away
        if (daysAhead > this.state.rangeDays && daysAhead <= 365) {
          const presets = [30, 60, 90, 365];
          this.state.rangeDays = presets.find((p) => p >= daysAhead) || 365;
          note = `Rentang tampilan otomatis diperluas ke ${this.state.rangeDays === 365 ? '1 Tahun' : `${this.state.rangeDays} Hari`} agar acara terlihat.`;
        } else if (created.endMs < todayStartMs) {
          note = 'Acara tersimpan di Google Calendar (tanggal sudah lewat, tidak tampil di daftar jadwal mendatang).';
        } else if (daysAhead > 365) {
          note = 'Acara tersimpan di Google Calendar (lebih dari 1 tahun ke depan).';
        }

        // Optimistically merge into cache so UI shows it immediately even if Google API lags briefly
        this._mergeEventIntoCache(created);
        this._persist();
        this.onChange(this.getSnapshot());
      }

      await this.syncEvents({ waitIfBusy: true }).catch(() => {});

      // Keep newly created in-window event visible if Google GET hasn't indexed it yet
      if (created) {
        const now = new Date();
        const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
        const winEndMs = todayStartMs + clampInt(this.state.rangeDays, 14, 365, 60) * 86400000;
        const inWindow = created.endMs >= todayStartMs && created.startMs <= winEndMs;
        if (inWindow && !this.state.cachedEvents.some((e) => e.id === created.id)) {
          this._mergeEventIntoCache(created);
          this._persist();
          this.onChange(this.getSnapshot());
        }
      }

      return { ok: true, event: created, note, snapshot: this.getSnapshot() };
    } catch (err) {
      return { ok: false, error: err.message || 'Gagal membuat acara di Google Calendar.' };
    }
  }

  async deleteEvent(eventId) {
    if (this.getActiveMode() !== 'oauth') {
      return { ok: false, error: 'Menghapus acara butuh koneksi Google OAuth 2.0.' };
    }
    const cleanId = String(eventId || '').trim();
    if (!cleanId) return { ok: false, error: 'ID acara tidak valid.' };

    try {
      const token = await this._ensureValidAccessToken();
      const resp = await this.fetch(`${GOOGLE_CAL_EVENTS_URL}/${encodeURIComponent(cleanId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok && resp.status !== 204 && resp.status !== 410) {
        const data = await resp.json().catch(() => ({}));
        const msg = (data.error && data.error.message) || `HTTP ${resp.status}`;
        return { ok: false, error: `Gagal menghapus acara: ${msg}` };
      }

      this.state.cachedEvents = this.state.cachedEvents.filter((e) => e.id !== cleanId);
      this._persist();
      this.onChange(this.getSnapshot());
      return { ok: true, snapshot: this.getSnapshot() };
    } catch (err) {
      return { ok: false, error: err.message || 'Gagal menghapus acara.' };
    }
  }

  // ---- Alerts & Contextual Greeting Helper ----

  checkUpcomingAlerts(nowMs = Date.now()) {
    const leadMin = this.state.remindBeforeMin;
    if (!leadMin || leadMin <= 0) return [];
    const leadMs = leadMin * 60 * 1000;
    const triggered = [];
    let dirty = false;

    for (const ev of this.state.cachedEvents) {
      if (!ev || ev.allDay) continue;
      const deltaMs = ev.startMs - nowMs;
      // Trigger from H-leadMin up to 2 minutes after start (if app just launched)
      if (deltaMs <= leadMs && deltaMs >= -2 * 60 * 1000) {
        const key = `${ev.id}@${ev.startMs}`;
        if (!this.state.notifiedKeys[key]) {
          this.state.notifiedKeys[key] = nowMs;
          dirty = true;
          const minutesLeft = Math.max(0, Math.ceil(deltaMs / 60000));
          triggered.push({ event: ev, minutesLeft });
          this.onEventAlert(ev, minutesLeft);
        }
      }
    }

    if (dirty) this._persist();
    return triggered;
  }

  getGreetingSummary(nowMs = Date.now()) {
    if (this.getActiveMode() === 'none' || this.state.cachedEvents.length === 0) return '';
    const now = new Date(nowMs);
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const dayEnd = dayStart + 86400000;

    const todayRemaining = this.state.cachedEvents.filter(
      (ev) => ev.endMs > nowMs && ev.startMs < dayEnd && ev.endMs > dayStart
    );
    if (todayRemaining.length === 0) return '';

    const nextTimed = todayRemaining.find((ev) => !ev.allDay && ev.startMs >= nowMs) || todayRemaining[0];
    const clock = nextTimed.allDay
      ? 'seharian'
      : `${String(new Date(nextTimed.startMs).getHours()).padStart(2, '0')}:${String(new Date(nextTimed.startMs).getMinutes()).padStart(2, '0')}`;
    const shortTitle = nextTimed.title.length > 34 ? `${nextTimed.title.slice(0, 33)}…` : nextTimed.title;
    return `📅 Hari ini ada ${todayRemaining.length} jadwal — terdekat ${clock}: ${shortTitle}`;
  }

  getSnapshot(nowMs = Date.now()) {
    const mode = this.getActiveMode();
    const now = new Date(nowMs);
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const dayEnd = dayStart + 86400000;
    const events = this.state.cachedEvents.filter((ev) => ev.endMs >= dayStart);
    const todayCount = events.filter((ev) => ev.endMs > nowMs && ev.startMs < dayEnd).length;
    const nextEvent = events.find((ev) => !ev.allDay && ev.endMs > nowMs) || events[0] || null;

    return {
      mode,
      connected: mode !== 'none',
      canWrite: mode === 'oauth',
      syncing: this.syncing,
      oauthPending: this.oauthPending,
      lastSyncAt: this.state.lastSyncAt,
      lastError: this.lastError,
      remindBeforeMin: this.state.remindBeforeMin,
      autoSyncMin: this.state.autoSyncMin,
      rangeDays: this.state.rangeDays,
      icalConfigured: Boolean(this.state.icalUrl),
      icalUrlMasked: this.state.icalUrl
        ? `${this.state.icalUrl.slice(0, 36)}…`
        : '',
      oauthConfigured: Boolean(this.state.oauth.clientId),
      oauthClientId: this.state.oauth.clientId,
      oauthHasSecret: Boolean(this.state.oauth.clientSecret),
      oauthEmail: this.state.oauth.email,
      todayCount,
      nextEvent,
      events,
    };
  }
}

module.exports = {
  GoogleCalendarManager,
  parseIcsEvents,
  parseIcsDate,
  parseOAuthClientJson,
  normalizeGoogleApiEvent,
  extractMeetLink,
  isValidHttpUrl,
};
