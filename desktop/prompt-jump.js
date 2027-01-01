const fs = require('fs');
const path = require('path');
const { extractUserPrompt } = require('./agy-watcher');

function cleanPromptSnippet(text, maxLen = 110) {
  const oneLine = String(text || '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  if (maxLen > 3 && oneLine.length > maxLen) {
    return oneLine.slice(0, maxLen - 1).trimEnd() + '…';
  }
  return oneLine;
}

function readFullStepsMap(transcriptPath) {
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const map = new Map();
  if (!fs.existsSync(fullPath)) return map;
  try {
    const raw = fs.readFileSync(fullPath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.step_index !== undefined && typeof obj.content === 'string') {
          map.set(obj.step_index, obj.content);
        }
      } catch (_) {}
    }
  } catch (_) {}
  return map;
}

const transcriptCache = new Map();
const MAX_TRANSCRIPT_CACHE = 20;

function readConversationPrompts(brainDirs, conversationId, options = {}) {
  if (!Array.isArray(brainDirs) || !conversationId) return [];
  const cleanId = String(conversationId).trim();
  if (!cleanId) return [];
  const { includeReplies = true, readFullTranscript = true } = options || {};

  let transcriptPath = '';
  for (const dir of brainDirs) {
    if (!dir) continue;
    const candidate = path.join(path.resolve(dir), cleanId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(candidate)) {
      transcriptPath = candidate;
      break;
    }
  }
  if (!transcriptPath) return [];

  const cacheKey = `${transcriptPath}|${includeReplies ? 1 : 0}|${readFullTranscript ? 1 : 0}`;
  let stat = null;
  try {
    stat = fs.statSync(transcriptPath);
    const cached = transcriptCache.get(cacheKey);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.prompts;
    }
  } catch (_) {}

  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch (_) {
    return [];
  }

  let fullMap = null;
  const prompts = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    if (!includeReplies && !rawLine.includes('USER_EXPLICIT')) continue;
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_) {
      continue;
    }

    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      let content = typeof obj.content === 'string' ? obj.content : '';
      if (readFullTranscript && Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content')) {
        if (!fullMap) fullMap = readFullStepsMap(transcriptPath);
        if (fullMap.has(obj.step_index)) content = fullMap.get(obj.step_index);
      }
      const promptText = extractUserPrompt(content);
      if (!promptText) continue;
      prompts.push({
        index: prompts.length + 1,
        stepIndex: obj.step_index,
        text: promptText,
        snippet: cleanPromptSnippet(promptText, 110),
        timestamp: obj.created_at || '',
        replySnippet: '',
        source: 'transcript',
      });
    } else if (includeReplies && obj.type === 'PLANNER_RESPONSE' && prompts.length > 0) {
      let content = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (readFullTranscript && content && Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content')) {
        if (!fullMap) fullMap = readFullStepsMap(transcriptPath);
        if (fullMap.has(obj.step_index)) content = String(fullMap.get(obj.step_index) || '').trim();
      }
      if (content) {
        prompts[prompts.length - 1].replySnippet = cleanPromptSnippet(content, 220);
      }
    }
  }

  if (stat) {
    if (transcriptCache.size >= MAX_TRANSCRIPT_CACHE) {
      const oldestKey = transcriptCache.keys().next().value;
      if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
    }
    transcriptCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, prompts });
  }

  return prompts;
}

function isBoxBorderLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return true;
  if (/^[─━═╭╮╰╯┌┐└┘│┃║\-_\s]+$/.test(trimmed)) return true;
  return false;
}

function extractPromptsFromShellBuffer(bufferText, shellType = 'agy') {
  const lines = String(bufferText || '').split(/\r?\n/);
  const prompts = [];
  const mode = String(shellType || 'agy').toLowerCase();

  for (let r = 0; r < lines.length; r++) {
    const line = lines[r];
    if (!line || isBoxBorderLine(line)) continue;

    let match = null;
    let promptCol = -1;
    let promptText = '';

    if (mode === 'powershell') {
      match = line.match(/^(\s*PS(?:\s+[^>\r\n]*)?>\s+)(.+)$/);
    } else if (mode === 'cmd') {
      match = line.match(/^(\s*[A-Za-z]:\\[^>\r\n]*>\s*)(.+)$/);
    } else {
      match = line.match(/^(\s*(?:[│┃║]\s*)?(?:[>❯›]|(?:You|User)\s*:)\s+)(.+)$/i);
    }

    if (!match) continue;
    promptCol = match[1].length;
    promptText = match[2].replace(/\s*[│┃║]\s*$/, '').trim();
    if (!promptText) continue;

    // Skip common AGY input placeholders
    if (mode === 'agy' && /^(Type your message|Ask anything|Press Enter|\?\s*for help)/i.test(promptText)) {
      continue;
    }

    prompts.push({
      index: prompts.length + 1,
      stepIndex: r,
      text: promptText,
      snippet: cleanPromptSnippet(promptText, 110),
      row: r,
      col: promptCol,
      len: Math.max(1, promptText.length),
      inBuffer: true,
      timestamp: '',
      replySnippet: '',
      source: 'buffer',
    });
  }

  return prompts;
}

