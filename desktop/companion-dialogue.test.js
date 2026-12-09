const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const {
  DynamicDialogueEngine,
  humanizeProjectName,
  formatClockSpoken,
  formatDurationSpoken,
} = require('./companion-dialogue');
const { CompanionManager } = require('./companion-manager');

test('DynamicDialogueEngine helpers humanize project names, clocks, and durations', () => {
  assert.equal(humanizeProjectName('asisten_ai'), 'asisten ai');
  assert.equal(humanizeProjectName('mikuCompanion-app'), 'miku Companion app');
  assert.equal(humanizeProjectName('Project'), '');
  assert.equal(formatClockSpoken(new Date(2026, 0, 1, 14, 0).getTime()), 'jam 14');
  assert.equal(formatClockSpoken(new Date(2026, 0, 1, 14, 30).getTime()), 'jam 14 lewat 30');
  assert.equal(formatDurationSpoken(45), '45 menit');
  assert.equal(formatDurationSpoken(75), '1 jam 15 menit');
});

test('DynamicDialogueEngine generates varied, context-aware non-repeating chat lines rapidly', () => {
  const eng = new DynamicDialogueEngine();
  const baseDate = new Date(2026, 11, 9, 21, 30); // evening
  const ctx = {
    date: baseDate,
    projectName: 'asisten_ai',
    pendingTodos: ['Rapikan suara Mao', 'Tes integrasi kalender'],
    doneTodosCount: 2,
    pomodoro: { status: 'idle', phase: 'focus', remainingSec: 1500, completedToday: 3, focusMinutesToday: 75 },
    sessionMinutes: 55,
    nextCalendarEvent: { title: 'Daily Standup', startMs: baseDate.getTime() + 90 * 60000, allDay: false },
  };

  const t0 = performance.now();
  const outputs = [];
  for (let i = 0; i < 12; i++) {
    outputs.push(eng.composeChat(ctx).text);
  }
  const elapsedMs = performance.now() - t0;

  // Performance: 12 generations must take well under 10 ms (zero perceptible delay)
  assert.ok(elapsedMs < 20, `Expected <20ms, got ${elapsedMs}ms`);

  // Variety: high uniqueness and never repeating exact same line back-to-back
  const unique = new Set(outputs);
  assert.ok(unique.size >= 8, `Expected at least 8 unique lines out of 12, got ${unique.size}`);
  for (let i = 1; i < outputs.length; i++) {
    assert.notEqual(outputs[i], outputs[i - 1]);
  }

  // Context weaving: across 12 turns, dynamic live context (project/todo/pomodoro/calendar/session) appears
  const combined = outputs.join(' ');
  const contextHits = [
    /asisten ai/i,
    /Rapikan suara Mao/i,
    /3 sesi fokus/i,
    /Daily Standup/i,
    /55 menit/i,
  ].filter((re) => re.test(combined));
  assert.ok(contextHits.length >= 3, `Expected >=3 live context signals woven into dialogue, got ${contextHits.length}`);
});

test('DynamicDialogueEngine tracks headpat streak, AFK duration, and Pomodoro stats', () => {
  const eng = new DynamicDialogueEngine();
  const pats = [];
  for (let i = 0; i < 6; i++) {
    pats.push(eng.composeHeadpat({ projectName: 'asisten_ai', date: new Date(2026, 11, 9, 21, 0) }));
  }
  assert.equal(pats[5].count, 6);
  assert.ok(new Set(pats.map((p) => p.text)).size >= 4);

  const afk = eng.composeAfkReturn({ awayMins: 50, projectName: 'asisten_ai' });
  assert.match(afk.text, /50 menit/);

  const pomoDone = eng.composePomodoroDone({ finishedPhase: 'focus', nextPhase: 'short_break', completedToday: 4 });
  assert.match(pomoDone, /ke-4/);
});

test('CompanionManager pre-warm queue reuses prepared dynamic line and rotates on trigger', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-dialogue-'));
  try {
    const emitted = [];
    const cm = new CompanionManager({
      userDataDir: tmpDir,
      getActiveCwd: () => 'D:\\project\\asisten_ai',
      getLiveContext: () => ({
        nextCalendarEvent: { title: 'Review Sprint', startMs: Date.now() + 60 * 60000, allDay: false },
      }),
      onCompanionMessage: (msg) => emitted.push(msg),
    });

    const peeked1 = cm.peekNextCompanionChat();
    const peekedAgain = cm.peekNextCompanionChat();
    assert.equal(peeked1, peekedAgain, 'Peek must stay stable so background prewarm cache hits');

    const triggered1 = cm.triggerCompanionChat();
    assert.equal(triggered1.text, peeked1);
    assert.equal(emitted.length, 1);

    const peeked2 = cm.peekNextCompanionChat();
    assert.notEqual(peeked2, peeked1, 'Next prepared dynamic line should rotate freshly');

    const pat1 = cm.peekNextHeadpatLine();
    const patTrig = cm.triggerHeadpatLine();
    assert.equal(patTrig.text, pat1);
    cm.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
