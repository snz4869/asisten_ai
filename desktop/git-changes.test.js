const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getGitChanges, stageGitFile, unstageGitFile, discardGitFile } = require('./git-changes');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

test('pathspec magic in filePath is treated literally', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-git-test-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'satu\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');

    fs.writeFileSync(path.join(repo, 'a.txt'), 'satu diubah\n');
    const staged = await stageGitFile(repo, 'a.txt');
    assert.equal(staged.ok, true);

    const magic = ':(glob)**';
    await unstageGitFile(repo, magic);
    const afterUnstage = await getGitChanges(repo);
    assert.equal(afterUnstage.files.find((f) => f.path === 'a.txt').staged, true);

    const discard = await discardGitFile(repo, magic, { status: 'A' });
    assert.equal(discard.ok, true);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'satu diubah\n');

    const normalUnstage = await unstageGitFile(repo, 'a.txt');
    assert.equal(normalUnstage.ok, true);
    const afterNormal = await getGitChanges(repo);
    assert.equal(afterNormal.files.find((f) => f.path === 'a.txt').staged, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
