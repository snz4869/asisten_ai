const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX_DIFF_BYTES = 256 * 1024; // 256 KB safety cap for previewing untracked/large files
const MAX_DIFF_LINES = 2500;

function runGit(args, cwd, { maxBuffer = 4 * 1024 * 1024, timeout = 0 } = {}) {
  return new Promise((resolve) => {
    const opts = {
      cwd,
      maxBuffer,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    };
    if (timeout > 0) opts.timeout = timeout;
    execFile(
      'git',
      ['--literal-pathspecs', '-c', 'core.quotepath=false', ...args],
      opts,
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          timedOut: Boolean(err && err.killed),
          code: err && typeof err.code === 'number' ? err.code : 0,
          stdout: stdout || '',
          stderr: stderr || '',
        });
      }
    );
  });
}

function formatGitError(res, fallback) {
  const raw = `${res.stderr || ''}\n${res.stdout || ''}`.trim();
  if (!raw) return fallback;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.slice(0, 4).join(' | ') || fallback;
}

function isBufferBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function parseNumstatZ(output) {
  // Format with -z:
  // normal: "<add>\t<del>\t<path>\0"
  // rename: "<add>\t<del>\t\0<old>\0<new>\0"
  const map = new Map();
  if (!output) return map;
  const parts = output.split('\0');
  let i = 0;
  while (i < parts.length) {
    const token = parts[i];
    if (!token) {
      i++;
      continue;
    }
    const m = token.match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
    if (!m) {
      i++;
      continue;
    }
    const isBinary = m[1] === '-' || m[2] === '-';
    const additions = isBinary ? 0 : parseInt(m[1], 10) || 0;
    const deletions = isBinary ? 0 : parseInt(m[2], 10) || 0;
    let filePath = m[3];
    if (filePath === '') {
      // Rename entry: next two tokens are oldPath and newPath
      const newPath = parts[i + 2] || parts[i + 1] || '';
      filePath = newPath;
      i += 3;
    } else {
      i += 1;
    }
    if (filePath) {
      const prev = map.get(filePath);
      if (prev) {
        map.set(filePath, {
          additions: prev.additions + additions,
          deletions: prev.deletions + deletions,
          isBinary: prev.isBinary || isBinary,
        });
      } else {
        map.set(filePath, { additions, deletions, isBinary });
      }
    }
  }
  return map;
}

function countUntrackedLines(absPath) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return { additions: 0, isBinary: false, size: 0 };
    if (stat.size === 0) return { additions: 0, isBinary: false, size: 0 };
    const fd = fs.openSync(absPath, 'r');
    const sampleSize = Math.min(stat.size, 4096);
    const sample = Buffer.alloc(sampleSize);
    fs.readSync(fd, sample, 0, sampleSize, 0);
    fs.closeSync(fd);
    if (isBufferBinary(sample)) {
      return { additions: 0, isBinary: true, size: stat.size };
    }
    if (stat.size > MAX_DIFF_BYTES) {
      // Estimate line count without reading huge file into memory
      const avgLineLen = Math.max(1, sample.toString('utf8').split('\n').length - 1);
      const est = Math.round((stat.size / sampleSize) * avgLineLen);
      return { additions: Math.max(1, est), isBinary: false, size: stat.size };
    }
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return { additions: lines.length, isBinary: false, size: stat.size };
  } catch (_) {
    return { additions: 0, isBinary: false, size: 0 };
  }
}

function classifyStatus(indexCode, workCode) {
  if (indexCode === '?' && workCode === '?') return 'U'; // Untracked (new)
  if (indexCode === '!' && workCode === '!') return '!';
  if (indexCode === 'U' || workCode === 'U' || (indexCode === 'A' && workCode === 'A') || (indexCode === 'D' && workCode === 'D')) {
    return 'C'; // Conflict
  }
  if (indexCode === 'R' || workCode === 'R') return 'R'; // Renamed
  if (indexCode === 'A' && workCode === 'D') return 'D';
  if (indexCode === 'A') return 'A'; // Added (staged new)
  if (indexCode === 'D' || workCode === 'D') return 'D'; // Deleted
  if (indexCode === 'M' || workCode === 'M') return 'M'; // Modified
  return 'M';
}

function parseStatusZ(output) {
  // Format with --porcelain=v1 -z:
  // "XY PATH\0" or for rename/copy: "XY NEW_PATH\0ORIG_PATH\0"
  const files = [];
  if (!output) return files;
  const parts = output.split('\0');
  let i = 0;
  while (i < parts.length) {
    const entry = parts[i];
    if (!entry || entry.length < 3) {
      i++;
      continue;
    }
    const indexCode = entry[0];
    const workCode = entry[1];
    const filePath = entry.slice(3);
    let origPath = null;
    if (indexCode === 'R' || indexCode === 'C' || workCode === 'R' || workCode === 'C') {
      origPath = parts[i + 1] || null;
      i += 2;
    } else {
      i += 1;
    }
    if (!filePath) continue;
    const status = classifyStatus(indexCode, workCode);
    const staged = indexCode !== ' ' && indexCode !== '?';
    const unstaged = workCode !== ' ' && workCode !== '?';
    files.push({
      path: filePath,
      origPath,
      status,
      indexCode,
      workCode,
      staged,
      unstaged,
      untracked: status === 'U',
      additions: 0,
      deletions: 0,
      isBinary: false,
    });
  }
  return files;
}

