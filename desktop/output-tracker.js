const fs = require('fs');
const path = require('path');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.avif']);
const SVG_EXTS = new Set(['.svg']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown']);
const HTML_EXTS = new Set(['.html', '.htm']);
const PDF_EXTS = new Set(['.pdf']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac']);
const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.json', '.css', '.scss',
  '.xml', '.yaml', '.yml', '.toml', '.ini', '.env', '.sql', '.sh', '.ps1', '.bat',
  '.cmd', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.cs', '.php', '.rb', '.txt',
  '.csv', '.log',
]);

const TEXT_PREVIEW_CATEGORIES = new Set(['code', 'markdown', 'html', 'svg']);
const VISUAL_OR_DOC_CATEGORIES = new Set(['image', 'svg', 'pdf', 'html', 'markdown', 'video', 'audio']);

const IGNORED_SEGMENTS = new Set([
  '.system_generated',
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
]);

const IGNORED_BASENAMES = new Set([
  'transcript.jsonl',
  'transcript_full.jsonl',
  'minicmd-helper.ps1',
]);

const IGNORED_EXTS = new Set(['.pyc', '.tmp', '.lock']);

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

function normalizePathKey(p) {
  return path.resolve(String(p || '')).toLowerCase();
}

function isInsideDir(targetPath, dirPath) {
  if (!targetPath || !dirPath) return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedDir = path.resolve(dirPath);
  const rel = path.relative(resolvedDir, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function classifyOutputFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  let category = 'other';
  if (IMAGE_EXTS.has(ext)) category = 'image';
  else if (SVG_EXTS.has(ext)) category = 'svg';
  else if (MARKDOWN_EXTS.has(ext)) category = 'markdown';
  else if (HTML_EXTS.has(ext)) category = 'html';
  else if (PDF_EXTS.has(ext)) category = 'pdf';
  else if (VIDEO_EXTS.has(ext)) category = 'video';
  else if (AUDIO_EXTS.has(ext)) category = 'audio';
  else if (CODE_EXTS.has(ext)) category = 'code';
  return {
    category,
    ext,
    previewable: category !== 'other',
  };
}

function isIgnoredOutputPath(absPath) {
  if (!absPath || typeof absPath !== 'string') return true;
  const resolved = path.resolve(absPath);
  const base = path.basename(resolved).toLowerCase();
  if (IGNORED_BASENAMES.has(base)) return true;
  const ext = path.extname(base);
  if (IGNORED_EXTS.has(ext)) return true;
  const parts = resolved.split(/[\\/]+/);
  for (const seg of parts) {
    if (IGNORED_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  return false;
}

function buildOutputMediaUrl(absPath, mtimeMs = 0) {
  return `miku-output://local/?path=${encodeURIComponent(path.resolve(absPath))}&v=${Math.round(Number(mtimeMs) || 0)}`;
}

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function cleanFileUri(rawUri) {
  try {
    let cleaned = String(rawUri || '').trim();
    cleaned = cleaned.replace(/^file:\/\//i, '');
    cleaned = cleaned.split('#')[0].split('?')[0];
    cleaned = decodeURIComponent(cleaned);
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
    cleaned = cleaned.replace(/\//g, path.sep);
    return cleaned;
  } catch (_) {
    return '';
  }
}

function resolveCandidatePath(rawPath, baseCwd) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let candidate = rawPath.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!candidate) return '';
  if (/^file:\/\//i.test(candidate)) {
    candidate = cleanFileUri(candidate);
  }
  if (!candidate) return '';
  if (/^https?:\/\//i.test(candidate) || /^data:/i.test(candidate)) return '';
  if (path.isAbsolute(candidate) || /^[a-zA-Z]:[\\/]/.test(candidate)) {
    return path.resolve(candidate);
  }
  if (baseCwd) {
    return path.resolve(baseCwd, candidate);
  }
  return '';
}

function isInsideAnyBrainDir(absPath, brainDirs) {
  if (!Array.isArray(brainDirs) || !absPath) return false;
  return brainDirs.some((dir) => dir && isInsideDir(absPath, dir));
}

function extractFilePathsFromToolCall(toolCall, baseCwd = '', brainDirs = []) {
  if (!toolCall || typeof toolCall !== 'object') return [];
  const name = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const results = [];
  const seen = new Set();

  const pushCandidate = (raw, cwdHint) => {
    const resolved = resolveCandidatePath(raw, cwdHint || baseCwd);
    if (!resolved || isIgnoredOutputPath(resolved)) return;
    const key = normalizePathKey(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      path: resolved,
      source: isInsideAnyBrainDir(resolved, brainDirs) ? 'artifact' : 'agy',
    });
  };

  if (WRITE_TOOL_NAMES.has(name)) {
    pushCandidate(args.Path || args.path || args.TargetFile || args.target_file || args.file_path);
  } else if (name === 'mcp_agy-fast_fast_apply_edits') {
    const editCwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : baseCwd;
    const edits = Array.isArray(args.edits) ? args.edits : [];
    for (const edit of edits) {
      if (edit && typeof edit.path === 'string') {
        pushCandidate(edit.path, editCwd);
      }
    }
  } else {
    // Only pick generic output/path keys for non-read tools so reading files doesn't flood outputs
    const genericOutput = args.OutputPath || args.output_path || args.outputPath;
    if (typeof genericOutput === 'string') pushCandidate(genericOutput);
    if (name !== 'read_file' && name !== 'view_file' && name !== 'grep_search' && name !== 'find_by_name') {
      const genericPath = args.Path || args.file_path;
      if (typeof genericPath === 'string') pushCandidate(genericPath);
    }
  }

  return results;
}

function extractFilePathsFromText(text, baseCwd = '') {
  if (!text || typeof text !== 'string') return [];
  const results = [];
  const seen = new Set();

  const push = (raw) => {
    const resolved = resolveCandidatePath(raw, baseCwd);
    if (!resolved || isIgnoredOutputPath(resolved)) return;
    if (!path.extname(resolved)) return;
    const key = normalizePathKey(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    results.push(resolved);
  };

  // 1. file:/// URIs (including encoded spaces and #L10-L20 anchors)
  const fileUriRe = /file:\/\/\/[^\s"'<>)\]`]+/gi;
  for (const m of text.matchAll(fileUriRe)) {
    push(m[0]);
  }

  // 2. Markdown image links ![alt](path)
  const mdImgRe = /!\[[^\]]*\]\(([^)\r\n]+)\)/g;
  for (const m of text.matchAll(mdImgRe)) {
    let target = m[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) {
      target = target.slice(1, -1).trim();
    } else {
      target = target.split(/\s+"/)[0].trim();
    }
    push(target);
  }

  // 3. Windows absolute paths with extension
  const winPathRe = /[A-Za-z]:[\\/][^\r\n"'<>|*?\`()[\]]+\.[A-Za-z0-9]{1,8}(?=$|[\s"'<>)\]`.,;:!?])/g;
  for (const m of text.matchAll(winPathRe)) {
    const cleaned = m[0].replace(/[.,;:!?]+$/, '');
    push(cleaned);
  }

  // 4. Backticked relative paths (e.g. `desktop/outputs.html` or `assets/logo.png`)
  if (baseCwd) {
    const btRelRe = /`([A-Za-z0-9_.\-\\/]+\.[A-Za-z0-9]{1,8})`/g;
    for (const m of text.matchAll(btRelRe)) {
      const val = m[1];
      if (!val || /^https?:\/\//i.test(val) || /^[A-Za-z]:[\\/]/.test(val)) continue;
      if (!val.includes('/') && !val.includes('\\')) {
        // Still allow bare filenames with extension if they exist in baseCwd
        const candidate = resolveCandidatePath(val, baseCwd);
        if (candidate && !isIgnoredOutputPath(candidate) && fs.existsSync(candidate)) {
          push(val);
        }
        continue;
      }
      push(val);
    }
  }

  return results;
}

class OutputTracker {
  constructor({ maxItems = 120, onChange = () => {} } = {}) {
    this.maxItems = Math.max(10, Number(maxItems) || 120);
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.items = new Map();
    this.cwd = '';
    this.brainDirs = [];
    this.conversationId = '';
  }

  setContext({ cwd, brainDirs, conversationId } = {}) {
    if (typeof cwd === 'string') {
      this.cwd = cwd ? path.resolve(cwd) : '';
    }
    if (Array.isArray(brainDirs)) {
      this.brainDirs = brainDirs.filter(Boolean).map((d) => path.resolve(d));
    }
    if (typeof conversationId === 'string') {
      this.conversationId = conversationId.trim();
    }
  }

  _computeRelPath(absPath, activeCwd) {
    const base = activeCwd || this.cwd;
    if (base && isInsideDir(absPath, base)) {
      return path.relative(path.resolve(base), absPath).replace(/\\/g, '/');
    }
    if (isInsideAnyBrainDir(absPath, this.brainDirs)) {
      for (const bd of this.brainDirs) {
        if (isInsideDir(absPath, bd)) {
          const rel = path.relative(bd, absPath).replace(/\\/g, '/');
          const parts = rel.split('/');
          return parts.length > 1 ? `artifact/${parts.slice(1).join('/')}` : `artifact/${parts[0]}`;
        }
      }
      return `artifact/${path.basename(absPath)}`;
    }
    return path.basename(absPath);
  }

  _buildRecord(absPath, stat, { source = 'agy', conversationId = '', unread = false, detectedAt = Date.now() } = {}) {
    const { category, ext } = classifyOutputFile(absPath);
    return {
      id: normalizePathKey(absPath),
      path: absPath,
      name: path.basename(absPath),
      ext,
      dir: path.dirname(absPath),
      relPath: this._computeRelPath(absPath, this.cwd),
      category,
      source: isInsideAnyBrainDir(absPath, this.brainDirs) ? 'artifact' : source,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      detectedAt,
      unread: Boolean(unread),
      conversationId: conversationId || this.conversationId || '',
      mediaUrl: buildOutputMediaUrl(absPath, stat.mtimeMs),
    };
  }

  _trimToMax() {
    if (this.items.size <= this.maxItems) return;
    const sorted = Array.from(this.items.values()).sort(
      (a, b) => Math.max(b.mtimeMs, b.detectedAt) - Math.max(a.mtimeMs, a.detectedAt)
    );
    const keep = new Set(sorted.slice(0, this.maxItems).map((it) => it.id));
    for (const key of this.items.keys()) {
      if (!keep.has(key)) this.items.delete(key);
    }
  }

  addPath(rawPath, { source = 'agy', conversationId = '', markUnread = true, baseCwd = '' } = {}) {
    const resolved = resolveCandidatePath(rawPath, baseCwd || this.cwd);
    if (!resolved || isIgnoredOutputPath(resolved)) return false;

    let stat;
    try {
      stat = fs.statSync(resolved);
      if (!stat.isFile()) return false;
    } catch (_) {
      return false;
    }

    const key = normalizePathKey(resolved);
    const existing = this.items.get(key);
    const now = Date.now();
    if (existing) {
      const mtimeChanged = Math.abs(stat.mtimeMs - existing.mtimeMs) > 1 || stat.size !== existing.size;
      if (!mtimeChanged) {
        if (markUnread && !existing.unread && source === 'agy') {
          existing.unread = true;
          existing.detectedAt = now;
          return true;
        }
        return false;
      }
      const next = this._buildRecord(resolved, stat, {
        source: existing.source === 'artifact' ? 'artifact' : source,
        conversationId: conversationId || existing.conversationId,
        unread: markUnread ? true : existing.unread,
        detectedAt: now,
      });
      this.items.set(key, next);
      return true;
    }

    this.items.set(key, this._buildRecord(resolved, stat, {
      source,
      conversationId,
      unread: markUnread,
      detectedAt: now,
    }));
    this._trimToMax();
    return true;
  }

  ingestToolCall(toolCall, { baseCwd = '', conversationId = '', markUnread = true } = {}) {
    const found = extractFilePathsFromToolCall(toolCall, baseCwd || this.cwd, this.brainDirs);
    let changed = false;
    for (const item of found) {
      if (this.addPath(item.path, { source: item.source, conversationId, markUnread })) {
        changed = true;
      }
    }
    if (changed) this.onChange(this.getSnapshot(this.cwd));
    return changed;
  }

  ingestText(text, { baseCwd = '', conversationId = '', markUnread = true, source = 'agy' } = {}) {
    const found = extractFilePathsFromText(text, baseCwd || this.cwd);
    let changed = false;
    for (const absPath of found) {
      if (this.addPath(absPath, { source, conversationId, markUnread })) {
        changed = true;
      }
    }
    if (changed) this.onChange(this.getSnapshot(this.cwd));
    return changed;
  }

  ingestGitChanges(cwd, files) {
    if (!Array.isArray(files) || files.length === 0) return false;
    const base = cwd || this.cwd;
    if (!base) return false;
    const now = Date.now();
    let changed = false;
    for (const file of files) {
      if (!file || file.status === 'D') continue;
      const absPath = file.absPath ? path.resolve(file.absPath) : path.resolve(base, file.path || '');
      if (!absPath || isIgnoredOutputPath(absPath)) continue;
      let stat;
      try {
        stat = fs.statSync(absPath);
        if (!stat.isFile()) continue;
      } catch (_) {
        continue;
      }
      const { category } = classifyOutputFile(absPath);
      const isRecentVisualOrDoc = VISUAL_OR_DOC_CATEGORIES.has(category) && (now - stat.mtimeMs) < 60 * 1000;
      const key = normalizePathKey(absPath);
      const alreadyTracked = this.items.has(key);
      if (this.addPath(absPath, {
        source: 'git',
        markUnread: !alreadyTracked && isRecentVisualOrDoc,
        baseCwd: base,
      })) {
        changed = true;
      }
    }
    if (changed) this.onChange(this.getSnapshot(this.cwd));
    return changed;
  }

  scanArtifactDir(brainDirs = this.brainDirs, conversationId = this.conversationId, { markUnread = false } = {}) {
    if (!Array.isArray(brainDirs) || !conversationId) return false;
    let changed = false;
    const walk = (dir, depth) => {
      if (depth > 2) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_) {
        return;
      }
      for (const entry of entries) {
        const nameLower = entry.name.toLowerCase();
        if (IGNORED_SEGMENTS.has(nameLower)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          if (this.addPath(full, { source: 'artifact', conversationId, markUnread })) {
            changed = true;
          }
        }
      }
    };

    for (const bd of brainDirs) {
      if (!bd) continue;
      const convDir = path.join(path.resolve(bd), conversationId);
      if (fs.existsSync(convDir)) walk(convDir, 0);
    }
    if (changed) this.onChange(this.getSnapshot(this.cwd));
    return changed;
  }

  scanWorkspaceRecent(cwd = this.cwd, { maxAgeMs = 24 * 60 * 60 * 1000, markUnread = false, maxEntries = 250 } = {}) {
    if (!cwd || !fs.existsSync(cwd)) return false;
    const resolvedRoot = path.resolve(cwd);
    const cutoff = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
    let visited = 0;
    let changed = false;

    const walk = (dir, depth) => {
      if (depth > 2 || visited >= maxEntries) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_) {
        return;
      }
      for (const entry of entries) {
        if (visited >= maxEntries) break;
        visited++;
        const nameLower = entry.name.toLowerCase();
        if (IGNORED_SEGMENTS.has(nameLower) || IGNORED_BASENAMES.has(nameLower)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const { category } = classifyOutputFile(full);
          if (!VISUAL_OR_DOC_CATEGORIES.has(category)) continue;
          if (isIgnoredOutputPath(full)) continue;
          try {
            const stat = fs.statSync(full);
            if (stat.mtimeMs < cutoff) continue;
          } catch (_) {
            continue;
          }
          if (this.addPath(full, { source: 'workspace', markUnread, baseCwd: resolvedRoot })) {
            changed = true;
          }
        }
      }
    };

    walk(resolvedRoot, 0);
    if (changed) this.onChange(this.getSnapshot(this.cwd));
    return changed;
  }

  pruneMissing() {
    let changed = false;
    for (const [key, item] of this.items.entries()) {
      let stat;
      try {
        stat = fs.statSync(item.path);
        if (!stat.isFile()) {
          this.items.delete(key);
          changed = true;
          continue;
        }
      } catch (_) {
        this.items.delete(key);
        changed = true;
        continue;
      }
      if (stat.size !== item.size || Math.abs(stat.mtimeMs - item.mtimeMs) > 1) {
        item.size = stat.size;
        item.mtimeMs = stat.mtimeMs;
        item.mediaUrl = buildOutputMediaUrl(item.path, stat.mtimeMs);
        changed = true;
      }
    }
    return changed;
  }

  markRead(filePath) {
    if (!filePath) return false;
    const key = normalizePathKey(filePath);
    const item = this.items.get(key);
    if (!item || !item.unread) return false;
    item.unread = false;
    return true;
  }

  markAllRead() {
    let changed = false;
    for (const item of this.items.values()) {
      if (item.unread) {
        item.unread = false;
        changed = true;
      }
    }
    return changed;
  }

  removePath(filePath) {
    if (!filePath) return false;
    return this.items.delete(normalizePathKey(filePath));
  }

  isAllowedPath(absPath) {
    if (!absPath || typeof absPath !== 'string') return false;
    const resolved = path.resolve(absPath);
    if (isIgnoredOutputPath(resolved)) return false;
    const key = normalizePathKey(resolved);
    if (this.items.has(key)) return true;
    if (this.cwd && isInsideDir(resolved, this.cwd)) return true;
    if (isInsideAnyBrainDir(resolved, this.brainDirs)) return true;
    return false;
  }

  getSnapshot(activeCwd = this.cwd) {
    this.pruneMissing();
    const effectiveCwd = activeCwd ? path.resolve(activeCwd) : this.cwd;
    const list = Array.from(this.items.values())
      .map((item) => ({
        ...item,
        relPath: this._computeRelPath(item.path, effectiveCwd),
      }))
      .sort((a, b) => Math.max(b.mtimeMs, b.detectedAt) - Math.max(a.mtimeMs, a.detectedAt));
    const unreadCount = list.reduce((acc, it) => acc + (it.unread ? 1 : 0), 0);
    return {
      items: list,
      totalCount: list.length,
      unreadCount,
      latestItem: list.length > 0 ? list[0] : null,
      cwd: effectiveCwd || '',
    };
  }

  readPreview(absPath, { maxTextBytes = 512 * 1024 } = {}) {
    if (!absPath || typeof absPath !== 'string') {
      return { ok: false, error: 'Path file tidak valid.' };
    }
    const resolved = path.resolve(absPath);
    if (!this.isAllowedPath(resolved)) {
      return { ok: false, error: 'Akses file di luar workspace / hasil kerja ditolak.' };
    }
    let stat;
    try {
      stat = fs.statSync(resolved);
      if (!stat.isFile()) return { ok: false, error: 'Target bukan file.' };
    } catch (_) {
      return { ok: false, error: 'File tidak ditemukan atau sudah dihapus.' };
    }

    const key = normalizePathKey(resolved);
    let item = this.items.get(key);
    if (!item) {
      item = this._buildRecord(resolved, stat, { source: 'workspace', unread: false });
    } else {
      item = {
        ...item,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        relPath: this._computeRelPath(resolved, this.cwd),
        mediaUrl: buildOutputMediaUrl(resolved, stat.mtimeMs),
      };
    }

    const mediaUrl = buildOutputMediaUrl(resolved, stat.mtimeMs);
    let text = null;
    let truncated = false;
    let isBinary = !TEXT_PREVIEW_CATEGORIES.has(item.category);

    if (TEXT_PREVIEW_CATEGORIES.has(item.category)) {
      try {
        const readLen = Math.min(stat.size, Math.max(1024, maxTextBytes));
        const fd = fs.openSync(resolved, 'r');
        const buf = Buffer.alloc(readLen);
        try {
          fs.readSync(fd, buf, 0, readLen, 0);
        } finally {
          fs.closeSync(fd);
        }
        // Simple binary check (null byte in sample)
        const sampleLen = Math.min(buf.length, 4096);
        let hasNull = false;
        for (let i = 0; i < sampleLen; i++) {
          if (buf[i] === 0) { hasNull = true; break; }
        }
        if (hasNull) {
          isBinary = true;
        } else {
          text = buf.toString('utf8');
          truncated = stat.size > readLen;
          isBinary = false;
        }
      } catch (err) {
        return { ok: false, error: `Gagal membaca file: ${err.message}` };
      }
    }

    return {
      ok: true,
      item,
      mediaUrl,
      text,
      truncated,
      isBinary,
    };
  }
}

module.exports = {
  OutputTracker,
  classifyOutputFile,
  isIgnoredOutputPath,
  extractFilePathsFromToolCall,
  extractFilePathsFromText,
  buildOutputMediaUrl,
  formatFileSize,
  VISUAL_OR_DOC_CATEGORIES,
};
