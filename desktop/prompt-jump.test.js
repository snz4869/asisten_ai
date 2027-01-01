const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  cleanPromptSnippet,
  readConversationPrompts,
  extractPromptsFromShellBuffer,
  locatePromptsInBuffer,
  findSinglePromptInBuffer,
  computeNextPromptStep,
} = require('./prompt-jump');

test('cleanPromptSnippet collapses whitespace and truncates cleanly', () => {
  assert.equal(cleanPromptSnippet('  halo\n   dunia\t  baru  '), 'halo dunia baru');
  const long = 'a'.repeat(120);
  const clipped = cleanPromptSnippet(long, 20);
  assert.equal(clipped.length, 20);
  assert.ok(clipped.endsWith('…'));
});

test('readConversationPrompts extracts USER_EXPLICIT prompts and reply snippets from transcript.jsonl', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-prompts-'));
  const logDir = path.join(root, 'conv-abc', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      step_index: 0,
      created_at: '2027-01-01T01:00:00Z',
      content: '<USER_REQUEST>\nbuatkan fungsi hitung\n</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      content: 'Sudah saya buatkan fungsi hitung di file math.js.',
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'SYSTEM',
      step_index: 2,
      content: 'internal system message should be ignored',
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      step_index: 3,
      created_at: '2027-01-01T01:02:00Z',
      content: '<USER_REQUEST>\nlanjutkan\n</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 4,
      content: 'Semua tes lulus.',
    }),
  ];
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf8');

  try {
    const prompts = readConversationPrompts([root], 'conv-abc');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].index, 1);
    assert.equal(prompts[0].text, 'buatkan fungsi hitung');
    assert.ok(prompts[0].replySnippet.includes('math.js'));
    assert.equal(prompts[1].index, 2);
    assert.equal(prompts[1].text, 'lanjutkan');
    assert.equal(prompts[1].replySnippet, 'Semua tes lulus.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('locatePromptsInBuffer handles monotonic duplicate matching, wrapped prompts, quoted text preference, and out-of-buffer prompts', () => {
  const prompts = [
    { index: 1, text: 'prompt lama yang sudah tergeser keluar buffer' },
    { index: 2, text: 'lanjutkan' },
    { index: 3, text: 'tolong buatkan fitur preview gambar dan file markdown langsung di dalam mao' },
    { index: 4, text: 'cek hasil build sekarang' },
    { index: 5, text: 'lanjutkan' },
  ];

  const buffer = [
    '  output sebelumnya: tadi user bilang lanjutkan di sini',
    '╭──────────────────────────────────────────╮',
    '│ > lanjutkan                              │', // row 2 -> #2
    '╰──────────────────────────────────────────╯',
    'Baik, saya lanjutkan prosesnya.',
    '│ > tolong buatkan fitur preview gambar    │', // row 5 -> #3 (wrapped)
    '│   dan file markdown langsung di dalam mao│',
    'Selesai membuat preview.',
    'Catatan: jangan lupa cek hasil build sekarang ya!', // row 8 (quoted in reply)
    '│ > cek hasil build sekarang               │', // row 9 -> #4 (preferred!)
    'Build sukses 100%.',
    '│ > lanjutkan                              │', // row 11 -> #5
    'Siap!',
  ].join('\n');

  const located = locatePromptsInBuffer(prompts, buffer);
  assert.equal(located[0].inBuffer, false);
  assert.equal(located[0].row, -1);

  assert.equal(located[1].inBuffer, true);
  assert.equal(located[1].row, 2);

  assert.equal(located[2].inBuffer, true);
  assert.equal(located[2].row, 5);

  assert.equal(located[3].inBuffer, true);
  assert.equal(located[3].row, 9);

  assert.equal(located[4].inBuffer, true);
  assert.equal(located[4].row, 11);

  assert.ok(located[1].row < located[4].row);
});