async function getGitChanges(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { isRepo: false, error: 'Folder kerja tidak ditemukan.', files: [], totalCount: 0 };
  }

  const rootRes = await runGit(['rev-parse', '--show-toplevel'], cwd);
  if (!rootRes.ok || !rootRes.stdout.trim()) {
    return { isRepo: false, error: 'Folder ini bukan repository Git.', files: [], totalCount: 0 };
  }
  const repoRoot = path.resolve(rootRes.stdout.trim());

  const [branchRes, statusRes, headCheck, upstreamRes, remoteRes] = await Promise.all([
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
    runGit(['--no-optional-locks', 'status', '--porcelain=v1', '-uall', '-z'], repoRoot),
    runGit(['rev-parse', '--verify', 'HEAD'], repoRoot),
    runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repoRoot),
    runGit(['remote'], repoRoot),
  ]);

  const hasHead = headCheck.ok;
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : '(initial)';
  const upstream = upstreamRes.ok ? upstreamRes.stdout.trim() : '';
  const remotes = remoteRes.ok
    ? remoteRes.stdout.split(/\r?\n/).map((r) => r.trim()).filter(Boolean)
    : [];
  const hasRemote = remotes.length > 0;

  let ahead = 0;
  let behind = 0;
  if (hasHead && upstream) {
    const abRes = await runGit(['rev-list', '--left-right', '--count', `${upstream}...HEAD`], repoRoot);
    if (abRes.ok) {
      const parts = abRes.stdout.trim().split(/\s+/);
      behind = parseInt(parts[0], 10) || 0;
      ahead = parseInt(parts[1], 10) || 0;
    }
  }

  const files = parseStatusZ(statusRes.stdout);

  // Gather numstat against HEAD (or staged+unstaged if unborn)
  let numstatMap = new Map();
  if (files.length > 0) {
    if (hasHead) {
      const diffStat = await runGit(['diff', 'HEAD', '--numstat', '-z'], repoRoot);
      numstatMap = parseNumstatZ(diffStat.stdout);
    } else {
      const [cachedStat, wtStat] = await Promise.all([
        runGit(['diff', '--cached', '--numstat', '-z'], repoRoot),
        runGit(['diff', '--numstat', '-z'], repoRoot),
      ]);
      numstatMap = parseNumstatZ(cachedStat.stdout);
      const wtMap = parseNumstatZ(wtStat.stdout);
      for (const [k, v] of wtMap.entries()) {
        const prev = numstatMap.get(k);
        numstatMap.set(k, prev
          ? { additions: prev.additions + v.additions, deletions: prev.deletions + v.deletions, isBinary: prev.isBinary || v.isBinary }
          : v);
      }
    }
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  const counts = { M: 0, A: 0, U: 0, D: 0, R: 0, C: 0 };

  for (const f of files) {
    if (f.untracked) {
      const info = countUntrackedLines(path.join(repoRoot, f.path));
      f.additions = info.additions;
      f.deletions = 0;
      f.isBinary = info.isBinary;
    } else {
      const st = numstatMap.get(f.path);
      if (st) {
        f.additions = st.additions;
        f.deletions = st.deletions;
        f.isBinary = st.isBinary;
      }
    }
    totalAdditions += f.additions;
    totalDeletions += f.deletions;
    if (counts[f.status] !== undefined) counts[f.status]++;
  }

  // Sort: modified/added/untracked/deleted alphabetically by path
  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    isRepo: true,
    repoRoot,
    repoName: path.basename(repoRoot),
    branch,
    hasHead,
    upstream,
    ahead,
    behind,
    hasRemote,
    files,
    totalCount: files.length,
    totalAdditions,
    totalDeletions,
    counts,
    updatedAt: Date.now(),
  };
}

function parseUnifiedDiff(diffText) {
  const lines = [];
  if (!diffText) return { lines, isBinary: false, truncated: false };

  const rawLines = diffText.split(/\r?\n/);
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let isBinary = false;
  let truncated = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      isBinary = true;
      continue;
    }
    if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (m) {
        oldLine = parseInt(m[1], 10);
        newLine = parseInt(m[2], 10);
      }
      inHunk = true;
      lines.push({ type: 'hunk', oldNum: '', newNum: '', text: line });
      continue;
    }
    if (!inHunk) continue;

    if (lines.length >= MAX_DIFF_LINES) {
      truncated = true;
      break;
    }

    if (line.startsWith('+')) {
      lines.push({ type: 'add', oldNum: '', newNum: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      lines.push({ type: 'del', oldNum: oldLine++, newNum: '', text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      lines.push({ type: 'meta', oldNum: '', newNum: '', text: line });
    } else if (line.startsWith(' ')) {
      lines.push({ type: 'ctx', oldNum: oldLine++, newNum: newLine++, text: line.slice(1) });
    } else if (line === '' && i === rawLines.length - 1) {
      // Trailing newline after split
    }
  }

  return { lines, isBinary, truncated };
}

async function getFileDiff(cwd, filePath, { status = 'M' } = {}) {
  if (!cwd || !filePath) {
    return { ok: false, error: 'Parameter tidak valid.' };
  }
  const rootRes = await runGit(['rev-parse', '--show-toplevel'], cwd);
  if (!rootRes.ok || !rootRes.stdout.trim()) {
    return { ok: false, error: 'Bukan repository Git.' };
  }
  const repoRoot = path.resolve(rootRes.stdout.trim());
  const absPath = path.resolve(repoRoot, filePath);

  // Prevent path traversal outside repoRoot
  const rel = path.relative(repoRoot, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: 'Path di luar repository.' };
  }

  // Untracked (new) file: synthesize an all-additions diff from disk
  if (status === 'U') {
    if (!fs.existsSync(absPath)) {
      return { ok: true, filePath, absPath, status, lines: [], isBinary: false, empty: true };
    }
    try {
      const stat = fs.statSync(absPath);
      const sampleSize = Math.min(stat.size, 4096);
      const fd = fs.openSync(absPath, 'r');
      const sample = Buffer.alloc(sampleSize);
      fs.readSync(fd, sample, 0, sampleSize, 0);
      fs.closeSync(fd);

      if (isBufferBinary(sample)) {
        return {
          ok: true,
          filePath,
          absPath,
          status,
          isBinary: true,
          fileSize: stat.size,
          lines: [],
        };
      }

      const tooLarge = stat.size > MAX_DIFF_BYTES;
      const readBytes = tooLarge ? MAX_DIFF_BYTES : stat.size;
      const buf = Buffer.alloc(readBytes);
      const fd2 = fs.openSync(absPath, 'r');
      fs.readSync(fd2, buf, 0, readBytes, 0);
      fs.closeSync(fd2);

      const content = buf.toString('utf8');
      const rawLines = content.split(/\r?\n/);
      if (!tooLarge && rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
        rawLines.pop();
      }
      const truncated = tooLarge || rawLines.length > MAX_DIFF_LINES;
      const capped = rawLines.slice(0, MAX_DIFF_LINES);
      const lines = [
        { type: 'hunk', oldNum: '', newNum: '', text: `@@ -0,0 +1,${capped.length} @@ (file baru)` },
        ...capped.map((text, idx) => ({ type: 'add', oldNum: '', newNum: idx + 1, text })),
      ];
      return {
        ok: true,
        filePath,
        absPath,
        status,
        isBinary: false,
        truncated,
        fileSize: stat.size,
        lines,
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // Tracked file: diff against HEAD so both staged & unstaged uncommitted changes show together
  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
  let diffRes;
  if (headCheck.ok) {
    diffRes = await runGit(['diff', 'HEAD', '--no-color', '-U3', '--', filePath], repoRoot);
  } else {
    diffRes = await runGit(['diff', '--cached', '--no-color', '-U3', '--', filePath], repoRoot);
    if (!diffRes.stdout.trim()) {
      diffRes = await runGit(['diff', '--no-color', '-U3', '--', filePath], repoRoot);
    }
  }

  const parsed = parseUnifiedDiff(diffRes.stdout);
  let fileSize = null;
  try {
    if (fs.existsSync(absPath)) fileSize = fs.statSync(absPath).size;
  } catch (_) {}

  return {
    ok: true,
    filePath,
    absPath,
    status,
    isBinary: parsed.isBinary,
    truncated: parsed.truncated,
    fileSize,
    lines: parsed.lines,
    empty: !parsed.isBinary && parsed.lines.length === 0,
  };
}

async function resolveRepoRoot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { ok: false, error: 'Folder kerja tidak ditemukan.' };
  }
  const rootRes = await runGit(['rev-parse', '--show-toplevel'], cwd);
  if (!rootRes.ok || !rootRes.stdout.trim()) {
    return { ok: false, error: 'Folder ini bukan repository Git.' };
  }
  return { ok: true, repoRoot: path.resolve(rootRes.stdout.trim()) };
}

async function pushGitChanges(cwd) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const [headCheck, branchRes, upstreamRes] = await Promise.all([
    runGit(['rev-parse', '--verify', 'HEAD'], repoRoot),
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
    runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repoRoot),
  ]);

  if (!headCheck.ok) {
    return { ok: false, stage: 'push', error: 'Belum ada commit untuk di-push.' };
  }

  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  if (!branch || branch === 'HEAD') {
    return { ok: false, stage: 'push', error: 'Tidak bisa push pada kondisi detached HEAD.' };
  }

  const upstream = upstreamRes.ok ? upstreamRes.stdout.trim() : '';
  let pushArgs;
  let target;

  if (upstream) {
    pushArgs = ['push'];
    target = upstream;
  } else {
    const remoteRes = await runGit(['remote'], repoRoot);
    const remotes = remoteRes.ok
      ? remoteRes.stdout.split(/\r?\n/).map((r) => r.trim()).filter(Boolean)
      : [];
    if (remotes.length === 0) {
      return { ok: false, stage: 'push', error: 'Remote Git belum dikonfigurasi pada repository ini.' };
    }
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    pushArgs = ['push', '-u', remote, branch];
    target = `${remote}/${branch}`;
  }

  const pushRes = await runGit(pushArgs, repoRoot, { timeout: 60000 });
  if (!pushRes.ok) {
    return {
      ok: false,
      stage: 'push',
      error: pushRes.timedOut
        ? 'Push timeout (periksa koneksi atau kredensial Git).'
        : formatGitError(pushRes, 'Gagal melakukan push.'),
    };
  }

  return {
    ok: true,
    pushed: true,
    branch,
    target,
    message: `Berhasil push ke ${target}.`,
  };
}

