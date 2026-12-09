const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SupertonicTtsEngine, encodeWav16BitMono } = require('./supertonic-tts');
const { PocketTtsIndonesianEngine } = require('./pocket-tts');
const { PraatKawaiiWorker } = require('./praat-worker');

const DISK_CACHE_VERSION = 'v6_praat_natural';
const MAX_DISK_CACHE_FILES = 80;

const VOICE_PRESETS = {
  miku: {
    id: 'miku',
    label: 'Mao Lembut & Lucu (Anime Studio)',
    lang: 'id',
    preferredEngine: 'supertonic',
    // Supertonic 3 style-arithmetic (44.1 kHz studio, zero sternness) + Praat PSOLA kawaii!
    neuralStyle: 'soft_cute',
    neuralSteps: 7,
    neuralSpeed: 0.98,
    neuralPitch: 1.0,
    neuralAirDb: 0.4,
    praat: { formant: 1.11, pitchMedian: 280, pitchRange: 1.12, duration: 1.03, lowPassHz: 9200 },
    // Pocket TTS secondary fallback
    pocketVoice: 'luna_kawaii',
    pocketTemperature: 0.22,
    pocketEosThreshold: -2.0,
    pocketPitch: 1.07,
    pocketUseWsola: false,
    // Google Translate fallback DSP
    pitchShift: 1.3,
    tempo: 1.1,
    playbackRate: 1.3,
    highPassFreq: 215,
    lowShelfFreq: 440,
    lowShelfGainDb: -5.8,
    sweetFreq: 2850,
    sweetGainDb: 3.1,
    deEssFreq: 5500,
    deEssGainDb: -2.6,
    airFreq: 7200,
    airGainDb: 2.6,
    lowPassFreq: 11500,
    sheenMix: 0.065,
    makeupGain: 1.24,
    chunkPauseMs: 85,
    highShelfGainDb: 2.6,
    highShelfFreq: 7200,
    fallbackPitch: 1.56,
    fallbackRate: 1.05,
  },
  cute: {
    id: 'cute',
    label: 'Chibi / Super Imut & Ceria (Anime Chibi)',
    lang: 'id',
    preferredEngine: 'supertonic',
    neuralStyle: 'soft_cute',
    neuralSteps: 7,
    neuralSpeed: 1.0,
    neuralPitch: 1.0,
    neuralAirDb: 0.6,
    praat: { formant: 1.14, pitchMedian: 295, pitchRange: 1.16, duration: 1.01, lowPassHz: 9400 },
    pocketVoice: 'luna_kawaii',
    pocketTemperature: 0.24,
    pocketEosThreshold: -2.0,
    pocketPitch: 1.13,
    pocketUseWsola: false,
    pitchShift: 1.38,
    tempo: 1.13,
    playbackRate: 1.38,
    highPassFreq: 235,
    lowShelfFreq: 470,
    lowShelfGainDb: -6.8,
    sweetFreq: 3050,
    sweetGainDb: 3.5,
    deEssFreq: 5800,
    deEssGainDb: -3.0,
    airFreq: 7600,
    airGainDb: 3.0,
    lowPassFreq: 11800,
    sheenMix: 0.07,
    makeupGain: 1.28,
    chunkPauseMs: 80,
    highShelfGainDb: 3.0,
    highShelfFreq: 7600,
    fallbackPitch: 1.7,
    fallbackRate: 1.09,
  },
  soft: {
    id: 'soft',
    label: 'Super Lembut & Manis (Luna Anime Soft)',
    lang: 'id',
    preferredEngine: 'pocket',
    // Pocket TTS Luna (ultra-soft breathy Indonesian) + Praat PSOLA kawaii!
    pocketVoice: 'luna',
    pocketTemperature: 0.2,
    pocketEosThreshold: -2.0,
    pocketPitch: 1.0,
    pocketUseWsola: false,
    praat: { formant: 1.11, pitchMedian: 272, pitchRange: 1.11, duration: 1.02, lowPassHz: 8200 },
    neuralStyle: 'tender_kawaii',
    neuralSteps: 7,
    neuralSpeed: 0.95,
    neuralPitch: 1.0,
    neuralAirDb: 0.3,
    pitchShift: 1.24,
    tempo: 1.04,
    playbackRate: 1.24,
    highPassFreq: 195,
    lowShelfFreq: 410,
    lowShelfGainDb: -5.0,
    sweetFreq: 2650,
    sweetGainDb: 2.5,
    deEssFreq: 5200,
    deEssGainDb: -2.8,
    airFreq: 6800,
    airGainDb: 2.2,
    lowPassFreq: 10500,
    sheenMix: 0.075,
    makeupGain: 1.2,
    chunkPauseMs: 95,
    highShelfGainDb: 2.2,
    highShelfFreq: 6800,
    fallbackPitch: 1.44,
    fallbackRate: 1.0,
  },
  natural: {
    id: 'natural',
    label: 'Lembut & Hangat (Tender Anime)',
    lang: 'id',
    preferredEngine: 'supertonic',
    neuralStyle: 'tender_kawaii',
    neuralSteps: 7,
    neuralSpeed: 0.98,
    neuralPitch: 1.0,
    neuralAirDb: 0.4,
    praat: { formant: 1.08, pitchMedian: 262, pitchRange: 1.08, duration: 1.02, lowPassHz: 9200 },
    pocketVoice: 'moka_kawaii',
    pocketTemperature: 0.22,
    pocketEosThreshold: -2.0,
    pocketPitch: 1.06,
    pocketUseWsola: false,
    pitchShift: 1.14,
    tempo: 1.07,
    playbackRate: 1.14,
    highPassFreq: 170,
    lowShelfFreq: 380,
    lowShelfGainDb: -3.2,
    sweetFreq: 2600,
    sweetGainDb: 1.8,
    deEssFreq: 5300,
    deEssGainDb: -1.8,
    airFreq: 7200,
    airGainDb: 1.5,
    lowPassFreq: 11500,
    sheenMix: 0.045,
    makeupGain: 1.14,
    chunkPauseMs: 85,
    highShelfGainDb: 1.5,
    highShelfFreq: 7200,
    fallbackPitch: 1.25,
    fallbackRate: 1.04,
  },
  jp_vibe: {
    id: 'jp_vibe',
    label: 'Aksen Jepang (Anime Kawaii JP)',
    lang: 'ja',
    preferredEngine: 'supertonic',
    pocketVoice: null,
    neuralStyle: 'soft_cute',
    neuralSteps: 7,
    neuralSpeed: 0.98,
    neuralPitch: 1.0,
    neuralAirDb: 0.6,
    praat: { formant: 1.11, pitchMedian: 282, pitchRange: 1.12, duration: 1.02, lowPassHz: 9400 },
    pitchShift: 1.27,
    tempo: 1.08,
    playbackRate: 1.27,
    highPassFreq: 210,
    lowShelfFreq: 430,
    lowShelfGainDb: -5.4,
    sweetFreq: 2900,
    sweetGainDb: 3.0,
    deEssFreq: 5600,
    deEssGainDb: -2.6,
    airFreq: 7400,
    airGainDb: 2.6,
    lowPassFreq: 11500,
    sheenMix: 0.065,
    makeupGain: 1.22,
    chunkPauseMs: 85,
    highShelfGainDb: 2.6,
    highShelfFreq: 7400,
    fallbackPitch: 1.58,
    fallbackRate: 1.05,
  },
};

