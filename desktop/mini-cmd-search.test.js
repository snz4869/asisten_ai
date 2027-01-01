const test = require('node:test');
const assert = require('node:assert/strict');
const { MiniCmdController } = require('./mini-cmd');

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
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});