function assertInsideRepo(repoRoot, filePath) {
  const absPath = path.resolve(repoRoot, filePath);
  const rel = path.relative(repoRoot, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: 'Path di luar repository.' };
  }
  return { ok: true, absPath };
}

async function stageGitFile(cwd, filePath) {
  if (!filePath) return { ok: false, error: 'File tidak valid.' };
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const check = assertInsideRepo(root.repoRoot, filePath);
  if (!check.ok) return check;
  const res = await runGit(['add', '-A', '--', filePath], root.repoRoot, { timeout: 20000 });
  if (!res.ok) return { ok: false, error: formatGitError(res, 'Gagal stage file.') };
  return { ok: true };
}

async function unstageGitFile(cwd, filePath) {
  if (!filePath) return { ok: false, error: 'File tidak valid.' };
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const check = assertInsideRepo(root.repoRoot, filePath);
  if (!check.ok) return check;
  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], root.repoRoot);
  const res = headCheck.ok
    ? await runGit(['reset', 'HEAD', '--', filePath], root.repoRoot, { timeout: 20000 })
    : await runGit(['rm', '--cached', '--', filePath], root.repoRoot, { timeout: 20000 });
  if (!res.ok) return { ok: false, error: formatGitError(res, 'Gagal unstage file.') };
  return { ok: true };
}

async function stageAllGitFiles(cwd) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const res = await runGit(['add', '-A'], root.repoRoot, { timeout: 30000 });
  if (!res.ok) return { ok: false, error: formatGitError(res, 'Gagal stage semua file.') };
  return { ok: true };
}

async function unstageAllGitFiles(cwd) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], root.repoRoot);
  const res = headCheck.ok
    ? await runGit(['reset', 'HEAD'], root.repoRoot, { timeout: 20000 })
    : await runGit(['rm', '-r', '--cached', '.'], root.repoRoot, { timeout: 20000 });
  if (!res.ok) return { ok: false, error: formatGitError(res, 'Gagal unstage semua file.') };
  return { ok: true };
}

async function discardGitFile(cwd, filePath, { status = 'M' } = {}) {
  if (!filePath) return { ok: false, error: 'File tidak valid.' };
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const check = assertInsideRepo(root.repoRoot, filePath);
  if (!check.ok) return check;

  if (status === 'U') {
    try {
      if (fs.existsSync(check.absPath)) {
        const stat = fs.lstatSync(check.absPath);
        if (stat.isDirectory()) {
          fs.rmSync(check.absPath, { recursive: true, force: true });
        } else {
          fs.unlinkSync(check.absPath);
        }
      }
      return { ok: true, message: `File baru ${filePath} dihapus.` };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], root.repoRoot);
  if (status === 'A') {
    await runGit(['rm', '-f', '--', filePath], root.repoRoot, { timeout: 20000 });
    try {
      if (fs.existsSync(check.absPath)) fs.unlinkSync(check.absPath);
    } catch (_) {}
    return { ok: true, message: `Perubahan ${filePath} dibatalkan.` };
  }

  if (headCheck.ok) {
    await runGit(['reset', 'HEAD', '--', filePath], root.repoRoot, { timeout: 20000 });
    const res = await runGit(['checkout', 'HEAD', '--', filePath], root.repoRoot, { timeout: 20000 });
    if (!res.ok) return { ok: false, error: formatGitError(res, 'Gagal membatalkan perubahan file.') };
    return { ok: true, message: `Perubahan ${filePath} dikembalikan ke HEAD.` };
  }

  const res = await runGit(['checkout', '--', filePath], root.repoRoot, { timeout: 20000 });
  if (!res.ok) return { ok: false, error: formatGitError(res, 'Gagal membatalkan perubahan file.') };
  return { ok: true, message: `Perubahan ${filePath} dibatalkan.` };
}

const GENERIC_FILENAMES = new Set([
  'main', 'index', 'app', 'preload', 'config', 'utils', 'helper', 'helpers', 'types', 'constants', 'init',
]);

const GENERIC_SYMBOLS = new Set([
  'init', 'load', 'save', 'render', 'update', 'setup', 'start', 'stop', 'open', 'close',
  'toggle', 'handle', 'apply', 'reset', 'clear', 'create', 'delete', 'remove', 'get', 'set',
]);

function humanizeToken(raw) {
  return String(raw || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-/.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function summarizeFileLabel(filePath) {
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  return humanizeToken(base);
}

function extractFileSemanticHints(content, ext) {
  const hints = [];
  const text = String(content || '').slice(0, 14000);
  if (ext === '.html' || ext === '.htm') {
    const titleMatch = text.match(/<title>\s*([^<]{3,70})\s*<\/title>/i);
    if (titleMatch) {
      const cleaned = titleMatch[1].replace(/&amp;/g, '&').split(/[—–|]/)[0].trim();
      if (cleaned) hints.push(humanizeToken(cleaned));
    }
  } else if (ext === '.md') {
    const h1 = text.match(/^#\s+(.{3,70})$/m);
    if (h1) hints.push(humanizeToken(h1[1]));
  } else {
    const classMatches = text.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_]{3,})\b/g);
    for (const m of classMatches) {
      hints.push(humanizeToken(m[1]));
      if (hints.length >= 2) break;
    }
  }
  return hints;
}