const MAX_CHUNK_LEN = 180;
const MAX_TEXT_LEN = 420;
const MAX_CACHE_ITEMS = 40;

function getVoicePreset(presetId) {
  return VOICE_PRESETS[presetId] || VOICE_PRESETS.miku;
}

/**
 * Clean UI text (emojis, URLs, markdown, symbol clutter) into natural spoken Indonesian.
 */
function sanitizeSpokenText(raw) {
  let s = String(raw || '');
  s = s.replace(/https?:\/\/\S+/gi, '');
  s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => (m === '00' ? `${Number(h)}` : `${Number(h)} lewat ${Number(m)}`));
  s = s.replace(/[—–|•]+/g, ', ');
  s = s.replace(/\s+[-/]\s+/g, ', ');
  s = s.replace(/\r?\n+/g, '. ');
  s = s.replace(/[*_`~#<>[\]{}()\\\/♪✦✧✨☀️🌙🍱💧👀🍅☕⏰📅🎥🎙️🙈🎉🚀⚡📋📁🌐]/g, ' ');
  s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/([.,!?])(?:\s*[.,!?])+/g, '$1');
  s = s.replace(/\s+([.,!?])/g, '$1');
  if (s.length > MAX_TEXT_LEN) {
    s = s.slice(0, MAX_TEXT_LEN).replace(/\s+\S*$/, '').trim();
  }
  return s;
}

/**
 * Split sanitized text into chunks on sentence/clause/word boundaries.
 */
function splitIntoTtsChunks(text, maxLen = MAX_CHUNK_LEN) {
  const clean = sanitizeSpokenText(text);
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks = [];
  let remaining = clean;

  while (remaining.length > maxLen) {
    const slice = remaining.slice(0, maxLen);
    let cut = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '));
    if (cut > Math.floor(maxLen * 0.35)) {
      cut += 1;
    } else {
      cut = Math.max(slice.lastIndexOf(', '), slice.lastIndexOf('; '));
      if (cut > Math.floor(maxLen * 0.35)) {
        cut += 1;
      } else {
        cut = slice.lastIndexOf(' ');
        if (cut <= 0) cut = maxLen;
      }
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Split sanitized text into natural sentences for fast parallel sentence-by-sentence streaming.
 */
function splitIntoSentences(text, maxSentenceLen = 110) {
  const clean = sanitizeSpokenText(text);
  if (!clean) return [];
  const raw = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [clean];
  const merged = [];
  for (const part of raw) {
    const s = part.trim();
    if (!s) continue;
    // Merge very short lead-in exclamations (e.g. "Hai!") with the next sentence so there's no tiny pause after "Hai!"
    if (merged.length > 0 && merged[merged.length - 1].length < 20 && (merged[merged.length - 1].length + 1 + s.length) <= maxSentenceLen) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${s}`;
    } else {
      merged.push(s);
    }
  }
  const out = [];
  for (const s of merged) {
    if (s.length <= maxSentenceLen) {
      out.push(s);
    } else {
      for (const piece of splitIntoTtsChunks(s, maxSentenceLen)) {
        out.push(piece);
      }
    }
  }
  return out;
}

