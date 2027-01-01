const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  OutputTracker,
  classifyOutputFile,
  extractFilePathsFromToolCall,
  extractFilePathsFromText,
  buildOutputMediaUrl,
} = require('./output-tracker');

test('classifyOutputFile classifies all supported extensions accurately', () => {
  assert.equal(classifyOutputFile('art/cat.PNG').category, 'image');
  assert.equal(classifyOutputFile('art/logo.webp').category, 'image');
  assert.equal(classifyOutputFile('art/icon.svg').category, 'svg');
  assert.equal(classifyOutputFile('docs/readme.md').category, 'markdown');
  assert.equal(classifyOutputFile('ui/index.html').category, 'html');
  assert.equal(classifyOutputFile('docs/report.pdf').category, 'pdf');
  assert.equal(classifyOutputFile('media/demo.mp4').category, 'video');
  assert.equal(classifyOutputFile('media/voice.wav').category, 'audio');
  assert.equal(classifyOutputFile('src/app.js').category, 'code');
  assert.equal(classifyOutputFile('data/table.csv').category, 'code');
  assert.equal(classifyOutputFile('bin/archive.zip').category, 'other');
  assert.equal(classifyOutputFile('bin/archive.zip').previewable, false);
});

test('extractFilePathsFromToolCall handles write/edit tools and fast_apply_edits', () => {
  const base = 'D:\\proj';
  const brain = ['C:\\Users\\test\\brain'];

  const r1 = extractFilePathsFromToolCall(
    { name: 'write_file', args: { Path: 'D:\\proj\\out\\preview.png' } },
    base,
    brain
  );
  assert.deepEqual(r1, [{ path: path.resolve('D:\\proj\\out\\preview.png'), source: 'agy' }]);

  const r2 = extractFilePathsFromToolCall(
    { name: 'edit_file', args: { Path: 'C:\\Users\\test\\brain\\conv1\\report.md' } },
    base,
    brain
  );
  assert.deepEqual(r2, [{ path: path.resolve('C:\\Users\\test\\brain\\conv1\\report.md'), source: 'artifact' }]);

  const r3 = extractFilePathsFromToolCall(
    {
      name: 'mcp_agy-fast_fast_apply_edits',
      args: {
        cwd: 'D:\\proj',
        edits: [
          { path: 'desktop/a.js' },
          { path: 'desktop/b.html' },
        ],
      },
    },
    base,
    brain
  );
  assert.equal(r3.length, 2);
  assert.equal(r3[0].path, path.resolve('D:\\proj\\desktop\\a.js'));
  assert.equal(r3[1].path, path.resolve('D:\\proj\\desktop\\b.html'));

  // read_file should not emit outputs
  const r4 = extractFilePathsFromToolCall(
    { name: 'read_file', args: { Path: 'D:\\proj\\secret.txt' } },
    base,
    brain
  );
  assert.equal(r4.length, 0);
});

test('extractFilePathsFromText extracts file:///, absolute, and backticked relative paths while ignoring internal logs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-extract-'));
  try {
    const bareFile = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(bareFile, '# hi', 'utf8');

    const text = [
      'Lihat [notes](file:///D:/My%20Project/docs/plan.md#L10-L25) untuk detail.',
      'Gambar disimpan di D:\\MyOutput\\poster.png.',
      'Juga ada `src/app.js` dan `notes.md`.',
      'Jangan masukkan C:\\Users\\me\\brain\\abc\\.system_generated\\logs\\transcript.jsonl',
    ].join('\n');

    const found = extractFilePathsFromText(text, tmpDir);
    assert.ok(found.includes(path.resolve('D:\\My Project\\docs\\plan.md')), `missing decoded file URI: ${found}`);
    assert.ok(found.includes(path.resolve('D:\\MyOutput\\poster.png')), `missing windows path: ${found}`);
    assert.ok(found.includes(path.resolve(tmpDir, 'src/app.js')), `missing relative path: ${found}`);
    assert.ok(found.includes(path.resolve(bareFile)), `missing existing bare file: ${found}`);
    assert.ok(!found.some((p) => p.includes('.system_generated')), `should ignore .system_generated: ${found}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OutputTracker tracks workspace & artifact files, enforces allowlist, reads preview, and prunes missing files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-out-'));
  const workDir = path.join(root, 'workspace');
  const brainDir = path.join(root, 'brain');
  const convDir = path.join(brainDir, 'conv-123');
  const outsideFile = path.join(root, 'outside-secret.txt');

  fs.mkdirSync(path.join(workDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(convDir, '.system_generated', 'logs'), { recursive: true });
  fs.writeFileSync(outsideFile, 'secret', 'utf8');

  const pngPath = path.join(workDir, 'assets', 'hero.png');
  const mdPath = path.join(convDir, 'summary.md');
  const htmlPath = path.join(workDir, 'page.html');
  const sysLog = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');

  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  fs.writeFileSync(mdPath, '# Ringkasan\n\nSelesai!', 'utf8');
  fs.writeFileSync(htmlPath, '<h1>Hello</h1>', 'utf8');
  fs.writeFileSync(sysLog, '{}\n', 'utf8');

  try {
    const tracker = new OutputTracker({ maxItems: 50 });
    tracker.setContext({ cwd: workDir, brainDirs: [brainDir], conversationId: 'conv-123' });

    // Scan workspace & artifacts
    assert.equal(tracker.scanWorkspaceRecent(workDir, { markUnread: false }), true);
    assert.equal(tracker.scanArtifactDir([brainDir], 'conv-123', { markUnread: false }), true);

    const snap = tracker.getSnapshot(workDir);
    assert.equal(snap.totalCount, 3);
    assert.equal(snap.unreadCount, 0);
    assert.ok(snap.items.some((i) => i.name === 'hero.png' && i.category === 'image'));
    assert.ok(snap.items.some((i) => i.name === 'summary.md' && i.source === 'artifact'));
    assert.ok(snap.items.some((i) => i.name === 'page.html' && i.category === 'html'));
    assert.ok(!snap.items.some((i) => i.name === 'transcript.jsonl'));

    // Allowlist check
    assert.equal(tracker.isAllowedPath(pngPath), true);
    assert.equal(tracker.isAllowedPath(mdPath), true);
    assert.equal(tracker.isAllowedPath(outsideFile), false);
    assert.equal(tracker.isAllowedPath(sysLog), false);

    const denied = tracker.readPreview(outsideFile);
    assert.equal(denied.ok, false);

    // Read preview for text & image
    const mdPrev = tracker.readPreview(mdPath);
    assert.equal(mdPrev.ok, true);
    assert.equal(mdPrev.isBinary, false);
    assert.ok(mdPrev.text.includes('# Ringkasan'));

    const pngPrev = tracker.readPreview(pngPath);
    assert.equal(pngPrev.ok, true);
    assert.equal(pngPrev.isBinary, true);
    assert.equal(pngPrev.mediaUrl, buildOutputMediaUrl(pngPath, fs.statSync(pngPath).mtimeMs));

    // Mark unread on new AGY tool call & markRead
    const svgPath = path.join(workDir, 'icon.svg');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    tracker.ingestToolCall({ name: 'write_file', args: { Path: svgPath } }, { markUnread: true });
    assert.equal(tracker.getSnapshot(workDir).unreadCount, 1);
    assert.equal(tracker.markRead(svgPath), true);
    assert.equal(tracker.getSnapshot(workDir).unreadCount, 0);

    // Prune deleted file
    fs.unlinkSync(htmlPath);
    const afterDelete = tracker.getSnapshot(workDir);
    assert.ok(!afterDelete.items.some((i) => i.name === 'page.html'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