function parseDiffPerFile(diffText) {
  const fileMap = new Map();
  let curFile = '';
  let curInfo = null;
  let totalAdded = 0;
  let totalRemoved = 0;
  let totalFixSignals = 0;
  let styleOnlyHtml = true;
  let inStyleBlock = false;

  const ensureFile = (fp) => {
    if (!fileMap.has(fp)) {
      fileMap.set(fp, {
        path: fp,
        added: 0,
        removed: 0,
        fixSignals: 0,
        addedSymbols: [],
        modifiedSymbols: [],
        cssLines: 0,
        nonCssLines: 0,
      });
    }
    return fileMap.get(fp);
  };

  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/.+ b\/(.+)$/);
      curFile = m ? m[1].replace(/^"|"$/g, '') : '';
      curInfo = curFile ? ensureFile(curFile) : null;
      inStyleBlock = false;
      continue;
    }
    if (!curInfo) continue;

    if (line.startsWith('@@ ')) {
      // Skip pure-insertion hunks (-X,0) whose hunk header shows the unrelated preceding function
      const pureInsert = /^@@ -\d+,0 \+/.test(line);
      if (!pureInsert) {
        const ctxMatch = line.match(/@@\s+[^@]+@@\s*(.+)$/);
        if (ctxMatch && ctxMatch[1]) {
          const ctx = ctxMatch[1];
          const fnCtx = ctx.match(/(?:function|class|def|func|public\s+(?:static\s+)?[\w<>]+\s+)\s*([A-Za-z_]\w{3,})/);
          if (fnCtx && fnCtx[1]) {
            const sym = fnCtx[1];
            if (!GENERIC_SYMBOLS.has(sym.toLowerCase()) && !curInfo.modifiedSymbols.includes(sym)) {
              curInfo.modifiedSymbols.push(sym);
            }
          }
        }
      }
      continue;
    }

    if (line.startsWith('+++') || line.startsWith('---')) continue;

    if (line.startsWith('+')) {
      curInfo.added++;
      totalAdded++;
      const body = line.slice(1);
      if (/<style\b/i.test(body)) inStyleBlock = true;
      if (/<\/style>/i.test(body)) inStyleBlock = false;

      const isCssLike = inStyleBlock || /^\s*(--[\w-]+|[.#]?[\w-]+\s*\{|[a-z-]+\s*:\s*[^;]+;|\}|\/\*)/.test(body);
      if (isCssLike) curInfo.cssLines++;
      else if (body.trim()) {
        curInfo.nonCssLines++;
        styleOnlyHtml = false;
      }

      if (/\b(fix|bug|error|catch|fallback|guard|clamp|null|undefined|retry|prevent|restore|escape|quote|race|leak|crash)\b/i.test(body)) {
        curInfo.fixSignals++;
        totalFixSignals++;
      }

      const declMatch = body.match(/^\s*(?:async\s+)?(?:function\s+([A-Za-z_]\w{3,})|class\s+([A-Z]\w{3,})|(?:const|let)\s+([A-Za-z_]\w{3,})\s*=\s*(?:async\s*)?\([^)]*\)\s*=>|public\s+(?:static\s+)?[\w<>\[\]]+\s+([A-Z]\w{3,})\s*\(|def\s+([a-zA-Z_]\w{3,})\s*\()/);
      if (declMatch) {
        const sym = declMatch[1] || declMatch[2] || declMatch[3] || declMatch[4] || declMatch[5];
        if (sym && !GENERIC_SYMBOLS.has(sym.toLowerCase()) && !curInfo.addedSymbols.includes(sym)) {
          curInfo.addedSymbols.push(sym);
        }
      }
    } else if (line.startsWith('-')) {
      curInfo.removed++;
      totalRemoved++;
      const body = line.slice(1);
      const delDecl = body.match(/^\s*(?:async\s+)?(?:function\s+([A-Za-z_]\w{3,})|class\s+([A-Z]\w{3,})|(?:const|let)\s+([A-Za-z_]\w{3,})\s*=\s*(?:async\s*)?\([^)]*\)\s*=>|public\s+(?:static\s+)?[\w<>\[\]]+\s+([A-Z]\w{3,})\s*\(|def\s+([a-zA-Z_]\w{3,})\s*\()/);
      if (delDecl) {
        const sym = delDecl[1] || delDecl[2] || delDecl[3] || delDecl[4] || delDecl[5];
        if (sym && !GENERIC_SYMBOLS.has(sym.toLowerCase()) && !curInfo.modifiedSymbols.includes(sym)) {
          curInfo.modifiedSymbols.unshift(sym);
        }
      }
    }
  }

  return { fileMap, totalAdded, totalRemoved, totalFixSignals, styleOnlyHtml };
}

function dedupeTopics(topics) {
  const clean = [];
  const seen = new Set();
  for (const raw of topics) {
    const t = humanizeToken(raw);
    if (!t || t.length < 2) continue;
    const words = t.split(' ');
    // Skip if already covered by an existing topic
    const dup = [...seen].some((s) => s === t || s.includes(t) || t.includes(s));
    if (dup) continue;
    if (words.length > 4) continue;
    seen.add(t);
    clean.push(t);
  }
  return clean;
}

function joinNatural(items) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

async function generateCommitMessage(cwd) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const statusRes = await runGit(['status', '--porcelain=v1', '-uall', '-z'], repoRoot);
  if (!statusRes.ok) return { ok: false, error: 'Gagal membaca status Git.' };
  const allFiles = parseStatusZ(statusRes.stdout);
  if (allFiles.length === 0) return { ok: false, error: 'Tidak ada perubahan untuk diringkas.' };

  const stagedFiles = allFiles.filter((f) => f.staged);
  const targetFiles = stagedFiles.length > 0 ? stagedFiles : allFiles;

  // Prefer non-lockfiles when summarizing unless lockfiles are the only changes
  const meaningfulFiles = targetFiles.filter((f) => !/(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i.test(path.basename(f.path)));
  const focusFiles = meaningfulFiles.length > 0 ? meaningfulFiles : targetFiles;

  const diffArgs = stagedFiles.length > 0
    ? ['diff', '--cached', '--no-color', '-U0']
    : ['diff', 'HEAD', '--no-color', '-U0'];
  const diffRes = await runGit(diffArgs, repoRoot, { maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
  const diffText = (diffRes.ok ? diffRes.stdout : '').slice(0, 160000);
  const parsed = parseDiffPerFile(diffText);

  // Also inspect untracked / newly added files (git diff HEAD skips untracked files)
  const newFiles = focusFiles.filter((f) => f.status === 'A' || f.status === 'U');
  const deletedFiles = focusFiles.filter((f) => f.status === 'D');
  const modifiedFiles = focusFiles.filter((f) => f.status !== 'A' && f.status !== 'U' && f.status !== 'D');

  const newFileTopics = [];
  let untrackedAddedLines = 0;
  for (const nf of newFiles) {
    const abs = path.join(repoRoot, nf.path);
    const ext = path.extname(nf.path).toLowerCase();
    const label = summarizeFileLabel(nf.path);
    let content = '';
    try {
      if (fs.existsSync(abs)) {
        const stat = fs.statSync(abs);
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_DIFF_BYTES) {
          content = fs.readFileSync(abs, 'utf8');
          untrackedAddedLines += content.split(/\r?\n/).length;
        }
      }
    } catch (_) {}
    const hints = extractFileSemanticHints(content, ext);
    // Prefer specific HTML title or humanized filename (skip generic "hub" if title is richer)
    if (ext === '.html' && hints.length > 0 && label.length <= 5) {
      newFileTopics.push(hints[0]);
    } else if (label && !GENERIC_FILENAMES.has(label)) {
      newFileTopics.push(label);
    } else if (hints.length > 0) {
      newFileTopics.push(hints[0]);
    } else if (label) {
      newFileTopics.push(label);
    }
  }

  const totalAdded = parsed.totalAdded + untrackedAddedLines;
  const totalRemoved = parsed.totalRemoved;

  // Determine commit type accurately
  const allDocs = focusFiles.every((f) => /\.(md|txt|rst)$/i.test(f.path) || /^readme|license/i.test(path.basename(f.path)));
  const allTests = focusFiles.every((f) => /(^|\/)(test|tests|__tests__)\/|(\.(test|spec)\.[a-z]+$)/i.test(f.path));
  const allStyle = focusFiles.every((f) => /\.(css|scss|less)$/i.test(f.path))
    || (newFiles.length === 0 && focusFiles.every((f) => /\.html?$/i.test(f.path)) && parsed.styleOnlyHtml && totalAdded > 0);
  const allConfig = focusFiles.every((f) => /(package(-lock)?\.json|\.gitignore|\.env|tsconfig|eslint|prettier|config\.js)$/i.test(f.path));
  const allDeleted = focusFiles.every((f) => f.status === 'D');

  const allAddedSymbols = [];
  const allModifiedSymbols = [];
  const rankedModified = modifiedFiles
    .map((f) => {
      const info = parsed.fileMap.get(f.path) || { added: 0, removed: 0, fixSignals: 0, addedSymbols: [], modifiedSymbols: [] };
      return { file: f, info, churn: info.added + info.removed };
    })
    .sort((a, b) => b.churn - a.churn);

  for (const item of rankedModified) {
    for (const s of item.info.addedSymbols) {
      if (!allAddedSymbols.includes(s)) allAddedSymbols.push(s);
    }
    for (const s of item.info.modifiedSymbols) {
      if (!allModifiedSymbols.includes(s)) allModifiedSymbols.push(s);
    }
  }

  let type = 'chore';
  if (allDocs) type = 'docs';
  else if (allTests) type = 'test';
  else if (allStyle) type = 'style';
  else if (allConfig || allDeleted) type = 'chore';
  else if (newFiles.length > 0) type = 'feat';
  else if (
    parsed.totalFixSignals >= 2 &&
    (allAddedSymbols.length <= 2 || totalAdded <= Math.max(120, totalRemoved * 2.5))
  ) {
    type = 'fix';
  } else if (totalRemoved > totalAdded * 1.3 && totalRemoved >= 15) {
    type = 'refactor';
  } else if (allAddedSymbols.length > 0 || totalAdded > totalRemoved * 1.5) {
    type = 'feat';
  } else {
    type = 'fix';
  }

  // Determine scope from common top-level directory or single file
  const dirs = new Set(focusFiles.map((f) => {
    const parts = f.path.replace(/\\/g, '/').split('/');
    return parts.length > 1 ? parts[0] : '';
  }).filter(Boolean));
  let scope = '';
  if (focusFiles.length === 1) {
    scope = path.basename(focusFiles[0].path, path.extname(focusFiles[0].path));
  } else if (dirs.size === 1) {
    scope = [...dirs][0];
  }
  scope = scope.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();

  // Pick verb aligned with type & file statuses
  let verb = 'update';
  if (allDeleted) verb = 'remove';
  else if (newFiles.length > 0 && modifiedFiles.length === 0) verb = 'add';
  else if (type === 'feat' && newFiles.length > 0) verb = 'add';
  else if (type === 'fix') verb = 'fix';
  else if (type === 'refactor') verb = 'refactor';
  else if (type === 'style') verb = 'polish';
  else if (type === 'docs') verb = 'update';
  else if (type === 'feat' && allAddedSymbols.length > 0) verb = 'add';

  // Build semantic topics rather than alphabetical raw filenames
  const candidateTopics = [];
  if (newFileTopics.length > 0) {
    candidateTopics.push(...newFileTopics);
  }
  if (allDeleted) {
    candidateTopics.push(...deletedFiles.map((f) => summarizeFileLabel(f.path)));
  }

  if (focusFiles.length === 1) {
    const only = rankedModified[0];
    if (only) {
      // When editing an existing file, prefer modified enclosing symbols (the main API being changed)
      // over small newly added internal helper functions.
      const modSyms = only.info.modifiedSymbols.slice(0, 2).map(humanizeToken);
      const addSyms = only.info.addedSymbols.slice(0, 2).map(humanizeToken);
      const syms = modSyms.length > 0 ? modSyms : addSyms;
      if (syms.length > 0) {
        if (modSyms.length > 0 && verb === 'add') verb = 'improve';
        candidateTopics.push(...syms);
      } else if (candidateTopics.length === 0) {
        candidateTopics.push(summarizeFileLabel(focusFiles[0].path));
      }
    } else if (candidateTopics.length === 0) {
      candidateTopics.push(summarizeFileLabel(focusFiles[0].path));
    }
  } else {
    // Prefer specific symbols or non-generic high-churn filenames
    const nonGenericMod = rankedModified
      .map((x) => summarizeFileLabel(x.file.path))
      .filter((lbl) => lbl && !GENERIC_FILENAMES.has(lbl));

    if (newFileTopics.length === 0) {
      const topSyms = [...allAddedSymbols, ...allModifiedSymbols].slice(0, 2).map(humanizeToken);
      if (type === 'fix' && topSyms.length > 0) {
        candidateTopics.push(...topSyms);
        if (nonGenericMod.length > 0) candidateTopics.push(nonGenericMod[0]);
      } else if (nonGenericMod.length > 0) {
        candidateTopics.push(...nonGenericMod.slice(0, 3));
      } else if (topSyms.length > 0) {
        candidateTopics.push(...topSyms);
      } else {
        candidateTopics.push(...rankedModified.map((x) => summarizeFileLabel(x.file.path)).slice(0, 2));
      }
    } else if (newFileTopics.length < 3 && nonGenericMod.length > 0 && modifiedFiles.length <= 2) {
      candidateTopics.push(nonGenericMod[0]);
    }
  }

  const topics = dedupeTopics(candidateTopics).slice(0, 3);
  const fallbackTopic = focusFiles.length === 1 ? summarizeFileLabel(focusFiles[0].path) : `${focusFiles.length} files`;
  const subjectCore = topics.length > 0 ? joinNatural(topics) : fallbackTopic;
  const prefix = scope ? `${type}(${scope})` : type;

  // Keep subject clean & <= 72 chars without mid-word truncation
  let message = `${prefix}: ${verb} ${subjectCore}`;
  if (message.length > 72 && topics.length > 2) {
    message = `${prefix}: ${verb} ${joinNatural(topics.slice(0, 2))}`;
  }
  if (message.length > 72) {
    message = message.slice(0, 72).replace(/\s+\S*$/, '').trim();
  }

  return { ok: true, message, usedStaged: stagedFiles.length > 0, fileCount: targetFiles.length };
}

async function commitGitChanges(cwd, { message = '', push = false } = {}) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const cleanMessage = String(message || '').trim();
  if (!cleanMessage) {
    return { ok: false, stage: 'validate', error: 'Pesan commit wajib diisi.' };
  }

  const statusRes = await runGit(['status', '--porcelain=v1', '-uall', '-z'], repoRoot);
  if (!statusRes.ok) {
    return { ok: false, stage: 'status', error: formatGitError(statusRes, 'Gagal membaca status Git.') };
  }

  const files = parseStatusZ(statusRes.stdout);
  if (files.length === 0) {
    return { ok: false, stage: 'status', error: 'Tidak ada perubahan untuk di-commit.' };
  }
  if (files.some((f) => f.status === 'C')) {
    return { ok: false, stage: 'status', error: 'Masih ada konflik merge. Selesaikan konflik terlebih dahulu.' };
  }

  // If user already staged specific files, commit ONLY staged files; otherwise stage all.
  const hasStaged = files.some((f) => f.staged);
  if (!hasStaged) {
    const addRes = await runGit(['add', '-A'], repoRoot, { timeout: 30000 });
    if (!addRes.ok) {
      return {
        ok: false,
        stage: 'add',
        error: addRes.timedOut ? 'git add timeout.' : formatGitError(addRes, 'Gagal melakukan git add.'),
      };
    }
  }

  const commitRes = await runGit(['commit', '-m', cleanMessage], repoRoot, { timeout: 30000 });
  if (!commitRes.ok) {
    return {
      ok: false,
      stage: 'commit',
      error: commitRes.timedOut ? 'git commit timeout.' : formatGitError(commitRes, 'Gagal melakukan commit.'),
    };
  }

  const hashRes = await runGit(['rev-parse', '--short', 'HEAD'], repoRoot);
  const hash = hashRes.ok ? hashRes.stdout.trim() : '';

  if (!push) {
    return {
      ok: true,
      committed: true,
      pushed: false,
      hash,
      message: hash ? `Commit ${hash} berhasil.` : 'Commit berhasil.',
    };
  }

  const pushRes = await pushGitChanges(repoRoot);
  if (!pushRes.ok) {
    return {
      ok: false,
      committed: true,
      pushed: false,
      stage: 'push',
      hash,
      error: pushRes.error,
    };
  }

  return {
    ok: true,
    committed: true,
    pushed: true,
    hash,
    target: pushRes.target,
    message: hash
      ? `Commit ${hash} & push ke ${pushRes.target} berhasil.`
      : pushRes.message,
  };
}

const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/i;

function parseMultiFileDiff(diffText) {
  const lines = [];
  if (!diffText) return { lines, isBinary: false, truncated: false };

  const rawLines = diffText.split(/\r?\n/);
  let oldLine = 0;
  let newLine = 0;
  let inPatch = false;
  let inHunk = false;
  let isBinary = false;
  let truncated = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (lines.length >= MAX_DIFF_LINES) {
      truncated = true;
      break;
    }
    if (line.startsWith('diff --git ')) {
      inPatch = true;
      inHunk = false;
      lines.push({ type: 'meta', oldNum: '', newNum: '', text: line });
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      isBinary = true;
      lines.push({ type: 'meta', oldNum: '', newNum: '', text: line });
      continue;
    }
    if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (m) {
        oldLine = parseInt(m[1], 10);
        newLine = parseInt(m[2], 10);
      }
      inPatch = true;
      inHunk = true;
      lines.push({ type: 'hunk', oldNum: '', newNum: '', text: line });
      continue;
    }
    if (!inPatch) {
      // Commit header or --stat summary lines
      if (line.trim() !== '' || lines.length > 0) {
        lines.push({ type: 'meta', oldNum: '', newNum: '', text: line });
      }
      continue;
    }
    if (!inHunk) continue;

    if (line.startsWith('+')) {
      lines.push({ type: 'add', oldNum: '', newNum: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      lines.push({ type: 'del', oldNum: oldLine++, newNum: '', text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      lines.push({ type: 'meta', oldNum: '', newNum: '', text: line });
    } else if (line.startsWith(' ')) {
      lines.push({ type: 'ctx', oldNum: oldLine++, newNum: newLine++, text: line.slice(1) });
    }
  }

  return { lines, isBinary, truncated };
}

async function getRepoHeadInfo(cwd) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const [headRes, branchRes, statusRes] = await Promise.all([
    runGit(['log', '-1', '--format=%H%x1f%h%x1f%ct%x1f%s'], repoRoot),
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
    runGit(['status', '--porcelain=v1', '-uall', '-z'], repoRoot),
  ]);

  if (!headRes.ok || !headRes.stdout.trim()) {
    return { ok: false, isRepo: true, repoRoot, error: 'Repository belum memiliki commit.' };
  }

  const [hash, shortHash, ct, ...subjParts] = headRes.stdout.trim().split('\x1f');
  const files = statusRes.ok ? parseStatusZ(statusRes.stdout) : [];
  return {
    ok: true,
    isRepo: true,
    repoRoot,
    branch: branchRes.ok ? branchRes.stdout.trim() : 'HEAD',
    hash: hash || '',
    shortHash: shortHash || '',
    timestampMs: (parseInt(ct, 10) || 0) * 1000,
    subject: subjParts.join('\x1f').trim(),
    isDirty: files.length > 0,
    dirtyCount: files.length,
  };
}

function parseStashKindAndLabel(rawSubject) {
  const text = String(rawSubject || '').trim();
  const autoMatch = text.match(/miku-auto-backup:\s*(.+)$/i);
  if (autoMatch) {
    return { kind: 'auto-backup', label: autoMatch[1].trim() };
  }
  const cpMatch = text.match(/miku-checkpoint:\s*(.+)$/i);
  if (cpMatch) {
    return { kind: 'checkpoint', label: cpMatch[1].trim() };
  }
  // Strip default "WIP on branch: " or "On branch: " prefix for cleaner display
  const clean = text.replace(/^(?:WIP on|On)\s+[^:]+:\s*/i, '').trim() || text;
  return { kind: 'stash', label: clean };
}

async function getRollbackHistory(cwd, { commitLimit = 15, stashLimit = 15 } = {}) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) {
    return { ok: false, isRepo: false, error: root.error, checkpoints: [], commits: [] };
  }
  const { repoRoot } = root;

  const [statusRes, branchRes, headRes, stashRes, logRes] = await Promise.all([
    runGit(['status', '--porcelain=v1', '-uall', '-z'], repoRoot),
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
    runGit(['rev-parse', '--verify', 'HEAD'], repoRoot),
    runGit(['stash', 'list', '-n', String(stashLimit), '--format=%H%x1f%gd%x1f%ct%x1f%gs'], repoRoot),
    runGit(['log', '-n', String(commitLimit), '--format=%H%x1f%h%x1f%ct%x1f%an%x1f%s'], repoRoot),
  ]);

  const files = statusRes.ok ? parseStatusZ(statusRes.stdout) : [];
  const hasChanges = files.length > 0;
  const hasConflict = files.some((f) => f.status === 'C');
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'HEAD';
  const headHash = headRes.ok ? headRes.stdout.trim() : '';

  const checkpoints = [];
  if (stashRes.ok && stashRes.stdout.trim()) {
    for (const line of stashRes.stdout.trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash, ref, ct, ...subjParts] = line.split('\x1f');
      if (!hash) continue;
      const rawSubject = subjParts.join('\x1f').trim();
      const { kind, label } = parseStashKindAndLabel(rawSubject);
      checkpoints.push({
        hash: hash.trim(),
        shortHash: hash.trim().slice(0, 7),
        ref: (ref || '').trim(),
        timestampMs: (parseInt(ct, 10) || 0) * 1000,
        kind,
        label,
        rawSubject,
      });
    }
  }

  const commits = [];
  if (logRes.ok && logRes.stdout.trim()) {
    const rawLines = logRes.stdout.trim().split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!line.trim()) continue;
      const [hash, shortHash, ct, author, ...subjParts] = line.split('\x1f');
      if (!hash) continue;
      commits.push({
        hash: hash.trim(),
        shortHash: (shortHash || hash.slice(0, 7)).trim(),
        timestampMs: (parseInt(ct, 10) || 0) * 1000,
        author: (author || '').trim(),
        subject: subjParts.join('\x1f').trim(),
        isHead: Boolean(headHash && hash.trim() === headHash) || i === 0,
      });
    }
  }

  return {
    ok: true,
    isRepo: true,
    repoRoot,
    repoName: path.basename(repoRoot),
    branch,
    headHash,
    hasHead: Boolean(headHash),
    hasChanges,
    dirtyCount: files.length,
    hasConflict,
    checkpoints,
    commits,
  };
}

