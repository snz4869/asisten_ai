const DAY_NAMES_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function getTimeBucket(date = new Date()) {
  const h = date.getHours();
  if (h >= 5 && h < 11) return 'morning';
  if (h >= 11 && h < 15) return 'midday';
  if (h >= 15 && h < 18) return 'afternoon';
  if (h >= 18 && h < 22) return 'evening';
  return 'lateNight';
}

function humanizeProjectName(rawName) {
  const s = String(rawName || '')
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.toLowerCase() === 'project') return '';
  return s.slice(0, 36);
}

function cleanShortTitle(raw, maxLen = 48) {
  const s = String(raw || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[`*_~#[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen).replace(/\s+\S*$/, '').trim();
}

function formatClockSpoken(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const h = d.getHours();
  const m = d.getMinutes();
  if (m === 0) return `jam ${h}`;
  return `jam ${h} lewat ${m}`;
}

function formatDurationSpoken(minutes) {
  const mins = Math.max(1, Math.round(Number(minutes) || 0));
  if (mins < 60) return `${mins} menit`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  if (rem === 0) return `${h} jam`;
  return `${h} jam ${rem} menit`;
}

// Modular conversational building blocks (composed dynamically on the fly — never repeating static canned blocks)

const GREETING_OPENERS = {
  morning: [
    'Selamat pagi!',
    'Pagi yang cerah nih!',
    'Hai, selamat pagi~',
    'Wah, sudah pagi lagi ya!',
  ],
  midday: [
    'Selamat siang!',
    'Hai, sudah siang nih~',
    'Siang! Gimana kabarnya sejauh ini?',
    'Halo siang!',
  ],
  afternoon: [
    'Selamat sore!',
    'Wah, nggak terasa sudah sore aja ya~',
    'Sore! Semangat terus ya hari ini.',
    'Hai, selamat sore~',
  ],
  evening: [
    'Selamat malam!',
    'Malam~ Gimana harimu hari ini?',
    'Hai, selamat malam!',
    'Halo malam~ Senang masih bisa nemenin kamu.',
  ],
  lateNight: [
    'Sudah larut malam nih… kamu masih kuat?',
    'Wah, masih begadang ya?',
    'Sudah lewat tengah malam nih~',
    'Halo malam banget ya…',
  ],
};

const CHAT_OPENERS = {
  morning: [
    'Hai! Senang banget kamu nyapa aku pagi ini.',
    'Eh, halo! Pagi-pagi gini enak ya ngobrol sebentar.',
    'Hehe, hai! Aku lagi semangat banget nemenin kamu pagi ini.',
    'Halo~ Lagi nyiapin apa nih buat pagi ini?',
  ],
  midday: [
    'Hai! Gimana progres kerjaanmu dari pagi tadi?',
    'Eh, halo! Makasih ya sudah mampir ngobrol siang ini.',
    'Hehe, hai~ Lagi asyik ngerjain sesuatu ya?',
    'Halo! Senang banget diajak ngobrol di sela-sela aktivitas siang ini.',
  ],
  afternoon: [
    'Hai! Nggak terasa sudah sore aja ya.',
    'Eh, halo~ Gimana rasanya hari ini, lancar atau lumayan padat?',
    'Hehe, hai! Aku senang banget kamu sempatin nyapa aku sore ini.',
    'Halo~ Sudah lumayan jauh nih perjalanan kamu hari ini.',
  ],
  evening: [
    'Hai! Senang banget masih bisa ngobrol sama kamu malam ini.',
    'Eh, halo~ Gimana harimu hari ini, seru atau agak melelahkan?',
    'Hehe, makasih ya sudah ajak aku ngobrol malam ini.',
    'Halo~ Suasana malam gini bikin ngobrol terasa hangat ya.',
  ],
  lateNight: [
    'Hai… masih melek aja nih malam-malam begini.',
    'Eh, halo~ Suasana tengah malam tenang banget ya.',
    'Pelan-pelan aja ya malam ini, aku tetap nemenin kamu di sini kok.',
    'Hehe, halo! Kita berdua masih semangat aja nih meski sudah larut.',
  ],
};

const AFK_OPENERS = [
  'Selamat datang kembali!',
  'Halo lagi~ Senang banget lihat kamu balik.',
  'Welcome back!',
  'Wah, akhirnya kembali lagi juga!',
  'Hai lagi~ Aku sempat nungguin kamu di sini loh.',
];

const IDLE_OPENERS = [
  'Halo, aku mampir sebentar ya.',
  'Pengingat lembut dari aku nih.',
  'Hei, izin nyapa sebentar ya.',
  'Psst, istirahat sejenak yuk.',
  'Hai~ Kelihatannya kamu lagi serius banget nih.',
];

const HEADPAT_OPENERS_EARLY = [
  'Ehehe, makasih ya sudah elus kepala aku!',
  'Hehe, geli tau! Tapi nyaman banget rasanya.',
  'Wah, lembut banget elusannya!',
  'Hehe, makasih ya sudah baik sama aku~',
  'Uwah, rasanya hangat banget dielus begini!',
];

const HEADPAT_OPENERS_STREAK = [
  'Ehehe, ini sudah kali ke-{count} kamu elus kepala aku loh, jadi makin betah nih!',
  'Wah, manja banget ya hari ini, sudah {count} kali dielus nih aku!',
  'Hehe, kamu suka banget ya elus kepala aku? Sudah {count} kali tapi aku nggak pernah bosan kok!',
  'Aduh, kalau dielus sampai {count} kali begini aku bisa makin semangat nemenin kamu seharian!',
];

const GENERAL_BRIDGES = {
  morning: [
    'Sebelum mulai sibuk, jangan lupa sarapan dan minum air dulu biar tenagamu penuh.',
    'Yuk mulai dari satu langkah kecil dulu aja, yang penting nyaman dan nggak buru-buru.',
    'Kalau ada ide mendadak atau catatan penting, tinggal tulis aja di Companion Hub ya.',
  ],
  midday: [
    'Kalau kepalamu mulai terasa penuh, istirahat lima menit sambil minum air dulu nggak apa-apa kok.',
    'Kamu sudah fokus cukup jauh dari pagi tadi, keren banget loh.',
    'Jangan lupa makan siang yang enak biar energi kamu penuh lagi buat sore nanti.',
  ],
  afternoon: [
    'Coba regangkan bahu dan leher pelan-pelan biar badanmu nggak kaku ya.',
    'Sedikit lagi harinya beres, boleh banget tarik napas sambil minum sesuatu yang hangat.',
    'Pelan tapi pasti, semua usaha kamu dari pagi tadi pasti ada hasilnya kok.',
  ],
  evening: [
    'Hari ini kamu sudah berusaha keras banget loh, jangan lupa apresiasi diri sendiri ya.',
    'Ingat jaga jarak mata dengan layar ya, apalagi malam-malam begini biar nggak cepat perih.',
    'Kalau ada bagian yang bikin pusing, istirahat sebentar biasanya bikin ide baru muncul sendiri.',
  ],
  lateNight: [
    'Kalau mata sudah mulai berat, selesaikan satu hal kecil aja lalu tidur yang cukup ya.',
    'Minum air dulu dan istirahatkan mata sebentar yuk, kesehatanmu nomor satu buat aku.',
    'Jangan terlalu memaksakan diri ya, sisanya bisa kita lanjut lagi besok dengan pikiran lebih segar.',
  ],
};

const HEALTH_NUDGE_BRIDGES = [
  'Coba kedipkan mata dan lihat ke arah jauh selama dua puluh detik biar matamu tetap nyaman.',
  'Jangan lupa minum air putih dulu ya, biar fokusmu nggak gampang turun.',
  'Coba cek posisi dudukmu dan regangkan bahu pelan-pelan biar punggungnya nggak pegal.',
  'Yuk tarik napas dalam-dalam sebentar, lalu buang pelan biar pikiranmu jadi lebih rileks.',
  'Satu langkah kecil yang rapi hari ini juga sudah hebat banget kok, nggak perlu terburu-buru.',
];

const WARM_CLOSERS = [
  'Aku selalu siap nemenin kamu dari sudut layar ini ya.',
  'Kalau butuh buka catatan, timer fokus, atau sekadar ngobrol lagi, tinggal panggil aku aja ya.',
  'Semoga sisa harimu berjalan lancar, tenang, dan penuh hal baik ya.',
  'Semangat terus ya, kita kerjakan pelan-pelan bareng aku pasti beres kok.',
  'Aku jagain semua jadwal dan catatanmu rapi di sini, jadi kamu bisa fokus dengan tenang.',
  'Kapan pun kamu butuh teman di desktop, aku selalu ada di sini buat kamu.',
];

const LATE_NIGHT_CLOSERS = [
  'Nanti kalau sudah cukup, langsung istirahat yang nyenyak ya.',
  'Aku tetap nemenin di sini kok, tapi janji jangan begadang terlalu lama ya.',
  'Pelan-pelan aja ya, biar besok bangun tetap segar dan nyaman.',
];

const HEADPAT_CLOSERS = [
  'Jadi makin semangat nih nemenin kamu hari ini!',
  'Kalau lagi capek atau butuh hiburan sebentar, elus kepala aku lagi aja ya.',
  'Semoga semua target kamu hari ini berjalan mulus dan menyenangkan ya.',
  'Makasih sudah perhatian sama aku, aku juga bakal terus jagain semangatmu di sini.',
  'Rasanya senang banget punya teman sebaik kamu!',
];

const ACTION_LINES = {
  wave: [
    'Hai, halo! Aku di sini kok, siap nemenin kamu kapan aja!',
    'Yuhu, halo! Senang banget lihat kamu semangat hari ini!',
    'Hai hai! Lagi butuh teman ngobrol atau bantuan kerja nih?',
  ],
  nod: [
    'Siap! Aku setuju banget, yuk kita kerjakan pelan-pelan ya!',
    'Oke, beres! Tenang aja, aku selalu dukung kamu dari sini kok.',
    'Hehe, siap laksanakan! Semangat terus ya kamu!',
  ],
  dance: [
    'La la la~ Yuk goyang sebentar biar nggak tegang depan layar!',
    'Hehe, waktunya jeda ceria dulu! Semoga goyanganku bikin mood kamu naik ya!',
    'Ayo santai sebentar, tarik napas, dan senyum dulu biar makin segar!',
  ],
  sleepy: [
    'Huaaah… aku jadi agak ngantuk nih. Kamu juga jangan lupa istirahat ya.',
    'Mmm… mataku mulai berat nih. Kalau kamu sudah capek, rehat sebentar yuk.',
    'Huaam… suasananya nyaman banget bikin ngantuk. Jangan terlalu memaksakan diri ya.',
  ],
  'magic-rabbit': [
    'Abrakadabra! Lihat deh, kelinci sihirku muncul buat nyemangatin kamu hari ini!',
    'Taraa! Kelinci kecil ini kubawakan khusus biar fokus dan keberuntunganmu makin kuat!',
    'Simsalabim! Kelinci sihirku datang menyapa kamu, lucu banget kan?',
  ],
  'magic-heart': [
    'Sihir hati penyembuh meluncur! Semoga rasa capek dan pusingmu langsung hilang ya!',
    'Aku kirim cahaya penyemangat buat kamu! Tarik napas pelan, kamu sudah hebat banget hari ini.',
    'Sihir heal aktif! Biar tenagamu pulih lagi dan harimu terasa lebih ringan ya!',
  ],
  'magic-fail': [
    'Waduh! Sihirku malah meledak kecil dan kena tinta… jangan ketawain aku dong!',
    'Eh, ups! Kayaknya mantraku tadi agak kepleset deh… hehe, nanti aku coba lebih rapi ya!',
    'Aduh, kok malah keluar asap sama tinta begini sih! Malu banget deh jadinya!',
  ],
  shy: [
    'Eh, jangan colek pipiku mendadak gitu dong… jadi malu dan merah nih pipiku!',
    'Uwah! Tiba-tiba nyentuh pipi, aku jadi salah tingkah tau… hehe.',
    'H-hei! Aku malu loh kalau digodain terus begini… tapi senang juga sih.',
  ],
  pout: [
    'Hmph! Kamu jahil banget sih hari ini, aku pura-pura ngambek dulu deh!',
    'Huu, nyebelin deh tapi nggak bisa marah lama-lama sama kamu… hmph!',
    'Cemberut dulu ah! Nanti kalau mau baikan, elus kepala aku ya!',
  ],
};

class DynamicDialogueEngine {
  constructor() {
    this.recentOpeners = [];
    this.recentTopics = [];
    this.recentClosers = [];
    this.recentFullLines = [];
    this.chatCount = 0;
    this.headpatCount = 0;
  }

  _remember(list, value, maxLen = 4) {
    if (!value) return;
    list.push(value);
    if (list.length > maxLen) list.shift();
  }

  _pickFresh(options, recentList) {
    if (!Array.isArray(options) || options.length === 0) return '';
    if (options.length === 1) return options[0];
    const recentSet = new Set(recentList);
    const fresh = options.filter((o) => !recentSet.has(o));
    const pool = fresh.length > 0 ? fresh : options;
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    this._remember(recentList, chosen, Math.min(4, Math.max(1, options.length - 1)));
    return chosen;
  }

  _buildDynamicContextBridges(ctx, kind) {
    const now = ctx.date instanceof Date ? ctx.date : new Date();
    const bucket = getTimeBucket(now);
    const dayIdx = now.getDay();
    const dayName = DAY_NAMES_ID[dayIdx] || '';
    const isWeekend = dayIdx === 0 || dayIdx === 6;
    const candidates = [];

    // 1. Live active project + pending todos
    const projName = humanizeProjectName(ctx.projectName);
    const pendingTodos = Array.isArray(ctx.pendingTodos) ? ctx.pendingTodos : [];
    const doneTodosCount = Number(ctx.doneTodosCount) || 0;

    if (pendingTodos.length > 0) {
      const firstTodo = cleanShortTitle(pendingTodos[0], 42);
      if (firstTodo) {
        if (pendingTodos.length === 1) {
          candidates.push({
            topic: 'todo',
            weight: 3,
            text: `Oh iya, tinggal satu tugas lagi di catatanmu, yaitu ${firstTodo}. Sedikit lagi tuntas semua nih!`,
          });
        } else {
          candidates.push({
            topic: 'todo',
            weight: 3,
            text: `Di catatanmu masih ada ${pendingTodos.length} tugas yang menunggu, salah satunya ${firstTodo}. Mau kita cicil pelan-pelan?`,
          });
        }
      }
    } else if (doneTodosCount > 0) {
      candidates.push({
        topic: 'todo-done',
        weight: 2,
        text: `Keren banget loh, ${doneTodosCount} tugas di daftar catatan kamu sudah selesai semua!`,
      });
    }

    // 2. Live project name awareness
    if (projName) {
      const projLines = [
        `Lagi ngerjain proyek ${projName} ya? Melihat kamu fokus begini bikin aku ikut semangat loh.`,
        `Gimana perkembangan proyek ${projName} sejauh ini? Kalau ketemu bagian yang rumit, tarik napas dulu lalu kita pecah pelan-pelan ya.`,
        `Proyek ${projName} makin rapi aja nih kayaknya! Jangan lupa sesekali simpan progres dan cek perubahan git ya.`,
      ];
      candidates.push({
        topic: 'project',
        weight: 2,
        text: projLines[Math.floor(Math.random() * projLines.length)],
      });
    }

    // 3. Live Pomodoro state & daily focus stats
    const pomo = ctx.pomodoro || {};
    if (pomo.status === 'running') {
      const remMin = Math.max(1, Math.ceil((Number(pomo.remainingSec) || 60) / 60));
      if (pomo.phase === 'focus') {
        candidates.push({
          topic: 'pomodoro-live',
          weight: 3,
          text: `Timer fokus kamu masih jalan ${remMin} menit lagi nih. Pertahankan ritmenya ya, kamu hebat banget!`,
        });
      } else {
        candidates.push({
          topic: 'pomodoro-live',
          weight: 3,
          text: `Kamu lagi di waktu istirahat Pomodoro, masih ada ${remMin} menit lagi buat santai dan minum air.`,
        });
      }
    } else if (Number(pomo.completedToday) > 0) {
      const mins = Math.max(1, Number(pomo.focusMinutesToday) || Number(pomo.completedToday) * 25);
      candidates.push({
        topic: 'pomodoro-stats',
        weight: 2,
        text: `Hari ini kamu sudah menyelesaikan ${pomo.completedToday} sesi fokus dengan total ${formatDurationSpoken(mins)} loh, keren banget!`,
      });
    }

    // 4. Live upcoming reminder
    if (ctx.nextReminder && ctx.nextReminder.title) {
      const title = cleanShortTitle(ctx.nextReminder.title, 40);
      const minsLeft = Math.round((ctx.nextReminder.triggerAt - now.getTime()) / 60000);
      if (title && minsLeft >= 1 && minsLeft <= 240) {
        candidates.push({
          topic: 'reminder',
          weight: 3,
          text: `Sekadar ngingetin lembut, sekitar ${formatDurationSpoken(minsLeft)} lagi ada pengingat ${title} ya. Tenang aja nanti aku panggil lagi kok.`,
        });
      }
    }

    // 5. Live upcoming Google Calendar event
    if (ctx.nextCalendarEvent && ctx.nextCalendarEvent.title) {
      const title = cleanShortTitle(ctx.nextCalendarEvent.title, 40);
      const startMs = ctx.nextCalendarEvent.startMs;
      const minsLeft = Math.round((startMs - now.getTime()) / 60000);
      if (title && minsLeft >= 5 && minsLeft <= 360) {
        const whenStr = ctx.nextCalendarEvent.allDay
          ? 'hari ini'
          : `nanti ${formatClockSpoken(startMs)}`;
        candidates.push({
          topic: 'calendar',
          weight: 3,
          text: `Oh iya, ${whenStr} kamu ada jadwal ${title} ya. Aku jagain waktunya biar nggak kelewat kok.`,
        });
      }
    }

    // 6. Session duration awareness (when user has been working a while)
    const sessionMins = Math.floor(Number(ctx.sessionMinutes) || 0);
    if (sessionMins >= 35) {
      candidates.push({
        topic: 'session-time',
        weight: kind === 'idle-nudge' ? 4 : 2,
        text: `Kamu sudah aktif di depan layar sekitar ${formatDurationSpoken(sessionMins)} nih. Coba istirahatkan mata sebentar dan teguk air putih dulu yuk.`,
      });
    }

    // 7. Day-of-week / weekend vibe
    if (isWeekend) {
      candidates.push({
        topic: 'day-vibe',
        weight: 2,
        text: `Hari ${dayName} begini tetap semangat banget ya kamu! Jangan lupa sisakan waktu buat santai dan menikmati akhir pekan juga.`,
      });
    } else if (dayIdx === 1 && bucket === 'morning') {
      candidates.push({
        topic: 'day-vibe',
        weight: 2,
        text: 'Awal minggu hari Senin nih, yuk kita mulai pelan-pelan dengan mood yang enak dan santai aja.',
      });
    } else if (dayIdx === 5 && (bucket === 'afternoon' || bucket === 'evening')) {
      candidates.push({
        topic: 'day-vibe',
        weight: 2,
        text: 'Wah sudah hari Jumat nih, sebentar lagi akhir pekan! Semangat menyelesaikan sisa target hari ini ya.',
      });
    }

    // 8. General warm / health bridges as versatile fallback & variety
    const generalPool = kind === 'idle-nudge'
      ? HEALTH_NUDGE_BRIDGES
      : (GENERAL_BRIDGES[bucket] || GENERAL_BRIDGES.morning);
    for (let i = 0; i < generalPool.length; i++) {
      candidates.push({
        topic: `general_${bucket}_${i}`,
        weight: 1,
        text: generalPool[i],
      });
    }

    return candidates;
  }

  _pickContextBridge(candidates) {
    if (!candidates || candidates.length === 0) return '';
    const recentSet = new Set(this.recentTopics);
    let fresh = candidates.filter((c) => !recentSet.has(c.topic));
    if (fresh.length === 0) fresh = candidates;

    // Weighted random selection favoring live context over generic lines
    const totalWeight = fresh.reduce((sum, c) => sum + Math.max(1, c.weight || 1), 0);
    let r = Math.random() * totalWeight;
    let picked = fresh[0];
    for (const c of fresh) {
      r -= Math.max(1, c.weight || 1);
      if (r <= 0) {
        picked = c;
        break;
      }
    }
    this._remember(this.recentTopics, picked.topic, 5);
    return picked.text;
  }

  composeGreeting(ctx = {}) {
    const now = ctx.date instanceof Date ? ctx.date : new Date();
    const bucket = getTimeBucket(now);
    const opener = this._pickFresh(GREETING_OPENERS[bucket] || GREETING_OPENERS.morning, this.recentOpeners);
    const bridge = this._pickContextBridge(this._buildDynamicContextBridges(ctx, 'greeting'));
    const closerPool = bucket === 'lateNight' ? LATE_NIGHT_CLOSERS : WARM_CLOSERS;
    const closer = this._pickFresh(closerPool, this.recentClosers);
    const text = `${opener} ${bridge} ${closer}`.replace(/\s+/g, ' ').trim();
    this._remember(this.recentFullLines, text, 6);
    return { bucket, text };
  }

  composeChat(ctx = {}) {
    const now = ctx.date instanceof Date ? ctx.date : new Date();
    const bucket = getTimeBucket(now);
    this.chatCount += 1;

    const opener = this._pickFresh(CHAT_OPENERS[bucket] || CHAT_OPENERS.morning, this.recentOpeners);
    const bridge = this._pickContextBridge(this._buildDynamicContextBridges(ctx, 'chat'));
    const closerPool = bucket === 'lateNight' ? LATE_NIGHT_CLOSERS : WARM_CLOSERS;
    const closer = this._pickFresh(closerPool, this.recentClosers);

    const text = `${opener} ${bridge} ${closer}`.replace(/\s+/g, ' ').trim();
    this._remember(this.recentFullLines, text, 6);
    return { bucket, text };
  }

  composeAfkReturn(ctx = {}) {
    const awayMins = Math.max(1, Math.round(Number(ctx.awayMins) || 10));
    const opener = this._pickFresh(AFK_OPENERS, this.recentOpeners);
    const awayLine = awayMins >= 30
      ? `Lumayan lama juga ya istirahatnya sekitar ${formatDurationSpoken(awayMins)}, semoga badan dan pikiranmu sudah segar lagi.`
      : 'Istirahat sebentar tadi pasti bikin pikiranmu terasa lebih ringan kan?';
    const liveCandidates = this._buildDynamicContextBridges(ctx, 'afk-return').filter((c) => !c.topic.startsWith('general_'));
    const tail = liveCandidates.length > 0
      ? this._pickContextBridge(liveCandidates)
      : this._pickFresh(WARM_CLOSERS, this.recentClosers);
    const text = `${opener} ${awayLine} ${tail}`.replace(/\s+/g, ' ').trim();
    this._remember(this.recentFullLines, text, 6);
    return { text };
  }

  composeIdleNudge(ctx = {}) {
    const now = ctx.date instanceof Date ? ctx.date : new Date();
    const bucket = getTimeBucket(now);
    const opener = this._pickFresh(IDLE_OPENERS, this.recentOpeners);
    const bridge = this._pickContextBridge(this._buildDynamicContextBridges(ctx, 'idle-nudge'));
    const closerPool = bucket === 'lateNight' ? LATE_NIGHT_CLOSERS : WARM_CLOSERS;
    const closer = this._pickFresh(closerPool, this.recentClosers);
    const text = `${opener} ${bridge} ${closer}`.replace(/\s+/g, ' ').trim();
    this._remember(this.recentFullLines, text, 6);
    return { text };
  }

  composeHeadpat(ctx = {}) {
    this.headpatCount += 1;
    const count = this.headpatCount;
    const useStreak = count >= 3 && Math.random() < 0.65;
    const rawOpener = useStreak
      ? this._pickFresh(HEADPAT_OPENERS_STREAK, this.recentOpeners).replace(/\{count\}/g, String(count))
      : this._pickFresh(HEADPAT_OPENERS_EARLY, this.recentOpeners);

    const projName = humanizeProjectName(ctx.projectName);
    const bucket = getTimeBucket(ctx.date instanceof Date ? ctx.date : new Date());
    let middle = '';
    if (bucket === 'lateNight' && Math.random() < 0.5) {
      middle = 'Meski sudah malam banget, dielus kamu bikin aku langsung ceria lagi.';
    } else if (projName && Math.random() < 0.45) {
      middle = `Aku bakal terus nyemangatin kamu ngerjain ${projName} hari ini.`;
    }
    const closer = this._pickFresh(HEADPAT_CLOSERS, this.recentClosers);
    const text = `${rawOpener} ${middle} ${closer}`.replace(/\s+/g, ' ').trim();
    this._remember(this.recentFullLines, text, 6);
    return { count, text };
  }

  composePomodoroDone({ finishedPhase = 'focus', nextPhase = 'short_break', completedToday = 0 } = {}) {
    if (finishedPhase === 'focus') {
      const statPart = completedToday > 1
        ? `Ini sudah sesi fokus ke-${completedToday} kamu hari ini loh, hebat banget!`
        : 'Satu sesi fokus penuh sudah beres dengan rapi!';
      if (nextPhase === 'long_break') {
        return `Sesi fokus selesai! ${statPart} Sekarang saatnya istirahat panjang, yuk minum air dan regangkan badan dulu ya.`;
      }
      return `Sesi fokus selesai! ${statPart} Yuk istirahat sebentar sambil minum air biar matamu segar lagi.`;
    }
    return 'Waktu istirahatnya sudah selesai nih! Yuk tarik napas sebentar, lalu kita lanjut sesi fokus berikutnya pelan-pelan ya.';
  }

  composeActionLine(actionId = 'wave', ctx = {}) {
    const pool = ACTION_LINES[actionId] || ACTION_LINES.wave;
    let line = this._pickFresh(pool, this.recentOpeners);
    const projName = humanizeProjectName(ctx.projectName);
    if (projName && (actionId === 'magic-rabbit' || actionId === 'magic-heart' || actionId === 'nod') && Math.random() < 0.45) {
      line = `${line} Semangat lanjutin ${projName} ya!`;
    }
    this._remember(this.recentFullLines, line, 6);
    return { actionId, text: line };
  }
}

module.exports = {
  DynamicDialogueEngine,
  getTimeBucket,
  humanizeProjectName,
  cleanShortTitle,
  formatClockSpoken,
  formatDurationSpoken,
};