function pcmFloat32ToInt16Base64(float32) {
  const buf = Buffer.allocUnsafe(float32.length * 2);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    buf.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  return buf.toString('base64');
}

class MikuVoiceEngine {
  constructor({ fetchImpl = null, modelDir = '', pocketModelDir = '', cacheDir = '', supertonic = null, pocket = null, praat = null } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.cache = new Map();
    this.cacheDir = cacheDir || '';

    if (pocket) {
      this.pocket = pocket;
    } else if (pocketModelDir) {
      this.pocket = new PocketTtsIndonesianEngine({ modelDir: pocketModelDir });
    } else {
      this.pocket = null;
    }

    if (supertonic) {
      this.supertonic = supertonic;
    } else if (modelDir) {
      this.supertonic = new SupertonicTtsEngine({ modelDir });
    } else {
      this.supertonic = null;
    }

    if (praat) {
      this.praat = praat;
    } else if (modelDir || pocketModelDir) {
      this.praat = new PraatKawaiiWorker();
    } else {
      this.praat = null;
    }
  }

  setCacheDir(cacheDir) {
    this.cacheDir = cacheDir || '';
    if (this.cacheDir) {
      try { fs.mkdirSync(this.cacheDir, { recursive: true }); } catch (_) {}
    }
  }

  setModelDir(modelDir) {
    if (!modelDir) {
      this.supertonic = null;
      return;
    }
    if (!this.supertonic || this.supertonic.modelDir !== modelDir) {
      this.supertonic = new SupertonicTtsEngine({ modelDir });
    }
    if (!this.praat) this.praat = new PraatKawaiiWorker();
  }