test('extractPromptsFromShellBuffer parses PowerShell and CMD prompts', () => {
  const psBuf = [
    'Windows PowerShell',
    'PS D:\\project\\asisten_ai> dir',
    'README.md',
    'PS D:\\project\\asisten_ai> node --version',
    'v26.0.0',
  ].join('\n');
  const psPrompts = extractPromptsFromShellBuffer(psBuf, 'powershell');
  assert.equal(psPrompts.length, 2);
  assert.equal(psPrompts[0].text, 'dir');
  assert.equal(psPrompts[0].row, 1);
  assert.equal(psPrompts[1].text, 'node --version');
  assert.equal(psPrompts[1].row, 3);

  const cmdBuf = [
    'D:\\project\\asisten_ai>echo pertama',
    'pertama',
    'D:\\project\\asisten_ai> echo kedua',
    'kedua',
  ].join('\n');
  const cmdPrompts = extractPromptsFromShellBuffer(cmdBuf, 'cmd');
  assert.equal(cmdPrompts.length, 2);
  assert.equal(cmdPrompts[0].text, 'echo pertama');
  assert.equal(cmdPrompts[1].text, 'echo kedua');
});

test('computeNextPromptStep steps cleanly from bottom, backward, forward, and back to bottom', () => {
  const items = [
    { index: 1, row: 10 },
    { index: 2, row: 30 },
    { index: 3, row: 55 },
  ];

  // From bottom (index = -1), ▲ skips #3 when #3 is near bottom (65 - 55 = 10 <= 25)
  assert.deepEqual(computeNextPromptStep(items, -1, -1, { bufferLineCount: 65 }), { action: 'jump', item: items[1] });
  // From bottom (index = -1), ▲ jumps to #3 if #3 is far above bottom (120 - 55 = 65 > 25)
  assert.deepEqual(computeNextPromptStep(items, -1, -1, { bufferLineCount: 120 }), { action: 'jump', item: items[2] });
  // From bottom, ▼ stays at bottom
  assert.deepEqual(computeNextPromptStep(items, -1, 1, { bufferLineCount: 65 }), { action: 'bottom' });

  // Stepping backward clamps at #1
  assert.deepEqual(computeNextPromptStep(items, 2, -1), { action: 'jump', item: items[0] });
  assert.deepEqual(computeNextPromptStep(items, 1, -1), { action: 'jump', item: items[0] });

  // Stepping forward reaches #3 then returns to bottom
  assert.deepEqual(computeNextPromptStep(items, 1, 1), { action: 'jump', item: items[1] });
  assert.deepEqual(computeNextPromptStep(items, 2, 1), { action: 'jump', item: items[2] });
  assert.deepEqual(computeNextPromptStep(items, 3, 1), { action: 'bottom' });

  // Empty list
  assert.deepEqual(computeNextPromptStep([], -1, -1), { action: 'none' });
});

test('locatePromptsInBuffer matches narrowly-wrapped decorated prompts', () => {
  const prompts = [
    { index: 1, text: 'tolong perbaiki bug tombol navigasi di pojok kanan atas' },
  ];
  const buffer = [
    '╭─────────────────────────╮',
    '│ › tolong perbaiki bug   │',
    '│   tombol navigasi di    │',
    '│   pojok kanan atas      │',
    '╰─────────────────────────╯',
  ].join('\n');
  const located = locatePromptsInBuffer(prompts, buffer);
  assert.equal(located[0].inBuffer, true);
  assert.equal(located[0].row, 1);
});

test('locatePromptsInBuffer reverse-chronological matching is not poisoned by old short prompt quoted at bottom', () => {
  const prompts = [
    { index: 1, text: 'lanjutkan' }, // out of buffer; word "lanjutkan" appears mid-sentence near bottom!
    { index: 2, text: 'buatkan halaman preview gambar langsung di mao' },
    { index: 3, text: 'perbaiki tombol navigasi di pojok kanan atas' },
  ];
  const buffer = [
    '╭─────────────────────────────────────────────────╮',
    '│ > buatkan halaman preview gambar langsung di mao│', // row 1 -> #2
    '╰─────────────────────────────────────────────────╯',
    'Baik, halaman preview sudah dibuat.',
    '╭─────────────────────────────────────────────────╮',
    '│ > perbaiki tombol navigasi di pojok kanan atas  │', // row 5 -> #3
    '╰─────────────────────────────────────────────────╯',
    'Silakan restart Mao untuk melanjutkan proses ini, ketik lanjutkan jika siap.', // row 7 (quoted mid-sentence!)
  ].join('\n');

  const located = locatePromptsInBuffer(prompts, buffer);
  assert.equal(located[0].inBuffer, false);
  assert.equal(located[1].inBuffer, true);
  assert.equal(located[1].row, 1);
  assert.equal(located[2].inBuffer, true);
  assert.equal(located[2].row, 5);
});

