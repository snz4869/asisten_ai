const fs = require('fs');
const path = require('path');

const TOOL_LABELS = {
  run_command: 'Menjalankan perintah terminal...',
  read_file: 'Membaca file...',
  view_file: 'Melihat file...',
  write_file: 'Menulis file...',
  edit_file: 'Mengedit kode...',
  replace_file_content: 'Mengedit kode...',
  multi_replace_file_content: 'Mengedit kode...',
  search_web: 'Mencari di web...',
  grep_search: 'Mencari di codebase...',
  find_by_name: 'Mencari file...',
  invoke_subagent: 'Menjalankan subagent...',
  ask_question: 'Menunggu jawaban kamu...',
  update_steps: 'Memperbarui progres...',
};

function extractUserPrompt(rawContent) {
  if (!rawContent || typeof rawContent !== 'string') return '';
  const match = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match) return match[1].trim();
  return rawContent
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function readFullStepContent(transcriptPath, stepIndex) {
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  if (!fs.existsSync(fullPath)) return null;
  try {
    const raw = fs.readFileSync(fullPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.step_index === stepIndex && typeof obj.content === 'string') {
          return obj.content;
        }
      } catch (_) {
        // skip malformed line
      }
    }
  } catch (_) {
    // ignore
  }
  return null;
}

const QUESTION_TOOLS = new Set([
  'ask_question',
  'ask_permission',
  'ask_custom_permission',
]);

function inferContextLimit(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('claude')) return 200000;
  if (m.includes('gemini')) return 1000000;
  return 1000000;
}

function buildUsageSnapshot(convId, entry, turnStats) {
  const inputTokens = Number(entry.input_tokens) || 0;
  const cacheReadTokens = Number(entry.cache_read_tokens) || 0;
  const outputTokens = Number(entry.output_tokens) || 0;
  const contextTokens = inputTokens + cacheReadTokens + outputTokens;
  const model = typeof entry.model === 'string' ? entry.model : '';
  const contextLimit = inferContextLimit(model);
  const contextPercent = contextLimit > 0
    ? Math.min(100, Number(((contextTokens / contextLimit) * 100).toFixed(1)))
    : 0;

  return {
    conversationId: convId,
    model,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    contextTokens,
    contextLimit,
    contextPercent,
    turnInputTokens: turnStats ? turnStats.inputTokens : inputTokens,
    turnOutputTokens: turnStats ? turnStats.outputTokens : outputTokens,
    turnSteps: turnStats ? turnStats.steps : 1,
    timestamp: entry.created_at || new Date().toISOString(),
  };
}

function looksLikeQuestion(text) {
  if (!text || typeof text !== 'string') return false;
  // Remove fenced code blocks so `?` inside code doesn't trigger false positives
  const cleaned = text.replace(/```[\s\S]*?```/g, '').trim();
  if (!cleaned) return false;

  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[-*>\d.)\s]+/, '').replace(/[*_`~]+/g, '').trim())
    .filter(Boolean);

  if (lines.length === 0) return false;
  const tailLines = lines.slice(-2);
  return tailLines.some((line) => /\?\s*[)"'\]”’]*$/.test(line));
}

function extractTextChoices(text) {
  if (!text || typeof text !== 'string') return [];
  const cleaned = text.replace(/```[\s\S]*?```/g, '');
  const lines = cleaned.split(/\r?\n/);

  // 1. Detect numbered list options (e.g. "1. **Tetap pakai Electron** ...")
  const numbered = [];
  for (const raw of lines) {
    const m = raw.match(/^\s*(\d+)\s*[.)]\s+(.+)$/);
    if (m) {
      const num = m[1];
      const body = m[2].replace(/\*\*/g, '').replace(/`/g, '').trim();
      // Keep concise label up to first sentence / parenthesis / em-dash
      const shortLabel = body.split(/\s+[—–-]\s+|\s+\(/)[0].trim();
      const label = shortLabel.length > 52 ? shortLabel.slice(0, 50) + '…' : shortLabel;
      numbered.push({
        label: `${num}. ${label}`,
        value: `Opsi ${num}: ${shortLabel}`,
      });
    }
  }
  if (numbered.length >= 2 && numbered.length <= 6) {
    return numbered;
  }

  // 2. Default confirmation quick-choices for yes/no & general confirmation questions
  return [
    { label: 'Ya, lanjutkan', value: 'Ya, lanjutkan' },
    { label: 'Sudah cocok', value: 'Sudah cocok' },
    { label: 'Tidak / Ubah', value: 'Tidak, tolong ubah' },
  ];
}

