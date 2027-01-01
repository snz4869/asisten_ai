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

function readConversationPrompts(brainDirs, conversationId) {
  if (!Array.isArray(brainDirs) || !conversationId) return [];
  const cleanId = String(conversationId).trim();
  if (!cleanId) return [];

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

  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch (_) {
    return [];
  }

  let fullMap = null;
  const prompts = [];
  for (const rawLine of raw.split(/\r?\n/)) {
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
      if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content')) {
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
    } else if (obj.type === 'PLANNER_RESPONSE' && prompts.length > 0) {
      let content = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (content && Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content')) {
        if (!fullMap) fullMap = readFullStepsMap(transcriptPath);
        if (fullMap.has(obj.step_index)) content = String(fullMap.get(obj.step_index) || '').trim();
      }
      if (content) {
        prompts[prompts.length - 1].replySnippet = cleanPromptSnippet(content, 220);
      }
    }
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
      match = line.match(/^(\s*(?:[│┃║]\s*)?[>❯›]\s+)(.+)$/);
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
  return /^\s*(?:[│┃║]\s*)?(?:[>❯›]|PS(?:\s+[^>\r\n]*)?>|[A-Za-z]:\\[^>\r\n]*>)\s*/.test(String(rawLine || ''));
}

function buildAnchorCandidates(promptText) {
  const firstLine = String(promptText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || '';
  const norm = normalizeForMatch(firstLine);
  if (!norm) return [];
  const lens = [48, 32, 20, 12];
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
  return String(line || '').replace(/^\s*(?:[│┃║]\s*)?(?:[>❯›]\s*)?/, '').replace(/\s*[│┃║]\s*$/, '');
}

function findBestRowMatch(lines, normLines, windowLines, anchors, startRow, usedRows) {
  if (anchors.length === 0) return null;

  for (const anchor of anchors) {
    let fallback = null;
    for (let r = startRow; r < lines.length; r++) {
      if (usedRows.has(r)) continue;
      const single = normLines[r];
      const win = windowLines[r];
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
        // Only treat wrapped 2-line match as starting on row r
        if (idxWin < single.length) {
          matched = true;
          const prefixProbe = anchor.slice(0, Math.min(10, anchor.length));
          const rawIdx = lines[r].toLowerCase().indexOf(prefixProbe);
          col = rawIdx >= 0 ? rawIdx : 0;
        }
      }

      if (!matched) continue;

      const prefixMatch = hasPromptPrefix(lines[r]);
      const nearStart = stripLeadingPromptChrome(lines[r]).toLowerCase().startsWith(anchor.slice(0, Math.min(12, anchor.length)));
      const colScore = Math.min(col, 40);
      const isStrongPromptRow = prefixMatch && nearStart;
      const len = Math.max(1, Math.min(lines[r].length - col, anchor.length));

      if (isStrongPromptRow) {
        return { row: r, col, len, score: 100 - colScore };
      }
      const candScore = (prefixMatch ? 50 : 0) + (nearStart ? 30 : 0) - colScore;
      if (!fallback || candScore > fallback.score) {
        fallback = { row: r, col, len, score: candScore };
      }
    }
    if (fallback) return fallback;
  }

  return null;
}

function locatePromptsInBuffer(prompts, bufferText) {
  if (!Array.isArray(prompts) || prompts.length === 0) return [];
  const lines = String(bufferText || '').split(/\r?\n/);
  const normLines = lines.map((l) => normalizeForMatch(stripLeadingPromptChrome(l)));
  const windowLines = lines.map((_, idx) => {
    if (idx + 1 < normLines.length) {
      return `${normLines[idx]} ${normLines[idx + 1]}`.trim();
    }
    return normLines[idx];
  });

  const usedRows = new Set();
  const matched = new Array(prompts.length).fill(null);
  let searchFrom = 0;

  // Pass 1: strict monotonic forward chronological matching
  for (let i = 0; i < prompts.length; i++) {
    const anchors = buildAnchorCandidates(prompts[i].text);
    const hit = findBestRowMatch(lines, normLines, windowLines, anchors, searchFrom, usedRows);
    if (hit) {
      // Only advance searchFrom strictly past hit.row if it's a strong prompt match or matches chronologically
      matched[i] = hit;
      usedRows.add(hit.row);
      searchFrom = hit.row + 1;
    }
  }

  // Pass 2: non-overlapping fallback for any prompt skipped in pass 1 (e.g. if an earlier prompt matched late)
  for (let i = 0; i < prompts.length; i++) {
    if (matched[i]) continue;
    let prevRow = -1;
    for (let j = i - 1; j >= 0; j--) {
      if (matched[j]) { prevRow = matched[j].row; break; }
    }
    let nextRow = lines.length;
    for (let j = i + 1; j < prompts.length; j++) {
      if (matched[j]) { nextRow = matched[j].row; break; }
    }
    if (prevRow + 1 >= nextRow) continue;
    const anchors = buildAnchorCandidates(prompts[i].text);
    const subLines = lines.slice(0, nextRow);
    const subNorm = normLines.slice(0, nextRow);
    const subWin = windowLines.slice(0, nextRow);
    const hit = findBestRowMatch(subLines, subNorm, subWin, anchors, Math.max(0, prevRow + 1), usedRows);
    if (hit) {
      matched[i] = hit;
      usedRows.add(hit.row);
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

module.exports = {
  cleanPromptSnippet,
  readConversationPrompts,
  extractPromptsFromShellBuffer,
  locatePromptsInBuffer,
};
