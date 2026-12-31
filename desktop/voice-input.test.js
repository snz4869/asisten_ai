const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { VoiceInputManager, encodePcm16ToWav, MIN_AUDIO_BYTES } = require('./voice-input');

test('encodePcm16ToWav builds valid RIFF/WAVE header and preserves PCM payload', () => {
  const pcm = Buffer.alloc(1600, 0);
  pcm.writeInt16LE(1234, 0);
  pcm.writeInt16LE(-1234, 2);

  const wav = encodePcm16ToWav(pcm, 16000);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 16000); // sample rate
  assert.equal(wav.readUInt16LE(34), 16); // bits per sample
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test('VoiceInputManager rejects audio shorter than minimum threshold', async () => {
  const mgr = new VoiceInputManager();
  try {
    const res = await mgr.transcribePcm(new Uint8Array(MIN_AUDIO_BYTES - 10), { sampleRate: 16000, language: 'id' });
    assert.equal(res.ok, false);
    assert.ok(res.error && res.error.includes('singkat'));
  } finally {
    mgr.dispose();
  }
});

test('VoiceInputManager reports expected environment fields', () => {
  const mgr = new VoiceInputManager();
  try {
    const env = mgr.getEnvironment();
    assert.equal(typeof env.whisperReady, 'boolean');
    assert.equal(typeof env.winSpeechReady, 'boolean');
    assert.ok(['whisper', 'win-speech', 'none'].includes(env.activeEngine));
  } finally {
    mgr.dispose();
  }
});

test('VoiceInputManager refuses English fallback when language is id or auto without Whisper', async () => {
  const mgr = new VoiceInputManager();
  try {
    mgr.getEnvironment = () => ({
      pythonBin: 'python',
      whisperReady: false,
      winSpeechReady: true,
      activeEngine: 'win-speech',
    });
    let winSpeechCalled = false;
    mgr.transcribeWithWinSpeech = async () => {
      winSpeechCalled = true;
      return { ok: true, text: 'wrong english', engine: 'win-speech', language: 'en-US' };
    };
    const pcm = Buffer.alloc(16000, 0);
    const resId = await mgr.transcribePcm(pcm, { sampleRate: 16000, language: 'id' });
    assert.equal(resId.ok, false);
    assert.equal(resId.needsWhisper, true);
    assert.equal(resId.engine, 'none');
    assert.equal(winSpeechCalled, false);

    const resAuto = await mgr.transcribePcm(pcm, { sampleRate: 16000, language: 'auto' });
    assert.equal(resAuto.ok, false);
    assert.equal(resAuto.needsWhisper, true);
    assert.equal(resAuto.engine, 'none');
    assert.equal(winSpeechCalled, false);
  } finally {
    mgr.dispose();
  }
});

test('VoiceInputManager.transcribeWithWinSpeech handles silent WAV cleanly on Windows', { skip: process.platform !== 'win32', timeout: 25000 }, async () => {
  const mgr = new VoiceInputManager();
  const wavPath = path.join(os.tmpdir(), `miku-voice-test-${Date.now()}.wav`);
  try {
    const silentPcm = Buffer.alloc(16000, 0); // 0.5s @ 16kHz 16-bit mono
    fs.writeFileSync(wavPath, encodePcm16ToWav(silentPcm, 16000));
    const res = await mgr.transcribeWithWinSpeech(wavPath);
    assert.equal(res.ok, true, `win-speech failed: ${res.error || 'unknown'}`);
    assert.equal(res.engine, 'win-speech');
    assert.equal(typeof res.text, 'string');
  } finally {
    try { if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath); } catch (_) {}
    mgr.dispose();
  }
});

test('VoiceInputManager transcribes Indonesian via faster-whisper worker when installed', { skip: !new VoiceInputManager().getEnvironment().whisperReady, timeout: 120000 }, async () => {
  const mgr = new VoiceInputManager();
  try {
    const silentPcm = Buffer.alloc(16000, 0); // 0.5s @ 16kHz 16-bit mono
    const res = await mgr.transcribePcm(silentPcm, { sampleRate: 16000, language: 'id', model: 'small' });
    assert.equal(res.ok, true, `whisper failed: ${res.error || 'unknown'}`);
    assert.equal(res.engine, 'whisper');
    assert.equal(typeof res.text, 'string');
  } finally {
    mgr.dispose();
  }
});
