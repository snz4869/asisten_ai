const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  GoogleCalendarManager,
  parseIcsEvents,
  parseOAuthClientJson,
  extractMeetLink,
  isValidHttpUrl,
} = require('./google-calendar');

test('parseIcsEvents handles folded lines, TZID, all-day, RRULE, EXDATE, overrides, and Meet links', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standup-1',
    'SUMMARY:Daily Standup\\, Tim Miku',
    'DESCRIPTION:Join here: https://meet.google.com/abc-defg-hij\\nAgenda: ',
    ' sprint check',
    'DTSTART;TZID=Asia/Jakarta:20261209T100000',
    'DTEND;TZID=Asia/Jakarta:20261209T103000',
    'RRULE:FREQ=DAILY;COUNT=4',
    'EXDATE;TZID=Asia/Jakarta:20261210T100000',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:standup-1',
    'RECURRENCE-ID;TZID=Asia/Jakarta:20261211T100000',
    'SUMMARY:Standup Rescheduled',
    'DTSTART;TZID=Asia/Jakarta:20261211T110000',
    'DTEND;TZID=Asia/Jakarta:20261211T113000',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:holiday-1',
    'SUMMARY:Cuti Bersama',
    'DTSTART;VALUE=DATE:20261209',
    'DTEND;VALUE=DATE:20261210',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:cancelled-1',
    'STATUS:CANCELLED',
    'SUMMARY:Batal',
    'DTSTART:20261209T140000Z',
    'DTEND:20261209T150000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const winStart = new Date(2026, 11, 9, 0, 0, 0).getTime();
  const winEnd = new Date(2026, 11, 15, 0, 0, 0).getTime();
  const events = parseIcsEvents(ics, winStart, winEnd);

  // Expect: Cuti Bersama (Dec 9) + Standup Dec 9 + Standup Rescheduled Dec 11 + Standup Dec 12 (Dec 10 excluded, cancelled skipped)
  assert.equal(events.length, 4);
  const allDay = events.find((e) => e.title === 'Cuti Bersama');
  assert.ok(allDay && allDay.allDay === true);

  const firstStandup = events.find((e) => e.title === 'Daily Standup, Tim Miku');
  assert.ok(firstStandup);
  assert.equal(firstStandup.meetLink, 'https://meet.google.com/abc-defg-hij');
  assert.match(firstStandup.description, /Agenda: sprint check/);

  const rescheduled = events.find((e) => e.title === 'Standup Rescheduled');
  assert.ok(rescheduled);
  assert.equal(events.some((e) => e.title === 'Batal'), false);
});

test('extractMeetLink and isValidHttpUrl enforce safe URLs', () => {
  assert.equal(extractMeetLink('Room A', 'Zoom: https://us02web.zoom.us/j/123456789.'), 'https://us02web.zoom.us/j/123456789');
  assert.equal(isValidHttpUrl('https://calendar.google.com/calendar/ical/test/basic.ics'), true);
  assert.equal(isValidHttpUrl('file:///C:/Windows/win.ini'), false);
  assert.equal(isValidHttpUrl('javascript:alert(1)'), false);
});

test('parseOAuthClientJson reads installed and web client files', () => {
  const installed = parseOAuthClientJson(JSON.stringify({
    installed: { client_id: 'abc.apps.googleusercontent.com', client_secret: 'sec-123' },
  }));
  assert.equal(installed.clientId, 'abc.apps.googleusercontent.com');
  assert.equal(installed.clientSecret, 'sec-123');
  assert.equal(installed.clientType, 'installed');

  assert.throws(() => parseOAuthClientJson('{}'));
});

