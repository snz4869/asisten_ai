const fs = require('fs');
const path = require('path');
const os = require('os');

const REQUIRED_POCKET_FILES = [
  'bundle.json',
  'bos_before_voice.npy',
  'tokenizer.model',
  'flow_lm_flow_int8.onnx',
  'flow_lm_main_int8.onnx',
  'mimi_decoder_int8.onnx',
  'mimi_encoder.onnx',
  'text_conditioner.onnx',
  path.join('voices', 'moka.wav'),
];

const VOICE_TRIM_PRESETS = {
  // Pre-shifting the reference prompt into the neural encoder lets Mimi's neural vocoder
  // natively generate a genuinely soft, cute, feminine voice with ZERO robotic WSOLA artifacts!
  luna_kawaii: { file: 'luna.wav', trimStartSec: 0.2, maxDurSec: 4.5, refPitchScale: 1.22 },
  moka_kawaii: { file: 'moka.wav', trimStartSec: 1.6, maxDurSec: 3.2, refPitchScale: 1.14 },
  moka: { file: 'moka.wav', trimStartSec: 1.6, maxDurSec: 3.2, refPitchScale: 1.0 },
  luna: { file: 'luna.wav', trimStartSec: 0.2, maxDurSec: 4.5, refPitchScale: 1.0 },
};

function getDefaultPocketModelDir(userDataDir = '') {
  if (userDataDir) {
    return path.join(userDataDir, 'models', 'pocket-tts-id');
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'miku-agy-neon-high', 'models', 'pocket-tts-id');
}

function isPocketModelReady(modelDir) {
  if (!modelDir) return false;
  try {
    return REQUIRED_POCKET_FILES.every((rel) => {
      const full = path.join(modelDir, rel);
      return fs.existsSync(full) && fs.statSync(full).size > 100;
    });
  } catch (_) {
    return false;
  }
}

// ----- Indonesian number-to-words & lowercase normalization -----

const ID_SMALL = [
  'nol', 'satu', 'dua', 'tiga', 'empat', 'lima',
  'enam', 'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas',
];

function numberToIndonesianWords(num) {
  const n = Math.floor(Math.abs(Number(num) || 0));
  if (n < 12) return ID_SMALL[n];
  if (n < 20) return `${ID_SMALL[n - 10]} belas`;
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const rem = n % 10;
    return rem ? `${ID_SMALL[tens]} puluh ${ID_SMALL[rem]}` : `${ID_SMALL[tens]} puluh`;
  }
  if (n < 200) {
    const rem = n - 100;
    return rem ? `seratus ${numberToIndonesianWords(rem)}` : 'seratus';
  }
  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const rem = n % 100;
    return rem ? `${ID_SMALL[hundreds]} ratus ${numberToIndonesianWords(rem)}` : `${ID_SMALL[hundreds]} ratus`;
  }
  if (n < 2000) {
    const rem = n - 1000;
    return rem ? `seribu ${numberToIndonesianWords(rem)}` : 'seribu';
  }
  if (n < 1000000) {
    const thousands = Math.floor(n / 1000);
    const rem = n % 1000;
    return rem
      ? `${numberToIndonesianWords(thousands)} ribu ${numberToIndonesianWords(rem)}`
      : `${numberToIndonesianWords(thousands)} ribu`;
  }
  return String(n).split('').map((d) => ID_SMALL[Number(d)] || d).join(' ');
}

/**
 * Normalize Indonesian text for Pocket TTS's lowercase-only SentencePiece tokenizer
 * (vocabulary contains lowercase a-z, spaces, '.', ',', '?').
 */
function normalizeIndonesianForPocket(raw) {
  let s = String(raw || '');
  // Remove URLs
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  // Time format "14:30" -> "empat belas lewat tiga puluh"
  s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => {
    const hWords = numberToIndonesianWords(Number(h));
    const mNum = Number(m);
    return mNum === 0 ? hWords : `${hWords} lewat ${numberToIndonesianWords(mNum)}`;
  });
  // Convert remaining numbers into spoken Indonesian words
  s = s.replace(/\b\d+\b/g, (digits) => numberToIndonesianWords(Number(digits)));
  // Convert punctuation into tokenizer-supported '.', ',', '?'
  s = s.replace(/[—–|•;]+/g, ', ');
  s = s.replace(/!+/g, '. ');
  s = s.replace(/\r?\n+/g, '. ');
  // Lowercase everything (Pocket TTS Indonesian vocab is strictly lowercase!)
  s = s.toLowerCase();
  // Strip unsupported chars (emojis, symbols, digits) keeping only a-z, space, '.', ',', '?'
  s = s.replace(/[^a-z\s.,?]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/\s+([.,?])/g, '$1');
  s = s.replace(/([.,?])(?:\s*[.,?])+/g, '$1');
  if (s && !/[.?]$/.test(s)) s += '.';
  return s;
}

