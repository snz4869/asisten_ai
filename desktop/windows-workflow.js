const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WORKFLOW_WIN_PS = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;
using System.Runtime.InteropServices;

public class MikuWindowLayout {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr val);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int pvAttribute, int cbAttribute);

  public class WinInfo {
    public long Hwnd;
    public uint Pid;
    public string Title;
    public string ClassName;
    public int X;
    public int Y;
    public int Width;
    public int Height;
    public bool Maximized;
    public bool Minimized;
  }

  public static List<WinInfo> ListTopLevel() {
    var list = new List<WinInfo>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) != IntPtr.Zero) return true; // GW_OWNER != 0 -> owned popup/dialog
      int exStyle = GetWindowLong(h, -20);
      if ((exStyle & 0x00000080) != 0) return true; // WS_EX_TOOLWINDOW
      int cloaked = 0;
      try { DwmGetWindowAttribute(h, 14, out cloaked, 4); } catch {}
      if (cloaked != 0) return true;

      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      var titleSb = new StringBuilder(len + 2);
      GetWindowText(h, titleSb, titleSb.Capacity);
      string title = titleSb.ToString().Trim();
      if (string.IsNullOrEmpty(title)) return true;

      var clsSb = new StringBuilder(128);
      GetClassName(h, clsSb, 128);
      string cls = clsSb.ToString();
      if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Windows.UI.Core.CoreWindow") return true;

      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left;
      int hgt = r.Bottom - r.Top;
      bool minimized = IsIconic(h);
      if (!minimized && (w < 120 || hgt < 80)) return true;

      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      list.Add(new WinInfo {
        Hwnd = h.ToInt64(),
        Pid = pid,
        Title = title,
        ClassName = cls,
        X = r.Left,
        Y = r.Top,
        Width = w,
        Height = hgt,
        Maximized = IsZoomed(h),
        Minimized = minimized,
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@

try { [MikuWindowLayout]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch {}

$rawIn = [Console]::In.ReadToEnd()
$req = $rawIn | ConvertFrom-Json

function Send-Out($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
}

$excludeSet = New-Object 'System.Collections.Generic.HashSet[int]'
if ($req.excludePids) {
  foreach ($ep in $req.excludePids) { [void]$excludeSet.Add([int]$ep) }
}

$procCache = @{}
function Get-ProcName($pidVal) {
  if ($procCache.ContainsKey($pidVal)) { return $procCache[$pidVal] }
  $name = ''
  try {
    $p = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
    if ($p) { $name = [string]$p.ProcessName }
  } catch {}
  $procCache[$pidVal] = $name
  return $name
}

if ($req.op -eq 'capture') {
  $rawWins = [MikuWindowLayout]::ListTopLevel()
  $out = @()
  foreach ($w in $rawWins) {
    if ($excludeSet.Contains([int]$w.Pid)) { continue }
    if ($w.Minimized) { continue }
    $pName = Get-ProcName $w.Pid
    if (-not $pName) { continue }
    if ($w.Title -like 'MIKU_CMD_*' -or $w.Title -eq 'MIKU Fallback CMD') { continue }
    $out += @{
      processName = $pName
      title = $w.Title.Substring(0, [Math]::Min(120, $w.Title.Length))
      className = $w.ClassName
      x = $w.X
      y = $w.Y
      width = $w.Width
      height = $w.Height
      maximized = [bool]$w.Maximized
    }
  }
  Send-Out @{ ok = $true; windows = $out }
  exit 0
}

if ($req.op -eq 'apply') {
  $targets = @($req.windows)
  $rawWins = [MikuWindowLayout]::ListTopLevel()
  $live = @()
  foreach ($w in $rawWins) {
    if ($excludeSet.Contains([int]$w.Pid)) { continue }
    $pName = Get-ProcName $w.Pid
    if (-not $pName) { continue }
    $live += [PSCustomObject]@{
      Hwnd = $w.Hwnd
      ProcessName = $pName
      Title = $w.Title
      Used = $false
    }
  }

  $restored = 0
  $SW_RESTORE = 9
  $SW_MAXIMIZE = 3
  $SWP_NOZORDER = 0x0004
  $SWP_NOACTIVATE = 0x0010

  foreach ($t in $targets) {
    $tProc = ([string]$t.processName).ToLowerInvariant()
    $tTitle = ([string]$t.title).ToLowerInvariant()

    # Prefer exact process + closest title match, then any unused window of same process
    $match = $null
    $bestScore = -1
    foreach ($lw in $live) {
      if ($lw.Used) { continue }
      if ($lw.ProcessName.ToLowerInvariant() -ne $tProc) { continue }
      $score = 1
      $lt = $lw.Title.ToLowerInvariant()
      if ($lt -eq $tTitle) { $score = 100 }
      elseif ($tTitle.Length -ge 4 -and $lt.Contains($tTitle.Substring(0, [Math]::Min(24, $tTitle.Length)))) { $score = 50 }
      if ($score -gt $bestScore) {
        $bestScore = $score
        $match = $lw
      }
    }

    if ($null -eq $match) { continue }
    $match.Used = $true
    $ptr = [IntPtr]::new([Int64]$match.Hwnd)

    [MikuWindowLayout]::ShowWindow($ptr, $SW_RESTORE) | Out-Null
    [MikuWindowLayout]::SetWindowPos($ptr, [IntPtr]::Zero, [int]$t.x, [int]$t.y, [Math]::Max(160, [int]$t.width), [Math]::Max(120, [int]$t.height), $SWP_NOZORDER -bor $SWP_NOACTIVATE) | Out-Null
    if ([bool]$t.maximized) {
      [MikuWindowLayout]::ShowWindow($ptr, $SW_MAXIMIZE) | Out-Null
    }
    $restored += 1
  }

  Send-Out @{ ok = $true; restoredCount = $restored; totalCount = $targets.Count }
  exit 0
}

Send-Out @{ ok = $false; error = 'Operasi tidak dikenali.' }
`;

function ensureHelperScript() {
  const hash = crypto.createHash('sha1').update(WORKFLOW_WIN_PS).digest('hex').slice(0, 12);
  const scriptPath = path.join(os.tmpdir(), `miku-window-layout-${hash}.ps1`);
  if (!fs.existsSync(scriptPath)) {
    fs.writeFileSync(scriptPath, WORKFLOW_WIN_PS, 'utf8');
  }
  return scriptPath;
}

function runLayoutHelper(payload, timeoutMs = 12000) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'Workspace Window Presets hanya didukung di Windows.' });
  }
  let scriptPath;
  try {
    scriptPath = ensureHelperScript();
  } catch (err) {
    return Promise.resolve({ ok: false, error: `Gagal menulis helper layout: ${err.message}` });
  }

  return new Promise((resolve) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const raw = String(stdout || '').trim();
        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith('{')) {
            try {
              return resolve(JSON.parse(lines[i]));
            } catch (_) {}
          }
        }
        const errMsg = String(stderr || (err && err.message) || 'Gagal membaca layout jendela.').trim();
        resolve({ ok: false, error: errMsg.split(/\r?\n/)[0] });
      }
    );
    try {
      child.stdin.end(JSON.stringify(payload), 'utf8');
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

async function captureDesktopWindows({ excludePids = [] } = {}) {
  return runLayoutHelper({ op: 'capture', excludePids });
}

async function applyWindowPreset(windows, { excludePids = [] } = {}) {
  return runLayoutHelper({
    op: 'apply',
    windows: Array.isArray(windows) ? windows : [],
    excludePids,
  });
}

module.exports = {
  captureDesktopWindows,
  applyWindowPreset,
};
