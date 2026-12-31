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

test('click-to-move cursor hits exact mid-word targets across multiple jumps in cmd.exe', { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
  const ctrl = new MiniCmdController();
  const rect = { x: -2400, y: -2400, width: 720, height: 400 };
  try {
    const opened = await ctrl.open({
      tabId: 'tab-cmd-jumps',
      shellType: 'cmd',
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      fontSize: 16,
      clickToMoveCursor: true,
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);
    await sleep(350);

    await ctrl.sendText('halo dunia testing kursor', { submit: false });
    await sleep(350);

    // Jump 1: from end to middle of "testing" (between 't' and 'i')
    let buf = await ctrl.readOutput({ lastLines: 0 });
    let lines = buf.text.split(/\r?\n/);
    let rowIdx = lines.findLastIndex((l) => l.includes('halo dunia testing kursor'));
    assert.ok(rowIdx >= 0, `prompt not found:\n${buf.text}`);
    let col = lines[rowIdx].lastIndexOf('testing') + 4;
    let moved = await ctrl.moveCursorToCell(col, rowIdx, { cancelMark: false });
    assert.equal(moved.ok, true);
    assert.equal(moved.moved, true);
    await sleep(200);
    await ctrl.sendText('X', { submit: false });
    await sleep(300);

    buf = await ctrl.readOutput({ lastLines: 0 });
    assert.ok(
      buf.text.includes('halo dunia testXing kursor'),
      `expected "halo dunia testXing kursor", got:\n${buf.text.split(/\r?\n/).slice(-3).join('\n')}`
    );

    // Jump 2: backward from middle of "testXing" to middle of "halo" (between 'a' and 'l')
    lines = buf.text.split(/\r?\n/);
    rowIdx = lines.findLastIndex((l) => l.includes('halo dunia testXing kursor'));
    assert.ok(rowIdx >= 0);
    col = lines[rowIdx].lastIndexOf('halo') + 2;
    moved = await ctrl.moveCursorToCell(col, rowIdx, { cancelMark: false });
    assert.equal(moved.ok, true);
    assert.equal(moved.moved, true);
    await sleep(200);
    await ctrl.sendText('A', { submit: false });
    await sleep(300);

    buf = await ctrl.readOutput({ lastLines: 0 });
    assert.ok(
      buf.text.includes('haAlo dunia testXing kursor'),
      `expected "haAlo dunia testXing kursor", got:\n${buf.text.split(/\r?\n/).slice(-3).join('\n')}`
    );

    // Jump 3: forward to middle of "kursor" (between 'r' and 's')
    lines = buf.text.split(/\r?\n/);
    rowIdx = lines.findLastIndex((l) => l.includes('haAlo dunia testXing kursor'));
    assert.ok(rowIdx >= 0);
    col = lines[rowIdx].lastIndexOf('kursor') + 3;
    moved = await ctrl.moveCursorToCell(col, rowIdx, { cancelMark: false });
    assert.equal(moved.ok, true);
    assert.equal(moved.moved, true);
    await sleep(200);
    await ctrl.sendText('B', { submit: false });
    await sleep(300);

    buf = await ctrl.readOutput({ lastLines: 0 });
    assert.ok(
      buf.text.includes('haAlo dunia testXing kurBsor'),
      `expected "haAlo dunia testXing kurBsor", got:\n${buf.text.split(/\r?\n/).slice(-3).join('\n')}`
    );
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});

test('click-to-move cursor works in PowerShell (PSReadLine) via WriteConsoleInput arrows', { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
  const ctrl = new MiniCmdController();
  const rect = { x: -2400, y: -2400, width: 720, height: 400 };
  try {
    const opened = await ctrl.open({
      tabId: 'tab-ps-click',
      shellType: 'powershell',
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      fontSize: 16,
      clickToMoveCursor: true,
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);
    await sleep(1400);

    await ctrl.sendText('halo dunia testing kursor', { submit: false });
    await sleep(500);

    const beforeOut = await ctrl.readOutput({ lastLines: 0 });
    const lines = beforeOut.text.split(/\r?\n/);
    const rowIdx = lines.findLastIndex((l) => l.includes('halo dunia testing kursor'));
    assert.ok(rowIdx >= 0, `could not find PS prompt line in:\n${beforeOut.text}`);
    const col = lines[rowIdx].lastIndexOf('testing') + 4;

    const moved = await ctrl.moveCursorToCell(col, rowIdx, { cancelMark: false });
    assert.equal(moved.ok, true);
    assert.equal(moved.moved, true, `expected PowerShell moveCursorToCell(${col}, ${rowIdx}) to move`);

    await sleep(250);
    await ctrl.sendText('X', { submit: false });
    await sleep(400);

    const afterOut = await ctrl.readOutput({ lastLines: 0 });
    assert.ok(
      afterOut.text.includes('halo dunia testXing kursor'),
      `expected "halo dunia testXing kursor" in PowerShell, got:\n${afterOut.text.split(/\r?\n/).slice(-4).join('\n')}`
    );
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});

test('click-to-move cursor detects blinking software caret inside bordered TUI box and ignores status badge / parked hw cursor', { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tuiScriptPath = path.join(os.tmpdir(), `mao-tui-probe-${process.pid}.js`);
  const tuiSource = `
const fs = require('fs');
let text = 'halo dunia testing kursor';
let cur = text.length;
let blinkOn = false;
const boxW = 46;
const prefix = '> ';
function render() {
  const inner = prefix + text;
  let line = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (i === prefix.length + cur && blinkOn) {
      line += '\\x1b[7m' + ch + '\\x1b[27m';
    } else {
      line += ch;
    }
  }
  if (cur === text.length && blinkOn) {
    line += '\\x1b[7m \\x1b[27m';
  }
  const used = inner.length + (cur === text.length ? 1 : 0);
  const pad = Math.max(0, boxW - 2 - used);
  const top = '╭' + '─'.repeat(boxW - 2) + '╮';
  const mid = '│' + line + ' '.repeat(pad) + '│';
  const bot = '╰' + '─'.repeat(boxW - 2) + '╯';
  // 1-cell colored badge on status row AND parked hardware cursor at (0, 5)
  const status = ' \\x1b[44mM\\x1b[0m READY   BLINK=' + (blinkOn ? 'ON ' : 'OFF');
  process.stdout.write('\\x1b[?25l\\x1b[H' + top + '\\x1b[2;1H' + mid + '\\x1b[3;1H' + bot + '\\x1b[5;1H' + status + '\\x1b[5;1H');
}
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write('\\x1b[2J\\x1b[?25l');
render();
// Start blink OFF for 200ms, then toggle ON (350ms) / OFF (180ms)
function scheduleBlink() {
  setTimeout(() => {
    blinkOn = !blinkOn;
    render();
    scheduleBlink();
  }, blinkOn ? 350 : 180);
}
scheduleBlink();
process.stdin.on('data', (buf) => {
  const s = buf.toString('utf8');
  if (s === '\\x03') process.exit(0);
  let i = 0;
  while (i < s.length) {
    if (s.startsWith('\\x1b[D', i) || s.startsWith('\\x1bOD', i)) {
      if (cur > 0) cur--;
      i += 3;
    } else if (s.startsWith('\\x1b[C', i) || s.startsWith('\\x1bOC', i)) {
      if (cur < text.length) cur++;
      i += 3;
    } else if (s[i] >= ' ' && s[i] <= '~') {
      text = text.slice(0, cur) + s[i] + text.slice(cur);
      cur++;
      i++;
    } else {
      i++;
    }
  }
  blinkOn = true;
  render();
});
`;
  fs.writeFileSync(tuiScriptPath, tuiSource, 'utf8');

  const ctrl = new MiniCmdController();
  const rect = { x: -2400, y: -2400, width: 720, height: 400 };
  try {
    const opened = await ctrl.open({
      tabId: 'tab-tui-click',
      shellType: 'cmd',
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      fontSize: 16,
      clickToMoveCursor: true,
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);
    await sleep(300);

    await ctrl.sendText(`node "${tuiScriptPath}"`, { submit: true });
    await sleep(350);

    // Wait until BLINK=OFF so moveCursorToCell must retry through blink-OFF window!
    let offSeen = false;
    let targetRow = -1;
    let targetCol = -1;
    for (let t = 0; t < 20; t++) {
      const snap = await ctrl.readOutput({ lastLines: 0 });
      const lines = snap.text.split(/\r?\n/);
      const rIdx = lines.findIndex((l) => l.includes('halo dunia testing kursor'));
      if (rIdx >= 0 && snap.text.includes('BLINK=OFF')) {
        offSeen = true;
        targetRow = rIdx;
        targetCol = lines[rIdx].indexOf('testing') + 4;
        break;
      }
      await sleep(45);
    }
    assert.ok(offSeen && targetRow >= 0 && targetCol >= 0, 'did not catch TUI in BLINK=OFF state');

    const moved = await ctrl.moveCursorToCell(targetCol, targetRow, { cancelMark: false });
    assert.equal(moved.ok, true);
    assert.equal(moved.moved, true, `expected TUI moveCursorToCell(${targetCol}, ${targetRow}) to succeed`);

    await sleep(150);
    await ctrl.sendText('Z', { submit: false });
    await sleep(300);

    const afterOut = await ctrl.readOutput({ lastLines: 0 });
    assert.ok(
      afterOut.text.includes('halo dunia testZing kursor'),
      `expected "halo dunia testZing kursor" in TUI, got:\n${afterOut.text}`
    );
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
    try { fs.unlinkSync(tuiScriptPath); } catch {}
  }
});

test('click-to-move cursor converges across multi-line wrapped prompt in cmd.exe', { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
  const ctrl = new MiniCmdController();
  const rect = { x: -2400, y: -2400, width: 420, height: 360 };
  try {
    const opened = await ctrl.open({
      tabId: 'tab-wrap-click',
      shellType: 'cmd',
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      fontSize: 16,
      clickToMoveCursor: true,
    });
    assert.equal(opened.ok, true, `open failed: ${opened.error || 'unknown'}`);
    await sleep(400);

    const longText = 'alpha_marker beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi';
    await ctrl.sendText(longText, { submit: false });
    await sleep(450);

    const beforeOut = await ctrl.readOutput({ lastLines: 0 });
    const lines = beforeOut.text.split(/\r?\n/);
    const rowIdx = lines.findLastIndex((l) => l.includes('alpha_marker'));
    assert.ok(rowIdx >= 0, `could not find wrapped first row with "alpha_marker" in:\n${beforeOut.text}`);
    assert.ok(rowIdx < lines.length - 1, `expected prompt to wrap onto >=2 lines, got:\n${lines.slice(rowIdx).join('\n')}`);
    const col = lines[rowIdx].lastIndexOf('alpha_marker') + 6; // between "alpha_" and "marker"

    const moved = await ctrl.moveCursorToCell(col, rowIdx, { cancelMark: false });
    assert.equal(moved.ok, true);
    assert.equal(moved.moved, true, `expected wrapped moveCursorToCell(${col}, ${rowIdx}) to move`);

    await sleep(250);
    await ctrl.sendText('W', { submit: false });
    await sleep(350);

    const afterOut = await ctrl.readOutput({ lastLines: 0 });
    assert.ok(
      afterOut.text.includes('alpha_Wmarker'),
      `expected "alpha_Wmarker" on wrapped prompt, got:\n${afterOut.text.split(/\r?\n/).slice(-4).join('\n')}`
    );
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});