function extractToolChoices(toolCall) {
  if (!toolCall) return [];
  const name = toolCall.name || '';
  const args = toolCall.args || {};

  if (name === 'ask_question' && args.questions) {
    try {
      const rawQ = typeof args.questions === 'string' ? JSON.parse(args.questions) : args.questions;
      if (Array.isArray(rawQ) && rawQ.length === 1 && Array.isArray(rawQ[0].options)) {
        return rawQ[0].options.map((opt, idx) => ({
          label: `${idx + 1}. ${String(opt).slice(0, 56)}`,
          value: String(opt),
        }));
      }
    } catch (_) {
      // ignore
    }
  }

  if (name === 'ask_permission' || name === 'ask_custom_permission') {
    return [
      { label: '✓ Izinkan (Ya)', value: 'y', variant: 'allow' },
      { label: '✕ Tolak (Tidak)', value: 'n', variant: 'deny' },
      { label: 'Selalu Izinkan', value: 'always', variant: 'neutral' },
    ];
  }

  return [];
}

function formatQuestionToolText(toolCall) {
  if (!toolCall) return '';
  const name = toolCall.name || '';
  const args = toolCall.args || {};

  if (name === 'ask_question' && args.questions) {
    try {
      const rawQ = typeof args.questions === 'string' ? JSON.parse(args.questions) : args.questions;
      if (Array.isArray(rawQ) && rawQ.length > 0) {
        return rawQ
          .map((q, idx) => {
            const header = rawQ.length > 1 ? `**${idx + 1}. ${q.question || 'Pertanyaan'}**` : `**${q.question || 'Pertanyaan'}**`;
            const opts = Array.isArray(q.options)
              ? q.options.map((o) => `- ${o}`).join('\n')
              : '';
            return opts ? `${header}\n${opts}` : header;
          })
          .join('\n\n');
      }
    } catch (_) {
      // fallback below
    }
    return 'AGY mengajukan pertanyaan pilihan di terminal. Silakan pilih jawaban kamu.';
  }

  if (name === 'ask_permission' || name === 'ask_custom_permission') {
    const summary = args.reason || args.description || args.prompt || args.CommandLine || '';
    const cleanSummary = typeof summary === 'string' ? summary.replace(/^"|"$/g, '').trim() : '';
    return cleanSummary
      ? `AGY membutuhkan konfirmasi izin:\n${cleanSummary}`
      : 'AGY membutuhkan konfirmasi izin kamu di terminal sebelum melanjutkan.';
  }

  return '';
}

class AgyTranscriptWatcher {
  constructor({ dirs, onPromptSubmitted, onToolActivity, onQuestionAsked, onResponseReceived, onUsageUpdate, onFilesDetected, onStatus }) {
    this.dirs = dirs || [];
    this.onPromptSubmitted = onPromptSubmitted || (() => {});
    this.onToolActivity = onToolActivity || (() => {});
    this.onQuestionAsked = onQuestionAsked || (() => {});
    this.onResponseReceived = onResponseReceived || (() => {});
    this.onUsageUpdate = onUsageUpdate || (() => {});
    this.onFilesDetected = onFilesDetected || (() => {});
    this.onStatus = onStatus || (() => {});

    this.fileOffsets = new Map();
    this.partialLines = new Map();
    this.lastPrompts = new Map();
    this.turnUsage = new Map();
    this.conversationUsage = new Map();
    this.history = []; // Recent AGY responses { id, prompt, response, timestamp }
    this.latestConversationId = '';
    this.timer = null;
    this.pendingConfirmTimer = null;
    this.initialized = false;
  }