// ----- Pure-JS SentencePiece Unigram Tokenizer -----

const SP_SPACE = '\u2581';
const UNK_PENALTY = 10.0;
const BYTE_RE = /^<0x([0-9A-Fa-f]{2})>$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

function readVarint(bytes, pos) {
  let shift = 0;
  let result = 0;
  let i = pos;
  for (let n = 0; n < 10; n++) {
    if (i >= bytes.length) throw new Error('Tokenizer.model tidak valid (varint terpotong).');
    const b = bytes[i++];
    result += (b & 0x7f) * Math.pow(2, shift);
    if ((b & 0x80) === 0) return [result, i];
    shift += 7;
  }
  throw new Error('Tokenizer.model tidak valid (varint terlalu panjang).');
}

function parseModelProto(bytes) {
  const pieces = [];
  let i = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const truncated = () => new Error('Tokenizer.model tidak valid (data terpotong).');
  while (i < bytes.length) {
    let tag;
    [tag, i] = readVarint(bytes, i);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 2) {
      let len;
      [len, i] = readVarint(bytes, i);
      if (!Number.isSafeInteger(len) || len < 0 || i + len > bytes.length) throw truncated();
      const end = i + len;
      if (field === 1) {
        let j = i;
        let piece = null;
        let score = 0;
        while (j < end) {
          let ptag;
          [ptag, j] = readVarint(bytes, j);
          const pf = ptag >>> 3;
          const pw = ptag & 7;
          if (pw === 2) {
            let plen;
            [plen, j] = readVarint(bytes, j);
            if (!Number.isSafeInteger(plen) || plen < 0 || j + plen > end) throw truncated();
            if (pf === 1) piece = bytes.subarray(j, j + plen);
            j += plen;
          } else if (pw === 5) {
            if (j + 4 > end) throw truncated();
            if (pf === 2) score = view.getFloat32(j, true);
            j += 4;
          } else if (pw === 1) {
            if (j + 8 > end) throw truncated();
            j += 8;
          } else if (pw === 0) {
            [, j] = readVarint(bytes, j);
          } else {
            throw new Error('Tokenizer.model tidak valid (wire type tidak didukung).');
          }
          if (j > end) throw truncated();
        }
        pieces.push({ piece, score });
      }
      i = end;
    } else if (wire === 0) {
      [, i] = readVarint(bytes, i);
    } else if (wire === 5) {
      if (i + 4 > bytes.length) throw truncated();
      i += 4;
    } else if (wire === 1) {
      if (i + 8 > bytes.length) throw truncated();
      i += 8;
    } else {
      throw new Error('Tokenizer.model tidak valid (wire type tidak didukung).');
    }
  }
  return pieces;
}

class SentencePieceTokenizer {
  constructor() {
    this.pieceToId = new Map();
    this.idToPiece = [];
    this.scores = [];
    this.byteTokenId = new Int32Array(256).fill(-1);
    this.minScore = 0;
    this.maxPieceChars = 1;
  }

  static fromBytes(bytes) {
    const tok = new SentencePieceTokenizer();
    const pieces = parseModelProto(bytes);
    for (let id = 0; id < pieces.length; id++) {
      const { piece, score } = pieces[id];
      const text = utf8Decoder.decode(piece);
      tok.idToPiece.push(text);
      tok.scores.push(score);
      tok.pieceToId.set(text, id);
      if (score < tok.minScore) tok.minScore = score;
      const m = BYTE_RE.exec(text);
      if (m) tok.byteTokenId[parseInt(m[1], 16)] = id;
      const cpLen = Array.from(text).length;
      if (cpLen > tok.maxPieceChars) tok.maxPieceChars = cpLen;
    }
    return tok;
  }

