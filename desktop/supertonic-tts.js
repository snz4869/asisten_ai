const fs = require('fs');
const path = require('path');
const os = require('os');

const AVAILABLE_LANGS = new Set([
  'en', 'ko', 'ja', 'ar', 'bg', 'cs', 'da', 'de', 'el', 'es', 'et', 'fi', 'fr',
  'hi', 'hr', 'hu', 'id', 'it', 'lt', 'lv', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk',
  'sl', 'sv', 'tr', 'uk', 'vi', 'na',
]);

const REQUIRED_MODEL_FILES = [
  path.join('onnx', 'tts.json'),
  path.join('onnx', 'unicode_indexer.json'),
  path.join('onnx', 'duration_predictor.onnx'),
  path.join('onnx', 'text_encoder.onnx'),
  path.join('onnx', 'vector_estimator.onnx'),
  path.join('onnx', 'vocoder.onnx'),
  path.join('voice_styles', 'F1.json'),
  path.join('voice_styles', 'F2.json'),
];

function getDefaultModelDir(userDataDir = '') {
  if (userDataDir) {
    return path.join(userDataDir, 'models', 'supertonic-3');
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'miku-agy-neon-high', 'models', 'supertonic-3');
}

function isModelReady(modelDir) {
  if (!modelDir) return false;
  try {
    return REQUIRED_MODEL_FILES.every((rel) => {
      const full = path.join(modelDir, rel);
      return fs.existsSync(full) && fs.statSync(full).size > 100;
    });
  } catch (_) {
    return false;
  }
}