  setPocketModelDir(pocketModelDir) {
    if (!pocketModelDir) {
      this.pocket = null;
      return;
    }
    if (!this.pocket || this.pocket.modelDir !== pocketModelDir) {
      this.pocket = new PocketTtsIndonesianEngine({ modelDir: pocketModelDir });
    }
    if (!this.praat) this.praat = new PraatKawaiiWorker();
  }

  isPocketReady() {
    return Boolean(this.pocket && this.pocket.isAvailable());
  }

  isNeuralReady() {
    return Boolean(this.supertonic && this.supertonic.isAvailable());
  }

  isPraatReady() {
    return Boolean(this.praat && this.praat.isAvailable());
  }

  async preload() {
    const tasks = [];
    if (this.isPraatReady()) {
      tasks.push(this.praat.preload());
    }
    if (this.isNeuralReady()) {
      tasks.push(this.supertonic.preload());
    } else if (this.isPocketReady()) {
      tasks.push(this.pocket.preload(['luna', 'luna_kawaii']));
    }
    if (tasks.length === 0) return false;
    const results = await Promise.all(tasks);
    return results.some(Boolean);
  }

  shutdown() {
    if (this.praat && typeof this.praat.shutdown === 'function') {
      this.praat.shutdown();
    }
  }

  _diskCachePath(key) {
    if (!this.cacheDir) return '';
    const hash = crypto.createHash('sha1').update(`${DISK_CACHE_VERSION}::${key}`).digest('hex').slice(0, 20);
    return path.join(this.cacheDir, `${hash}.json`);
  }

