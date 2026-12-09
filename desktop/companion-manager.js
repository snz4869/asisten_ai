const path = require('path');
const {
  getTodayKey,
  normalizeProjectKey,
  makeId,
  loadHubData,
  saveHubData,
  parseQuickReminderInput,
  clampInt,
} = require('./companion-store');
const {
  DynamicDialogueEngine,
  getTimeBucket,
} = require('./companion-dialogue');

const _sharedGreetingDialogue = new DynamicDialogueEngine();

function getContextualGreeting(date = new Date(), extraContext = {}) {
  return _sharedGreetingDialogue.composeGreeting({ ...extraContext, date });
}

class CompanionManager {
  constructor({
    userDataDir,
    getActiveCwd,
    getLiveContext,
    onHubChange,
    onPomodoroTick,
    onPomodoroComplete,
    onReminderFired,
    onCompanionMessage,
  } = {}) {
    this.userDataDir = userDataDir || '';
    this.getActiveCwd = getActiveCwd || (() => '');
    this.getLiveContext = getLiveContext || (() => ({}));
    this.onHubChange = onHubChange || (() => {});
    this.onPomodoroTick = onPomodoroTick || (() => {});
    this.onPomodoroComplete = onPomodoroComplete || (() => {});
    this.onReminderFired = onReminderFired || (() => {});
    this.onCompanionMessage = onCompanionMessage || (() => {});

    this.data = loadHubData(this.userDataDir);
    this.dialogue = new DynamicDialogueEngine();
    this.sessionStartedAt = Date.now();
    this.preparedChat = null;
    this.preparedHeadpat = null;

    // Runtime Pomodoro state
    this.pomo = {
      phase: 'focus', // 'focus' | 'short_break' | 'long_break'
      status: 'idle', // 'idle' | 'running' | 'paused'
      remainingSec: this.data.pomodoro.focusMin * 60,
      totalSec: this.data.pomodoro.focusMin * 60,
      endAt: 0,
      cycleCount: 0, // completed focus sessions in current cycle
    };

    // Idle / AFK companion tracker
    this.wasAfk = false;
    this.afkMinutesObserved = 0;
    this.lastAfkGreetingMs = 0;
    this.lastIdleNudgeMs = Date.now();
    this.tickTimer = null;
  }

  start() {
    this.stop();
    this.tickTimer = setInterval(() => this._onSecondTick(), 1000);
  }

  stop() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  _persist() {
    saveHubData(this.userDataDir, this.data);
  }

  _rolloverDailyStatsIfNeeded() {
    const today = getTodayKey();
    if (this.data.pomodoro.statsDate !== today) {
      this.data.pomodoro.statsDate = today;
      this.data.pomodoro.completedToday = 0;
      this.data.pomodoro.focusMinutesToday = 0;
      this._persist();
    }
  }

  _phaseDurationSec(phase) {
    const cfg = this.data.pomodoro;
    if (phase === 'short_break') return cfg.shortBreakMin * 60;
    if (phase === 'long_break') return cfg.longBreakMin * 60;
    return cfg.focusMin * 60;
  }

  getPomodoroSnapshot() {
    this._rolloverDailyStatsIfNeeded();
    return {
      phase: this.pomo.phase,
      status: this.pomo.status,
      remainingSec: Math.max(0, Math.round(this.pomo.remainingSec)),
      totalSec: Math.max(1, Math.round(this.pomo.totalSec)),
      cycleCount: this.pomo.cycleCount,
      settings: {
        focusMin: this.data.pomodoro.focusMin,
        shortBreakMin: this.data.pomodoro.shortBreakMin,
        longBreakMin: this.data.pomodoro.longBreakMin,
        cyclesBeforeLong: this.data.pomodoro.cyclesBeforeLong,
        autoStartNext: Boolean(this.data.pomodoro.autoStartNext),
      },
      stats: {
        date: this.data.pomodoro.statsDate,
        completedToday: this.data.pomodoro.completedToday,
        focusMinutesToday: this.data.pomodoro.focusMinutesToday,
      },
    };
  }