async function getRollbackPreview(cwd, { kind = 'commit', ref = '' } = {}) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const cleanRef = String(ref || '').trim();
  if (!COMMIT_HASH_RE.test(cleanRef)) {
    return { ok: false, error: 'Referensi commit/checkpoint tidak valid.' };
  }

  let res;
  if (kind === 'checkpoint') {
    res = await runGit(
      ['stash', 'show', '--include-untracked', '--stat', '--patch', '--no-color', '-U2', cleanRef],
      repoRoot,
      { maxBuffer: 4 * 1024 * 1024, timeout: 15000 }
    );
    if (!res.ok) {
      res = await runGit(
        ['stash', 'show', '--stat', '--patch', '--no-color', '-U2', cleanRef],
        repoRoot,
        { maxBuffer: 4 * 1024 * 1024, timeout: 15000 }
      );
    }
  } else {
    res = await runGit(
      ['show', '--stat', '--patch', '--no-color', '-U2', cleanRef],
      repoRoot,
      { maxBuffer: 4 * 1024 * 1024, timeout: 15000 }
    );
  }

  if (!res.ok) {
    return { ok: false, error: formatGitError(res, 'Gagal memuat pratinjau perubahan.') };
  }

  const parsed = parseMultiFileDiff(res.stdout);
  return {
    ok: true,
    kind,
    ref: cleanRef,
    isBinary: parsed.isBinary,
    truncated: parsed.truncated,
    lines: parsed.lines,
  };
}