test('GoogleCalendarManager syncs iCal, triggers single alert, encrypts OAuth tokens, and creates/deletes events', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-gcal-test-'));
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`ENC:${s}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').replace(/^ENC:/, ''),
  };

  const now = Date.now();
  const soonStart = new Date(now + 5 * 60 * 1000);
  const soonEnd = new Date(now + 35 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const fmtUtc = (d) =>
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;

  const sampleIcs = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:soon-1',
    'SUMMARY:Review Demo Miku',
    `DTSTART:${fmtUtc(soonStart)}`,
    `DTEND:${fmtUtc(soonEnd)}`,
    'LOCATION:https://meet.google.com/xyz-uvwx-rst',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const alerts = [];
  const fetchCalls = [];
  const mockFetch = async (url, opts = {}) => {
    fetchCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
    if (String(url).includes('basic.ics')) {
      return { ok: true, status: 200, text: async () => sampleIcs };
    }
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'new-access-tok', expires_in: 3600 }) };
    }
    if (String(url).includes('/calendars/primary/events') && (opts.method || 'GET') === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: 'ev-1',
              summary: 'Sprint Planning',
              start: { dateTime: soonStart.toISOString() },
              end: { dateTime: soonEnd.toISOString() },
              hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc',
              htmlLink: 'https://calendar.google.com/event?eid=1',
            },
          ],
        }),
      };
    }
    if (String(url).includes('/calendars/primary/events') && opts.method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'ev-created',
          summary: 'New Meeting',
          start: { dateTime: soonStart.toISOString() },
          end: { dateTime: soonEnd.toISOString() },
        }),
      };
    }
    if (String(url).includes('/calendars/primary/events/ev-1') && opts.method === 'DELETE') {
      return { ok: true, status: 204, json: async () => ({}) };
    }
    return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
  };

  try {
    const mgr = new GoogleCalendarManager({
      userDataDir: tmpDir,
      safeStorage: fakeSafeStorage,
      fetchImpl: mockFetch,
      onEventAlert: (ev, mins) => alerts.push({ title: ev.title, mins }),
    });

    // Reject unsafe URL
    const bad = await mgr.saveIcalUrl({ icalUrl: 'file:///etc/passwd' });
    assert.equal(bad.ok, false);

    // Connect iCal + sync + fire alert once
    const okIcal = await mgr.saveIcalUrl({ icalUrl: 'https://calendar.google.com/calendar/ical/me/basic.ics', remindBeforeMin: 10 });
    assert.equal(okIcal.ok, true);
    assert.equal(okIcal.count, 1);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].title, 'Review Demo Miku');

    // Second alert check must NOT duplicate
    const secondCheck = mgr.checkUpcomingAlerts();
    assert.equal(secondCheck.length, 0);

    // Greeting summary mentions today's event
    const greeting = mgr.getGreetingSummary();
    assert.match(greeting, /Review Demo Miku/);

    // Simulate OAuth tokens saved + encrypted on disk
    mgr.state.oauth.clientId = 'cid-1';
    mgr.state.oauth.clientSecret = 'super-secret';
    mgr.state.oauth.refreshToken = 'ref-tok';
    mgr.state.oauth.expiresAt = 0; // force refresh
    mgr._persist();

    const diskRaw = fs.readFileSync(path.join(tmpDir, 'miku-google-calendar.json'), 'utf8');
    assert.equal(diskRaw.includes('super-secret'), false, 'Client secret should be encrypted on disk');
    assert.equal(diskRaw.includes('ref-tok'), false, 'Refresh token should be encrypted on disk');

    // Reload from disk and verify OAuth refresh + sync + create + delete
    const mgr2 = new GoogleCalendarManager({
      userDataDir: tmpDir,
      safeStorage: fakeSafeStorage,
      fetchImpl: mockFetch,
    });
    assert.equal(mgr2.getActiveMode(), 'oauth');
    const syncRes = await mgr2.syncEvents();
    assert.equal(syncRes.ok, true);
    assert.equal(mgr2.getSnapshot().events[0].title, 'Sprint Planning');

    const createRes = await mgr2.createEvent({
      title: 'New Meeting',
      date: '2026-12-09',
      startTime: '14:00',
      endTime: '15:00',
      addGoogleMeet: true,
    });
    assert.equal(createRes.ok, true);

    const delRes = await mgr2.deleteEvent('ev-1');
    assert.equal(delRes.ok, true);
    assert.equal(mgr2.getSnapshot().events.some((e) => e.id === 'ev-1'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createEvent auto-expands rangeDays and keeps newly created event visible even if immediate GET lags', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-gcal-range-'));
  const futureDate = new Date(Date.now() + 75 * 86400000);
  const yyyy = futureDate.getFullYear();
  const mm = String(futureDate.getMonth() + 1).padStart(2, '0');
  const dd = String(futureDate.getDate()).padStart(2, '0');
  const futureDateStr = `${yyyy}-${mm}-${dd}`;
  const futureStartIso = new Date(yyyy, futureDate.getMonth(), futureDate.getDate(), 10, 0, 0).toISOString();
  const futureEndIso = new Date(yyyy, futureDate.getMonth(), futureDate.getDate(), 11, 0, 0).toISOString();

  const mockFetch = async (url, opts = {}) => {
    if (String(url).includes('/calendars/primary/events') && opts.method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'ev-far-future',
          summary: 'Onboarding Hari Pertama',
          start: { dateTime: futureStartIso },
          end: { dateTime: futureEndIso },
        }),
      };
    }
    if (String(url).includes('/calendars/primary/events') && (opts.method || 'GET') === 'GET') {
      // Simulate Google Calendar API eventual consistency returning empty list immediately after POST
      return { ok: true, status: 200, json: async () => ({ items: [] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  try {
    const mgr = new GoogleCalendarManager({ userDataDir: tmpDir, fetchImpl: mockFetch });
    mgr.state.oauth.clientId = 'cid-1';
    mgr.state.oauth.accessToken = 'valid-tok';
    mgr.state.oauth.expiresAt = Date.now() + 3600000;
    mgr.state.rangeDays = 14;

    const res = await mgr.createEvent({
      title: 'Onboarding Hari Pertama',
      date: futureDateStr,
      startTime: '10:00',
      endTime: '11:00',
    });

    assert.equal(res.ok, true);
    assert.equal(mgr.getSnapshot().rangeDays, 90);
    assert.ok(res.snapshot.events.some((e) => e.id === 'ev-far-future'), 'Created event must remain visible');
    assert.match(res.note, /90 Hari/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
