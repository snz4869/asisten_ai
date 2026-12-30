const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MeetingNotulenManager } = require('./meeting-notulen');

test('runAgyNotulen rejects a .cmd launcher without executing it', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-notulen-test-'));
  const marker = path.join(tmp, 'pwned.txt');
  const evilCmd = path.join(tmp, 'agy.cmd');
  fs.writeFileSync(evilCmd, `@echo off\r\necho pwned > "${marker}"\r\n`);
  try {
    const mgr = new MeetingNotulenManager({
      baseDir: path.join(tmp, 'sessions'),
      getAgyPath: () => ({ path: evilCmd, exists: true }),
      getWorkspaceCwd: () => tmp,
    });
    await assert.rejects(
      mgr.runAgyNotulen({
        title: 'Rapat',
        createdAt: Date.now(),
        durationSec: 60,
        transcript: 'halo & echo pwned',
        transcriptPath: null,
        sessionDir: null,
      }),
      /\.cmd\/\.bat yang tidak didukung/
    );
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
