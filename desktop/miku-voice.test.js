const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MikuVoiceEngine,
  VOICE_PRESETS,
  sanitizeSpokenText,
  splitIntoTtsChunks,
  getVoicePreset,
} = require('./miku-voice');
const {
  timeStretchPcm,
  pickBestFemaleVoice,
} = require('./voice-dsp');
const {
  preprocessSupertonicText,
  encodeWav16BitMono,
  isModelReady,
} = require('./supertonic-tts');
const {
  numberToIndonesianWords,
  normalizeIndonesianForPocket,
  normalizeVocalLoudness,
  isPocketModelReady,
} = require('./pocket-tts');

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

test('VOICE_PRESETS configure feminine vocal shaping and smooth conversational tempo', () => {
  for (const id of ['miku', 'cute', 'soft', 'natural', 'jp_vibe']) {
    const p = VOICE_PRESETS[id];
    assert.ok(p, `Missing preset ${id}`);
    assert.ok(p.pitchShift > 1.0 && p.pitchShift <= 1.42, `Unexpected pitchShift for ${id}`);
    assert.ok(p.tempo >= 0.98 && p.tempo <= 1.16, `Tempo should stay fluent and smooth for ${id}`);
    assert.ok(p.pitchShift / p.tempo <= 1.24, `Stretch ratio should remain gentle/artifact-free for ${id}`);
    assert.ok(p.lowShelfGainDb < 0, `Expected low-shelf chest-lightening cut for ${id}`);
    assert.ok(p.deEssGainDb < 0, `Expected de-esser cut for ${id}`);
    assert.ok(p.airGainDb > 0, `Expected feminine breathy air shelf for ${id}`);
    assert.ok(p.lowPassFreq >= 10000 && p.lowPassFreq <= 12500, `Expected open silky low-pass for ${id}`);
  }
  assert.equal(getVoicePreset('soft').id, 'soft');
});

test('WSOLA timeStretchPcm stretches duration smoothly while preserving F0 pitch and click-free edges', () => {
  const sr = 24000;
  const durSec = 0.6;
  const n = Math.round(sr * durSec);
  const f0 = 200; // 200 Hz vocal fundamental
  const input = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    // Speech-like harmonic waveform (F0 + 2*F0 + 3*F0)
    input[i] = 0.45 * Math.sin(2 * Math.PI * f0 * t)
      + 0.25 * Math.sin(2 * Math.PI * 2 * f0 * t)
      + 0.12 * Math.sin(2 * Math.PI * 3 * f0 * t);
  }

  const stretchFactor = 1.18;
  const out = timeStretchPcm(input, sr, stretchFactor);

  // Length matches requested stretch closely
  const ratio = out.length / input.length;
  assert.ok(ratio > 1.12 && ratio < 1.24, `Unexpected stretch ratio: ${ratio}`);

  // No NaNs, peak safely bounded, soft click-free edges
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    assert.ok(Number.isFinite(out[i]), 'Output contains non-finite sample');
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  assert.ok(peak > 0.4 && peak <= 0.961, `Unexpected output peak: ${peak}`);
  assert.ok(Math.abs(out[0]) < 0.01, 'Start sample should fade smoothly from 0');
  assert.ok(Math.abs(out[out.length - 1]) < 0.01, 'End sample should fade smoothly to 0');

  // Verify F0 pitch period (~120 samples at 24kHz) is preserved in the steady middle via autocorrelation
  const mid = Math.floor(out.length * 0.4);
  const win = 600;
  let bestLag = 0;
  let bestCorr = -Infinity;
  for (let lag = 90; lag <= 150; lag++) {
    let sum = 0;
    for (let j = 0; j < win; j++) sum += out[mid + j] * out[mid + j + lag];
    if (sum > bestCorr) {
      bestCorr = sum;
      bestLag = lag;
    }
  }
  const measuredF0 = sr / bestLag;
  assert.ok(Math.abs(measuredF0 - f0) <= 5, `WSOLA shifted pitch unexpectedly: ${measuredF0} Hz vs ${f0} Hz`);
});

