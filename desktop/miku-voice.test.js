const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MikuVoiceEngine,
  sanitizeSpokenText,
  splitIntoTtsChunks,
  getVoicePreset,
} = require('./miku-voice');

test('sanitizeSpokenText strips emojis, URLs, markdown, and reads clock times naturally', () => {
  const out = sanitizeSpokenText('📅 *Daily Standup* — jam 14:30! https://meet.google.com/abc-defg-hij ✨\nSiap?');
  assert.equal(out.includes('http'), false);
  assert.equal(out.includes('📅'), false);
  assert.equal(out.includes('*'), false);
  assert.match(out, /Daily Standup/);
  assert.match(out, /14 lewat 30/);
  assert.match(out, /Siap\?/);
});

test('splitIntoTtsChunks breaks long text cleanly under 180 chars per chunk', () => {
  const longText =
    'Selamat pagi! Hari ini ada 3 jadwal penting di Google Calendar kamu. ' +
    'Pertama adalah Daily Standup jam 09:00, lalu Review Sprint jam 11:00, ' +
    'dan sore nanti ada Demo Fitur Baru bersama seluruh tim pengembang Miku Companion.';
  const chunks = splitIntoTtsChunks(longText, 120);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) {
    assert.ok(c.length <= 120, `Chunk too long: ${c.length}`);
  }
});

test('MikuVoiceEngine synthesizes chunks, caches repeated text, and handles HTTP failure cleanly', async () => {
  let calls = 0;
  const fakeMp3 = Buffer.alloc(256, 0x49);
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
    };
  };

  const engine = new MikuVoiceEngine({ fetchImpl: mockFetch });
  const r1 = await engine.synthesize({ text: 'Halo Miku! ✨', preset: 'miku' });
  assert.equal(r1.ok, true);
  assert.equal(r1.audioChunks.length, 1);
  assert.equal(r1.preset.id, 'miku');
  assert.equal(calls, 1);

  // Second call hits cache (no extra fetch)
  const r2 = await engine.synthesize({ text: 'Halo Miku! ✨', preset: 'miku' });
  assert.equal(r2.ok, true);
  assert.equal(calls, 1);

  // Unknown preset falls back safely to miku
  assert.equal(getVoicePreset('unknown').id, 'miku');

  // Network error returns ok: false with spokenText for offline fallback
  const failEngine = new MikuVoiceEngine({
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const r3 = await failEngine.synthesize({ text: 'Pengingat rapat', preset: 'cute' });
  assert.equal(r3.ok, false);
  assert.equal(r3.spokenText, 'Pengingat rapat');
  assert.equal(r3.preset.id, 'cute');
});