async function createAutoBackupStash(repoRoot, reason) {
  const statusRes = await runGit(['status', '--porcelain=v1', '-uall', '-z'], repoRoot);
  if (!statusRes.ok) {
    return { ok: false, error: formatGitError(statusRes, 'Gagal membaca status Git sebelum backup.') };
  }
  const files = parseStatusZ(statusRes.stdout);
  if (files.length === 0) {
    return { ok: true, created: false };
  }
  if (files.some((f) => f.status === 'C')) {
    return { ok: false, error: 'Masih ada konflik merge. Selesaikan konflik terlebih dahulu.' };
  }

  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
  if (!headCheck.ok) {
    return { ok: false, error: 'Repository belum memiliki commit awal (HEAD) untuk membuat backup.' };
  }

  const msg = `miku-auto-backup: ${String(reason || 'backup otomatis').trim()}`;
  const stashRes = await runGit(['stash', 'push', '-u', '-m', msg], repoRoot, { timeout: 30000 });
  if (!stashRes.ok) {
    return { ok: false, error: formatGitError(stashRes, 'Gagal membuat backup otomatis.') };
  }

  const hashRes = await runGit(['rev-parse', '--verify', 'stash@{0}'], repoRoot);
  const stashHash = hashRes.ok ? hashRes.stdout.trim() : '';
  return {
    ok: true,
    created: true,
    stashHash,
    shortHash: stashHash ? stashHash.slice(0, 7) : '',
    message: msg,
  };
}