test('WSOLA voiced-only stretching leaves inter-syllable gaps and unvoiced consonants unstretched', () => {
  const sr = 24000;
  // Simulate "se-la-mat": 80ms unvoiced /s/ + 160ms vowel + 50ms silence dip + 160ms vowel
  const segS = Math.round(sr * 0.08);
  const segV1 = Math.round(sr * 0.16);
  const segGap = Math.round(sr * 0.05);
  const segV2 = Math.round(sr * 0.16);
  const input = new Float32Array(segS + segV1 + segGap + segV2);

  let seed = 12345;
  for (let i = 0; i < segS; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    input[i] = ((seed / 0xffffffff) * 2 - 1) * 0.18; // high-ZCR unvoiced fricative
  }
  for (let i = 0; i < segV1; i++) {
    const t = i / sr;
    input[segS + i] = 0.5 * Math.sin(2 * Math.PI * 210 * t);
  }
  // segGap stays 0 (inter-syllable dip)
  for (let i = 0; i < segV2; i++) {
    const t = i / sr;
    input[segS + segV1 + segGap + i] = 0.5 * Math.sin(2 * Math.PI * 210 * t);
  }

  const out = timeStretchPcm(input, sr, 1.15);
  // Count low-energy gap samples inside the output (between the two vowels)
  let gapSamples = 0;
  const searchStart = Math.round(sr * 0.18);
  const searchEnd = out.length - Math.round(sr * 0.10);
  for (let i = searchStart; i < searchEnd; i++) {
    if (Math.abs(out[i]) < 0.01) gapSamples++;
  }
  // The 50ms gap (1200 samples) must NOT have been stretched wider
  assert.ok(gapSamples <= segGap + Math.round(sr * 0.015), `Inter-syllable gap widened: ${gapSamples} vs ${segGap}`);
});

test('pickBestFemaleVoice prefers female Indonesian/Japanese or female fallback over male voices', () => {
  const winVoices = [
    { name: 'Microsoft David Desktop', lang: 'en-US' },
    { name: 'Microsoft Zira Desktop', lang: 'en-US' },
    { name: 'Microsoft Mark', lang: 'en-US' },
  ];
  const pickedEnFallback = pickBestFemaleVoice(winVoices, 'id');
  assert.equal(pickedEnFallback.name, 'Microsoft Zira Desktop');

  const mixedVoices = [
    { name: 'Microsoft Andika', lang: 'id-ID' },
    { name: 'Microsoft Gadis Online (Natural)', lang: 'id-ID' },
    { name: 'Microsoft Zira Desktop', lang: 'en-US' },
  ];
  const pickedId = pickBestFemaleVoice(mixedVoices, 'id');
  assert.equal(pickedId.name, 'Microsoft Gadis Online (Natural)');
});

test('Supertonic helpers normalize text, wrap lang tags, and encode valid 44.1kHz WAV buffers', () => {
  const proc = preprocessSupertonicText('Halo Mao ✨ — siap bantu', 'id');
  assert.equal(proc, '<id>Halo Mao - siap bantu.</id>');
  assert.equal(isModelReady('Z:/nonexistent-dir-xyz'), false);

  const samples = new Float32Array(4410);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.5 * Math.sin((2 * Math.PI * 240 * i) / 44100);
  }
  const wav = encodeWav16BitMono(samples, 44100);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 44100);
  assert.ok(wav.length > 44);
});

test('MikuVoiceEngine uses local Supertonic engine when ready and falls back cleanly on error', async () => {
  const fakeWav = encodeWav16BitMono(new Float32Array(2048).fill(0.1), 44100);
  let neuralCalls = 0;
  const mockNeural = {
    isAvailable: () => true,
    preload: async () => true,
    synthesizeWavBuffer: async () => {
      neuralCalls += 1;
      return fakeWav;
    },
  };
  let httpCalls = 0;
  const fakeMp3 = Buffer.alloc(256, 0x49);
  const mockFetch = async () => {
    httpCalls += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
    };
  };

  const engine = new MikuVoiceEngine({ fetchImpl: mockFetch, supertonic: mockNeural });
  const r1 = await engine.synthesize({ text: 'Selamat pagi Mao!', preset: 'miku' });
  assert.equal(r1.ok, true);
  assert.equal(r1.engine, 'supertonic');
  assert.equal(r1.mime, 'audio/wav');
  assert.equal(neuralCalls, 1);
  assert.equal(httpCalls, 0);

  // Cache hit avoids re-running ONNX
  const r2 = await engine.synthesize({ text: 'Selamat pagi Mao!', preset: 'miku' });
  assert.equal(r2.ok, true);
  assert.equal(neuralCalls, 1);

  // Fallback to Google TTS if Supertonic throws
  const brokenNeural = {
    isAvailable: () => true,
    synthesizeWavBuffer: async () => { throw new Error('onnx error'); },
  };
  const fbEngine = new MikuVoiceEngine({ fetchImpl: mockFetch, supertonic: brokenNeural });
  const r3 = await fbEngine.synthesize({ text: 'Tes fallback', preset: 'soft' });
  assert.equal(r3.ok, true);
  assert.equal(r3.engine, 'google');
  assert.equal(httpCalls, 1);
});

