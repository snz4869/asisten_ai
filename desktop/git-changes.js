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

  const addRes = await runGit(['add', '-A'], repoRoot, { timeout: 30000 });
  if (!addRes.ok) {
    return {
      ok: false,
      stage: 'add',
      error: addRes.timedOut ? 'git add timeout.' : formatGitError(addRes, 'Gagal melakukan git add.'),
    };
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

module.exports = {
  getGitChanges,
  getFileDiff,
  commitGitChanges,
  pushGitChanges,
};
