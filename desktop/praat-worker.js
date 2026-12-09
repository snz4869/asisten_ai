const path = require('path');
const { spawn, execFileSync } = require('child_process');

function detectPythonForPraat() {
  const candidates = process.platform === 'win32'
    ? [
        { bin: 'py', prefixArgs: ['-3'] },
        { bin: 'python', prefixArgs: [] },
      ]
    : [
        { bin: 'python3', prefixArgs: [] },
        { bin: 'python', prefixArgs: [] },
      ];

  for (const c of candidates) {
    try {
      const out = execFileSync(
        c.bin,
        [...c.prefixArgs, '-c', 'import parselmouth; print("OK")'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true }
      ).trim();
      if (out === 'OK') return c;
    } catch (_) {}
  }
  return null;
}

class PraatKawaiiWorker {
  constructor({ scriptPath = '' } = {}) {
    this.scriptPath = scriptPath || path.join(__dirname, 'praat-kawaii.py');
    this.pyInfo = null;
    this.checked = false;
    this.proc = null;
    this.readyPromise = null;
    this.pending = new Map();
    this.reqSeq = 0;
    this.stdoutBuf = '';
  }

  isAvailable() {
    if (!this.checked) {
      this.checked = true;
      this.pyInfo = detectPythonForPraat();
    }
    return Boolean(this.pyInfo);
  }

  _ensureRunning() {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }
    if (!this.isAvailable()) {
      return Promise.reject(new Error('praat-parselmouth tidak tersedia.'));
    }

    this.readyPromise = new Promise((resolve, reject) => {
      const child = spawn(
        this.pyInfo.bin,
        [...this.pyInfo.prefixArgs, '-u', this.scriptPath],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = child;
      this.stdoutBuf = '';
      let readySettled = false;

      const failAll = (err) => {
        if (!readySettled) {
          readySettled = true;
          reject(err);
        }
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
        if (this.proc === child) {
          this.proc = null;
          this.readyPromise = null;
        }
      };

      const startTimer = setTimeout(() => {
        failAll(new Error('Timeout memulai Praat worker.'));
        try { child.kill(); } catch (_) {}
      }, 8000);

      child.stdout.on('data', (chunk) => {
        this.stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = this.stdoutBuf.indexOf('\n')) !== -1) {
          const line = this.stdoutBuf.slice(0, nl).trim();
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.ready && !readySettled) {
              readySettled = true;
              clearTimeout(startTimer);
              resolve(true);
              continue;
            }
            if (msg.id && this.pending.has(msg.id)) {
              const p = this.pending.get(msg.id);
              this.pending.delete(msg.id);
              clearTimeout(p.timer);
              if (msg.ok && msg.wavBase64) {
                p.resolve(Buffer.from(msg.wavBase64, 'base64'));
              } else {
                p.reject(new Error(msg.error || 'Praat transform gagal.'));
              }
            }
          } catch (_) {}
        }
      });

      child.on('error', (err) => {
        clearTimeout(startTimer);
        failAll(err);
      });
      child.on('exit', () => {
        clearTimeout(startTimer);
        failAll(new Error('Praat worker berhenti.'));
      });
    });

    return this.readyPromise;
  }

  async preload() {
    if (!this.isAvailable()) return false;
    try {
      await this._ensureRunning();
      return true;
    } catch (_) {
      return false;
    }
  }

  async transformWavBuffer(wavBuf, opts = {}) {
    await this._ensureRunning();
    if (!this.proc || this.proc.killed) {
      throw new Error('Praat worker tidak aktif.');
    }
    const id = `pk_${++this.reqSeq}`;
    const payload = {
      id,
      wavBase64: wavBuf.toString('base64'),
      formant: opts.formant ?? 1.11,
      pitchMedian: opts.pitchMedian ?? 280,
      pitchRange: opts.pitchRange ?? 1.12,
      duration: opts.duration ?? 1.03,
      lowPassHz: opts.lowPassHz ?? 9200,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('Timeout Praat transform.'));
        }
      }, 10000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  shutdown() {
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n'); } catch (_) {}
      try { this.proc.kill(); } catch (_) {}
    }
    this.proc = null;
    this.readyPromise = null;
  }
}

module.exports = {
  detectPythonForPraat,
  PraatKawaiiWorker,
};