async function createCheckpoint(cwd, { label = '' } = {}) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
  if (!headCheck.ok) {
    return { ok: false, error: 'Repository belum memiliki commit awal (HEAD).' };
  }

  const statusRes = await runGit(['status', '--porcelain=v1', '-uall', '-z'], repoRoot);
  if (!statusRes.ok) {
    return { ok: false, error: formatGitError(statusRes, 'Gagal membaca status Git.') };
  }
  const files = parseStatusZ(statusRes.stdout);
  if (files.length === 0) {
    const shortHead = (await runGit(['rev-parse', '--short', 'HEAD'], repoRoot)).stdout.trim();
    return {
      ok: false,
      clean: true,
      error: shortHead
        ? `Working tree bersih — kondisi saat ini sudah tersimpan di commit ${shortHead}.`
        : 'Working tree bersih — tidak ada perubahan untuk disimpan ke checkpoint.',
    };
  }
  if (files.some((f) => f.status === 'C')) {
    return { ok: false, error: 'Masih ada konflik merge. Selesaikan konflik sebelum membuat checkpoint.' };
  }

  const nowTag = new Date().toLocaleTimeString('id-ID', { hour12: false });
  const cleanLabel = String(label || '').trim() || `Checkpoint ${nowTag}`;
  const stashRes = await runGit(
    ['stash', 'push', '-u', '-m', `miku-checkpoint: ${cleanLabel}`],
    repoRoot,
    { timeout: 30000 }
  );
  if (!stashRes.ok) {
    return { ok: false, error: formatGitError(stashRes, 'Gagal menyimpan checkpoint.') };
  }

  const hashRes = await runGit(['rev-parse', '--verify', 'stash@{0}'], repoRoot);
  const stashHash = hashRes.ok ? hashRes.stdout.trim() : '';

  // Re-apply immediately so the user's working tree stays untouched while the checkpoint is preserved
  let applyRes = await runGit(['stash', 'apply', '--index', stashHash || 'stash@{0}'], repoRoot, { timeout: 30000 });
  if (!applyRes.ok) {
    applyRes = await runGit(['stash', 'apply', stashHash || 'stash@{0}'], repoRoot, { timeout: 30000 });
  }
  if (!applyRes.ok) {
    return {
      ok: true,
      stashHash,
      label: cleanLabel,
      message: `Checkpoint "${cleanLabel}" tersimpan di stash, namun gagal di-apply ulang otomatis.`,
    };
  }

  return {
    ok: true,
    stashHash,
    shortHash: stashHash ? stashHash.slice(0, 7) : '',
    label: cleanLabel,
    message: `Checkpoint "${cleanLabel}" tersimpan aman.`,
  };
}

