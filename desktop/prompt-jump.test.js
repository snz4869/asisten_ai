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