function normalizeForMatch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function hasPromptPrefix(rawLine) {
  return /^\s*(?:[│┃║▏▎▍▌▋▊▉▐]\s*)?(?:[>❯›▸▹▶]|PS(?:\s+[^>\r\n]*)?>|[A-Za-z]:\\[^>\r\n]*>)\s*/.test(String(rawLine || ''));
}

function buildAnchorCandidates(promptText) {
  const firstLine = String(promptText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || '';
  const norm = normalizeForMatch(firstLine);
  if (!norm) return [];
  const lens = [48, 32, 20, 12, 8];
  const seen = new Set();
  const out = [];
  for (const len of lens) {
    if (norm.length >= len) {
      const slice = norm.slice(0, len).trim();
      if (slice && !seen.has(slice)) {
        seen.add(slice);
        out.push(slice);
      }
    }
  }
  if (!seen.has(norm)) out.push(norm);
  return out;
}

function stripLeadingPromptChrome(line) {
  return String(line || '')
    .replace(/^\s*(?:[│┃║▏▎▍▌▋▊▉▐]\s*)?(?:[>❯›▸▹▶•●◆◇]\s*)?(?:(?:You|User)\s*:\s*)?/i, '')
    .replace(/\s*[│┃║▏▎▍▌▋▊▉▐]\s*$/, '');
}

function buildBufferIndex(bufferText) {
  const lines = String(bufferText || '').split(/\r?\n/);
  const normLines = lines.map((l) => normalizeForMatch(stripLeadingPromptChrome(l)));
  const windowLines = lines.map((_, idx) => {
    const parts = [];
    for (let k = 0; k < 3 && idx + k < normLines.length; k++) {
      if (normLines[idx + k]) parts.push(normLines[idx + k]);
    }
    return parts.join(' ').trim();
  });
  const compactWindowLines = lines.map((_, idx) => {
    if (idx + 1 < normLines.length) {
      return `${normLines[idx]}${normLines[idx + 1]}`;
    }
    return normLines[idx];
  });
  return { lines, normLines, windowLines, compactWindowLines };
}

function findBestRowMatchBackward(lines, normLines, windowLines, compactWindowLines, anchors, maxRowInclusive, usedRows, isShortPrompt) {
  if (anchors.length === 0 || maxRowInclusive < 0) return null;
  let bestFallback = null;

  for (const anchor of anchors) {
    const anchorCompact = anchor.replace(/\s+/g, '');
    for (let r = maxRowInclusive; r >= 0; r--) {
      if (usedRows.has(r)) continue;
      const single = normLines[r];
      const win = windowLines[r];
      const compactWin = compactWindowLines ? compactWindowLines[r] : '';
      let matched = false;
      let col = 0;

      const idxSingle = single.indexOf(anchor);
      if (idxSingle >= 0) {
        matched = true;
        const lowerRaw = lines[r].toLowerCase();
        const rawIdx = lowerRaw.indexOf(anchor);
        col = rawIdx >= 0 ? rawIdx : 0;
      } else if (win.indexOf(anchor) >= 0) {
        const idxWin = win.indexOf(anchor);
        // Only treat wrapped multi-line match as starting on row r
        if (idxWin < single.length) {
          matched = true;
          const prefixProbe = anchor.slice(0, Math.min(10, anchor.length));
          const rawIdx = lines[r].toLowerCase().indexOf(prefixProbe);
          col = rawIdx >= 0 ? rawIdx : 0;
        }
      } else if (compactWin && anchorCompact.length >= 8) {
        const idxCompact = compactWin.indexOf(anchorCompact);
        if (idxCompact >= 0 && idxCompact < single.replace(/\s+/g, '').length) {
          matched = true;
          const prefixProbe = anchor.slice(0, Math.min(8, anchor.length));
          const rawIdx = lines[r].toLowerCase().indexOf(prefixProbe);
          col = rawIdx >= 0 ? rawIdx : 0;
        }
      }

      if (!matched) continue;

      const prefixMatch = hasPromptPrefix(lines[r]);
      const nearStart = stripLeadingPromptChrome(lines[r]).toLowerCase().startsWith(anchor.slice(0, Math.min(12, anchor.length)));
      if (isShortPrompt && !prefixMatch && !nearStart) {
        continue;
      }
      const colScore = Math.min(col, 40);
      const isStrongPromptRow = prefixMatch && nearStart;
      const len = Math.max(1, Math.min(lines[r].length - col, anchor.length));

      if (isStrongPromptRow) {
        return { row: r, col, len, score: 100 - colScore };
      }
      const candScore = (prefixMatch ? 50 : 0) + (nearStart ? 30 : 0) - colScore;
      if (!bestFallback || candScore > bestFallback.score) {
        bestFallback = { row: r, col, len, score: candScore };
      }
    }
  }

  return bestFallback;
}

function locatePromptsInBuffer(prompts, bufferText) {
  if (!Array.isArray(prompts) || prompts.length === 0) return [];
  const { lines, normLines, windowLines, compactWindowLines } = buildBufferIndex(bufferText);

  const usedRows = new Set();
  const matched = new Array(prompts.length).fill(null);
  let searchMaxRow = lines.length - 1;

  // Reverse-chronological monotonic matching: match newest prompts first so
  // old/out-of-buffer prompts (e.g. "lanjutkan") quoted near the bottom can never poison newer matches.
  for (let i = prompts.length - 1; i >= 0; i--) {
    const anchors = buildAnchorCandidates(prompts[i].text);
    const firstNorm = normalizeForMatch(String(prompts[i].text || '').split(/\r?\n/).find((l) => l.trim()) || '');
    const isShortPrompt = firstNorm.length < 16;
    const hit = findBestRowMatchBackward(lines, normLines, windowLines, compactWindowLines, anchors, searchMaxRow, usedRows, isShortPrompt);
    if (hit) {
      matched[i] = hit;
      usedRows.add(hit.row);
      searchMaxRow = hit.row - 1;
    }
  }

  return prompts.map((p, i) => {
    const hit = matched[i];
    if (hit) {
      return {
        ...p,
        row: hit.row,
        col: hit.col,
        len: hit.len,
        inBuffer: true,
      };
    }
    return {
      ...p,
      row: -1,
      col: 0,
      len: 0,
      inBuffer: false,
    };
  });
}

function findSinglePromptInBuffer(promptText, bufferText) {
  const rawPrompt = String(promptText || '').trim();
  const rawBuf = String(bufferText || '');
  if (!rawPrompt || !rawBuf) return null;

  const nonEmptyLines = rawPrompt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (nonEmptyLines.length === 0) return null;
  const firstNorm = normalizeForMatch(nonEmptyLines[0]);
  const primaryAnchors = buildAnchorCandidates(rawPrompt);
  const seen = new Set(primaryAnchors);
  const secondaryAnchors = [];
  if (nonEmptyLines.length > 1) {
    for (const a of buildAnchorCandidates(nonEmptyLines[1])) {
      if (!seen.has(a)) {
        seen.add(a);
        secondaryAnchors.push(a);
      }
    }
  }
  const words = firstNorm.split(' ').filter(Boolean);
  if (words.length >= 3) {
    const mid = words.slice(1, 7).join(' ');
    if (mid.length >= 10 && !seen.has(mid)) {
      seen.add(mid);
      secondaryAnchors.push(mid);
    }
  }

  const { lines, normLines, windowLines, compactWindowLines } = buildBufferIndex(rawBuf);
  const emptyUsed = new Set();
  const maxRow = lines.length - 1;
  const isShortPrompt = firstNorm.length < 16;

  let hit = findBestRowMatchBackward(lines, normLines, windowLines, compactWindowLines, primaryAnchors, maxRow, emptyUsed, isShortPrompt);
  if (!hit && secondaryAnchors.length > 0) {
    hit = findBestRowMatchBackward(lines, normLines, windowLines, compactWindowLines, secondaryAnchors, maxRow, emptyUsed, false);
  }
  if (!hit && isShortPrompt && firstNorm.length >= 4) {
    hit = findBestRowMatchBackward(lines, normLines, windowLines, compactWindowLines, primaryAnchors, maxRow, emptyUsed, false);
  }
  if (!hit) return null;
  return { row: hit.row, col: hit.col, len: hit.len };
}

function computeNextPromptStep(inBufferItems, currentIndex, delta, { bufferLineCount = 0 } = {}) {
  const list = Array.isArray(inBufferItems) ? inBufferItems : [];
  if (list.length === 0) return { action: 'none' };
  const dir = Number(delta) >= 0 ? 1 : -1;

  if (currentIndex < 0) {
    if (dir > 0) return { action: 'bottom' };
    const last = list[list.length - 1];
    const nearBottom = bufferLineCount <= 0 || (bufferLineCount - last.row) <= 25;
    if (list.length >= 2 && nearBottom) {
      return { action: 'jump', item: list[list.length - 2] };
    }
    return { action: 'jump', item: last };
  }

  const pos = list.findIndex((it) => it && it.index === currentIndex);
  if (dir > 0 && pos === list.length - 1) {
    return { action: 'bottom' };
  }
  const basePos = pos < 0 ? list.length - 1 : pos;
  const nextPos = Math.max(0, Math.min(list.length - 1, basePos + dir));
  return { action: 'jump', item: list[nextPos] };
}

module.exports = {
  cleanPromptSnippet,
  readConversationPrompts,
  extractPromptsFromShellBuffer,
  locatePromptsInBuffer,
  findSinglePromptInBuffer,
  computeNextPromptStep,
};