  _diskCacheGet(key) {
    const file = this._diskCachePath(key);
    if (!file) return null;
    try {
      if (!fs.existsSync(file)) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.chunks) && parsed.chunks.length > 0) {
        return parsed;
      }
    } catch (_) {}
    return null;
  }

  _diskCacheSet(key, val) {
    const file = this._diskCachePath(key);
    if (!file) return;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(val), 'utf8');
      const entries = fs.readdirSync(this.cacheDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          const full = path.join(this.cacheDir, f);
          try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch (_) { return null; }
        })
        .filter(Boolean);
      if (entries.length > MAX_DISK_CACHE_FILES) {
        entries.sort((a, b) => a.mtime - b.mtime);
        for (let i = 0; i < entries.length - MAX_DISK_CACHE_FILES; i++) {
          try { fs.unlinkSync(entries[i].full); } catch (_) {}
        }
      }
    } catch (_) {}
  }

  _cacheGet(key) {
    if (!this.cache.has(key)) return null;
    const val = this.cache.get(key);
    this.cache.delete(key);
    this.cache.set(key, val);
    return val;
  }

  _cacheSet(key, val) {
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, val);
    if (this.cache.size > MAX_CACHE_ITEMS) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }
  }

  async _applyPraatIfReady(wavBuf, presetCfg) {
    if (!presetCfg || !presetCfg.praat || !this.isPraatReady()) {
      return { wavBuf, praatApplied: false };
    }
    try {
      const transformed = await this.praat.transformWavBuffer(wavBuf, presetCfg.praat);
      if (transformed && transformed.length > 44) {
        return { wavBuf: transformed, praatApplied: true };
      }
    } catch (err) {
      console.error('[Voice] Praat transform fallback:', err.message);
    }
    return { wavBuf, praatApplied: false };
  }

  async _synthSupertonicSentenceBase64(sentenceText, presetCfg) {
    const praatTag = this.isPraatReady() ? 'praat' : 'raw';
    const cacheKey = `st3::${presetCfg.id}::${praatTag}::${sentenceText}`;
    const cached = this._cacheGet(cacheKey);
    if (cached) return cached;

    let wavBuf = await this.supertonic.synthesizeWavBuffer(sentenceText, {
      lang: presetCfg.lang || 'id',
      style: presetCfg.neuralStyle || 'soft_cute',
      steps: presetCfg.neuralSteps || 7,
      speed: presetCfg.neuralSpeed || 0.98,
    });
    const res = await this._applyPraatIfReady(wavBuf, presetCfg);
    const out = { audioBase64: res.wavBuf.toString('base64'), praatApplied: res.praatApplied };
    this._cacheSet(cacheKey, out);
    return out;
  }

  async _fetchGoogleChunkMp3Base64(chunkText, lang) {
    const cacheKey = `google::${lang}::${chunkText}`;
    const cached = this._cacheGet(cacheKey);
    if (cached) return cached;

    const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(chunkText)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await this.fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
          Referer: 'https://translate.google.com/',
        },
      });
      if (!resp.ok) {
        throw new Error(`TTS HTTP ${resp.status}`);
      }
      const arrBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length < 128) {
        throw new Error('TTS mengembalikan audio kosong.');
      }
      const b64 = buf.toString('base64');
      this._cacheSet(cacheKey, b64);
      return b64;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Quietly pre-synthesize a phrase into RAM + disk cache so the next click responds in ~10 ms.
   */
  async prewarm({ text = '', preset = 'miku' } = {}, signal = null) {
    const presetCfg = getVoicePreset(preset);
    const clean = sanitizeSpokenText(text);
    if (!clean || (!this.isNeuralReady() && !this.isPocketReady())) return false;
    const engineTag = presetCfg.preferredEngine === 'pocket' && this.isPocketReady() ? 'pocket' : 'supertonic';
    const praatTag = this.isPraatReady() ? 'praat' : 'raw';
    const cacheKey = `stream::${engineTag}::${presetCfg.id}::${praatTag}::${clean}`;
    if (this._cacheGet(cacheKey) || this._diskCacheGet(cacheKey)) return true;
    try {
      const res = await this.synthesizeStream({ text: clean, preset: presetCfg.id }, () => {}, signal);
      return Boolean(res && res.ok);
    } catch (_) {
      return false;
    }
  }

  /**
   * Parallel sentence-by-sentence streaming synthesis:
   * Emits Sentence 1 immediately (~0.8s on Supertonic 3 + Praat) so Mao begins speaking fast,
   * while Sentence 2, 3, ... synthesize in the background and cache cleanly to disk.
   */
  async synthesizeStream({ text = '', preset = 'miku' } = {}, onChunk = () => {}, signal = null) {
    const presetCfg = getVoicePreset(preset);
    const clean = sanitizeSpokenText(text);
    if (!clean) {
      return { ok: false, error: 'Teks kosong.', preset: presetCfg, spokenText: '' };
    }

    const wantPocket = presetCfg.preferredEngine === 'pocket' && Boolean(presetCfg.pocketVoice) && this.isPocketReady();
    const wantSupertonic = !wantPocket && this.isNeuralReady();
    const fallbackPocket = !wantPocket && !wantSupertonic && Boolean(presetCfg.pocketVoice) && this.isPocketReady();
    const praatTag = this.isPraatReady() ? 'praat' : 'raw';

    // Check unified RAM + disk cache first for instant ~10ms playback
    const plannedEngine = (wantPocket || fallbackPocket) ? 'pocket' : (wantSupertonic ? 'supertonic' : 'google');
    const streamCacheKey = `stream::${plannedEngine}::${presetCfg.id}::${praatTag}::${clean}`;
    if (plannedEngine !== 'google') {
      let cached = this._cacheGet(streamCacheKey);
      if (!cached) {
        cached = this._diskCacheGet(streamCacheKey);
        if (cached) this._cacheSet(streamCacheKey, cached);
      }
      if (cached && Array.isArray(cached.chunks)) {
        for (const item of cached.chunks) {
          if (signal && signal.aborted) {
            return { ok: false, aborted: true, engine: plannedEngine, preset: presetCfg, spokenText: clean };
          }
          onChunk({
            engine: cached.engine || plannedEngine,
            preset: presetCfg,
            ...item,
          });
        }
        return { ok: true, engine: cached.engine || plannedEngine, preset: presetCfg, spokenText: clean, cached: true };
      }
    }

    // Path A: Supertonic 3 (44.1 kHz studio style-arithmetic) + Praat PSOLA Kawaii (fast ~0.8s/sentence!)
    if (wantSupertonic) {
      try {
        const sentences = splitIntoSentences(clean, 110);
        const collected = [];
        for (let i = 0; i < sentences.length; i++) {
          if (signal && signal.aborted) {
            return { ok: false, aborted: true, engine: 'supertonic', preset: presetCfg, spokenText: clean };
          }
          const synthOut = await this._synthSupertonicSentenceBase64(sentences[i], presetCfg);
          if (signal && signal.aborted) {
            return { ok: false, aborted: true, engine: 'supertonic', preset: presetCfg, spokenText: clean };
          }
          const item = {
            audioBase64: synthOut.audioBase64,
            mime: 'audio/wav',
            sentenceText: sentences[i],
            praatApplied: synthOut.praatApplied,
            isFirst: i === 0,
            isLast: i === sentences.length - 1,
          };
          collected.push(item);
          onChunk({ engine: 'supertonic', preset: presetCfg, ...item });
        }
        if (collected.length > 0) {
          const entry = { engine: 'supertonic', chunks: collected };
          this._cacheSet(streamCacheKey, entry);
          this._diskCacheSet(streamCacheKey, entry);
          return { ok: true, engine: 'supertonic', preset: presetCfg, spokenText: clean };
        }
      } catch (err) {
        console.error('[Voice] Supertonic-3 stream error, falling back:', err.message);
      }
    }

    // Path B: Pocket TTS Indonesian (Luna ultra-soft) + Praat PSOLA Kawaii
    if (wantPocket || fallbackPocket) {
      try {
        const collected = [];
        const rawSentences = [];
        const res = await this.pocket.synthesizeStream(
          clean,
          {
            voice: presetCfg.pocketVoice,
            temperature: presetCfg.pocketTemperature ?? 0.2,
            eosThreshold: presetCfg.pocketEosThreshold ?? -2.0,
          },
          (chunk) => {
            if (signal && signal.aborted) return;
            rawSentences.push(chunk);
          },
          signal
        );
        if (res.aborted || (signal && signal.aborted)) {
          return { ok: false, aborted: true, engine: 'pocket', preset: presetCfg, spokenText: clean };
        }
        for (let i = 0; i < rawSentences.length; i++) {
          if (signal && signal.aborted) {
            return { ok: false, aborted: true, engine: 'pocket', preset: presetCfg, spokenText: clean };
          }
          const chunk = rawSentences[i];
          let item;
          if (presetCfg.praat && this.isPraatReady()) {
            const wavIn = encodeWav16BitMono(chunk.pcm, chunk.sampleRate);
            const transformed = await this._applyPraatIfReady(wavIn, presetCfg);
            item = {
              audioBase64: transformed.wavBuf.toString('base64'),
              mime: 'audio/wav',
              sentenceText: chunk.sentenceText || '',
              praatApplied: transformed.praatApplied,
              isFirst: i === 0,
              isLast: i === rawSentences.length - 1,
            };
          } else {
            item = {
              pcm16Base64: pcmFloat32ToInt16Base64(chunk.pcm),
              sampleRate: chunk.sampleRate,
              sentenceText: chunk.sentenceText || '',
              praatApplied: false,
              isFirst: i === 0,
              isLast: i === rawSentences.length - 1,
            };
          }
          collected.push(item);
          onChunk({ engine: 'pocket', preset: presetCfg, ...item });
        }
        if (collected.length > 0) {
          const entry = { engine: 'pocket', chunks: collected };
          this._cacheSet(streamCacheKey, entry);
          this._diskCacheSet(streamCacheKey, entry);
          return { ok: true, engine: 'pocket', preset: presetCfg, spokenText: clean };
        }
      } catch (err) {
        console.error('[Voice] Pocket-TTS-ID error, falling back:', err.message);
      }
    }

    // Path C: Google Translate TTS fallback
    try {
      const googleChunks = splitIntoTtsChunks(clean, MAX_CHUNK_LEN);
      for (let i = 0; i < googleChunks.length; i++) {
        if (signal && signal.aborted) {
          return { ok: false, aborted: true, engine: 'google', preset: presetCfg, spokenText: clean };
        }
        const b64 = await this._fetchGoogleChunkMp3Base64(googleChunks[i], presetCfg.lang);
        if (signal && signal.aborted) {
          return { ok: false, aborted: true, engine: 'google', preset: presetCfg, spokenText: clean };
        }
        onChunk({
          engine: 'google',
          preset: presetCfg,
          audioBase64: b64,
          mime: 'audio/mpeg',
          sentenceText: googleChunks[i],
          isFirst: i === 0,
          isLast: i === googleChunks.length - 1,
        });
      }
      return { ok: true, engine: 'google', preset: presetCfg, spokenText: clean };
    } catch (err) {
      return {
        ok: false,
        error: err.message || 'Gagal mengambil audio TTS.',
        preset: presetCfg,
        spokenText: clean,
      };
    }
  }

  /**
   * Non-streaming synthesis API (kept for backward compatibility & unit tests).
   */
  async synthesize({ text = '', preset = 'miku' } = {}) {
    const presetCfg = getVoicePreset(preset);
    const clean = sanitizeSpokenText(text);
    if (!clean) {
      return { ok: false, error: 'Teks kosong.' };
    }

    if (this.isNeuralReady() && presetCfg.preferredEngine !== 'pocket') {
      try {
        const sentences = splitIntoSentences(clean, 140);
        const audioChunks = [];
        for (const piece of sentences) {
          const out = await this._synthSupertonicSentenceBase64(piece, presetCfg);
          audioChunks.push(out.audioBase64);
        }
        return {
          ok: true,
          engine: 'supertonic',
          mime: 'audio/wav',
          preset: presetCfg,
          spokenText: sentences.join(' '),
          audioChunks,
        };
      } catch (err) {
        console.error('[Voice] Supertonic-3 fallback to Google TTS:', err.message);
      }
    }

    if (presetCfg.pocketVoice && this.isPocketReady()) {
      try {
        const res = await this.pocket.synthesizeStream(clean, {
          voice: presetCfg.pocketVoice,
          temperature: presetCfg.pocketTemperature ?? 0.2,
          eosThreshold: presetCfg.pocketEosThreshold ?? -2.0,
        });
        if (res.pcm && res.pcm.length > 0) {
          const wavIn = encodeWav16BitMono(res.pcm, res.sampleRate);
          const transformed = await this._applyPraatIfReady(wavIn, presetCfg);
          return {
            ok: true,
            engine: 'pocket',
            mime: 'audio/wav',
            preset: presetCfg,
            spokenText: clean,
            audioChunks: [transformed.wavBuf.toString('base64')],
          };
        }
      } catch (err) {
        console.error('[Voice] Pocket-TTS-ID error, falling back:', err.message);
      }
    }

    try {
      const googleChunks = splitIntoTtsChunks(clean, MAX_CHUNK_LEN);
      const audioChunks = [];
      for (const piece of googleChunks) {
        audioChunks.push(await this._fetchGoogleChunkMp3Base64(piece, presetCfg.lang));
      }
      return {
        ok: true,
        engine: 'google',
        mime: 'audio/mpeg',
        preset: presetCfg,
        spokenText: googleChunks.join(' '),
        audioChunks,
      };
    } catch (err) {
      return {
        ok: false,
        error: err.message || 'Gagal mengambil audio TTS.',
        preset: presetCfg,
        spokenText: clean,
      };
    }
  }
}

module.exports = {
  VOICE_PRESETS,
  getVoicePreset,
  sanitizeSpokenText,
  splitIntoTtsChunks,
  splitIntoSentences,
  MikuVoiceEngine,
};