  _emitAll() {
    this.onPomodoroTick(this.getPomodoroSnapshot());
    this.onHubChange(this.getHubSnapshot());
  }

  // ---- Pomodoro Actions ----

  startPomodoro(phaseOverride = null) {
    this._rolloverDailyStatsIfNeeded();
    if (phaseOverride && ['focus', 'short_break', 'long_break'].includes(phaseOverride)) {
      this.pomo.phase = phaseOverride;
      const dur = this._phaseDurationSec(phaseOverride);
      this.pomo.totalSec = dur;
      this.pomo.remainingSec = dur;
    } else if (this.pomo.status === 'idle' || this.pomo.remainingSec <= 0) {
      const dur = this._phaseDurationSec(this.pomo.phase);
      this.pomo.totalSec = dur;
      this.pomo.remainingSec = dur;
    }
    this.pomo.status = 'running';
    this.pomo.endAt = Date.now() + this.pomo.remainingSec * 1000;
    this._emitAll();
    return this.getPomodoroSnapshot();
  }

  pausePomodoro() {
    if (this.pomo.status !== 'running') return this.getPomodoroSnapshot();
    const rem = Math.max(0, Math.ceil((this.pomo.endAt - Date.now()) / 1000));
    this.pomo.remainingSec = rem;
    this.pomo.endAt = 0;
    this.pomo.status = 'paused';
    this._emitAll();
    return this.getPomodoroSnapshot();
  }

  togglePomodoro() {
    if (this.pomo.status === 'running') return this.pausePomodoro();
    return this.startPomodoro();
  }

  resetPomodoro(phaseOverride = null) {
    if (phaseOverride && ['focus', 'short_break', 'long_break'].includes(phaseOverride)) {
      this.pomo.phase = phaseOverride;
    }
    const dur = this._phaseDurationSec(this.pomo.phase);
    this.pomo.status = 'idle';
    this.pomo.totalSec = dur;
    this.pomo.remainingSec = dur;
    this.pomo.endAt = 0;
    this._emitAll();
    return this.getPomodoroSnapshot();
  }

  skipPomodoroPhase() {
    this._advancePomodoroPhase({ countAsCompleted: false });
    this._emitAll();
    return this.getPomodoroSnapshot();
  }

  updatePomodoroSettings(partial = {}) {
    const cfg = this.data.pomodoro;
    if (partial.focusMin !== undefined) cfg.focusMin = clampInt(partial.focusMin, 1, 120, cfg.focusMin);
    if (partial.shortBreakMin !== undefined) cfg.shortBreakMin = clampInt(partial.shortBreakMin, 1, 60, cfg.shortBreakMin);
    if (partial.longBreakMin !== undefined) cfg.longBreakMin = clampInt(partial.longBreakMin, 1, 90, cfg.longBreakMin);
    if (partial.cyclesBeforeLong !== undefined) cfg.cyclesBeforeLong = clampInt(partial.cyclesBeforeLong, 2, 8, cfg.cyclesBeforeLong);
    if (partial.autoStartNext !== undefined) cfg.autoStartNext = Boolean(partial.autoStartNext);
    this._persist();

    if (this.pomo.status === 'idle') {
      const dur = this._phaseDurationSec(this.pomo.phase);
      this.pomo.totalSec = dur;
      this.pomo.remainingSec = dur;
    }
    this._emitAll();
    return this.getPomodoroSnapshot();
  }