test('readConversationPrompts fast mode skips transcript_full.jsonl and caches repeated reads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-prompts-fast-'));
  const logDir = path.join(root, 'conv-fast', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const transcriptPath = path.join(logDir, 'transcript.jsonl');
  const fullPath = path.join(logDir, 'transcript_full.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        step_index: 0,
        truncated_fields: ['content'],
        content: '<USER_REQUEST>\nringkas dari transcript utama\n</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        truncated_fields: ['content'],
        content: 'Balasan tidak perlu dibaca saat mode cepat.',
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  // Intentionally invalid JSON in transcript_full.jsonl? Better: put valid different content
  // so we can prove fast mode never reads transcript_full.jsonl!
  fs.writeFileSync(
    fullPath,
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      step_index: 0,
      content: '<USER_REQUEST>\nTEKS DARI TRANSCRIPT FULL\n</USER_REQUEST>',
    }) + '\n',
    'utf8',
  );

  try {
    const fast1 = readConversationPrompts([root], 'conv-fast', { includeReplies: false, readFullTranscript: false });
    const fast2 = readConversationPrompts([root], 'conv-fast', { includeReplies: false, readFullTranscript: false });
    assert.equal(fast1.length, 1);
    assert.equal(fast1[0].text, 'ringkas dari transcript utama');
    assert.equal(fast1[0].replySnippet, '');
    assert.equal(fast1, fast2); // served from cache

    const full = readConversationPrompts([root], 'conv-fast');
    assert.equal(full.length, 1);
    assert.equal(full[0].text, 'TEKS DARI TRANSCRIPT FULL');
    assert.ok(full[0].replySnippet.includes('mode cepat'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('locatePromptsInBuffer handles Unicode block bars, 3-line wrap, mid-word wrap, and strong prefix over weak quote', () => {
  const prompts = [
    { index: 1, text: 'tolong buatkan konfigurasi environment yang panjang sekali untuk produksi' },
    { index: 2, text: 'supercalifragilisticexpialidocious test' },
    { index: 3, text: 'perbaiki tombol dropdown prompt yang agak lambat ketika dibuka' },
  ];
  const buffer = [
    '▎ > tolong buatkan',                   // row 0 -> #1 (block bar + 3-line wrap)
    '▎   konfigurasi environment',
    '▎   yang panjang sekali untuk produksi',
    'output lain',
    '▌ supercalifragilis',                  // row 4 -> #2 (mid-word wrap without space)
    '▌ ticexpialidocious test',
    'Catatan panjang: tadi kita bahas perbaiki tombol dropdown prompt yang agak lambat', // row 6 (weak quote on long anchor)
    '│ > perbaiki tombol',                  // row 7 -> #3 (strong prefix match on shorter anchor!)
    '│   dropdown prompt yang agak lambat',
    '│   ketika dibuka',
  ].join('\n');

  const located = locatePromptsInBuffer(prompts, buffer);
  assert.equal(located[0].inBuffer, true);
  assert.equal(located[0].row, 0);
  assert.equal(located[1].inBuffer, true);
  assert.equal(located[1].row, 4);
  assert.equal(located[2].inBuffer, true);
  assert.equal(located[2].row, 7);
});

test('findSinglePromptInBuffer locates prompts anywhere in buffer ignoring monotonic order', () => {
  const buffer = [
    '│ > cek file konfigurasi utama sebelum deploy',
    'Sudah dicek.',
    '│ > jalankan seluruh unit test di folder desktop',
    'Semua lulus.',
    '│ > lanjutkan',
  ].join('\n');

  const hitTop = findSinglePromptInBuffer('cek file konfigurasi utama sebelum deploy', buffer);
  assert.ok(hitTop);
  assert.equal(hitTop.row, 0);

  const hitMidLine = findSinglePromptInBuffer('baris pertama berbeda\njalankan seluruh unit test di folder desktop', buffer);
  assert.ok(hitMidLine);
  assert.equal(hitMidLine.row, 2);

  const hitShort = findSinglePromptInBuffer('lanjutkan', buffer);
  assert.ok(hitShort);
  assert.equal(hitShort.row, 4);

  assert.equal(findSinglePromptInBuffer('kalimat ini tidak pernah ada di buffer', buffer), null);
});
