const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { buildWavHeader, detectPythonBinary, checkWhisperEnv } = require('./meeting-notulen');

const MIN_AUDIO_BYTES = 8000; // ~0.25s @ 16kHz 16-bit mono
const MAX_AUDIO_BYTES = 1920000; // ~60s @ 16kHz 16-bit mono

function encodePcm16ToWav(pcmBuffer, sampleRate = 16000) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const header = buildWavHeader(pcm.length, sampleRate, 1, 16);
  return Buffer.concat([header, pcm]);
}

function toNodeBuffer(input) {
  if (!input) return Buffer.alloc(0);
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return Buffer.from(input);
  }
  if (Array.isArray(input)) {
    return Buffer.from(input);
  }
  return Buffer.alloc(0);
}

class VoiceInputManager {
  constructor({ scriptPath = '', onStatus = null } = {}) {
    this.scriptPath = scriptPath || path.join(__dirname, 'whisper-worker.py');
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this._envCache = null;
    this._modelLoaded = false;
    this.proc = null;
    this.readyPromise = null;
    this.pending = new Map();
    this.nextId = 1;
    this.stdoutBuf = '';
  }

  getEnvironment({ forceRefresh = false } = {}) {
    if (!forceRefresh && this._envCache) return this._envCache;
    const pythonBin = detectPythonBinary();
    const w = checkWhisperEnv(pythonBin);
    const whisperReady = Boolean(w && w.ok);
    const winSpeechReady = process.platform === 'win32';
    this._envCache = {
      pythonBin: (w && w.pythonBin) || pythonBin,
      whisperReady,
      winSpeechReady,
      activeEngine: whisperReady ? 'whisper' : (winSpeechReady ? 'win-speech' : 'none'),
    };
    return this._envCache;
  }

  invalidateEnv() {
    this._envCache = null;
  }