test('Pocket TTS Indonesian normalizer converts uppercase, clock times, and numbers into lowercase vocab', () => {
  assert.equal(numberToIndonesianWords(0), 'nol');
  assert.equal(numberToIndonesianWords(14), 'empat belas');
  assert.equal(numberToIndonesianWords(30), 'tiga puluh');
  assert.equal(numberToIndonesianWords(125), 'seratus dua puluh lima');
  assert.equal(numberToIndonesianWords(2026), 'dua ribu dua puluh enam');

  const out = normalizeIndonesianForPocket('Selamat Pagi! Rapat jam 14:30, tinggal 5 menit lagi! ✨');
  assert.equal(out, 'selamat pagi. rapat jam empat belas lewat tiga puluh, tinggal lima menit lagi.');
  assert.equal(/[A-Z0-9!]/.test(out), false);
  assert.equal(isPocketModelReady('Z:/nonexistent-pocket-dir'), false);

  // Quiet soft-voice PCM (RMS ~0.03) is cleanly normalized upward with safe <=0.79 headroom
  const quiet = new Float32Array(2400);
  for (let i = 0; i < quiet.length; i++) quiet[i] = 0.045 * Math.sin((2 * Math.PI * 240 * i) / 24000);
  const boosted = normalizeVocalLoudness(quiet, 0.14, 4.5);
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < boosted.length; i++) {
    sumSq += boosted[i] * boosted[i];
    peak = Math.max(peak, Math.abs(boosted[i]));
  }
  const newRms = Math.sqrt(sumSq / boosted.length);
  assert.ok(newRms > 0.11 && newRms < 0.18, `Unexpected normalized RMS: ${newRms}`);
  assert.ok(peak <= 0.79, `Unexpected peak clipping: ${peak}`);
});

test('MikuVoiceEngine.synthesizeStream streams Pocket TTS chunks and caches completed output', async () => {
  let pocketCalls = 0;
  const mockPocket = {
    isAvailable: () => true,
    preload: async () => true,
    synthesizeStream: async (_text, _opts, onChunk) => {
      pocketCalls += 1;
      const c1 = new Float32Array(1200).fill(0.1);
      const c2 = new Float32Array(1200).fill(0.05);
      onChunk({ pcm: c1, sampleRate: 24000, isFirst: true, isLast: false });
      onChunk({ pcm: c2, sampleRate: 24000, isFirst: false, isLast: true });
      const combined = new Float32Array(2400);
      combined.set(c1, 0);
      combined.set(c2, 1200);
      return { pcm: combined, sampleRate: 24000, aborted: false };
    },
  };

  const engine = new MikuVoiceEngine({ pocket: mockPocket });
  const received = [];
  const r1 = await engine.synthesizeStream(
    { text: 'Halo Mao!', preset: 'miku' },
    (chunk) => received.push(chunk)
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.engine, 'pocket');
  assert.equal(received.length, 2);
  assert.equal(received[0].isFirst, true);
  assert.equal(received[1].isLast, true);
  assert.equal(pocketCalls, 1);

  // Second call hits cache -> replays all sentence chunks cleanly with zero extra ONNX call
  const cachedChunks = [];
  const r2 = await engine.synthesizeStream(
    { text: 'Halo Mao!', preset: 'miku' },
    (chunk) => cachedChunks.push(chunk)
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.cached, true);
  assert.equal(cachedChunks.length, 2);
  assert.equal(pocketCalls, 1);
});
