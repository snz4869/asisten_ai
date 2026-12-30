const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GoogleCalendarManager, parseIcsEvents } = require('./google-calendar');

function icsDate(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

test('parseIcsEvents caps the number of parsed events', () => {
  const now = Date.now();
  const lines = ['BEGIN:VCALENDAR'];
  for (let i = 0; i < 3000; i++) {
    lines.push('BEGIN:VEVENT', `UID:u${i}`, `SUMMARY:E${i}`, `DTSTART:${icsDate(now + 60000)}`, `DTEND:${icsDate(now + 120000)}`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const events = parseIcsEvents(lines.join('\r\n'), now - 86400000, now + 86400000);
  assert.equal(events.length, 250);
});

test('parseIcsEvents finishes quickly on many recurring events', () => {
  const base = new Date('2026-01-01T10:00:00Z').getTime();
  const lines = ['BEGIN:VCALENDAR'];
  for (let i = 0; i < 50; i++) {
    lines.push('BEGIN:VEVENT', `UID:r${i}`, `SUMMARY:R${i}`, 'DTSTART:20260101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;INTERVAL=1', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const started = Date.now();
  const events = parseIcsEvents(lines.join('\r\n'), base - 86400000, base + 365 * 86400000);
  assert.equal(events.length, 250);
  assert.ok(Date.now() - started < 1000);
});

test('syncEvents rejects an oversized iCal response', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-gcal-limit-'));
  try {
    const bigIcs = `BEGIN:VCALENDAR\r\n${'X'.repeat(3 * 1024 * 1024)}\r\nEND:VCALENDAR`;
    const mgr = new GoogleCalendarManager({
      userDataDir: tmpDir,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => bigIcs }),
    });
    mgr.state.icalUrl = 'https://calendar.google.com/calendar/ical/me/basic.ics';
    const res = await mgr.syncEvents();
    assert.equal(res.ok, false);
    assert.match(res.error, /terlalu besar/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('syncEvents aborts when the iCal fetch times out', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-gcal-timeout-'));
  try {
    const mgr = new GoogleCalendarManager({
      userDataDir: tmpDir,
      fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    });
    mgr.state.icalUrl = 'https://calendar.google.com/calendar/ical/me/basic.ics';
    const originalSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, Math.min(ms, 10), ...args);
    let res;
    try {
      res = await mgr.syncEvents();
    } finally {
      global.setTimeout = originalSetTimeout;
    }
    assert.equal(res.ok, false);
    assert.match(res.error, /batas waktu/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
