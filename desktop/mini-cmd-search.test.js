const test = require('node:test');
const assert = require('node:assert/strict');
const { MiniCmdController } = require('./mini-cmd');
const { locatePromptsInBuffer, computeNextPromptStep } = require('./prompt-jump');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('MiniCmdController supports buffer search, case sensitivity, regex, wrap navigation, and clear', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const ctrl = new MiniCmdController();
  try {
    const opened = await ctrl.open({
      cwd: process.cwd(),
      agyPath: '',
      rect: { x: -2400, y: -2400, width: 640, height: 360 },
      topmost: false,
      theme: 'mao',
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);

    // Use caret escapes so the echoed output lines match cleanly without counting the typed command text.
    await sleep(300);
    await ctrl.sendText('echo Alpha^Token_ONE & echo alpha^token_two & echo BETA^_42', { submit: true });
    await sleep(600);

    // Case-insensitive search
    const ci = await ctrl.search('alphatoken', { caseSensitive: false, regex: false });
    assert.equal(ci.ok, true, `search failed: ${ci.error || 'unknown'}`);
    assert.equal(ci.alive, true);
    assert.ok(ci.count >= 2, `expected >= 2 case-insensitive matches, got ${ci.count}`);
    assert.ok(ci.index >= 0 && ci.index < ci.count, `invalid index ${ci.index} for count ${ci.count}`);
    assert.ok(ci.currentRow >= 0, `invalid currentRow ${ci.currentRow}`);

    // Wrap-around navigation
    const nextRes = await ctrl.navigateSearch(1);
    assert.equal(nextRes.ok, true);
    assert.equal(nextRes.count, ci.count);
    assert.equal(nextRes.index, (ci.index + 1) % ci.count);

    const prevRes = await ctrl.navigateSearch(-1);
    assert.equal(prevRes.ok, true);
    assert.equal(prevRes.count, ci.count);
    assert.equal(prevRes.index, ci.index);

    // Step backward past 0 to confirm wrap to count - 1
    let curIdx = prevRes.index;
    while (curIdx !== 0) {
      const r = await ctrl.navigateSearch(-1);
      assert.equal(r.ok, true);
      curIdx = r.index;
    }
    const wrapped = await ctrl.navigateSearch(-1);
    assert.equal(wrapped.ok, true);
    assert.equal(wrapped.index, ci.count - 1);

    // Case-sensitive search narrows matches
    const cs = await ctrl.search('AlphaToken', { caseSensitive: true, regex: false });
    assert.equal(cs.ok, true);
    assert.ok(cs.count >= 1, `expected >= 1 case-sensitive match, got ${cs.count}`);
    assert.ok(cs.count < ci.count, `expected case-sensitive (${cs.count}) < case-insensitive (${ci.count})`);

    // Regex search
    const rx = await ctrl.search('BETA_\\d+', { caseSensitive: true, regex: true });
    assert.equal(rx.ok, true);
    assert.equal(rx.invalidRegex, false);
    assert.ok(rx.count >= 1, `expected >= 1 regex match, got ${rx.count}`);

    // Invalid regex does not crash
    const badRx = await ctrl.search('[unclosed', { caseSensitive: false, regex: true });
    assert.equal(badRx.ok, true);
    assert.equal(badRx.invalidRegex, true);
    assert.equal(badRx.count, 0);
    assert.equal(badRx.index, -1);

    // Empty query clears results
    const empty = await ctrl.search('', { caseSensitive: false, regex: false });
    assert.equal(empty.ok, true);
    assert.equal(empty.count, 0);
    assert.equal(empty.index, -1);

    // Clear search
    const cleared = await ctrl.clearSearch();
    assert.equal(cleared.ok, true);
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});

test('MiniCmdController supports scrollToRow and scrollToBottom', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const ctrl = new MiniCmdController();
  try {
    const opened = await ctrl.open({
      tabId: 'tab-scroll',
      shellType: 'cmd',
      cwd: process.cwd(),
      agyPath: '',
      rect: { x: -2400, y: -2400, width: 640, height: 340 },
      topmost: false,
      theme: 'mao',
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);
    await sleep(300);

    // Emit 60 lines with prompt markers
    await ctrl.sendText('for /L %i in (1,1,60) do @echo PROMPT_ROW_%i', { submit: true });
    await sleep(800);

    const out = await ctrl.readOutput({ lastLines: 0 });
    assert.equal(out.ok, true);
    const lines = out.text.split(/\r?\n/);
    const rowIdx = lines.findIndex((l) => l.includes('PROMPT_ROW_5'));
    assert.ok(rowIdx >= 0, `PROMPT_ROW_5 not found in buffer`);

    const s1 = await ctrl.scrollToRow(rowIdx, { col: 0, len: 12, topMargin: 2 });
    assert.equal(s1.ok, true);
    assert.equal(s1.scrolled, true);

    const s2 = await ctrl.scrollToBottom();
    assert.equal(s2.ok, true);
    assert.equal(s2.scrolled, true);

    // Full stepping chain: readOutput -> locatePromptsInBuffer -> computeNextPromptStep -> scrollToRow/scrollToBottom
    const prompts = [
      { index: 1, text: 'PROMPT_ROW_5' },
      { index: 2, text: 'PROMPT_ROW_30' },
      { index: 3, text: 'PROMPT_ROW_55' },
    ];
    const located = locatePromptsInBuffer(prompts, out.text);
    const inBuf = located.filter((it) => it.inBuffer);
    assert.equal(inBuf.length, 3);

    const step1 = computeNextPromptStep(inBuf, -1, -1, { bufferLineCount: lines.length });
    assert.equal(step1.action, 'jump');
    assert.equal(step1.item.index, 2);
    const r1 = await ctrl.scrollToRow(step1.item.row, { col: step1.item.col, len: step1.item.len, topMargin: 2 });
    assert.equal(r1.scrolled, true);

    const step2 = computeNextPromptStep(inBuf, step1.item.index, -1, { bufferLineCount: lines.length });
    assert.equal(step2.action, 'jump');
    assert.equal(step2.item.index, 1);

    const step3 = computeNextPromptStep(inBuf, step2.item.index, 1, { bufferLineCount: lines.length });
    assert.equal(step3.action, 'jump');
    assert.equal(step3.item.index, 2);

    const step4 = computeNextPromptStep(inBuf, step3.item.index, 1, { bufferLineCount: lines.length });
    assert.equal(step4.action, 'jump');
    assert.equal(step4.item.index, 3);

    const step5 = computeNextPromptStep(inBuf, step4.item.index, 1, { bufferLineCount: lines.length });
    assert.equal(step5.action, 'bottom');
    const rEnd = await ctrl.scrollToBottom();
    assert.equal(rEnd.scrolled, true);
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});

test('MiniCmdController readOutput preserves smart quotes, Unicode box/arrow chars, quotes, and backslashes', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const ctrl = new MiniCmdController();
  try {
    const opened = await ctrl.open({
      tabId: 'tab-unicode-json',
      shellType: 'powershell',
      cwd: process.cwd(),
      agyPath: '',
      rect: { x: -2400, y: -2400, width: 640, height: 340 },
      topmost: false,
      theme: 'mao',
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);
    await sleep(1000);

    // Emit smart quotes U+201C/U+201D, em-dash U+2014, box border U+2502, arrow U+276F, ASCII quote, and backslash
    const psCmd = 'Write-Host ("UNI_PROBE " + [char]0x2502 + " " + [char]0x276F + " " + [char]0x201C + "hello" + [char]0x201D + " " + [char]0x2014 + " " + [char]0x22 + "q" + [char]0x22 + " C:\\temp\\a")';
    await ctrl.sendText(psCmd, { submit: true });
    await sleep(800);

    const out = await Promise.race([
      ctrl.readOutput({ lastLines: 0 }),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'readOutput timed out' }), 4000)),
    ]);
    assert.equal(out.ok, true, `readOutput failed: ${out.error || 'unknown'}`);
    assert.ok(out.text.includes('UNI_PROBE │ ❯ “hello” — "q" C:\\temp\\a'), `expected exact Unicode line, got: ${JSON.stringify(out.text)}`);
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});

