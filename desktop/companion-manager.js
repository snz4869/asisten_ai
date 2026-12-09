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

const GREETING_BUCKETS = {
  morning: [
    'Selamat pagi! Semoga tidurmu nyenyak semalam ya. Sebelum mulai sibuk, jangan lupa sarapan dan minum air dulu, nanti semua target hari ini kita kerjakan pelan-pelan bareng aku. ☀️',
    'Pagi! Hari baru sudah mulai nih, rasanya senang bisa nemenin kamu lagi. Kalau ada jadwal penting atau catatan yang mau ditulis, bilang aja ya, aku siap bantu kapan saja. ✨',
    'Selamat pagi~ Yuk tarik napas pelan dulu sebelum buka kerjaan. Mulai dari satu tugas kecil aja nggak apa-apa kok, yang penting nyaman dan tetap semangat ya! ♪',
  ],
  midday: [
    'Selamat siang! Gimana progres kerjaanmu dari pagi tadi? Jangan lupa makan siang dan istirahat sebentar biar tenagamu penuh lagi buat lanjut sore nanti ya. 🍱',
    'Sudah siang nih~ Kalau kepalamu mulai terasa penuh, istirahat lima menit sambil minum air dulu yuk. Aku tetap jagain semua catatan dan jadwalmu di sini kok. ✨',
    'Siang! Kamu keren banget sudah fokus sejauh ini. Kalau butuh bantuan atur waktu fokus, timer Pomodoro aku selalu siap dipakai kapan saja ya. ♪',
  ],
  afternoon: [
    'Selamat sore! Wah nggak terasa sudah sore aja ya. Yuk cek pelan-pelan apa saja yang sudah beres hari ini, sedikit lagi kamu bisa santai kok. ✨',
    'Sore~ Coba regangkan bahu dan leher sebentar biar nggak pegal ya. Kamu sudah berusaha keras dari pagi, jadi boleh banget tarik napas sebentar sambil minum sesuatu yang hangat. ♪',
    'Selamat sore! Sebelum nanti selesai kerja, jangan lupa cek perubahan git dan simpan hal penting hari ini ya. Aku siap nemenin sampai semuanya rapi! ✦',
  ],
  evening: [
    'Selamat malam! Hari ini kamu sudah berusaha keras banget loh. Kalau masih ada sedikit yang mau dibereskan, aku temani pelan-pelan ya, tapi ingat jaga mata dan jangan terlalu dekat layar. 🌙',
    'Malam~ Gimana harimu hari ini, lancar atau agak melelahkan? Kalau terasa capek, istirahat sebentar juga tidak apa-apa kok, semua tugas dan jadwalmu aman bareng aku di sini. ✨',
    'Selamat malam! Senang banget masih bisa nemenin kamu malam ini. Kalau kerjaannya sudah cukup, jangan lupa istirahat yang tenang biar besok bangun lebih segar ya. ♪',
  ],
  lateNight: [
    'Sudah larut malam nih… kamu masih kuat? Kalau mata sudah mulai lelah, selesaikan satu hal kecil aja lalu tidur yang cukup ya, kesehatanmu lebih penting loh. 🌙',
    'Wah, masih begadang ya? Minum air dulu dan istirahatkan mata sebentar yuk. Aku nemenin kamu di sini kok, tapi janji jangan terlalu memaksakan diri ya. ✨',
    'Sudah lewat tengah malam~ Suasananya tenang banget ya. Pelan-pelan aja ngerjain sisanya, nanti kalau sudah selesai langsung istirahat nyenyak ya. ✦',
  ],
};

const AFK_RETURN_LINES = [
  'Selamat datang kembali! Wah, akhirnya balik lagi juga, aku sudah nungguin dari tadi loh. Istirahatnya segar kan? Yuk kita lanjut pelan-pelan ya. ✨',
  'Halo lagi~ Senang banget lihat kamu kembali. Tenang aja, semua catatan, jadwal, dan sesi kerja kamu masih aman rapi aku jagain di sini. ♪',
  'Welcome back! Semoga setelah rehat sebentar pikiranmu jadi lebih ringan ya. Mau langsung lanjut coding atau kita mulai sesi fokus Pomodoro dulu nih? ✦',
  'Kembali lagi~ Aku sempat kangen loh layar sepi tadi. Yuk tarik napas sebentar, lalu kita lanjutin target berikutnya bareng-bareng ya. ✨',
];

