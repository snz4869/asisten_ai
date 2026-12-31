const test = require('node:test');
const assert = require('node:assert/strict');
const { MiniCmdController } = require('./mini-cmd');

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