  encodeIds(text) {
    if (!text) return [];
    const chars = Array.from(SP_SPACE + text.replace(/ /g, SP_SPACE));
    const n = chars.length;
    const unkScore = this.minScore - UNK_PENALTY;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const backId = new Int32Array(n + 1).fill(-1);
    const backStart = new Int32Array(n + 1).fill(-1);
    best[0] = 0;

    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      const maxLen = Math.min(this.maxPieceChars, n - i);
      let acc = '';
      for (let len = 1; len <= maxLen; len++) {
        acc += chars[i + len - 1];
        const id = this.pieceToId.get(acc);
        if (id === undefined) continue;
        const score = best[i] + this.scores[id];
        if (score > best[i + len]) {
          best[i + len] = score;
          backId[i + len] = id;
          backStart[i + len] = i;
        }
      }
      const uScore = best[i] + unkScore;
      if (uScore > best[i + 1]) {
        best[i + 1] = uScore;
        backId[i + 1] = -1;
        backStart[i + 1] = i;
      }
    }

    const segs = [];
    let pos = n;
    while (pos > 0) {
      const start = backStart[pos];
      segs.push({ id: backId[pos], start, end: pos });
      pos = start;
    }
    segs.reverse();

    const ids = [];
    for (const seg of segs) {
      if (seg.id >= 0) {
        ids.push(seg.id);
      } else {
        const chunk = chars.slice(seg.start, seg.end).join('');
        for (const b of utf8Encoder.encode(chunk)) {
          const bid = this.byteTokenId[b];
          if (bid >= 0) ids.push(bid);
        }
      }
    }
    return ids;
  }
}

// ----- Binary & WAV helpers -----

function parseNpyFloat32(buf) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const view = new DataView(ab);
  const major = view.getUint8(6);
  const headerLen = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const headerOffset = major === 1 ? 10 : 12;
  const headerText = utf8Decoder.decode(new Uint8Array(ab, headerOffset, headerLen));
  const match = headerText.match(/\(\s*([0-9,\s]+)\)/);
  if (!match) throw new Error('Invalid NPY shape header');
  const shape = match[1].split(',').map((p) => p.trim()).filter(Boolean).map((p) => parseInt(p, 10));
  return { data: new Float32Array(ab.slice(headerOffset + headerLen)), shape };
}

function readWavMonoResampled(filePath, targetSr = 24000, trimStartSec = 0, maxDurSec = 4.5, pitchScale = 1.0) {
  const buf = fs.readFileSync(filePath);
  const channels = buf.readUInt16LE(22);
  const sr = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  let off = 12;
  let dataOffset = 44;
  let dataSize = buf.length - 44;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      dataOffset = off + 8;
      dataSize = Math.min(sz, buf.length - dataOffset);
      break;
    }
    off += 8 + sz + (sz % 2);
  }
  const bps = bits / 8;
  const frameCount = Math.floor(dataSize / (bps * channels));
  const mono = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const p = dataOffset + (i * channels + ch) * bps;
      if (bits === 16) sum += buf.readInt16LE(p) / 32768;
      else if (bits === 32) sum += buf.readFloatLE(p);
    }
    mono[i] = sum / channels;
  }
  const s0 = Math.min(mono.length, Math.floor(trimStartSec * sr));
  const s1 = Math.min(mono.length, s0 + Math.floor(maxDurSec * sr));
  const sliced = mono.subarray(s0, s1);
  const effectiveRatio = (sr / targetSr) * Math.max(0.75, Math.min(1.4, Number(pitchScale) || 1.0));
  if (Math.abs(effectiveRatio - 1.0) < 1e-4) return new Float32Array(sliced);
  const outLen = Math.max(1, Math.floor(sliced.length / effectiveRatio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * effectiveRatio;
    const i0 = Math.floor(srcIdx);
    const i1 = Math.min(sliced.length - 1, i0 + 1);
    const frac = srcIdx - i0;
    out[i] = sliced[i0] * (1 - frac) + sliced[i1] * frac;
  }
  return out;
}

function makeFilledArray(shape, dtype, fill) {
  const size = shape.reduce((a, b) => a * b, 1);
  if (dtype === 'int64') return new BigInt64Array(size);
  if (dtype === 'bool') return new Uint8Array(size);
  const data = new Float32Array(size);
  if (fill === 'nan') data.fill(NaN);
  else if (fill === 'ones') data.fill(1);
  return data;
}

function safeDispose(tensor) {
  if (tensor && typeof tensor.dispose === 'function') {
    try { tensor.dispose(); } catch (_) {}
  }
}