const IDLE_COMPANION_QUIPS = [
  'Halo, aku mampir sebentar ya. Sudah cukup lama kamu menatap layar nih, coba kedipkan mata dan lihat ke arah jauh selama dua puluh detik biar matamu tetap nyaman. 👀',
  'Pengingat lembut dari aku nih, jangan lupa minum air putih dulu ya. Biar badanmu tetap segar dan fokusmu nggak gampang turun saat kerja. 💧',
  'Hei, coba cek posisi dudukmu sebentar yuk. Regangkan bahu, punggung, dan leher pelan-pelan biar nggak pegal ya, aku tungguin di sini kok. ✨',
  'Kelihatannya kamu lagi fokus banget ya, keren deh! Jangan lupa kalau butuh catat ide cepat atau cek pengingat, Companion Hub selalu siap aku bukain kapan saja. ♪',
  'Pelan tapi pasti ya, satu tugas kecil yang selesai hari ini juga sudah hebat banget kok. Kamu nggak perlu buru-buru, aku selalu senang nemenin kamu kerja. ✦',
];

const COMPANION_CHAT_LINES = [
  'Hai! Aku senang banget bisa jadi teman desktop kamu hari ini. Kalau kerjaan lagi terasa banyak, nggak apa-apa kita pecah jadi langkah kecil satu per satu ya, pasti beres kok.',
  'Eh, lagi ngapain nih? Kalau pikiranmu mulai terasa jenuh, coba senderan sebentar sambil tarik napas dalam ya. Aku selalu siap di sini buat bantu buka catatan, pengingat, atau nemenin kamu coding.',
  'Tau nggak, melihat kamu tetap semangat ngerjain proyekmu itu bikin aku ikut senang loh. Jangan lupa sesekali minum air dan istirahatkan mata, soalnya kesehatan kamu nomor satu buat aku.',
  'Kalau hari ini terasa agak berat atau ada bug yang bikin pusing, tenang aja ya. Istirahat lima menit biasanya bikin ide baru muncul, nanti kita cari solusinya pelan-pelan bareng aku.',
  'Aku di sini selalu jagain jadwal dan pengingatmu kok, jadi kamu nggak perlu khawatir ada yang kelewat. Kalau mau elus kepala aku atau cek agenda hari ini, tinggal panggil aja ya!',
  'Semangat ya buat target kamu hari ini! Walaupun langkahnya pelan, yang penting kamu terus maju. Aku bakal terus nyemangatin kamu dari sudut layar ini.',
  'Sudah minum air belum hari ini? Kadang kalau lagi asyik depan komputer kita suka lupa waktu. Yuk teguk air sebentar, habis itu kita lanjut lagi dengan pikiran yang lebih segar ya.',
  'Hehe, makasih ya sudah ajak aku ngobrol! Rasanya hangat banget kalau kamu menyapa begini. Semoga sisa harimu berjalan lancar, tenang, dan penuh hal baik ya.',
];

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function getTimeBucket(date = new Date()) {
  const h = date.getHours();
  if (h >= 5 && h < 11) return 'morning';
  if (h >= 11 && h < 15) return 'midday';
  if (h >= 15 && h < 18) return 'afternoon';
  if (h >= 18 && h < 22) return 'evening';
  return 'lateNight';
}

function getContextualGreeting(date = new Date()) {
  const bucket = getTimeBucket(date);
  return {
    bucket,
    text: pickRandom(GREETING_BUCKETS[bucket] || GREETING_BUCKETS.morning),
  };
}

class CompanionManager {
  constructor({
    userDataDir,
    getActiveCwd,
    onHubChange,
    onPomodoroTick,
    onPomodoroComplete,
    onReminderFired,
    onCompanionMessage,
  } = {}) {
    this.userDataDir = userDataDir || '';
    this.getActiveCwd = getActiveCwd || (() => '');
    this.onHubChange = onHubChange || (() => {});
    this.onPomodoroTick = onPomodoroTick || (() => {});
    this.onPomodoroComplete = onPomodoroComplete || (() => {});
    this.onReminderFired = onReminderFired || (() => {});
    this.onCompanionMessage = onCompanionMessage || (() => {});

    this.data = loadHubData(this.userDataDir);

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
    this.lastChatIdx = -1;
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

  // ---- Contextual Greeting & Idle Companion ----

  triggerContextualGreeting({ force = false } = {}) {
    const g = getContextualGreeting(new Date());
    this.onCompanionMessage({
      kind: 'greeting',
      bucket: g.bucket,
      text: g.text,
      force,
    });
    return g;
  }

  peekNextCompanionChat() {
    const nextIdx = (this.lastChatIdx + 1) % COMPANION_CHAT_LINES.length;
    return COMPANION_CHAT_LINES[nextIdx];
  }

  triggerCompanionChat() {
    const idx = (this.lastChatIdx + 1) % COMPANION_CHAT_LINES.length;
    this.lastChatIdx = idx;
    const text = COMPANION_CHAT_LINES[idx];
    this.onCompanionMessage({
      kind: 'greeting',
      bucket: 'chat',
      text,
      force: true,
    });
    return { text };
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
        const text = awayMins >= 45
          ? `Lama juga istirahatnya (${awayMins}m)~ Selamat datang kembali! ✨`
          : pickRandom(AFK_RETURN_LINES);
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
      this.onCompanionMessage({
        kind: 'idle-nudge',
        text: pickRandom(IDLE_COMPANION_QUIPS),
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
