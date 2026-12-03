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
      ['-c', 'core.quotepath=false', ...args],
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

  const diffArgs = stagedFiles.length > 0
    ? ['diff', '--cached', '--no-color', '-U0']
    : ['diff', 'HEAD', '--no-color', '-U0'];
  const diffRes = await runGit(diffArgs, repoRoot, { maxBuffer: 2 * 1024 * 1024, timeout: 10000 });
  const diffText = (diffRes.ok ? diffRes.stdout : '').slice(0, 60000);

  // Determine commit type
  const exts = targetFiles.map((f) => path.extname(f.path).toLowerCase());
  const allDocs = targetFiles.every((f) => /\.(md|txt|rst)$/i.test(f.path) || /^readme|license/i.test(path.basename(f.path)));
  const allStyle = targetFiles.every((f) => /\.(css|scss|less)$/i.test(f.path));
  const allConfig = targetFiles.every((f) => /(package(-lock)?\.json|\.gitignore|\.env|tsconfig|eslint|prettier|config\.js)$/i.test(f.path));
  const allDeleted = targetFiles.every((f) => f.status === 'D');
  const hasNewFiles = targetFiles.some((f) => f.status === 'A' || f.status === 'U');

  let addedLines = 0;
  let removedLines = 0;
  let fixSignals = 0;
  const addedSymbols = [];
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      addedLines++;
      if (/\b(fix|bug|error|catch|fallback|guard|clamp|null|undefined|retry|prevent)\b/i.test(line)) {
        fixSignals++;
      }
      const fnMatch = line.match(/^\+\s*(?:async\s+)?(?:function\s+([A-Za-z_]\w*)|(?:const|let)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?\()/);
      if (fnMatch) {
        const sym = fnMatch[1] || fnMatch[2];
        if (sym && sym.length > 3 && !addedSymbols.includes(sym)) addedSymbols.push(sym);
      }
    } else if (line.startsWith('-')) {
      removedLines++;
    }
  }

  let type = 'chore';
  if (allDocs) type = 'docs';
  else if (allStyle) type = 'style';
  else if (allConfig) type = 'chore';
  else if (allDeleted) type = 'chore';
  else if (hasNewFiles || (addedLines > removedLines * 1.6 && addedLines >= 15)) type = 'feat';
  else if (fixSignals >= 2 && addedLines <= 60) type = 'fix';
  else if (removedLines > addedLines * 1.3 && removedLines >= 15) type = 'refactor';
  else type = 'feat';

  // Determine scope from common top-level directory or single file
  const dirs = new Set(targetFiles.map((f) => {
    const parts = f.path.replace(/\\/g, '/').split('/');
    return parts.length > 1 ? parts[0] : '';
  }).filter(Boolean));
  let scope = '';
  if (dirs.size === 1) {
    scope = [...dirs][0];
  } else if (targetFiles.length === 1) {
    scope = path.basename(targetFiles[0].path, exts[0] || '');
  }
  scope = scope.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();

  // Build concise human-readable description
  const baseNames = [...new Set(targetFiles.map((f) => path.basename(f.path, path.extname(f.path))))];
  let verb = 'update';
  if (allDeleted) verb = 'remove';
  else if (targetFiles.every((f) => f.status === 'A' || f.status === 'U')) verb = 'add';
  else if (type === 'fix') verb = 'fix';
  else if (type === 'refactor') verb = 'refactor';
  else if (type === 'feat' && baseNames.length === 1 && addedSymbols.length > 0 && addedLines > removedLines * 2) verb = 'add';

  let subject = '';
  if (baseNames.length === 1) {
    const targetName = baseNames[0];
    if (addedSymbols.length > 0 && addedSymbols.length <= 2) {
      subject = `${verb} ${addedSymbols.join(' and ')} in ${targetName}`;
    } else {
      subject = `${verb} ${targetName}`;
    }
  } else if (baseNames.length <= 3) {
    subject = `${verb} ${baseNames.slice(0, -1).join(', ')} and ${baseNames[baseNames.length - 1]}`;
  } else {
    subject = `${verb} ${baseNames.slice(0, 2).join(', ')} and ${baseNames.length - 2} other files`;
  }

  const prefix = scope ? `${type}(${scope})` : type;
  const message = `${prefix}: ${subject}`.slice(0, 72);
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
