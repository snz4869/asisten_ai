const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MiniCmdController,
  formatDroppedPathsForTerminal,
  normalizeOcrTextForTerminal,
} = require('./mini-cmd');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('MiniCmdController keeps existing tab alive when opening, switching, and closing parallel tabs', { skip: process.platform !== 'win32', timeout: 40000 }, async () => {
  const ctrl = new MiniCmdController();
  const rect = { x: -2400, y: -2400, width: 640, height: 360 };
  try {
    // Open tab-1 and print unique marker
    const open1 = await ctrl.open({
      tabId: 'tab-1',
      activate: true,
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      theme: 'mao',
    });
    assert.equal(open1.ok, true, `open tab-1 failed: ${open1.error || 'unknown'}`);
    assert.equal(ctrl.activeTabId, 'tab-1');
    assert.equal(ctrl.tabs.size, 1);

    await sleep(300);
    await ctrl.sendText('echo TAB1^_ALPHA_9001', { submit: true });
    await sleep(500);

    // Open tab-2 without closing tab-1
    const open2 = await ctrl.open({
      tabId: 'tab-2',
      activate: true,
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      theme: 'mao',
    });
    assert.equal(open2.ok, true, `open tab-2 failed: ${open2.error || 'unknown'}`);
    assert.equal(ctrl.activeTabId, 'tab-2');
    assert.equal(ctrl.tabs.size, 2);

    await sleep(300);
    await ctrl.sendText('echo TAB2^_BETA_9002', { submit: true });
    await sleep(500);

    // Verify tab-2 has its own marker and NOT tab-1's marker
    const s2Beta = await ctrl.search('TAB2_BETA_9002');
    assert.equal(s2Beta.ok, true);
    assert.ok(s2Beta.count >= 1, `expected TAB2_BETA_9002 in tab-2, got ${s2Beta.count}`);

    const s2Alpha = await ctrl.search('TAB1_ALPHA_9001');
    assert.equal(s2Alpha.ok, true);
    assert.equal(s2Alpha.count, 0, `expected tab-2 NOT to contain TAB1_ALPHA_9001, got ${s2Alpha.count}`);

    // Switch back to tab-1 and confirm its session & buffer are completely intact
    const sw1 = await ctrl.switchTab('tab-1', { rect, topmost: false, focus: true });
    assert.equal(sw1.ok, true);
    assert.equal(sw1.alive, true);
    assert.equal(ctrl.activeTabId, 'tab-1');

    const s1Alpha = await ctrl.search('TAB1_ALPHA_9001');
    assert.equal(s1Alpha.ok, true);
    assert.ok(s1Alpha.count >= 1, `expected TAB1_ALPHA_9001 still intact in tab-1, got ${s1Alpha.count}`);

    const s1Beta = await ctrl.search('TAB2_BETA_9002');
    assert.equal(s1Beta.ok, true);
    assert.equal(s1Beta.count, 0, `expected tab-1 NOT to contain TAB2_BETA_9002, got ${s1Beta.count}`);

    // Close tab-2 while tab-1 stays alive
    const cl2 = await ctrl.closeTab('tab-2');
    assert.equal(cl2.ok, true);
    assert.equal(cl2.remaining, 1);
    assert.equal(ctrl.tabs.size, 1);
    assert.equal(ctrl.hasSession, true);
    assert.equal(ctrl.activeTabId, 'tab-1');

    const s1AfterClose = await ctrl.search('TAB1_ALPHA_9001');
    assert.equal(s1AfterClose.ok, true);
    assert.equal(s1AfterClose.alive, true);
    assert.ok(s1AfterClose.count >= 1, `expected tab-1 still alive after closing tab-2`);
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});

test('formatDroppedPathsForTerminal quotes unsafe paths and joins cleanly', () => {
  assert.equal(formatDroppedPathsForTerminal([]), '');
  assert.equal(formatDroppedPathsForTerminal(['', '   ', null]), '');
  assert.equal(
    formatDroppedPathsForTerminal(['D:\\proj\\index.js']),
    'D:\\proj\\index.js '
  );
  assert.equal(
    formatDroppedPathsForTerminal(['C:\\My Docs\\file (1).png']),
    '"C:\\My Docs\\file (1).png" '
  );
  assert.equal(
    formatDroppedPathsForTerminal(['D:\\a&b\\x.txt', 'D:\\plain.js']),
    '"D:\\a&b\\x.txt" D:\\plain.js '
  );
  assert.equal(
    formatDroppedPathsForTerminal(['D:\\weird"name.txt']),
    '"D:\\weird\\"name.txt" '
  );
});

test('normalizeOcrTextForTerminal collapses newlines and repeated whitespace', () => {
  assert.equal(normalizeOcrTextForTerminal(''), '');
  assert.equal(normalizeOcrTextForTerminal(null), '');
  assert.equal(
    normalizeOcrTextForTerminal('  Error:\r\n  Cannot read\t\tproperty\nof undefined  '),
    'Error: Cannot read property of undefined'
  );
});

test('MiniCmdController opens PowerShell and CMD tabs side by side with isolated buffers', { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
  const ctrl = new MiniCmdController();
  const rect = { x: -2400, y: -2400, width: 640, height: 360 };
  try {
    const openPs = await ctrl.open({
      tabId: 'tab-ps',
      activate: true,
      shellType: 'powershell',
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      theme: 'mao',
    });
    assert.equal(openPs.ok, true, `open powershell tab failed: ${openPs.error || 'unknown'}`);
    assert.equal(ctrl.shellType, 'powershell');

    await sleep(900);
    await ctrl.sendText('Write-Output ("PS_" + "TAB_7701")', { submit: true });
    await sleep(700);

    const psHit = await ctrl.search('PS_TAB_7701');
    assert.equal(psHit.ok, true);
    assert.ok(psHit.count >= 1, `expected PS_TAB_7701 in PowerShell tab, got ${psHit.count}`);

    const openCmd = await ctrl.open({
      tabId: 'tab-cmd',
      activate: true,
      shellType: 'cmd',
      cwd: process.cwd(),
      agyPath: '',
      rect,
      topmost: false,
      theme: 'mao',
    });
    assert.equal(openCmd.ok, true, `open cmd tab failed: ${openCmd.error || 'unknown'}`);
    assert.equal(ctrl.shellType, 'cmd');

    await sleep(350);
    await ctrl.sendText('echo CMD^_TAB_7702', { submit: true });
    await sleep(500);

    const cmdHit = await ctrl.search('CMD_TAB_7702');
    assert.equal(cmdHit.ok, true);
    assert.ok(cmdHit.count >= 1, `expected CMD_TAB_7702 in CMD tab, got ${cmdHit.count}`);

    const cmdCross = await ctrl.search('PS_TAB_7701');
    assert.equal(cmdCross.ok, true);
    assert.equal(cmdCross.count, 0, `expected CMD tab NOT to contain PS_TAB_7701`);

    const swPs = await ctrl.switchTab('tab-ps', { rect, topmost: false, focus: true });
    assert.equal(swPs.ok, true);
    assert.equal(swPs.alive, true);
    assert.equal(ctrl.shellType, 'powershell');

    const psAgain = await ctrl.search('PS_TAB_7701');
    assert.equal(psAgain.ok, true);
    assert.ok(psAgain.count >= 1, `expected PS_TAB_7701 intact after switching back`);
  } finally {
    await ctrl.close().catch(() => {});
    ctrl.dispose();
  }
});