function preprocessSupertonicText(rawText, lang = 'id') {
  let text = String(rawText || '').normalize('NFKD');
  text = text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/gu, '');
  const replacements = {
    '–': '-',
    '‑': '-',
    '—': '-',
    '_': ' ',
    '\u201C': '"',
    '\u201D': '"',
    '\u2018': "'",
    '\u2019': "'",
    '´': "'",
    '`': "'",
    '[': ' ',
    ']': ' ',
    '|': ' ',
    '/': ' ',
    '#': ' ',
    '→': ' ',
    '←': ' ',
  };
  for (const [k, v] of Object.entries(replacements)) {
    text = text.replaceAll(k, v);
  }
  text = text.replace(/[♥☆♡©\\]/g, '');
  text = text.replace(/ ([.,!?;:'])/g, '$1');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (!/[.!?;:,'")\]]$/.test(text)) {
    text += '.';
  }
  const safeLang = AVAILABLE_LANGS.has(lang) ? lang : 'id';
  return `<${safeLang}>${text}</${safeLang}>`;
}

function encodeWav16BitMono(samples, sampleRate = 44100) {
  const sr = Math.max(8000, Number(sampleRate) || 44100);
  // Trim excess leading/trailing dead silence while preserving gentle breath tails
  const threshold = 0.003;
  let first = 0;
  while (first < samples.length && Math.abs(samples[first]) < threshold) first++;
  let last = samples.length - 1;
  while (last > first && Math.abs(samples[last]) < threshold) last--;

  let slice = samples;
  if (first < last) {
    const start = Math.max(0, first - Math.round(sr * 0.018));
    const end = Math.min(samples.length, last + 1 + Math.round(sr * 0.04));
    slice = samples.subarray(start, end);
  }

  const len = slice.length;
  const fadeIn = Math.min(Math.round(sr * 0.008), Math.floor(len * 0.2));
  const fadeOut = Math.min(Math.round(sr * 0.02), Math.floor(len * 0.3));

  // Soft-knee active RMS loudness normalization (clear full volume, peak strictly <= 0.80, zero clipping)
  let sumSq = 0;
  let activeCount = 0;
  for (let i = 0; i < len; i++) {
    const av = Math.abs(slice[i]);
    if (av > 0.006) {
      sumSq += slice[i] * slice[i];
      activeCount++;
    }
  }
  const activeRms = activeCount > 64 ? Math.sqrt(sumSq / activeCount) : 0;
  const normGain = activeRms > 0.01 ? Math.min(4.2, Math.max(0.6, 0.142 / activeRms)) : 1.0;

  const dataSize = len * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < len; i++) {
    let v = slice[i] * normGain;
    const av = Math.abs(v);
    if (av > 0.64) {
      v = Math.sign(v) * (0.64 + 0.16 * Math.tanh((av - 0.64) / 0.24));
    }
    if (i < fadeIn) {
      v *= 0.5 * (1 - Math.cos((Math.PI * i) / fadeIn));
    } else if (i >= len - fadeOut) {
      const r = len - 1 - i;
      v *= 0.5 * (1 - Math.cos((Math.PI * r) / fadeOut));
    }
    const clamped = Math.max(-1, Math.min(1, v));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

class SupertonicTtsEngine {
  constructor({ modelDir = '', intraOpNumThreads = 4 } = {}) {
    this.modelDir = modelDir || getDefaultModelDir();
    this.intraOpNumThreads = intraOpNumThreads;
    this.ort = null;
    this.cfgs = null;
    this.indexer = null;
    this.sessions = null;
    this.styleRawCache = new Map();
    this.styleTensorCache = new Map();
    this._loadingPromise = null;
    this._queue = Promise.resolve();
  }

  isAvailable() {
    if (!isModelReady(this.modelDir)) return false;
    try {
      if (!this.ort) this.ort = require('onnxruntime-node');
      return Boolean(this.ort && this.ort.InferenceSession);
    } catch (_) {
      return false;
    }
  }

  async _ensureLoaded() {
    if (this.sessions) return;
    if (this._loadingPromise) return this._loadingPromise;

    this._loadingPromise = (async () => {
      if (!isModelReady(this.modelDir)) {
        throw new Error(`Model Supertonic-3 belum tersedia di ${this.modelDir}`);
      }
      if (!this.ort) {
        this.ort = require('onnxruntime-node');
      }
      const onnxDir = path.join(this.modelDir, 'onnx');
      this.cfgs = JSON.parse(fs.readFileSync(path.join(onnxDir, 'tts.json'), 'utf8'));
      this.indexer = JSON.parse(fs.readFileSync(path.join(onnxDir, 'unicode_indexer.json'), 'utf8'));

      const opts = {
        executionProviders: ['cpu'],
        intraOpNumThreads: this.intraOpNumThreads,
        interOpNumThreads: 1,
      };
      const [dpOrt, textEncOrt, vectorEstOrt, vocoderOrt] = await Promise.all([
        this.ort.InferenceSession.create(path.join(onnxDir, 'duration_predictor.onnx'), opts),
        this.ort.InferenceSession.create(path.join(onnxDir, 'text_encoder.onnx'), opts),
        this.ort.InferenceSession.create(path.join(onnxDir, 'vector_estimator.onnx'), opts),
        this.ort.InferenceSession.create(path.join(onnxDir, 'vocoder.onnx'), opts),
      ]);
      this.sessions = { dpOrt, textEncOrt, vectorEstOrt, vocoderOrt };
    })().finally(() => {
      this._loadingPromise = null;
    });

    return this._loadingPromise;
  }

  async preload() {
    if (!this.isAvailable()) return false;
    try {
      await this._ensureLoaded();
      return true;
    } catch (_) {
      return false;
    }
  }

  _loadRawStyleFromFile(filePath, cacheKey = filePath) {
    if (this.styleRawCache.has(cacheKey)) return this.styleRawCache.get(cacheKey);
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || !parsed.style_ttl || !parsed.style_dp) {
      throw new Error(`Format voice style JSON tidak valid: ${filePath}`);
    }
    const raw = {
      ttlDims: parsed.style_ttl.dims,
      dpDims: parsed.style_dp.dims,
      ttl: Float32Array.from(parsed.style_ttl.data.flat(Infinity)),
      dp: Float32Array.from(parsed.style_dp.data.flat(Infinity)),
    };
    this.styleRawCache.set(cacheKey, raw);
    return raw;
  }

  _loadRawStyle(name) {
    const file = path.join(this.modelDir, 'voice_styles', `${name}.json`);
    return this._loadRawStyleFromFile(file, name);
  }

  _hasStyleFile(name) {
    if (!name || /[\\/]/.test(name)) return false;
    return fs.existsSync(path.join(this.modelDir, 'voice_styles', `${name}.json`));
  }

  _blendLinear(terms) {
    const first = this._loadRawStyle(terms[0][0]);
    const ttl = new Float32Array(first.ttl.length);
    const dp = new Float32Array(first.dp.length);
    for (const [name, weight] of terms) {
      const st = this._loadRawStyle(name);
      for (let i = 0; i < ttl.length; i++) ttl[i] += st.ttl[i] * weight;
      for (let i = 0; i < dp.length; i++) dp[i] += st.dp[i] * weight;
    }
    return { ttlDims: first.ttlDims, dpDims: first.dpDims, ttl, dp };
  }

  _getStyleTensors(styleSpec = 'F2') {
    const key = String(styleSpec || 'F2').trim();
    if (this.styleTensorCache.has(key)) return this.styleTensorCache.get(key);

    let raw;
    if (/\.json$/i.test(key) && fs.existsSync(key)) {
      raw = this._loadRawStyleFromFile(key, key);
    } else if (this._hasStyleFile(key)) {
      raw = this._loadRawStyle(key);
    } else if ((key === 'mao_silky_cute' || key === 'soft_cute') && this._hasStyleFile('F1') && this._hasStyleFile('F2') && this._hasStyleFile('F4') && this._hasStyleFile('M2')) {
      // Fallback when custom silky JSON is not installed yet
      raw = this._blendLinear([['F2', 1.2], ['F1', 0.55], ['F4', -0.45], ['M2', -0.3]]);
    } else if ((key === 'mao_silky_tender' || key === 'tender_kawaii') && this._hasStyleFile('F2') && this._hasStyleFile('F5') && this._hasStyleFile('F4') && this._hasStyleFile('M3')) {
      raw = this._blendLinear([['F2', 1.25], ['F5', 0.45], ['M3', -0.45], ['F4', -0.25]]);
    } else if (key === 'F2_F1_soft' && this._hasStyleFile('F1') && this._hasStyleFile('F2')) {
      raw = this._blendLinear([['F2', 0.65], ['F1', 0.35]]);
    } else {
      const safeName = this._hasStyleFile('F2') ? 'F2' : 'F1';
      raw = this._loadRawStyle(safeName);
    }

    const tensors = {
      ttl: new this.ort.Tensor('float32', raw.ttl, raw.ttlDims),
      dp: new this.ort.Tensor('float32', raw.dp, raw.dpDims),
    };
    this.styleTensorCache.set(key, tensors);
    return tensors;
  }

  async _inferSingle(text, { lang = 'id', style = 'F2', steps = 8, speed = 1.05 } = {}) {
    await this._ensureLoaded();
    const proc = preprocessSupertonicText(text, lang);
    if (!proc) throw new Error('Teks kosong.');

    const styleTensors = this._getStyleTensors(style);
    const chars = Array.from(proc);
    const ids = new BigInt64Array(chars.length);
    for (let i = 0; i < chars.length; i++) {
      const mapped = this.indexer[chars[i].charCodeAt(0)];
      ids[i] = BigInt(mapped !== undefined && mapped !== null ? mapped : 0);
    }

    const ort = this.ort;
    const textIdsTensor = new ort.Tensor('int64', ids, [1, chars.length]);
    const textMaskTensor = new ort.Tensor('float32', new Float32Array(chars.length).fill(1.0), [1, 1, chars.length]);

    const { dpOrt, textEncOrt, vectorEstOrt, vocoderOrt } = this.sessions;
    const dpRes = await dpOrt.run({
      text_ids: textIdsTensor,
      style_dp: styleTensors.dp,
      text_mask: textMaskTensor,
    });

    const safeSpeed = Math.max(0.75, Math.min(1.4, Number(speed) || 1.05));
    const dur = Math.max(0.15, Number(dpRes.duration.data[0]) / safeSpeed);

    const encRes = await textEncOrt.run({
      text_ids: textIdsTensor,
      style_ttl: styleTensors.ttl,
      text_mask: textMaskTensor,
    });

    const sr = this.cfgs.ae.sample_rate;
    const baseChunk = this.cfgs.ae.base_chunk_size;
    const compress = this.cfgs.ttl.chunk_compress_factor;
    const ldim = this.cfgs.ttl.latent_dim;

    const wavLen = Math.floor(dur * sr);
    const chunkSize = baseChunk * compress;
    const latentLen = Math.max(1, Math.floor((wavLen + chunkSize - 1) / chunkSize));
    const latentDim = ldim * compress;

    let noisy = new Float32Array(latentDim * latentLen);
    let seed = 421337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return Math.max(1e-10, seed / 0xffffffff);
    };
    for (let i = 0; i < noisy.length; i++) {
      noisy[i] = Math.sqrt(-2.0 * Math.log(rand())) * Math.cos(2.0 * Math.PI * rand());
    }

    const totalStep = Math.max(3, Math.min(12, Math.round(Number(steps) || 8)));
    const latentMaskTensor = new ort.Tensor('float32', new Float32Array(latentLen).fill(1.0), [1, 1, latentLen]);
    const totalStepTensor = new ort.Tensor('float32', Float32Array.from([totalStep]), [1]);

    for (let step = 0; step < totalStep; step++) {
      const veRes = await vectorEstOrt.run({
        noisy_latent: new ort.Tensor('float32', noisy, [1, latentDim, latentLen]),
        text_emb: encRes.text_emb,
        style_ttl: styleTensors.ttl,
        text_mask: textMaskTensor,
        latent_mask: latentMaskTensor,
        total_step: totalStepTensor,
        current_step: new ort.Tensor('float32', Float32Array.from([step]), [1]),
      });
      noisy = Float32Array.from(veRes.denoised_latent.data);
    }

    const vocRes = await vocoderOrt.run({
      latent: new ort.Tensor('float32', noisy, [1, latentDim, latentLen]),
    });

    const rawWav = vocRes.wav_tts.data;
    const clipped = rawWav.subarray(0, Math.min(rawWav.length, wavLen));
    return encodeWav16BitMono(clipped, sr);
  }

  /**
   * Serialized synthesis call returning WAV Buffer (44.1kHz 16-bit mono).
   */
  synthesizeWavBuffer(text, opts = {}) {
    const job = this._queue.then(() => this._inferSingle(text, opts));
    this._queue = job.catch(() => {});
    return job;
  }
}

module.exports = {
  AVAILABLE_LANGS,
  REQUIRED_MODEL_FILES,
  getDefaultModelDir,
  isModelReady,
  preprocessSupertonicText,
  encodeWav16BitMono,
  SupertonicTtsEngine,
};