function normalizeVocalLoudness(pcm, targetRms = 0.14, maxGain = 4.5) {
  if (!pcm || pcm.length === 0) return pcm;
  let sumSq = 0;
  let active = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > 0.006) {
      sumSq += pcm[i] * pcm[i];
      active++;
    }
  }
  if (active < 64) return pcm;
  const rms = Math.sqrt(sumSq / active);
  const gain = Math.min(maxGain, Math.max(0.6, targetRms / Math.max(0.015, rms)));
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] * gain;
    // Gentle soft-knee saturation keeping peaks strictly <= 0.78 (zero harshness or clipping)
    if (Math.abs(v) > 0.62) {
      out[i] = Math.sign(v) * (0.62 + 0.16 * Math.tanh((Math.abs(v) - 0.62) / 0.24));
    } else {
      out[i] = v;
    }
  }
  return out;
}

function splitPocketSentences(normText) {
  if (!normText) return [];
  const raw = normText.match(/[^.?]+[.?]+|[^.?]+$/g) || [normText];
  const out = [];
  for (const part of raw) {
    const s = part.trim();
    if (!s) continue;
    if (s.length <= 95) {
      out.push(s);
    } else {
      // Split long single sentence on clause commas so each spoken phrase stays crisp and natural
      const clauses = s.split(/,\s+/);
      let cur = '';
      for (let i = 0; i < clauses.length; i++) {
        const piece = clauses[i].trim() + (i < clauses.length - 1 ? ',' : '');
        if (!cur) {
          cur = piece;
        } else if ((cur + ' ' + piece).length <= 95) {
          cur += ' ' + piece;
        } else {
          out.push(cur);
          cur = piece;
        }
      }
      if (cur) out.push(cur);
    }
  }
  return out;
}

class PocketTtsIndonesianEngine {
  constructor({ modelDir = '', intraOpNumThreads = 3 } = {}) {
    this.modelDir = modelDir || getDefaultPocketModelDir();
    this.intraOpNumThreads = intraOpNumThreads;
    this.ort = null;
    this.bundle = null;
    this.tokenizer = null;
    this.bosBeforeVoice = null;
    this.sessions = null;
    this.voiceStates = new Map(); // voiceName -> cloned base tensors (raw typed arrays + dims)
    this._loadingPromise = null;
    this._queue = Promise.resolve();
  }