async function restoreCheckpoint(cwd, { stashHash = '' } = {}) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const cleanHash = String(stashHash || '').trim();
  if (!COMMIT_HASH_RE.test(cleanHash)) {
    return { ok: false, error: 'Hash checkpoint tidak valid.' };
  }

  const verifyRes = await runGit(['rev-parse', '--verify', `${cleanHash}^{commit}`], repoRoot);
  if (!verifyRes.ok) {
    return { ok: false, error: 'Checkpoint tidak ditemukan di repository ini.' };
  }

  const shortHash = cleanHash.slice(0, 7);
  const backup = await createAutoBackupStash(repoRoot, `sebelum pulihkan checkpoint ${shortHash}`);
  if (!backup.ok) return backup;

  let applyRes = await runGit(['stash', 'apply', '--index', cleanHash], repoRoot, { timeout: 30000 });
  if (!applyRes.ok) {
    applyRes = await runGit(['stash', 'apply', cleanHash], repoRoot, { timeout: 30000 });
  }
  if (!applyRes.ok) {
    const backupNote = backup.created
      ? ' Perubahan sebelumnya tetap aman di Auto-Backup.'
      : '';
    return {
      ok: false,
      backupCreated: backup.created,
      backupHash: backup.stashHash || '',
      error: `${formatGitError(applyRes, 'Gagal memulihkan checkpoint (kemungkinan konflik dengan HEAD saat ini).')}${backupNote}`,
    };
  }

  return {
    ok: true,
    stashHash: cleanHash,
    backupCreated: backup.created,
    backupHash: backup.stashHash || '',
    message: backup.created
      ? `Checkpoint ${shortHash} dipulihkan (kondisi sebelumnya disimpan ke Auto-Backup).`
      : `Checkpoint ${shortHash} berhasil dipulihkan.`,
  };
}

async function deleteCheckpoint(cwd, { stashHash = '' } = {}) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const cleanHash = String(stashHash || '').trim();
  if (!COMMIT_HASH_RE.test(cleanHash)) {
    return { ok: false, error: 'Hash checkpoint tidak valid.' };
  }

  const listRes = await runGit(['stash', 'list', '--format=%H%x1f%gd'], repoRoot);
  if (!listRes.ok) {
    return { ok: false, error: formatGitError(listRes, 'Gagal membaca daftar checkpoint.') };
  }

  let matchedRef = '';
  for (const line of listRes.stdout.trim().split(/\r?\n/)) {
    const [h, ref] = line.split('\x1f');
    if (h && h.trim().toLowerCase().startsWith(cleanHash.toLowerCase())) {
      matchedRef = (ref || '').trim();
      break;
    }
  }
  if (!matchedRef) {
    return { ok: false, error: 'Checkpoint sudah tidak ada di daftar stash.' };
  }

  const dropRes = await runGit(['stash', 'drop', matchedRef], repoRoot, { timeout: 15000 });
  if (!dropRes.ok) {
    return { ok: false, error: formatGitError(dropRes, 'Gagal menghapus checkpoint.') };
  }
  return { ok: true, message: `Checkpoint ${cleanHash.slice(0, 7)} dihapus.` };
}

async function rollbackToCommit(cwd, { commitHash = '', mode = 'restore' } = {}) {
  const root = await resolveRepoRoot(cwd);
  if (!root.ok) return root;
  const { repoRoot } = root;

  const cleanHash = String(commitHash || '').trim();
  if (!COMMIT_HASH_RE.test(cleanHash)) {
    return { ok: false, error: 'Hash commit tidak valid.' };
  }

  const verifyRes = await runGit(['rev-parse', '--verify', `${cleanHash}^{commit}`], repoRoot);
  if (!verifyRes.ok) {
    return { ok: false, error: 'Commit tujuan tidak ditemukan.' };
  }
  const fullTargetHash = verifyRes.stdout.trim();
  const shortTarget = fullTargetHash.slice(0, 7);

  const prevHeadRes = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
  const prevHead = prevHeadRes.ok ? prevHeadRes.stdout.trim() : '';

  const backup = await createAutoBackupStash(repoRoot, `sebelum rollback ke ${shortTarget}`);
  if (!backup.ok) return backup;

  if (mode === 'reset') {
    const resetRes = await runGit(['reset', '--hard', fullTargetHash], repoRoot, { timeout: 30000 });
    if (!resetRes.ok) {
      return {
        ok: false,
        backupCreated: backup.created,
        error: formatGitError(resetRes, 'Gagal melakukan git reset.'),
      };
    }
    return {
      ok: true,
      mode: 'reset',
      commitHash: fullTargetHash,
      shortHash: shortTarget,
      prevHead,
      backupCreated: backup.created,
      backupHash: backup.stashHash || '',
      message: backup.created
        ? `Branch di-reset ke ${shortTarget} (perubahan sebelumnya aman di Auto-Backup).`
        : `Branch berhasil di-reset ke commit ${shortTarget}.`,
    };
  }

  // Default mode: 'restore' (non-destructive file restore; preserves Git history)
  const readTreeRes = await runGit(['read-tree', '--reset', '-u', fullTargetHash], repoRoot, { timeout: 30000 });
  if (!readTreeRes.ok) {
    return {
      ok: false,
      backupCreated: backup.created,
      error: formatGitError(readTreeRes, 'Gagal memulihkan isi file dari commit tujuan.'),
    };
  }
  if (prevHead) {
    await runGit(['reset', '--mixed', prevHead], repoRoot, { timeout: 20000 });
  }

  return {
    ok: true,
    mode: 'restore',
    commitHash: fullTargetHash,
    shortHash: shortTarget,
    prevHead,
    backupCreated: backup.created,
    backupHash: backup.stashHash || '',
    message: backup.created
      ? `Isi file dikembalikan ke commit ${shortTarget} (perubahan sebelumnya aman di Auto-Backup).`
      : `Isi file berhasil dikembalikan ke commit ${shortTarget}.`,
  };
}

module.exports = {
  getGitChanges,
  getFileDiff,
  stageGitFile,
  unstageGitFile,
  stageAllGitFiles,
  unstageAllGitFiles,
  discardGitFile,
  generateCommitMessage,
  commitGitChanges,
  pushGitChanges,
  getRepoHeadInfo,
  getRollbackHistory,
  getRollbackPreview,
  createCheckpoint,
  restoreCheckpoint,
  deleteCheckpoint,
  rollbackToCommit,
};