  _advancePomodoroPhase({ countAsCompleted = true } = {}) {
    const finishedPhase = this.pomo.phase;
    const cfg = this.data.pomodoro;

    let nextPhase = 'focus';
    if (finishedPhase === 'focus') {
      if (countAsCompleted) {
        this._rolloverDailyStatsIfNeeded();
        cfg.completedToday += 1;
        cfg.focusMinutesToday += Math.max(1, Math.round(this.pomo.totalSec / 60));
        this.pomo.cycleCount += 1;
        this._persist();
      }
      if (this.pomo.cycleCount > 0 && this.pomo.cycleCount % cfg.cyclesBeforeLong === 0) {
        nextPhase = 'long_break';
      } else {
        nextPhase = 'short_break';
      }
    } else {
      nextPhase = 'focus';
    }

    this.pomo.phase = nextPhase;
    const nextDur = this._phaseDurationSec(nextPhase);
    this.pomo.totalSec = nextDur;
    this.pomo.remainingSec = nextDur;

    if (countAsCompleted && cfg.autoStartNext) {
      this.pomo.status = 'running';
      this.pomo.endAt = Date.now() + nextDur * 1000;
    } else {
      this.pomo.status = 'idle';
      this.pomo.endAt = 0;
    }

    return { finishedPhase, nextPhase };
  }

  // ---- Quick Notes & Todo Actions ----

  _ensureProjectBucket(cwd) {
    const targetCwd = cwd || this.getActiveCwd() || '';
    const key = normalizeProjectKey(targetCwd);
    if (!key) return null;
    if (!this.data.notes.projects[key]) {
      this.data.notes.projects[key] = {
        cwd: path.resolve(targetCwd),
        name: path.basename(path.resolve(targetCwd)) || targetCwd,
        text: '',
        todos: [],
        updatedAt: 0,
      };
    }
    return { key, bucket: this.data.notes.projects[key] };
  }

  _resolveNoteBucket(scope = 'project', cwd = '') {
    if (scope === 'global') {
      return { scope: 'global', key: 'global', bucket: this.data.notes.global };
    }
    const proj = this._ensureProjectBucket(cwd);
    if (!proj) {
      return { scope: 'global', key: 'global', bucket: this.data.notes.global };
    }
    return { scope: 'project', key: proj.key, bucket: proj.bucket };
  }