  setDirs(dirs) {
    this.dirs = dirs || [];
    this.fileOffsets.clear();
    this.partialLines.clear();
    if (this.pendingConfirmTimer) {
      clearTimeout(this.pendingConfirmTimer);
      this.pendingConfirmTimer = null;
    }
    this.initialized = false;
    this._scan(true);
  }

  start() {
    this.stop();
    this._scan(true);
    this.timer = setInterval(() => this._scan(false), 600);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.pendingConfirmTimer) {
      clearTimeout(this.pendingConfirmTimer);
      this.pendingConfirmTimer = null;
    }
  }

  getHistory() {
    return this.history.slice();
  }

  getLatestResponse() {
    return this.history.length > 0 ? this.history[0] : null;
  }

  getLatestConversationId() {
    return this.latestConversationId || '';
  }

  listRecentConversations(limit = 15) {
    const files = this._collectTranscriptFiles();
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results = [];
    for (const f of files.slice(0, Math.max(1, limit))) {
      const meta = this._readConversationSummary(f);
      results.push({
        id: f.conversationId,
        title: meta.title || `Sesi ${f.conversationId.slice(0, 8)}`,
        lastPrompt: meta.lastPrompt || meta.title || '',
        model: meta.model || '',
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }
    return results;
  }

  _readConversationSummary(fileInfo) {
    let firstPrompt = '';
    let lastPrompt = '';
    let model = '';
    try {
      const fd = fs.openSync(fileInfo.filePath, 'r');
      try {
        // Read head for initial title prompt
        const headLen = Math.min(fileInfo.size, 32 * 1024);
        if (headLen > 0) {
          const headBuf = Buffer.alloc(headLen);
          fs.readSync(fd, headBuf, 0, headLen, 0);
          for (const rawLine of headBuf.toString('utf8').split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || !line.startsWith('{')) continue;
            try {
              const obj = JSON.parse(line);
              if (!firstPrompt && obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
                const p = extractUserPrompt(obj.content);
                if (p) firstPrompt = p;
              }
              if (!model && obj.type === 'PLANNER_RESPONSE' && typeof obj.model === 'string' && obj.model) {
                model = obj.model;
              }
              if (firstPrompt && model) break;
            } catch (_) {}
          }
        }
        // Read tail for most recent prompt & model
        const tailLen = Math.min(fileInfo.size, 48 * 1024);
        const tailStart = Math.max(0, fileInfo.size - tailLen);
        if (tailLen > 0) {
          const tailBuf = Buffer.alloc(tailLen);
          fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
          for (const rawLine of tailBuf.toString('utf8').split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || !line.startsWith('{')) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
                const p = extractUserPrompt(obj.content);
                if (p) lastPrompt = p;
              } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.model === 'string' && obj.model) {
                model = obj.model;
              }
            } catch (_) {}
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (_) {
      // ignore
    }

    const cleanSnippet = (txt) => {
      const oneLine = String(txt || '').replace(/\s+/g, ' ').trim();
      return oneLine.length > 64 ? oneLine.slice(0, 62) + '…' : oneLine;
    };
    return {
      title: cleanSnippet(firstPrompt || lastPrompt),
      lastPrompt: cleanSnippet(lastPrompt || firstPrompt),
      model,
    };
  }

  getConversationUsage(convId) {
    if (!convId || typeof convId !== 'string') return null;
    const cleanId = convId.trim();
    if (!cleanId) return null;
    if (this.conversationUsage.has(cleanId)) {
      return this.conversationUsage.get(cleanId);
    }
    for (const brainDir of this.dirs) {
      if (!brainDir) continue;
      const tPath = path.join(brainDir, cleanId, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const stat = fs.statSync(tPath);
        return this._readUsageFromFile({ conversationId: cleanId, filePath: tPath, size: stat.size });
      } catch (_) {
        // try next dir
      }
    }
    return null;
  }

  _readUsageFromFile(fileInfo) {
    try {
      const readLen = Math.min(fileInfo.size, 256 * 1024);
      const start = Math.max(0, fileInfo.size - readLen);
      const fd = fs.openSync(fileInfo.filePath, 'r');
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, start);
      fs.closeSync(fd);

      const lines = buf.toString('utf8').split(/\r?\n/);
      let turnStats = { inputTokens: 0, outputTokens: 0, steps: 0 };
      let latestUsage = null;

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('{')) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
          turnStats = { inputTokens: 0, outputTokens: 0, steps: 0 };
        } else if (
          obj.type === 'PLANNER_RESPONSE' &&
          (obj.input_tokens !== undefined || obj.cache_read_tokens !== undefined || obj.output_tokens !== undefined)
        ) {
          turnStats.inputTokens += Number(obj.input_tokens) || 0;
          turnStats.outputTokens += Number(obj.output_tokens) || 0;
          turnStats.steps += 1;
          latestUsage = buildUsageSnapshot(fileInfo.conversationId, obj, turnStats);
        }
      }

      if (latestUsage) {
        this.turnUsage.set(fileInfo.conversationId, turnStats);
        this.conversationUsage.set(fileInfo.conversationId, latestUsage);
      }
      return latestUsage;
    } catch (_) {
      return null;
    }
  }

  _collectTranscriptFiles() {
    const found = [];
    for (const brainDir of this.dirs) {
      if (!brainDir || !fs.existsSync(brainDir)) continue;
      let entries;
      try {
        entries = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch (_) {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const tPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const stat = fs.statSync(tPath);
          found.push({
            conversationId: entry.name,
            filePath: tPath,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch (_) {
          // transcript does not exist yet
        }
      }
    }
    return found;
  }

  _scan(isInitial) {
    const files = this._collectTranscriptFiles();

    if (isInitial) {
      for (const f of files) {
        this.fileOffsets.set(f.filePath, f.size);
      }
      // Seed the latest response from the most recently updated conversation (without auto-popping)
      const sorted = files.slice().sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (sorted.length > 0) {
        this.latestConversationId = sorted[0].conversationId;
        this._seedLatestFromFile(sorted[0]);
      }
      this.initialized = true;
      this.onStatus({
        connected: this.dirs.some((d) => fs.existsSync(d)),
        watchedCount: files.length,
      });
      return;
    }

    for (const f of files) {
      const prevOffset = this.fileOffsets.get(f.filePath);

      if (prevOffset === undefined) {
        // Newly created conversation while Miku is running: read from byte 0
        this.fileOffsets.set(f.filePath, 0);
        this._readNewBytes(f, 0);
      } else if (f.size > prevOffset) {
        this._readNewBytes(f, prevOffset);
      } else if (f.size < prevOffset) {
        this.fileOffsets.set(f.filePath, f.size);
        this.partialLines.delete(f.filePath);
      }
    }
  }

  _seedLatestFromFile(fileInfo) {
    try {
      const readLen = Math.min(fileInfo.size, 256 * 1024);
      const start = Math.max(0, fileInfo.size - readLen);
      const fd = fs.openSync(fileInfo.filePath, 'r');
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, start);
      fs.closeSync(fd);

      const lines = buf.toString('utf8').split(/\r?\n/);
      let latestPrompt = '';
      let latestResponse = null;
      let turnStats = { inputTokens: 0, outputTokens: 0, steps: 0 };
      let latestUsage = null;

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('{')) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
          turnStats = { inputTokens: 0, outputTokens: 0, steps: 0 };
          const p = extractUserPrompt(obj.content);
          if (p) latestPrompt = p;
        } else if (obj.type === 'PLANNER_RESPONSE') {
          if (obj.input_tokens !== undefined || obj.cache_read_tokens !== undefined || obj.output_tokens !== undefined) {
            turnStats.inputTokens += Number(obj.input_tokens) || 0;
            turnStats.outputTokens += Number(obj.output_tokens) || 0;
            turnStats.steps += 1;
            latestUsage = buildUsageSnapshot(fileInfo.conversationId, obj, turnStats);
          }
          if (typeof obj.content === 'string' && obj.content.trim()) {
            let content = obj.content;
            if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content')) {
              const full = readFullStepContent(fileInfo.filePath, obj.step_index);
              if (full) content = full;
            }
            const isTextQuestion = looksLikeQuestion(content);
            latestResponse = {
              id: `${fileInfo.conversationId}:${obj.step_index}`,
              conversationId: fileInfo.conversationId,
              prompt: latestPrompt,
              response: content.trim(),
              isQuestion: isTextQuestion,
              sourceType: isTextQuestion ? 'text_question' : 'response',
              choices: isTextQuestion ? extractTextChoices(content) : [],
              timestamp: obj.created_at || new Date().toISOString(),
            };
          }
          const seedToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
          const seedText = (typeof obj.content === 'string' && obj.content.trim()) ? obj.content : '';
          if (seedToolCalls.length > 0 || seedText) {
            this.onFilesDetected({
              conversationId: fileInfo.conversationId,
              toolCalls: seedToolCalls,
              text: seedText,
              isSeed: true,
            });
          }
        }
      }

      if (latestPrompt) {
        this.lastPrompts.set(fileInfo.conversationId, latestPrompt);
      }
      if (latestUsage) {
        this.turnUsage.set(fileInfo.conversationId, turnStats);
        this.conversationUsage.set(fileInfo.conversationId, latestUsage);
      }
      if (latestResponse) {
        this.history.unshift(latestResponse);
      }
    } catch (_) {
      // ignore seed errors
    }
  }

  _readNewBytes(fileInfo, fromOffset) {
    const length = fileInfo.size - fromOffset;
    if (length <= 0) return;

    let chunk = '';
    try {
      const fd = fs.openSync(fileInfo.filePath, 'r');
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, fromOffset);
      fs.closeSync(fd);
      chunk = buf.toString('utf8');
      this.fileOffsets.set(fileInfo.filePath, fileInfo.size);
    } catch (_) {
      return;
    }

    const combined = (this.partialLines.get(fileInfo.filePath) || '') + chunk;
    const lines = combined.split(/\r?\n/);
    this.partialLines.set(fileInfo.filePath, lines.pop() || '');

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (_) {
        continue;
      }
      this._handleEntry(fileInfo, entry);
    }
  }

  _handleEntry(fileInfo, entry) {
    const convId = fileInfo.conversationId;

    if (entry.type === 'GENERIC') {
      // Tool output received — command execution completed or allowed
      if (this.pendingConfirmTimer) {
        clearTimeout(this.pendingConfirmTimer);
        this.pendingConfirmTimer = null;
      }
      if (typeof entry.content === 'string' && entry.content.trim()) {
        this.onFilesDetected({
          conversationId: convId,
          toolCalls: [],
          text: entry.content,
          isSeed: false,
        });
      }
      return;
    }

    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      if (this.pendingConfirmTimer) {
        clearTimeout(this.pendingConfirmTimer);
        this.pendingConfirmTimer = null;
      }
      const prompt = extractUserPrompt(entry.content);
      if (!prompt) return;
      this.latestConversationId = convId;
      this.turnUsage.set(convId, { inputTokens: 0, outputTokens: 0, steps: 0 });
      this.lastPrompts.set(convId, prompt);
      this.onPromptSubmitted({
        conversationId: convId,
        prompt,
        timestamp: entry.created_at || new Date().toISOString(),
      });
      return;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      this.latestConversationId = convId;
      if (entry.input_tokens !== undefined || entry.cache_read_tokens !== undefined || entry.output_tokens !== undefined) {
        const turnStats = this.turnUsage.get(convId) || { inputTokens: 0, outputTokens: 0, steps: 0 };
        turnStats.inputTokens += Number(entry.input_tokens) || 0;
        turnStats.outputTokens += Number(entry.output_tokens) || 0;
        turnStats.steps += 1;
        this.turnUsage.set(convId, turnStats);
        const usage = buildUsageSnapshot(convId, entry, turnStats);
        this.conversationUsage.set(convId, usage);
        this.onUsageUpdate(usage);
      }
      if (this.pendingConfirmTimer) {
        clearTimeout(this.pendingConfirmTimer);
        this.pendingConfirmTimer = null;
      }

      let content = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (content && Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content')) {
        const full = readFullStepContent(fileInfo.filePath, entry.step_index);
        if (full) content = full.trim();
      }

      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (toolCalls.length > 0 || content) {
        this.onFilesDetected({
          conversationId: convId,
          toolCalls,
          text: content,
          isSeed: false,
        });
      }
      const questionTool = toolCalls.find((tc) => tc && QUESTION_TOOLS.has(tc.name));

      if (questionTool) {
        const toolText = formatQuestionToolText(questionTool);
        const combined = [content, toolText].filter(Boolean).join('\n\n');
        const isPermission = questionTool.name !== 'ask_question';
        const choices = extractToolChoices(questionTool);
        const item = {
          id: `${convId}:${entry.step_index}`,
          conversationId: convId,
          prompt: this.lastPrompts.get(convId) || '',
          response: combined || 'AGY menunggu konfirmasi kamu di terminal.',
          isQuestion: true,
          isPermission,
          sourceType: isPermission ? 'tool_permission' : 'tool_ask_question',
          choices,
          timestamp: entry.created_at || new Date().toISOString(),
        };
        if (!this.history.length || this.history[0].id !== item.id) {
          this.history.unshift(item);
          if (this.history.length > 15) this.history.pop();
        }
        this.onQuestionAsked(item);
        return;
      }

      if (content) {
        const isTextQuestion = toolCalls.length === 0 && looksLikeQuestion(content);
        const item = {
          id: `${convId}:${entry.step_index}`,
          conversationId: convId,
          prompt: this.lastPrompts.get(convId) || '',
          response: content,
          hasToolCalls: toolCalls.length > 0,
          isQuestion: isTextQuestion,
          isPermission: false,
          sourceType: isTextQuestion ? 'text_question' : 'response',
          choices: isTextQuestion ? extractTextChoices(content) : [],
          timestamp: entry.created_at || new Date().toISOString(),
        };
        // Avoid duplicates
        if (!this.history.length || this.history[0].id !== item.id) {
          this.history.unshift(item);
          if (this.history.length > 15) this.history.pop();
        }
        if (isTextQuestion) {
          this.onQuestionAsked(item);
        } else {
          this.onResponseReceived(item);
        }
      } else if (toolCalls.length > 0) {
        const firstTool = toolCalls[0].name || 'tool';
        const label = TOOL_LABELS[firstTool] || `Memproses (${firstTool})...`;
        this.onToolActivity({
          conversationId: convId,
          toolName: firstTool,
          label,
        });

        // If the tool is run_command or write/edit tool and AGY might pause on CLI permission prompt,
        // start a 650ms timer. If no GENERIC line arrives, AGY is paused in CLI waiting for permission.
        const requiresGate = firstTool === 'run_command' || firstTool === 'write_file' || firstTool === 'edit_file';
        if (requiresGate) {
          const args = toolCalls[0].args || {};
          const cmd = args.CommandLine || args.command || args.Path || '';
          const summary = args.toolSummary ? `**${args.toolSummary}**\n\n` : '';
          const prompt = this.lastPrompts.get(convId) || '';

          const item = {
            id: `${convId}:${entry.step_index}:pending`,
            conversationId: convId,
            prompt,
            response: `${summary}AGY CLI sedang menunggu konfirmasi perintah (\`${firstTool}\`):\n\`\`\`powershell\n${cmd}\n\`\`\`\n*Pilih opsi di bawah untuk menyalin persetujuan ke clipboard, lalu konfirmasi di terminal CLI kamu.*`,
            isQuestion: true,
            isPermission: true,
            sourceType: 'pending_command',
            choices: [
              { label: '✓ Izinkan (Salin "y")', value: 'y', variant: 'allow' },
              { label: '✕ Tolak (Salin "n")', value: 'n', variant: 'deny' },
              { label: '📋 Salin Perintah', value: `copy_cmd:${cmd}`, variant: 'neutral' },
            ],
            timestamp: entry.created_at || new Date().toISOString(),
          };

          this.pendingConfirmTimer = setTimeout(() => {
            this.pendingConfirmTimer = null;
            if (!this.history.length || this.history[0].id !== item.id) {
              this.history.unshift(item);
              if (this.history.length > 15) this.history.pop();
            }
            this.onQuestionAsked(item);
          }, 650);
        }
      }
    }
  }
}

module.exports = { AgyTranscriptWatcher, extractUserPrompt };