  isAvailable() {
    if (!isPocketModelReady(this.modelDir)) return false;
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
      if (!isPocketModelReady(this.modelDir)) {
        throw new Error(`Model Pocket-TTS-ID belum tersedia di ${this.modelDir}`);
      }
      if (!this.ort) this.ort = require('onnxruntime-node');

      this.bundle = JSON.parse(fs.readFileSync(path.join(this.modelDir, 'bundle.json'), 'utf8'));
      const tokBytes = fs.readFileSync(path.join(this.modelDir, this.bundle.tokenizer_file));
      this.tokenizer = SentencePieceTokenizer.fromBytes(new Uint8Array(tokBytes));
      const bosBuf = fs.readFileSync(path.join(this.modelDir, this.bundle.bos_before_voice_file));
      this.bosBeforeVoice = parseNpyFloat32(bosBuf);

      const opts = {
        executionProviders: ['cpu'],
        intraOpNumThreads: this.intraOpNumThreads,
        interOpNumThreads: 1,
        graphOptimizationLevel: 'all',
      };
      const [mimiEnc, textCond, flowMain, flowFlow, mimiDec] = await Promise.all([
        this.ort.InferenceSession.create(path.join(this.modelDir, 'mimi_encoder.onnx'), opts),
        this.ort.InferenceSession.create(path.join(this.modelDir, 'text_conditioner.onnx'), opts),
        this.ort.InferenceSession.create(path.join(this.modelDir, 'flow_lm_main_int8.onnx'), opts),
        this.ort.InferenceSession.create(path.join(this.modelDir, 'flow_lm_flow_int8.onnx'), opts),
        this.ort.InferenceSession.create(path.join(this.modelDir, 'mimi_decoder_int8.onnx'), opts),
      ]);
      this.sessions = { mimiEnc, textCond, flowMain, flowFlow, mimiDec };
      this.sTensor = new this.ort.Tensor('float32', new Float32Array([0.0]), [1, 1]);
      this.tTensor = new this.ort.Tensor('float32', new Float32Array([1.0]), [1, 1]);
    })().finally(() => {
      this._loadingPromise = null;
    });

    return this._loadingPromise;
  }

  _initState(manifest) {
    const st = {};
    for (const e of manifest) {
      st[e.input_name] = new this.ort.Tensor(e.dtype, makeFilledArray(e.shape, e.dtype, e.fill), e.shape);
    }
    return st;
  }

  _updateState(st, res, manifest) {
    for (const e of manifest) {
      safeDispose(st[e.input_name]);
      st[e.input_name] = res[e.output_name];
    }
  }

  _disposeState(st) {
    if (!st) return;
    for (const t of Object.values(st)) safeDispose(t);
  }

  async _ensureVoiceState(voiceName = 'luna_kawaii') {
    const name = VOICE_TRIM_PRESETS[voiceName] ? voiceName : 'luna_kawaii';
    if (this.voiceStates.has(name)) return this.voiceStates.get(name);

    await this._ensureLoaded();
    const spec = VOICE_TRIM_PRESETS[name];
    let wavPath = path.join(this.modelDir, 'voices', spec.file);
    if (!fs.existsSync(wavPath)) {
      wavPath = path.join(this.modelDir, 'voices', 'moka.wav');
    }

    const sr = Number(this.bundle.sample_rate) || 24000;
    const latentDim = Number(this.bundle.latent_dim) || 32;
    const pcm = readWavMonoResampled(wavPath, sr, spec.trimStartSec, spec.maxDurSec, spec.refPitchScale || 1.0);

    const audioTensor = new this.ort.Tensor('float32', pcm, [1, 1, pcm.length]);
    const encOut = await this.sessions.mimiEnc.run({ audio: audioTensor });
    safeDispose(audioTensor);

    const emb = encOut[this.sessions.mimiEnc.outputNames[0]];
    let dims = emb.dims.slice();
    while (dims.length > 3 && dims[0] === 1) dims = dims.slice(1);
    if (dims.length < 3) dims = [1, dims[0], dims[1]];

    let data = new Float32Array(emb.data);
    safeDispose(emb);

    if (this.bundle.insert_bos_before_voice && this.bosBeforeVoice) {
      const combined = new Float32Array(this.bosBeforeVoice.data.length + data.length);
      combined.set(this.bosBeforeVoice.data, 0);
      combined.set(data, this.bosBeforeVoice.data.length);
      data = combined;
      dims = [1, dims[1] + this.bosBeforeVoice.shape[1], dims[2]];
    }

    const flowState = this._initState(this.bundle.flow_lm_state_manifest);
    const emptySeq = new this.ort.Tensor('float32', new Float32Array(0), [1, 0, latentDim]);
    const voiceTensor = new this.ort.Tensor('float32', data, dims);
    const res = await this.sessions.flowMain.run({
      sequence: emptySeq,
      text_embeddings: voiceTensor,
      ...flowState,
    });
    safeDispose(emptySeq);
    safeDispose(voiceTensor);

    this._updateState(flowState, res, this.bundle.flow_lm_state_manifest);
    safeDispose(res.conditioning);
    safeDispose(res.eos_logit);

    // Snapshot plain typed-array copies so we can re-instantiate fresh states cleanly
    const snapshot = {};
    for (const [k, tensor] of Object.entries(flowState)) {
      const Ctor = tensor.data.constructor;
      snapshot[k] = { type: tensor.type, data: new Ctor(tensor.data), dims: tensor.dims.slice() };
    }
    this._disposeState(flowState);
    this.voiceStates.set(name, snapshot);
    return snapshot;
  }

  _materializeVoiceState(snapshot) {
    const st = {};
    for (const [k, s] of Object.entries(snapshot)) {
      const Ctor = s.data.constructor;
      st[k] = new this.ort.Tensor(s.type, new Ctor(s.data), s.dims.slice());
    }
    return st;
  }

  async preload(voices = ['luna_kawaii', 'moka_kawaii']) {
    if (!this.isAvailable()) return false;
    try {
      await this._ensureLoaded();
      for (const v of voices) {
        const spec = VOICE_TRIM_PRESETS[v];
        if (spec && fs.existsSync(path.join(this.modelDir, 'voices', spec.file))) {
          await this._ensureVoiceState(v);
        }
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async _runStream(rawText, { voice = 'moka', temperature = 0.2, eosThreshold = -2.0 } = {}, onChunk, signal) {
    await this._ensureLoaded();
    const norm = normalizeIndonesianForPocket(rawText);
    if (!norm) throw new Error('Teks kosong.');

    const snapshot = await this._ensureVoiceState(voice);
    const sentences = splitPocketSentences(norm);
    const sr = Number(this.bundle.sample_rate) || 24000;
    const latentDim = Number(this.bundle.latent_dim) || 32;
    const condDim = Number(this.bundle.conditioning_dim) || 1024;
    const std = Math.sqrt(Math.max(0.05, Number(temperature) || 0.2));

    let isFirstOverall = true;
    let seed = 102938;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return Math.max(1e-10, seed / 0xffffffff);
    };

    const allSamples = [];

    for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
      if (signal && signal.aborted) break;

      const sentence = sentences[sIdx];
      const tokenIds = this.tokenizer.encodeIds(sentence);
      if (tokenIds.length === 0) continue;

      const flowState = this._materializeVoiceState(snapshot);
      const mimiState = this._initState(this.bundle.mimi_state_manifest);
      const emptySeq = new this.ort.Tensor('float32', new Float32Array(0), [1, 0, latentDim]);
      const emptyTextEmb = new this.ort.Tensor('float32', new Float32Array(0), [1, 0, condDim]);

      try {
        const textInput = new this.ort.Tensor(
          'int64',
          BigInt64Array.from(tokenIds.map((x) => BigInt(x))),
          [1, tokenIds.length]
        );
        const condOut = await this.sessions.textCond.run({ token_ids: textInput });
        safeDispose(textInput);

        let textEmb = condOut[this.sessions.textCond.outputNames[0]];
        if (textEmb.dims.length === 2) {
          const reshaped = new this.ort.Tensor('float32', new Float32Array(textEmb.data), [1, textEmb.dims[0], textEmb.dims[1]]);
          safeDispose(textEmb);
          textEmb = reshaped;
        }

        const cRes = await this.sessions.flowMain.run({
          sequence: emptySeq,
          text_embeddings: textEmb,
          ...flowState,
        });
        safeDispose(textEmb);
        this._updateState(flowState, cRes, this.bundle.flow_lm_state_manifest);
        safeDispose(cRes.conditioning);
        safeDispose(cRes.eos_logit);

        let curLatent = new this.ort.Tensor('float32', new Float32Array(latentDim).fill(NaN), [1, 1, latentDim]);
        const pendingLatents = [];
        const sentenceParts = [];
        let eosStep = null;

        const maxFrames = Math.min(260, Math.max(45, tokenIds.length * 6));
        for (let step = 0; step < maxFrames; step++) {
          if (signal && signal.aborted) break;
          // Yield periodically so Electron main loop stays 100% responsive
          if (step > 0 && step % 3 === 0) {
            await new Promise((r) => setImmediate(r));
            if (signal && signal.aborted) break;
          }

          const arRes = await this.sessions.flowMain.run({
            sequence: curLatent,
            text_embeddings: emptyTextEmb,
            ...flowState,
          });
          const eosLogit = arRes.eos_logit.data[0];
          if (eosLogit > eosThreshold && eosStep === null) eosStep = step;
          const shouldStop = eosStep !== null && step >= eosStep + 2;

          const ld = new Float32Array(latentDim);
          for (let i = 0; i < latentDim; i++) {
            ld[i] = Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand()) * std;
          }
          const xTensor = new this.ort.Tensor('float32', ld, [1, latentDim]);
          const flRes = await this.sessions.flowFlow.run({
            c: arRes.conditioning,
            s: this.sTensor,
            t: this.tTensor,
            x: xTensor,
          });
          const dir = flRes.flow_dir.data;
          for (let i = 0; i < latentDim; i++) ld[i] += dir[i];

          safeDispose(arRes.conditioning);
          safeDispose(arRes.eos_logit);
          safeDispose(flRes.flow_dir);
          safeDispose(xTensor);
          safeDispose(curLatent);

          this._updateState(flowState, arRes, this.bundle.flow_lm_state_manifest);
          curLatent = new this.ort.Tensor('float32', ld, [1, 1, latentDim]);
          pendingLatents.push(new Float32Array(ld));

          // Decode in 12-frame batches internally, then emit ONE contiguous buffer per full sentence
          // so playback at 1.24x NEVER stutters or underruns mid-word!
          if ((shouldStop || pendingLatents.length >= 12) && pendingLatents.length > 0) {
            const cnt = pendingLatents.length;
            const flat = new Float32Array(cnt * latentDim);
            for (let k = 0; k < cnt; k++) flat.set(pendingLatents[k], k * latentDim);
            pendingLatents.length = 0;

            const latTensor = new this.ort.Tensor('float32', flat, [1, cnt, latentDim]);
            const decRes = await this.sessions.mimiDec.run({ latent: latTensor, ...mimiState });
            safeDispose(latTensor);

            const outAudio = decRes[this.sessions.mimiDec.outputNames[0]];
            sentenceParts.push(new Float32Array(outAudio.data));
            safeDispose(outAudio);
            this._updateState(mimiState, decRes, this.bundle.mimi_state_manifest);
          }

          if (shouldStop) break;
        }
        safeDispose(curLatent);

        if (!(signal && signal.aborted) && sentenceParts.length > 0) {
          const sLen = sentenceParts.reduce((a, b) => a + b.length, 0);
          const sentencePcm = new Float32Array(sLen);
          let sOff = 0;
          for (const p of sentenceParts) {
            sentencePcm.set(p, sOff);
            sOff += p.length;
          }

          // Trim excessive leading/trailing dead silence & apply silky 18ms cosine edge fades
          let first = 0;
          while (first < sLen && Math.abs(sentencePcm[first]) < 0.004) first++;
          let last = sLen - 1;
          while (last > first && Math.abs(sentencePcm[last]) < 0.004) last--;
          let cleanPcm = sentencePcm;
          if (first < last) {
            const st = Math.max(0, first - Math.round(sr * 0.015));
            const en = Math.min(sLen, last + 1 + Math.round(sr * 0.035));
            cleanPcm = new Float32Array(sentencePcm.subarray(st, en));
          }
          const fadeIn = Math.min(Math.round(sr * 0.018), Math.floor(cleanPcm.length * 0.2));
          for (let i = 0; i < fadeIn; i++) cleanPcm[i] *= 0.5 * (1 - Math.cos((Math.PI * i) / fadeIn));
          const fadeOut = Math.min(Math.round(sr * 0.022), Math.floor(cleanPcm.length * 0.25));
          for (let i = 0; i < fadeOut; i++) {
            cleanPcm[cleanPcm.length - 1 - i] *= 0.5 * (1 - Math.cos((Math.PI * i) / fadeOut));
          }
          // Bring soft voices like Luna up to clear, full listening volume with clean headroom
          cleanPcm = normalizeVocalLoudness(cleanPcm, 0.14, 4.5);

          allSamples.push(cleanPcm);
          const isLastOverall = sIdx === sentences.length - 1;
          if (onChunk) {
            onChunk({
              pcm: cleanPcm,
              sampleRate: sr,
              sentenceText: sentence,
              isFirst: isFirstOverall,
              isLast: isLastOverall,
            });
          }
          isFirstOverall = false;
        }
      } finally {
        safeDispose(emptySeq);
        safeDispose(emptyTextEmb);
        this._disposeState(flowState);
        this._disposeState(mimiState);
      }

      if (!(signal && signal.aborted) && sIdx < sentences.length - 1) {
        allSamples.push(new Float32Array(Math.round(sr * 0.14)));
      }
    }

    const totalLen = allSamples.reduce((a, b) => a + b.length, 0);
    const fullPcm = new Float32Array(totalLen);
    let offset = 0;
    for (const p of allSamples) {
      fullPcm.set(p, offset);
      offset += p.length;
    }
    return { pcm: fullPcm, sampleRate: sr, aborted: Boolean(signal && signal.aborted) };
  }

  synthesizeStream(text, opts = {}, onChunk = null, signal = null) {
    const job = this._queue.then(() => {
      if (signal && signal.aborted) return { pcm: new Float32Array(0), sampleRate: 24000, aborted: true };
      return this._runStream(text, opts, onChunk, signal);
    });
    this._queue = job.catch(() => {});
    return job;
  }
}

module.exports = {
  REQUIRED_POCKET_FILES,
  getDefaultPocketModelDir,
  isPocketModelReady,
  numberToIndonesianWords,
  normalizeIndonesianForPocket,
  normalizeVocalLoudness,
  SentencePieceTokenizer,
  PocketTtsIndonesianEngine,
};
