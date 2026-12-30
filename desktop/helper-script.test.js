const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('writeHelperScript uses the per-user directory and overwrites tampered content', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-helper-test-'));
  const prev = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmp;
  try {
    const { writeHelperScript } = require('./helper-script');
    const file = writeHelperScript('unit-helper', 'Write-Output "asli"');
    assert.ok(file.startsWith(path.join(tmp, 'miku-agy-neon-high', 'helpers')));
    assert.equal(fs.readFileSync(file, 'utf8'), 'Write-Output "asli"');
    fs.writeFileSync(file, 'Write-Output "palsu"');
    writeHelperScript('unit-helper', 'Write-Output "asli"');
    assert.equal(fs.readFileSync(file, 'utf8'), 'Write-Output "asli"');
  } finally {
    if (prev === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