  saveNoteText({ scope = 'project', cwd = '', text = '' } = {}) {
    const { bucket } = this._resolveNoteBucket(scope, cwd);
    bucket.text = String(text || '').slice(0, 40000);
    bucket.updatedAt = Date.now();
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true };
  }

  addTodo({ scope = 'project', cwd = '', text = '' } = {}) {
    const clean = String(text || '').trim().slice(0, 240);
    if (!clean) return { ok: false, error: 'Teks todo tidak boleh kosong.' };
    const { bucket } = this._resolveNoteBucket(scope, cwd);
    const item = {
      id: makeId('todo'),
      text: clean,
      done: false,
      createdAt: Date.now(),
    };
    bucket.todos.unshift(item);
    if (bucket.todos.length > 120) bucket.todos = bucket.todos.slice(0, 120);
    bucket.updatedAt = Date.now();
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true, item };
  }

  toggleTodo({ scope = 'project', cwd = '', id = '' } = {}) {
    const { bucket } = this._resolveNoteBucket(scope, cwd);
    const found = bucket.todos.find((t) => t.id === id);
    if (!found) return { ok: false };
    found.done = !found.done;
    bucket.updatedAt = Date.now();
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true, done: found.done };
  }

  deleteTodo({ scope = 'project', cwd = '', id = '' } = {}) {
    const { bucket } = this._resolveNoteBucket(scope, cwd);
    const before = bucket.todos.length;
    bucket.todos = bucket.todos.filter((t) => t.id !== id);
    if (bucket.todos.length !== before) {
      bucket.updatedAt = Date.now();
      this._persist();
      this.onHubChange(this.getHubSnapshot());
    }
    return { ok: true };
  }

  clearDoneTodos({ scope = 'project', cwd = '' } = {}) {
    const { bucket } = this._resolveNoteBucket(scope, cwd);
    const before = bucket.todos.length;
    bucket.todos = bucket.todos.filter((t) => !t.done);
    if (bucket.todos.length !== before) {
      bucket.updatedAt = Date.now();
      this._persist();
      this.onHubChange(this.getHubSnapshot());
    }
    return { ok: true };
  }

  // ---- Reminders & Quick Alarms ----

  addReminder({ quickText = '', title = '', delayMinutes = null, clockTime = '', repeatDaily = false } = {}) {
    const now = Date.now();
    let finalTitle = String(title || '').trim();
    let triggerAt = 0;

    if (quickText && String(quickText).trim()) {
      const parsed = parseQuickReminderInput(quickText, now);
      if (!parsed.ok) {
        if (delayMinutes !== null && Number(delayMinutes) > 0) {
          finalTitle = String(quickText).trim();
          triggerAt = now + Number(delayMinutes) * 60 * 1000;
        } else if (clockTime && /^\d{1,2}:\d{2}$/.test(clockTime.trim())) {
          const parsedClock = parseQuickReminderInput(`${clockTime.trim()} ${String(quickText).trim()}`, now);
          if (!parsedClock.ok) return parsedClock;
          finalTitle = parsedClock.title;
          triggerAt = parsedClock.triggerAt;
        } else {
          return parsed;
        }
      } else {
        finalTitle = parsed.title;
        triggerAt = parsed.triggerAt;
      }
    } else if (delayMinutes !== null && Number(delayMinutes) > 0) {
      const mins = Number(delayMinutes);
      finalTitle = finalTitle || `Pengingat ${mins} menit`;
      triggerAt = now + mins * 60 * 1000;
    } else if (clockTime && /^\d{1,2}:\d{2}$/.test(clockTime.trim())) {
      const parsedClock = parseQuickReminderInput(`${clockTime.trim()} ${finalTitle}`, now);
      if (!parsedClock.ok) return parsedClock;
      finalTitle = parsedClock.title;
      triggerAt = parsedClock.triggerAt;
    } else {
      return { ok: false, error: 'Masukkan waktu atau teks pengingat (mis. "15m meeting" atau "17:00 pulang").' };
    }

    const item = {
      id: makeId('rem'),
      title: finalTitle.slice(0, 180),
      triggerAt,
      repeatDaily: Boolean(repeatDaily),
      status: 'active',
      createdAt: now,
      firedAt: 0,
    };

    this.data.reminders.push(item);
    this._sortReminders();
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true, item };
  }

  snoozeReminder(id, minutes = 5) {
    const rem = this.data.reminders.find((r) => r.id === id);
    if (!rem) return { ok: false };
    const mins = clampInt(minutes, 1, 180, 5);
    rem.triggerAt = Date.now() + mins * 60 * 1000;
    rem.status = 'active';
    rem.firedAt = 0;
    this._sortReminders();
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true, item: rem };
  }

  dismissReminder(id) {
    const rem = this.data.reminders.find((r) => r.id === id);
    if (!rem) return { ok: false };
    if (rem.repeatDaily) {
      const next = new Date(rem.triggerAt);
      const now = Date.now();
      while (next.getTime() <= now + 5000) {
        next.setDate(next.getDate() + 1);
      }
      rem.triggerAt = next.getTime();
      rem.status = 'active';
      rem.firedAt = 0;
    } else {
      rem.status = 'done';
    }
    this._sortReminders();
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true };
  }

  deleteReminder(id) {
    const before = this.data.reminders.length;
    this.data.reminders = this.data.reminders.filter((r) => r.id !== id);
    if (this.data.reminders.length !== before) {
      this._persist();
      this.onHubChange(this.getHubSnapshot());
    }
    return { ok: true };
  }

  clearDoneReminders() {
    const before = this.data.reminders.length;
    this.data.reminders = this.data.reminders.filter((r) => r.status !== 'done');
    if (this.data.reminders.length !== before) {
      this._persist();
      this.onHubChange(this.getHubSnapshot());
    }
    return { ok: true };
  }

  _sortReminders() {
    const rank = { fired: 0, active: 1, done: 2 };
    this.data.reminders.sort((a, b) => {
      const ra = rank[a.status] ?? 1;
      const rb = rank[b.status] ?? 1;
      if (ra !== rb) return ra - rb;
      return a.triggerAt - b.triggerAt;
    });
    if (this.data.reminders.length > 80) {
      this.data.reminders = this.data.reminders.slice(0, 80);
    }
  }

  // ---- Tick Engine (Pomodoro + Reminders) ----

  _onSecondTick() {
    const now = Date.now();

    // 1. Pomodoro tick
    if (this.pomo.status === 'running') {
      const rem = Math.max(0, Math.ceil((this.pomo.endAt - now) / 1000));
      if (rem !== this.pomo.remainingSec) {
        this.pomo.remainingSec = rem;
        this.onPomodoroTick(this.getPomodoroSnapshot());
      }
      if (rem <= 0) {
        const { finishedPhase, nextPhase } = this._advancePomodoroPhase({ countAsCompleted: true });
        this._emitAll();
        this.onPomodoroComplete({
          finishedPhase,
          nextPhase,
          snapshot: this.getPomodoroSnapshot(),
        });
      }
    }

    // 2. Reminder checks
    let firedAny = false;
    for (const rem of this.data.reminders) {
      if (rem.status === 'active' && rem.triggerAt <= now) {
        rem.status = 'fired';
        rem.firedAt = now;
        firedAny = true;
        this.onReminderFired(rem);
      }
    }
    if (firedAny) {
      this._sortReminders();
      this._persist();
      this.onHubChange(this.getHubSnapshot());
    }
  }

  // ---- Dynamic Context-Aware Dialogue & Idle Companion ----

  _buildDialogueContext(extra = {}) {
    const now = extra.date instanceof Date ? extra.date : new Date();
    const activeCwd = this.getActiveCwd() || '';
    const projectName = activeCwd ? (path.basename(activeCwd) || activeCwd) : '';

    // Collect pending & completed todos from active project + global notes
    const activeKey = normalizeProjectKey(activeCwd);
    const projTodos = (activeKey && this.data.notes.projects[activeKey] && Array.isArray(this.data.notes.projects[activeKey].todos))
      ? this.data.notes.projects[activeKey].todos
      : [];
    const globalTodos = Array.isArray(this.data.notes.global.todos) ? this.data.notes.global.todos : [];
    const allTodos = [...projTodos, ...globalTodos];
    const pendingTodos = allTodos.filter((t) => !t.done && t.text).map((t) => t.text);
    const doneTodosCount = allTodos.filter((t) => t.done).length;

    // Next active reminder
    const nowMs = now.getTime();
    const nextReminder = (Array.isArray(this.data.reminders) ? this.data.reminders : [])
      .filter((r) => r.status === 'active' && r.triggerAt > nowMs)
      .sort((a, b) => a.triggerAt - b.triggerAt)[0] || null;

    // Live Pomodoro snapshot
    this._rolloverDailyStatsIfNeeded();
    const pomoSnapshot = {
      phase: this.pomo.phase,
      status: this.pomo.status,
      remainingSec: Math.max(0, Math.round(this.pomo.remainingSec)),
      completedToday: this.data.pomodoro.completedToday,
      focusMinutesToday: this.data.pomodoro.focusMinutesToday,
    };

    // External live context (e.g., Google Calendar next event)
    let ext = {};
    try {
      ext = (typeof this.getLiveContext === 'function' ? this.getLiveContext() : {}) || {};
    } catch (_) {
      ext = {};
    }

    return {
      date: now,
      projectName,
      pendingTodos,
      doneTodosCount,
      nextReminder,
      pomodoro: pomoSnapshot,
      sessionMinutes: Math.max(0, Math.floor((nowMs - this.sessionStartedAt) / 60000)),
      nextCalendarEvent: ext.nextCalendarEvent || null,
      ...extra,
    };
  }

  triggerContextualGreeting({ force = false } = {}) {
    const g = this.dialogue.composeGreeting(this._buildDialogueContext());
    this.onCompanionMessage({
      kind: 'greeting',
      bucket: g.bucket,
      text: g.text,
      force,
    });
    return g;
  }

  peekNextCompanionChat() {
    const nowMs = Date.now();
    // Reuse prepared dynamic line within 5 minutes so background prewarm cache hits with 0 ms delay
    if (this.preparedChat && (nowMs - this.preparedChat.createdAt) < 5 * 60 * 1000) {
      return this.preparedChat.text;
    }
    const generated = this.dialogue.composeChat(this._buildDialogueContext());
    this.preparedChat = { text: generated.text, createdAt: nowMs };
    return generated.text;
  }

  triggerCompanionChat() {
    const text = this.peekNextCompanionChat();
    this.preparedChat = null;
    this.onCompanionMessage({
      kind: 'greeting',
      bucket: 'chat',
      text,
      force: true,
    });
    return { text };
  }

  peekNextHeadpatLine() {
    const nowMs = Date.now();
    if (this.preparedHeadpat && (nowMs - this.preparedHeadpat.createdAt) < 5 * 60 * 1000) {
      return this.preparedHeadpat.text;
    }
    const generated = this.dialogue.composeHeadpat(this._buildDialogueContext());
    this.preparedHeadpat = { text: generated.text, createdAt: nowMs };
    return generated.text;
  }

  triggerHeadpatLine() {
    const text = this.peekNextHeadpatLine();
    this.preparedHeadpat = null;
    return { text };
  }

  composeActionLine(actionId = 'wave') {
    return this.dialogue.composeActionLine(actionId, this._buildDialogueContext());
  }

  composePomodoroDone({ finishedPhase = 'focus', nextPhase = 'short_break' } = {}) {
    this._rolloverDailyStatsIfNeeded();
    return this.dialogue.composePomodoroDone({
      finishedPhase,
      nextPhase,
      completedToday: this.data.pomodoro.completedToday,
    });
  }

  checkIdleCompanion(idleSeconds, { enabled = true, isBusy = false } = {}) {
    if (!enabled) return;
    const now = Date.now();
    const afkThresholdSec = 10 * 60; // 10 minutes AFK

    if (idleSeconds >= afkThresholdSec) {
      this.wasAfk = true;
      this.afkMinutesObserved = Math.floor(idleSeconds / 60);
      return;
    }

    // User just returned from AFK
    if (this.wasAfk && idleSeconds < 15) {
      this.wasAfk = false;
      const awayMins = this.afkMinutesObserved;
      this.afkMinutesObserved = 0;
      if (!isBusy && now - this.lastAfkGreetingMs > 15 * 60 * 1000) {
        this.lastAfkGreetingMs = now;
        this.lastIdleNudgeMs = now;
        const { text } = this.dialogue.composeAfkReturn(this._buildDialogueContext({ awayMins }));
        this.onCompanionMessage({ kind: 'afk-return', text, awayMins });
      }
      return;
    }

    // Gentle periodic companion check-in while actively working (every 40 min, skipped when busy or Pomodoro running)
    const nudgeIntervalMs = 40 * 60 * 1000;
    if (
      !isBusy &&
      this.pomo.status !== 'running' &&
      idleSeconds < 90 &&
      now - this.lastIdleNudgeMs >= nudgeIntervalMs
    ) {
      this.lastIdleNudgeMs = now;
      const { text } = this.dialogue.composeIdleNudge(this._buildDialogueContext());
      this.onCompanionMessage({
        kind: 'idle-nudge',
        text,
      });
    }
  }

  // ---- Window Presets & Last OCR ----

  saveWindowPreset({ id = '', name = '', windows = [] } = {}) {
    const cleanName = String(name || '').trim().slice(0, 60);
    if (!cleanName) return { ok: false, error: 'Masukkan nama preset layout terlebih dahulu.' };
    if (!Array.isArray(windows) || windows.length === 0) {
      return { ok: false, error: 'Tidak ada jendela aplikasi aktif yang bisa disimpan.' };
    }
    const cleanWindows = windows.slice(0, 30).map((w) => ({
      processName: String(w.processName || '').trim().slice(0, 80),
      title: String(w.title || '').trim().slice(0, 120),
      className: String(w.className || '').slice(0, 80),
      x: Math.round(Number(w.x) || 0),
      y: Math.round(Number(w.y) || 0),
      width: Math.max(120, Math.round(Number(w.width) || 600)),
      height: Math.max(80, Math.round(Number(w.height) || 400)),
      maximized: Boolean(w.maximized),
    })).filter((w) => w.processName);

    if (cleanWindows.length === 0) {
      return { ok: false, error: 'Tidak ada jendela valid untuk disimpan.' };
    }

    if (!Array.isArray(this.data.windowPresets)) this.data.windowPresets = [];
    const existingIdx = id
      ? this.data.windowPresets.findIndex((p) => p.id === id)
      : this.data.windowPresets.findIndex((p) => p.name.toLowerCase() === cleanName.toLowerCase());

    let preset;
    if (existingIdx >= 0) {
      preset = {
        ...this.data.windowPresets[existingIdx],
        name: cleanName,
        windows: cleanWindows,
        updatedAt: Date.now(),
      };
      this.data.windowPresets[existingIdx] = preset;
    } else {
      preset = {
        id: makeId('preset'),
        name: cleanName,
        windows: cleanWindows,
        updatedAt: Date.now(),
      };
      this.data.windowPresets.unshift(preset);
      if (this.data.windowPresets.length > 15) {
        this.data.windowPresets = this.data.windowPresets.slice(0, 15);
      }
    }

    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true, preset };
  }

  getWindowPreset(id) {
    if (!Array.isArray(this.data.windowPresets)) return null;
    return this.data.windowPresets.find((p) => p.id === id) || null;
  }

  deleteWindowPreset(id) {
    if (!Array.isArray(this.data.windowPresets)) return { ok: true };
    const before = this.data.windowPresets.length;
    this.data.windowPresets = this.data.windowPresets.filter((p) => p.id !== id);
    if (this.data.windowPresets.length !== before) {
      this._persist();
      this.onHubChange(this.getHubSnapshot());
    }
    return { ok: true };
  }

  recordOcrResult({ text = '', lineCount = 0, language = '' } = {}) {
    this.data.lastOcr = {
      text: String(text || '').slice(0, 20000),
      lineCount: Number(lineCount) || 0,
      language: String(language || ''),
      timestamp: Date.now(),
    };
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return this.data.lastOcr;
  }

  appendTextToActiveNote({ scope = 'project', cwd = '', text = '' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return { ok: false };
    const { bucket } = this._resolveNoteBucket(scope, cwd);
    const sep = bucket.text && bucket.text.trim() ? '\n\n' : '';
    bucket.text = `${bucket.text || ''}${sep}${clean}`.slice(0, 40000);
    bucket.updatedAt = Date.now();
    this._persist();
    this.onHubChange(this.getHubSnapshot());
    return { ok: true };
  }

  // ---- Full Hub Snapshot ----

  getHubSnapshot(cwdOverride = '') {
    const activeCwd = cwdOverride || this.getActiveCwd() || '';
    const activeKey = normalizeProjectKey(activeCwd);
    const projectEntry = (activeKey && this.data.notes.projects[activeKey]) || {
      cwd: activeCwd,
      name: activeCwd ? (path.basename(activeCwd) || activeCwd) : 'Project',
      text: '',
      todos: [],
      updatedAt: 0,
    };

    return {
      activeCwd,
      activeCwdName: activeCwd ? (path.basename(activeCwd) || activeCwd) : 'Project',
      pomodoro: this.getPomodoroSnapshot(),
      notes: {
        global: {
          text: this.data.notes.global.text,
          todos: this.data.notes.global.todos.slice(),
          updatedAt: this.data.notes.global.updatedAt,
        },
        project: {
          cwd: projectEntry.cwd || activeCwd,
          name: projectEntry.name || (activeCwd ? path.basename(activeCwd) : 'Project'),
          text: projectEntry.text,
          todos: projectEntry.todos.slice(),
          updatedAt: projectEntry.updatedAt,
        },
      },
      reminders: this.data.reminders.slice(),
      windowPresets: Array.isArray(this.data.windowPresets) ? this.data.windowPresets.slice() : [],
      lastOcr: this.data.lastOcr || null,
      now: Date.now(),
    };
  }
}

module.exports = {
  CompanionManager,
  getContextualGreeting,
  getTimeBucket,
};
