const VOICE_PRESETS = {
  miku: {
    id: 'miku',
    label: 'Anime / Miku Vibe (Ceria)',
    lang: 'id',
    playbackRate: 1.18,
    highShelfGainDb: 3.5,
    highShelfFreq: 3400,
    fallbackPitch: 1.55,
    fallbackRate: 1.12,
  },
  cute: {
    id: 'cute',
    label: 'Chibi / Super Ceria',
    lang: 'id',
    playbackRate: 1.28,
    highShelfGainDb: 4.5,
    highShelfFreq: 3800,
    fallbackPitch: 1.75,
    fallbackRate: 1.18,
  },
  natural: {
    id: 'natural',
    label: 'Natural Indonesia',
    lang: 'id',
    playbackRate: 1.03,
    highShelfGainDb: 1.0,
    highShelfFreq: 3000,
    fallbackPitch: 1.1,
    fallbackRate: 1.0,
  },
  jp_vibe: {
    id: 'jp_vibe',
    label: 'Aksen Jepang (Anime JP)',
    lang: 'ja',
    playbackRate: 1.16,
    highShelfGainDb: 3.5,
    highShelfFreq: 3400,
    fallbackPitch: 1.6,
    fallbackRate: 1.1,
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
  // Remove URLs
  s = s.replace(/https?:\/\/\S+/gi, '');
  // Replace common time format "14:00" -> "jam 14 00" only if not already preceded by jam/pukul
  s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => (m === '00' ? `${Number(h)}` : `${Number(h)} lewat ${Number(m)}`));
  // Replace separators & bullets with pauses
  s = s.replace(/[—–|•]+/g, ', ');
  s = s.replace(/\r?\n+/g, '. ');
  // Strip markdown & decorative symbols/emojis
  s = s.replace(/[*_`~#<>[\]{}()\\\/♪✦✧✨☀️🌙🍱💧👀🍅☕⏰📅🎥🎙️🙈🎉🚀⚡📋📁🌐]/g, ' ');
  // Strip remaining emoji / pictograph unicode ranges
  s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  // Collapse repeated punctuation
  s = s.replace(/([.,!?])(?:\s*[.,!?])+/g, '$1');
  if (s.length > MAX_TEXT_LEN) {
    s = s.slice(0, MAX_TEXT_LEN).replace(/\s+\S*$/, '').trim();
  }
  return s;
}

/**
 * Split sanitized text into <=180 char chunks on sentence/clause/word boundaries.
 */
function splitIntoTtsChunks(text, maxLen = MAX_CHUNK_LEN) {
  const clean = sanitizeSpokenText(text);
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks = [];
  let remaining = clean;

  while (remaining.length > maxLen) {
    const slice = remaining.slice(0, maxLen);
    // Prefer sentence boundary, then comma/semicolon, then space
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

class MikuVoiceEngine {
  constructor({ fetchImpl = null } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.cache = new Map();
  }

  _cacheGet(key) {
    if (!this.cache.has(key)) return null;
    const val = this.cache.get(key);
    // Refresh LRU order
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

  async _fetchChunkMp3Base64(chunkText, lang) {
    const cacheKey = `${lang}::${chunkText}`;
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

  async synthesize({ text = '', preset = 'miku' } = {}) {
    const presetCfg = getVoicePreset(preset);
    const chunks = splitIntoTtsChunks(text);
    if (chunks.length === 0) {
      return { ok: false, error: 'Teks kosong.' };
    }

    try {
      const audioChunks = [];
      for (const piece of chunks) {
        const b64 = await this._fetchChunkMp3Base64(piece, presetCfg.lang);
        audioChunks.push(b64);
      }
      return {
        ok: true,
        mime: 'audio/mpeg',
        preset: presetCfg,
        spokenText: chunks.join(' '),
        audioChunks,
      };
    } catch (err) {
      return {
        ok: false,
        error: err.message || 'Gagal mengambil audio TTS.',
        preset: presetCfg,
        spokenText: chunks.join(' '),
      };
    }
  }
}

module.exports = {
  VOICE_PRESETS,
  getVoicePreset,
  sanitizeSpokenText,
  splitIntoTtsChunks,
  MikuVoiceEngine,
};