test('MiniCmdController scrollToRow keeps VT virtual viewport anchored at bottom so VT CUP does not overwrite history', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const ctrl = new MiniCmdController();
  try {
    const opened = await ctrl.open({
      tabId: 'tab-vt-no-overlap',
      shellType: 'powershell',
      cwd: process.cwd(),
      agyPath: '',
      rect: { x: -2400, y: -2400, width: 640, height: 340 },
      topmost: false,
      theme: 'mao',
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);
    await sleep(1000);

    const psCmd = "$e=[char]27; 1..55 | ForEach-Object { Write-Host ('HIST_LINE_' + $_ + ' response 3005ms') }; Start-Sleep -Milliseconds 1200; Write-Host -NoNewline ($e + '[5;1HVT_OVERLAP_CHECK'); Start-Sleep -Milliseconds 500";
    await ctrl.sendText(psCmd, { submit: true });
    await sleep(900);

    const s = await ctrl.scrollToRow(5, { col: 0, len: 10, topMargin: 2 });
    assert.equal(s.ok, true);
    assert.equal(s.scrolled, true);

    await sleep(1600);

    const out = await ctrl.readOutput({ lastLines: 0 });
    assert.equal(out.ok, true);
    const lines = out.text.split(/\r?\n/);

    // Verify history rows 1..20 stayed intact and never got overwritten by VT_OVERLAP_CHECK.
    for (let n = 1; n <= 20; n++) {
      const marker = `HIST_LINE_${n} response 3005ms`;
      const hit = lines.find((l) => l.includes(marker));
      assert.ok(hit, `expected intact history line: ${marker}`);
      assert.equal(hit.includes('VT_OVERLAP_CHECK'), false, `history line ${n} was corrupted: ${hit}`);
    }

    // Verify the VT CUP output landed strictly in the bottom virtual viewport (row >= 25),
    // ignoring the echoed PowerShell command text itself.
    const cupRows = lines
      .map((l, i) => ({ i, l }))
      .filter((x) => x.l.includes('VT_OVERLAP_CHECK') && !x.l.includes("'[5;1H"));
    assert.ok(cupRows.length >= 1, 'expected VT_OVERLAP_CHECK output in buffer');
    assert.ok(cupRows.every((x) => x.i >= 25), `VT CUP overwrote scrolled-up history rows: ${JSON.stringify(cupRows)}`);
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});
