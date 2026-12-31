const test = require('node:test');
const assert = require('node:assert/strict');
const { MiniCmdController } = require('./mini-cmd');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('MiniCmdController supports font zoom, buffer read/export, and click-to-move cursor', { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
  const ctrl = new MiniCmdController();
  const rect = { x: -2400, y: -2400, width: 720, height: 400 };
  try {
    const opened = await ctrl.open({
      tabId: 'tab-feat',
      shellType: 'cmd',
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      fontSize: 16,
      clickToMoveCursor: true,
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);

    // 1. Font Zoom
    const zUp = await ctrl.setFontSize(20);
    assert.equal(zUp.ok, true, `setFontSize(20) failed`);
    assert.equal(zUp.fontSize, 20);

    const zDown = await ctrl.setFontSize(14);
    assert.equal(zDown.ok, true, `setFontSize(14) failed`);
    assert.equal(zDown.fontSize, 14);

    // 2. Read / Export Output
    await sleep(300);
    await ctrl.sendText('echo OUT_LINE_1 & echo OUT_LINE_2 & echo OUT_LINE_3 & echo OUT_LINE_4', { submit: true });
    await sleep(500);

    const fullOut = await ctrl.readOutput({ lastLines: 0 });
    assert.equal(fullOut.ok, true);
    assert.ok(fullOut.text.includes('OUT_LINE_1'));
    assert.ok(fullOut.text.includes('OUT_LINE_4'));

    const tailOut = await ctrl.readOutput({ lastLines: 2 });
    assert.equal(tailOut.ok, true);
    const tailLines = tailOut.text.split(/\r?\n/);
    assert.equal(tailLines.length, 2, `expected 2 tail lines, got ${tailLines.length}`);
    assert.ok(!tailOut.text.includes('OUT_LINE_1'));

    // 3. Click-to-Move Input Cursor
    await ctrl.sendText('hello world', { submit: false });
    await sleep(350);

    const beforeOut = await ctrl.readOutput({ lastLines: 0 });
    const lines = beforeOut.text.split(/\r?\n/);
    const rowIdx = lines.findLastIndex((l) => l.includes('hello world'));
    assert.ok(rowIdx >= 0, `could not find prompt line with "hello world" in:\n${beforeOut.text}`);
    const spaceCol = lines[rowIdx].lastIndexOf('hello world') + 5; // right on the space between "hello" and "world"

    const moved = await ctrl.moveCursorToCell(spaceCol, rowIdx, { cancelMark: false });
    assert.equal(moved.ok, true);
    assert.equal(moved.moved, true, `expected moveCursorToCell(${spaceCol}, ${rowIdx}) to move cursor`);

    await sleep(250);
    await ctrl.sendText('_MID_', { submit: false });
    await sleep(350);

    const afterOut = await ctrl.readOutput({ lastLines: 0 });
    assert.ok(
      afterOut.text.includes('hello_MID_ world'),
      `expected "hello_MID_ world" after clicking mid-prompt, got:\n${afterOut.text.split(/\r?\n/).slice(-3).join('\n')}`
    );

    // 4. Toggle click-to-move cursor cleanly
    const togOff = await ctrl.setClickMoveCursor(false);
    assert.equal(togOff.ok, true);
    assert.equal(togOff.enabled, false);
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});