  _ensureWhisperWorker() {
    if (this.proc && !this.proc.killed && this.readyPromise) return this.readyPromise;
    const env = this.getEnvironment();
    if (!env.whisperReady) {
      return Promise.reject(new Error('faster-whisper belum terpasang.'));
    }

    this.readyPromise = new Promise((resolve, reject) => {
      const child = spawn(env.pythonBin, ['-u', this.scriptPath], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', HF_HUB_DISABLE_SYMLINKS_WARNING: '1' },
      });
      this.proc = child;
      this.stdoutBuf = '';
      let ready = false;
      let errBuf = '';

      const startTimer = setTimeout(() => {
        if (!ready) {
          this.proc = null;
          this.readyPromise = null;
          try { if (!child.killed) child.kill(); } catch (_) {}
          reject(new Error('Whisper worker timeout saat memulai.'));
        }
      }, 15000);

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        errBuf = (errBuf + chunk).slice(-600);
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.stdoutBuf += chunk;
        const lines = this.stdoutBuf.split(/\r?\n/);
        this.stdoutBuf = lines.pop();
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch (_) {
            continue;
          }
          if (!ready && msg.ready) {
            ready = true;
            clearTimeout(startTimer);
            resolve();
            continue;
          }
          if (msg.type === 'status') {
            try { this.onStatus(msg); } catch (_) {}
            continue;
          }
          if (msg.id && this.pending.has(msg.id)) {
            if (msg.ok) this._modelLoaded = true;
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            p.resolve(msg);
          }
        }
      });

      child.on('exit', () => {
        clearTimeout(startTimer);
        if (this.proc === child) {
          this.proc = null;
          this.readyPromise = null;
          this._modelLoaded = false;
        }
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.resolve({ ok: false, error: 'Whisper worker exited.' });
        }
        this.pending.clear();
        if (!ready) {
          reject(new Error(errBuf.trim() || 'Whisper worker gagal dijalankan.'));
        }
      });
    });

    return this.readyPromise;
  }

  async _transcribeWithWhisper(wavPath, { model = 'small', language = 'id' } = {}) {
    await this._ensureWhisperWorker();
    const id = this.nextId++;
    const timeoutMs = this._modelLoaded ? 60000 : 300000;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          resolve({ ok: false, error: this._modelLoaded ? 'Transkripsi Whisper timeout (>60s).' : 'Download/load model Whisper timeout (>5 menit).' });
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ id, audio: wavPath, model, language }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: err.message });
      }
    });
  }

  transcribeWithWinSpeech(wavPath) {
    if (process.platform !== 'win32') {
      return Promise.resolve({ ok: false, error: 'Windows Speech Recognition hanya tersedia di Windows.' });
    }
    const psScript = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Speech',
      '$wav = $env:MIKU_STT_WAV',
      'if (-not $wav -or -not (Test-Path -LiteralPath $wav)) { throw "WAV file missing" }',
      '$eng = New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]::new("en-US"))',
      'try {',
      '  $eng.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))',
      '  $eng.SetInputToWaveFile($wav)',
      '  $parts = New-Object System.Collections.Generic.List[string]',
      '  while ($true) {',
      '    $res = $eng.Recognize()',
      '    if ($null -eq $res) { break }',
      '    if ($res.Text) { $parts.Add($res.Text.Trim()) }',
      '  }',
      '  [Console]::Out.WriteLine((@{ ok = $true; text = ($parts -join " ").Trim() } | ConvertTo-Json -Compress))',
      '} finally {',
      '  $eng.Dispose()',
      '}',
    ].join('; ');

    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          windowsHide: true,
          timeout: 25000,
          encoding: 'utf8',
          env: { ...process.env, MIKU_STT_WAV: wavPath },
        },
        (err, stdout, stderr) => {
          if (err) {
            resolve({
              ok: false,
              engine: 'win-speech',
              error: (stderr && stderr.trim().slice(0, 200)) || err.message || 'Gagal menjalankan Windows Speech Recognition.',
            });
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout || '').trim());
            resolve({
              ok: Boolean(parsed.ok),
              text: String(parsed.text || '').trim(),
              engine: 'win-speech',
              language: 'en-US',
            });
          } catch (_) {
            resolve({
              ok: true,
              text: '',
              engine: 'win-speech',
              language: 'en-US',
            });
          }
        }
      );
    });
  }

  async transcribePcm(pcmBytes, { sampleRate = 16000, language = 'id', model = 'small' } = {}) {
    let pcm = toNodeBuffer(pcmBytes);
    if (pcm.length < MIN_AUDIO_BYTES) {
      return { ok: false, error: 'Suara terlalu singkat — coba bicara lebih jelas.' };
    }
    if (pcm.length > MAX_AUDIO_BYTES) {
      pcm = pcm.subarray(0, MAX_AUDIO_BYTES);
    }
    // Align to 16-bit sample boundary
    if (pcm.length % 2 === 1) {
      pcm = pcm.subarray(0, pcm.length - 1);
    }

    const env = this.getEnvironment();
    if (!env.whisperReady && language !== 'en') {
      return {
        ok: false,
        needsWhisper: true,
        engine: 'none',
        error: 'Bahasa Indonesia butuh faster-whisper (offline). Klik "Install Whisper" atau ganti bahasa ke EN.',
      };
    }

    const wavPath = path.join(os.tmpdir(), `miku-voice-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.wav`);
    try {
      fs.writeFileSync(wavPath, encodePcm16ToWav(pcm, sampleRate));
      if (env.whisperReady) {
        const res = await this._transcribeWithWhisper(wavPath, { model, language });
        if (res && res.ok) {
          return {
            ok: true,
            text: String(res.text || '').trim(),
            engine: 'whisper',
            language: res.language || language,
          };
        }
        return {
          ok: false,
          engine: 'whisper',
          error: (res && res.error) || 'Gagal mentranskrip dengan Whisper.',
        };
      }

      if (env.winSpeechReady) {
        const res = await this.transcribeWithWinSpeech(wavPath);
        return {
          ...res,
          warning: '',
        };
      }

      return { ok: false, error: 'Engine voice-to-text offline tidak tersedia di sistem ini.' };
    } finally {
      try { if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath); } catch (_) {}
    }
  }

  dispose() {
    if (this.proc) {
      const child = this.proc;
      this.proc = null;
      this.readyPromise = null;
      try {
        child.stdin.write(JSON.stringify({ op: 'quit' }) + '\n');
      } catch (_) {}
      setTimeout(() => {
        try { if (!child.killed) child.kill(); } catch (_) {}
      }, 400);
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: 'Disposed' });
    }
    this.pending.clear();
  }
}

module.exports = {
  VoiceInputManager,
  encodePcm16ToWav,
  MIN_AUDIO_BYTES,
  MAX_AUDIO_BYTES,
};
