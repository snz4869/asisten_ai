const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeHelperScript } = require('./helper-script');

// Persistent PowerShell + Win32 helper: 0 C++ compile, <2ms move/show/hide after first launch.
const PS_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;

public class MikuWin32 {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr val);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr")] public static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool ShowScrollBar(IntPtr hWnd, int wBar, bool bShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool InvalidateRect(IntPtr hWnd, IntPtr lpRect, bool bErase);
  [DllImport("uxtheme.dll", CharSet = CharSet.Unicode)] public static extern int SetWindowTheme(IntPtr hWnd, string pszSubAppName, string pszSubIdList);

  public static void SetOwner(IntPtr hWnd, IntPtr owner) {
    if (hWnd == IntPtr.Zero || owner == IntPtr.Zero) return;
    if (IntPtr.Size == 8) SetWindowLongPtr64(hWnd, -8, owner);
    else SetWindowLong(hWnd, -8, owner.ToInt32());
  }

  public static bool HideScrollbarsIfNeeded(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    RECT wr, cr;
    if (!GetWindowRect(hWnd, out wr) || !GetClientRect(hWnd, out cr)) return false;
    int ww = wr.Right - wr.Left, wh = wr.Bottom - wr.Top;
    int cw = cr.Right - cr.Left, ch = cr.Bottom - cr.Top;
    int style = GetWindowLong(hWnd, -16);
    const int scrollMask = 0x00200000 | 0x00100000;
    if ((style & scrollMask) == 0 && cw >= ww && ch >= wh) return false;
    if ((style & scrollMask) != 0) SetWindowLong(hWnd, -16, style & ~scrollMask);
    ShowScrollBar(hWnd, 3, false);
    // SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
    SetWindowPos(hWnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020);
    return true;
  }

  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] public struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct CSBIEX {
    public uint cbSize; public COORD dwSize; public COORD dwCursorPosition; public ushort wAttributes;
    public SMALL_RECT srWindow; public COORD dwMaximumWindowSize; public ushort wPopupAttributes;
    public int bFullscreenSupported;
    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public uint[] ColorTable;
  }
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool GetConsoleScreenBufferInfoEx(IntPtr h, ref CSBIEX info);
  [DllImport("kernel32.dll")] public static extern bool SetConsoleScreenBufferInfoEx(IntPtr h, ref CSBIEX info);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

  // Re-enable QuickEdit mode on CONIN$ so mouse drag selects/blocks text & Enter/right-click copies
  // without disabling ENABLE_VIRTUAL_TERMINAL_INPUT needed by AGY TUI.
  public static bool EnableQuickEdit(uint pid) {
    FreeConsole();
    if (!AttachConsole(pid)) return false;
    try {
      IntPtr h = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h == new IntPtr(-1)) return false;
      try {
        uint mode = 0;
        if (!GetConsoleMode(h, out mode)) return false;
        const uint ENABLE_QUICK_EDIT_MODE = 0x0040;
        const uint ENABLE_EXTENDED_FLAGS = 0x0080;
        uint next = (mode | ENABLE_QUICK_EDIT_MODE | ENABLE_EXTENDED_FLAGS);
        return SetConsoleMode(h, next);
      } finally { CloseHandle(h); }
    } finally { FreeConsole(); }
  }

  // Recolor the 16-color console palette of the console that 'pid' is attached to.
  public static bool ApplyPalette(uint pid, uint[] colors) {
    FreeConsole();
    if (!AttachConsole(pid)) return false;
    try {
      IntPtr h = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h == new IntPtr(-1)) return false;
      try {
        var info = new CSBIEX();
        info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
        if (!GetConsoleScreenBufferInfoEx(h, ref info)) return false;
        for (int i = 0; i < 16 && i < colors.Length; i++) info.ColorTable[i] = colors[i];
        info.wAttributes = 0x0007;
        info.wPopupAttributes = 0x8E;
        // Known quirk: Set* treats srWindow as exclusive, so it would shrink by 1 row/col.
        info.srWindow.Right++; info.srWindow.Bottom++;
        return SetConsoleScreenBufferInfoEx(h, ref info);
      } finally { CloseHandle(h); }
    } finally { FreeConsole(); }
  }

  public static IntPtr FindConsoleByTag(string tag) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.ToString().IndexOf(tag, StringComparison.Ordinal) >= 0) {
        var cs = new StringBuilder(64);
        GetClassName(h, cs, 64);
        if (cs.ToString() == "ConsoleWindowClass") {
          found = h;
          return false;
        }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static bool SendTextToConsole(IntPtr hWnd, string text, bool submit) {
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    const uint WM_CHAR = 0x0102;
    const uint WM_KEYDOWN = 0x0100;
    const uint WM_KEYUP = 0x0101;
    if (!string.IsNullOrEmpty(text)) {
      foreach (char ch in text) {
        if (ch == '\\r') continue;
        if (ch == '\\n') {
          PostMessage(hWnd, WM_KEYDOWN, (IntPtr)0x0D, IntPtr.Zero);
          PostMessage(hWnd, WM_KEYUP, (IntPtr)0x0D, IntPtr.Zero);
        } else {
          PostMessage(hWnd, WM_CHAR, (IntPtr)ch, IntPtr.Zero);
        }
      }
    }
    if (submit) {
      PostMessage(hWnd, WM_KEYDOWN, (IntPtr)0x0D, IntPtr.Zero);
      PostMessage(hWnd, WM_KEYUP, (IntPtr)0x0D, IntPtr.Zero);
    }
    return true;
  }

  public static bool PasteToConsole(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    const uint WM_COMMAND = 0x0111;
    const int ID_CONSOLE_PASTE = 0xFFF1;
    return PostMessage(hWnd, WM_COMMAND, (IntPtr)ID_CONSOLE_PASTE, IntPtr.Zero);
  }
}

// Event-driven focus-scoped Ctrl+V paste bridge for conhost.exe (NO global keyboard hook).
// Registers Ctrl+V ONLY while Mini CMD conhost window is foreground; unregisters immediately on blur.
public class MikuPasteBridge {
  public delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct MSG {
    public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam;
    public uint time; public POINT pt;
  }

  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmod, WinEventDelegate proc, uint idProcess, uint idThread, uint dwFlags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hWinEventHook);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint min, uint max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG lpMsg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG lpMsg);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  const int HOTKEY_PASTE_ID = 0x4D56;
  const uint MOD_CONTROL = 0x0002;
  const uint MOD_NOREPEAT = 0x4000;
  const uint VK_V = 0x56;
  const uint WM_HOTKEY = 0x0312;
  const uint WM_QUIT = 0x0012;
  const uint WM_APP_SYNC = 0x8001;
  const uint WM_COMMAND = 0x0111;
  const uint WM_CHAR = 0x0102;
  const uint CF_UNICODETEXT = 13;
  const uint EVENT_SYSTEM_FOREGROUND = 0x0003;

  static readonly object _lock = new object();
  static IntPtr _targetHwnd = IntPtr.Zero;
  static uint _threadId = 0;
  static bool _hotkeyRegistered = false;
  static WinEventDelegate _winEventCb = null;

  public static void SetTarget(IntPtr hWnd) {
    lock (_lock) {
      _targetHwnd = hWnd;
      if (_threadId == 0 && hWnd != IntPtr.Zero) {
        var readyEvt = new ManualResetEventSlim(false);
        var th = new Thread(() => RunLoop(readyEvt));
        th.IsBackground = true;
        th.SetApartmentState(ApartmentState.STA);
        th.Start();
        readyEvt.Wait(2000);
      }
      if (_threadId != 0) {
        PostThreadMessage(_threadId, WM_APP_SYNC, IntPtr.Zero, IntPtr.Zero);
      }
    }
  }

  public static void Stop() {
    lock (_lock) {
      _targetHwnd = IntPtr.Zero;
      if (_threadId != 0) {
        PostThreadMessage(_threadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
        _threadId = 0;
      }
    }
  }

  static void SyncHotkey() {
    IntPtr target = _targetHwnd;
    bool shouldReg = target != IntPtr.Zero && IsWindow(target) && GetForegroundWindow() == target;
    if (shouldReg && !_hotkeyRegistered) {
      _hotkeyRegistered = RegisterHotKey(IntPtr.Zero, HOTKEY_PASTE_ID, MOD_CONTROL | MOD_NOREPEAT, VK_V);
    } else if (!shouldReg && _hotkeyRegistered) {
      UnregisterHotKey(IntPtr.Zero, HOTKEY_PASTE_ID);
      _hotkeyRegistered = false;
    }
  }

  static void RunLoop(ManualResetEventSlim readyEvt) {
    _threadId = GetCurrentThreadId();
    _winEventCb = new WinEventDelegate((hook, ev, hwnd, idObj, idChild, evThread, evTime) => {
      SyncHotkey();
    });
    IntPtr hookHandle = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, _winEventCb, 0, 0, 0);
    SyncHotkey();
    readyEvt.Set();

    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
      if (msg.message == WM_APP_SYNC) {
        SyncHotkey();
      } else if (msg.message == WM_HOTKEY && msg.wParam.ToInt32() == HOTKEY_PASTE_ID) {
        IntPtr target = _targetHwnd;
        if (target != IntPtr.Zero && IsWindow(target) && GetForegroundWindow() == target) {
          if (IsClipboardFormatAvailable(CF_UNICODETEXT)) {
            PostMessage(target, WM_COMMAND, (IntPtr)0xFFF1, IntPtr.Zero);
          } else {
            // Clipboard has non-text (e.g. image): forward Ctrl+V (0x16) to AGY CLI
            PostMessage(target, WM_CHAR, (IntPtr)0x16, IntPtr.Zero);
          }
        } else {
          SyncHotkey();
        }
      } else {
        TranslateMessage(ref msg);
        DispatchMessage(ref msg);
      }
    }

    if (_hotkeyRegistered) {
      UnregisterHotKey(IntPtr.Zero, HOTKEY_PASTE_ID);
      _hotkeyRegistered = false;
    }
    if (hookHandle != IntPtr.Zero) UnhookWinEvent(hookHandle);
  }
}
'@

[MikuWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$GWL_STYLE = -16
$GWL_EXSTYLE = -20
$WS_CAPTION = 0x00C00000
$WS_THICKFRAME = 0x00040000
$WS_MINIMIZEBOX = 0x00020000
$WS_MAXIMIZEBOX = 0x00010000
$WS_SYSMENU = 0x00080000
$WS_BORDER = 0x00800000
$WS_VSCROLL = 0x00200000
$WS_HSCROLL = 0x00100000
$WS_EX_TOOLWINDOW = 0x00000080
$WS_EX_APPWINDOW = 0x00040000
$HWND_TOPMOST = [IntPtr](-1)
$HWND_NOTOPMOST = [IntPtr](-2)
$SWP_NOACTIVATE = 0x0010
$SWP_FRAMECHANGED = 0x0020
$SWP_SHOWWINDOW = 0x0040
$SWP_NOMOVE = 0x0002
$SWP_NOSIZE = 0x0001
$SW_HIDE = 0
$SW_SHOW = 5
$WM_CLOSE = 0x0010

$script:hwnd = [IntPtr]::Zero
$script:conPid = 0
$script:hostPid = 0

function Send-Resp($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

function Close-Current() {
  try {
    [MikuPasteBridge]::SetTarget([IntPtr]::Zero)
    if ($script:hwnd -ne [IntPtr]::Zero -and [MikuWin32]::IsWindow($script:hwnd)) {
      [MikuWin32]::PostMessage($script:hwnd, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    }
    if ($script:conPid -gt 0) {
      Stop-Process -Id $script:conPid -Force -ErrorAction SilentlyContinue
    }
  } catch {}
  $script:hwnd = [IntPtr]::Zero
  $script:conPid = 0
  $script:hostPid = 0
}

function Enable-QuickEditMode() {
  if ($script:hwnd -eq [IntPtr]::Zero) { return $false }
  $ok = $false
  if ($script:conPid -gt 0) { $ok = [MikuWin32]::EnableQuickEdit([uint32]$script:conPid) }
  if (-not $ok -and $script:hostPid -gt 0) {
    $kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($script:hostPid)" -ErrorAction SilentlyContinue
    foreach ($k in $kids) {
      if ([MikuWin32]::EnableQuickEdit([uint32]$k.ProcessId)) { $ok = $true; break }
    }
  }
  return $ok
}

function Hide-Scrollbars($h) {
  if ($h -eq [IntPtr]::Zero) { return }
  [MikuWin32]::HideScrollbarsIfNeeded($h) | Out-Null
}

function Apply-DockStyle($h, $ownerHwnd) {
  [MikuWin32]::ShowWindow($h, $SW_HIDE) | Out-Null
  $style = [MikuWin32]::GetWindowLong($h, $GWL_STYLE)
  $mask = $WS_CAPTION -bor $WS_THICKFRAME -bor $WS_MINIMIZEBOX -bor $WS_MAXIMIZEBOX -bor $WS_SYSMENU -bor $WS_BORDER -bor $WS_VSCROLL -bor $WS_HSCROLL
  $newStyle = $style -band (-bnot $mask)
  [MikuWin32]::SetWindowLong($h, $GWL_STYLE, $newStyle) | Out-Null

  $ex = [MikuWin32]::GetWindowLong($h, $GWL_EXSTYLE)
  $newEx = ($ex -band (-bnot $WS_EX_APPWINDOW)) -bor $WS_EX_TOOLWINDOW
  [MikuWin32]::SetWindowLong($h, $GWL_EXSTYLE, $newEx) | Out-Null

  $dark = 1
  try { [MikuWin32]::DwmSetWindowAttribute($h, 20, [ref]$dark, 4) | Out-Null } catch {}
  try { [MikuWin32]::SetWindowTheme($h, 'DarkMode_Explorer', $null) | Out-Null } catch {}
  [MikuWin32]::ShowScrollBar($h, 3, $false) | Out-Null

  if ($ownerHwnd) {
    try {
      $ownPtr = [IntPtr]::new([Int64]::Parse([string]$ownerHwnd))
      if ($ownPtr -ne [IntPtr]::Zero) { [MikuWin32]::SetOwner($h, $ownPtr) }
    } catch {}
  }
}

function Apply-Theme($cmd) {
  if (-not $cmd.palette -or $script:hwnd -eq [IntPtr]::Zero) { return $false }
  $colors = [uint32[]]@($cmd.palette)
  $ok = $false
  if ($script:conPid -gt 0) { $ok = [MikuWin32]::ApplyPalette([uint32]$script:conPid, $colors) }
  if (-not $ok -and $script:hostPid -gt 0) {
    # Fallback: attach via the cmd.exe child of our conhost
    $kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($script:hostPid)" -ErrorAction SilentlyContinue
    foreach ($k in $kids) {
      if ([MikuWin32]::ApplyPalette([uint32]$k.ProcessId, $colors)) { $ok = $true; break }
    }
  }
  if ($null -ne $cmd.border) {
    $b = [int]$cmd.border
    try { [MikuWin32]::DwmSetWindowAttribute($script:hwnd, 34, [ref]$b, 4) | Out-Null } catch {}
  }
  Hide-Scrollbars $script:hwnd
  [MikuWin32]::InvalidateRect($script:hwnd, [IntPtr]::Zero, $true) | Out-Null
  return $ok
}

Send-Resp @{ ready = $true }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }

  try {
    $cmd = $line | ConvertFrom-Json
  } catch {
    continue
  }

  $op = $cmd.op
  $id = $cmd.id

  try {
    if ($op -eq 'open') {
      Close-Current
      $tag = $cmd.tag
      $cwd = $cmd.cwd
      $agy = ([string]$cmd.agy).Trim().Trim('"')
      $env:MIKU_IN_MINI_CMD = '1'
      $env:MIKU_CMD_AGY = $agy
      $env:MIKU_CMD_AGY_Q = if ($agy) { '"' + $agy + '"' } else { '' }
      $autoYesFlag = if ($cmd.autoYes) { ' --dangerously-skip-permissions' } else { '' }
      $remoteControlFlag = if ($cmd.remoteControl) { ' --remote-control' } else { '' }
      $modeFlag = ''
      if ($cmd.agyMode -and (@('auto', 'plan', 'accept-edits') -contains [string]$cmd.agyMode)) {
        $modeFlag = ' --mode ' + [string]$cmd.agyMode
      }
      $effortFlag = ''
      if ($cmd.agyEffort -and (@('low', 'medium', 'high', 'xhigh', 'max') -contains [string]$cmd.agyEffort)) {
        $effortFlag = ' --effort ' + [string]$cmd.agyEffort
      }
      $resumeFlag = ''
      if ($cmd.resumeConversationId -and ([string]$cmd.resumeConversationId -match '^[A-Za-z0-9_-]{8,128}$')) {
        $resumeFlag = ' --conversation ' + [string]$cmd.resumeConversationId
      } elseif ($cmd.continueLast) {
        $resumeFlag = ' --continue'
      }

      $cmdArgs = if ($agy) {
        'cmd.exe /k "title ' + $tag + ' & call %MIKU_CMD_AGY_Q%' + $autoYesFlag + $remoteControlFlag + $modeFlag + $effortFlag + $resumeFlag + '"'
      } else {
        'cmd.exe /k "title ' + $tag + '"'
      }

      $spParams = @{ FilePath = 'conhost.exe'; ArgumentList = $cmdArgs; PassThru = $true }
      if ($cwd -and (Test-Path $cwd)) { $spParams.WorkingDirectory = $cwd }
      $proc = Start-Process @spParams

      $h = [IntPtr]::Zero
      for ($i = 0; $i -lt 60; $i++) {
        $h = [MikuWin32]::FindConsoleByTag($tag)
        if ($h -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 50
      }

      if ($h -eq [IntPtr]::Zero) {
        if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
        Send-Resp @{ id = $id; ok = $false; error = 'Gagal menemukan jendela CMD.' }
        continue
      }

      $script:hwnd = $h
      $winPid = [uint32]0
      [MikuWin32]::GetWindowThreadProcessId($h, [ref]$winPid) | Out-Null
      $script:conPid = if ($winPid -gt 0) { [int]$winPid } elseif ($proc) { $proc.Id } else { 0 }
      $script:hostPid = if ($proc) { $proc.Id } else { 0 }

      Apply-DockStyle $h $cmd.ownerHwnd
      $themed = $false
      try { $themed = [bool](Apply-Theme $cmd) } catch {}
      $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
      $flags = $SWP_FRAMECHANGED -bor $SWP_SHOWWINDOW
      [MikuWin32]::SetWindowPos($h, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $flags) | Out-Null
      Hide-Scrollbars $h
      [MikuWin32]::SetForegroundWindow($h) | Out-Null
      try { [MikuPasteBridge]::SetTarget($h) } catch {}
      try { Enable-QuickEditMode | Out-Null } catch {}
      Send-Resp @{ id = $id; ok = $true; hwnd = $h.ToInt64(); pid = $script:conPid; themed = $themed }
    }
    elseif ($op -eq 'move') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      if ($alive) {
        $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
        $flags = $SWP_NOACTIVATE
        if ($cmd.show) { $flags = $flags -bor $SWP_SHOWWINDOW }
        [MikuWin32]::SetWindowPos($script:hwnd, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $flags) | Out-Null
        Hide-Scrollbars $script:hwnd
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive }
    }
    elseif ($op -eq 'show') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      if ($alive) {
        $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
        [MikuWin32]::SetWindowPos($script:hwnd, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $SWP_SHOWWINDOW) | Out-Null
        Hide-Scrollbars $script:hwnd
        [MikuWin32]::ShowWindow($script:hwnd, $SW_SHOW) | Out-Null
        if ($cmd.focus) { [MikuWin32]::SetForegroundWindow($script:hwnd) | Out-Null }
        try { [MikuPasteBridge]::SetTarget($script:hwnd) } catch {}
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive }
    }
    elseif ($op -eq 'hide') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      if ($alive) {
        try { [MikuPasteBridge]::SetTarget([IntPtr]::Zero) } catch {}
        [MikuWin32]::ShowWindow($script:hwnd, $SW_HIDE) | Out-Null
      }
      Send-Resp @{ id = $id; ok = $true; alive = $alive }
    }
    elseif ($op -eq 'topmost') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      if ($alive) {
        $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
        [MikuWin32]::SetWindowPos($script:hwnd, $insertAfter, 0, 0, 0, 0, $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE) | Out-Null
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive }
    }
    elseif ($op -eq 'theme') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      $applied = $false
      if ($alive) { $applied = [bool](Apply-Theme $cmd) }
      Send-Resp @{ id = $id; ok = $alive; applied = $applied }
    }
    elseif ($op -eq 'ping') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      if ($alive) { Hide-Scrollbars $script:hwnd }
      Send-Resp @{ id = $id; ok = $true; alive = $alive }
    }
    elseif ($op -eq 'sendtext') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      $sent = $false
      if ($alive) {
        [MikuWin32]::SetForegroundWindow($script:hwnd) | Out-Null
        $sent = [bool]([MikuWin32]::SendTextToConsole($script:hwnd, [string]$cmd.text, [bool]$cmd.submit))
      }
      Send-Resp @{ id = $id; ok = $sent; alive = $alive }
    }
    elseif ($op -eq 'quickedit') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      $applied = $false
      if ($alive) { $applied = [bool](Enable-QuickEditMode) }
      Send-Resp @{ id = $id; ok = $alive; applied = $applied; alive = $alive }
    }
    elseif ($op -eq 'paste') {
      $alive = ($script:hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($script:hwnd)
      $pasted = $false
      if ($alive) {
        [MikuWin32]::SetForegroundWindow($script:hwnd) | Out-Null
        $pasted = [bool]([MikuWin32]::PasteToConsole($script:hwnd))
      }
      Send-Resp @{ id = $id; ok = $pasted; alive = $alive }
    }
    elseif ($op -eq 'close') {
      Close-Current
      Send-Resp @{ id = $id; ok = $true }
    }
    elseif ($op -eq 'quit') {
      try { [MikuPasteBridge]::Stop() } catch {}
      Close-Current
      break
    }
  } catch {
    Send-Resp @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
}
`;

// Console 16-color palettes (conhost order: black, dk blue, dk green, dk cyan, dk red, dk magenta,
// dk yellow, gray, dk gray, blue, green, cyan, red, magenta, yellow, white).
// Index 0 = background, 7 = default text. Mirrors the CSS themes in bubble.html.
const CONSOLE_THEMES = {
  mao: {
    border: '#F4BC66',
    palette: [
      '#1B1E42', '#4A6CC4', '#5FBF8F', '#4DB8E8', '#E0607A', '#B286E8', '#E8AE52', '#FAF6F0',
      '#8B92BC', '#7AB8FF', '#8CE8B2', '#8CD8FF', '#FF96AB', '#D5B3FF', '#F4BC66', '#FFFFFF',
    ],
  },
  miku: {
    border: '#00E8FF',
    palette: [
      '#0A1C2E', '#2563EB', '#34D399', '#00B8CC', '#F0507A', '#C04DDB', '#E0B040', '#E8F6FF',
      '#6B8CA8', '#60A5FA', '#6EE7B7', '#00E8FF', '#FF6B8E', '#FF5EC4', '#FFC94D', '#FFFFFF',
    ],
  },
};

// '#RRGGBB' -> Win32 COLORREF (0x00BBGGRR)
function toColorRef(hex) {
  const n = parseInt(hex.slice(1), 16);
  return ((n & 0xff) << 16) | (n & 0xff00) | ((n >> 16) & 0xff);
}

function themePayload(theme) {
  const t = CONSOLE_THEMES[theme] || CONSOLE_THEMES.mao;
  return { palette: t.palette.map(toColorRef), border: toColorRef(t.border) };
}

class MiniCmdController {
  constructor({ onExited } = {}) {
    this.onExited = onExited || (() => {});
    this.ps = null;
    this.readyPromise = null;
    this.pending = new Map();
    this.nextId = 1;
    this.hasSession = false;
    this.visible = false;
    this.cwd = '';
    this.autoYes = false;
    this.remoteControl = false;
    this.agyMode = '';
    this.agyEffort = '';
    this.pollTimer = null;
    this.quickEditTimers = [];
  }

  _clearQuickEditTimers() {
    for (const t of this.quickEditTimers) clearTimeout(t);
    this.quickEditTimers = [];
  }

  _scheduleQuickEdit() {
    this._clearQuickEditTimers();
    // Re-apply QuickEdit after AGY CLI finishes initializing its TUI console mode
    for (const delay of [1400, 3200, 6000]) {
      const t = setTimeout(() => {
        if (this.hasSession && this.ps) {
          this._send({ op: 'quickedit' }).catch(() => {});
        }
      }, delay);
      this.quickEditTimers.push(t);
    }
  }

  _ensureHelper() {
    if (this.ps && !this.ps.killed && this.readyPromise) return this.readyPromise;
    if (process.platform !== 'win32') {
      return Promise.reject(new Error('Mini CMD hanya didukung di Windows.'));
    }

    this.readyPromise = new Promise((resolve, reject) => {
      let scriptPath;
      try {
        scriptPath = writeHelperScript('minicmd-helper', PS_HELPER_SCRIPT);
      } catch (err) {
        return reject(new Error(`Gagal menulis helper script: ${err.message}`));
      }
      const ps = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-InputFormat', 'Text', '-OutputFormat', 'Text', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      this.ps = ps;

      let buf = '';
      let errBuf = '';
      let ready = false;
      const startTimeout = setTimeout(() => {
        if (!ready) {
          this.ps = null;
          this.readyPromise = null;
          try { if (!ps.killed) ps.kill(); } catch (_) {}
          reject(new Error('PowerShell helper timeout.'));
        }
      }, 15000);

      ps.stderr.setEncoding('utf8');
      ps.stderr.on('data', (chunk) => {
        errBuf = (errBuf + chunk).slice(-600);
      });

      ps.stdout.setEncoding('utf8');
      ps.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch (_) {
            continue;
          }
          if (!ready && msg.ready) {
            ready = true;
            clearTimeout(startTimeout);
            resolve();
            continue;
          }
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            p.resolve(msg);
          }
        }
      });

      ps.on('exit', () => {
        clearTimeout(startTimeout);
        this.ps = null;
        this.readyPromise = null;
        this.hasSession = false;
        this.visible = false;
        this._stopPolling();
        for (const [, p] of this.pending) p.resolve({ ok: false, error: 'Helper exited' });
        this.pending.clear();
        if (!ready) {
          const detail = errBuf.trim().split(/\r?\n/).slice(0, 3).join(' ').trim();
          reject(new Error(detail ? `PowerShell helper gagal dijalankan: ${detail}` : 'PowerShell helper gagal dijalankan.'));
        }
      });
    });

    return this.readyPromise;
  }

  async _send(payload) {
    try {
      await this._ensureHelper();
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'PowerShell helper gagal dijalankan.' };
    }
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          resolve({ ok: false, error: 'Timeout' });
        }
      }, 10000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
      });
      try {
        this.ps.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: err.message });
      }
    });
  }

  _startPolling() {
    this._stopPolling();
    this.pollTimer = setInterval(async () => {
      if (!this.hasSession || !this.ps) return;
      const res = await this._send({ op: 'ping' });
      if (this.hasSession && !res.alive) {
        this.hasSession = false;
        this.visible = false;
        this._stopPolling();
        this.onExited();
      }
    }, 1500);
  }

  _stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async open({
    cwd,
    agyPath,
    rect,
    topmost = true,
    restart = false,
    autoYes = false,
    remoteControl = false,
    agyMode = '',
    agyEffort = '',
    resumeConversationId = '',
    continueLast = false,
    theme = 'mao',
    ownerHwnd = '',
  }) {
    const themeChanged = Boolean(theme && theme !== this.theme);
    this.theme = theme;
    const resolvedCwd = cwd && fs.existsSync(cwd) ? cwd : path.resolve(__dirname, '..');
    const resolvedAutoYes = Boolean(autoYes);
    const resolvedRemoteControl = Boolean(remoteControl);
    const resolvedMode = ['auto', 'plan', 'accept-edits'].includes(agyMode) ? agyMode : '';
    const resolvedEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(agyEffort) ? agyEffort : '';
    if (
      this.hasSession &&
      !restart &&
      resolvedCwd === this.cwd &&
      resolvedAutoYes === this.autoYes &&
      resolvedRemoteControl === this.remoteControl &&
      resolvedMode === this.agyMode &&
      resolvedEffort === this.agyEffort
    ) {
      if (themeChanged) {
        await this._send({ op: 'theme', ...themePayload(theme) });
      }
      const shown = await this.show({ rect, topmost, focus: true });
      if (shown.alive) return shown;
    }

    const safeResumeId = typeof resumeConversationId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(resumeConversationId.trim())
      ? resumeConversationId.trim()
      : '';
    const tag = `MIKU_CMD_${crypto.randomBytes(4).toString('hex')}`;
    const res = await this._send({
      op: 'open',
      tag,
      cwd: resolvedCwd,
      agy: agyPath || '',
      autoYes: resolvedAutoYes,
      remoteControl: resolvedRemoteControl,
      agyMode: resolvedMode,
      agyEffort: resolvedEffort,
      resumeConversationId: safeResumeId,
      continueLast: Boolean(!safeResumeId && continueLast),
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      topmost: Boolean(topmost),
      ownerHwnd: ownerHwnd ? String(ownerHwnd) : '',
      ...themePayload(theme),
    });

    if (res.ok) {
      this.hasSession = true;
      this.visible = true;
      this.cwd = resolvedCwd;
      this.autoYes = resolvedAutoYes;
      this.remoteControl = resolvedRemoteControl;
      this.agyMode = resolvedMode;
      this.agyEffort = resolvedEffort;
      this._startPolling();
      this._scheduleQuickEdit();
    }
    return res;
  }

  async sendText(text, { submit = true } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false };
    return this._send({
      op: 'sendtext',
      text: String(text || ''),
      submit: Boolean(submit),
    });
  }

  async show({ rect, topmost = true, focus = true }) {
    if (!this.hasSession) return { ok: false, alive: false };
    const res = await this._send({
      op: 'show',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      topmost: Boolean(topmost),
      focus: Boolean(focus),
    });
    if (!res.alive) {
      this.hasSession = false;
      this.visible = false;
      this._stopPolling();
    } else {
      this.visible = true;
    }
    return res;
  }

  async move({ rect, topmost = true, show = false }) {
    if (!this.hasSession || (!this.visible && !show)) return { ok: false };
    return this._send({
      op: 'move',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      topmost: Boolean(topmost),
      show: Boolean(show),
    });
  }

  async hide() {
    this.visible = false;
    if (!this.hasSession || !this.ps) return { ok: true };
    return this._send({ op: 'hide' });
  }

  async setTopmost(topmost) {
    if (!this.hasSession || !this.ps) return { ok: true };
    return this._send({ op: 'topmost', topmost: Boolean(topmost) });
  }

  async setTheme(theme) {
    if (!theme || theme === this.theme) return { ok: true };
    this.theme = theme;
    if (!this.hasSession || !this.ps) return { ok: true };
    return this._send({ op: 'theme', ...themePayload(theme) });
  }

  async close() {
    this._stopPolling();
    this._clearQuickEditTimers();
    this.hasSession = false;
    this.visible = false;
    if (!this.ps) return;
    await this._send({ op: 'close' });
  }

  dispose() {
    this._stopPolling();
    this._clearQuickEditTimers();
    this.hasSession = false;
    this.visible = false;
    if (this.ps) {
      try {
        this.ps.stdin.write(JSON.stringify({ op: 'quit' }) + '\n');
      } catch (_) {}
      const proc = this.ps;
      this.ps = null;
      setTimeout(() => {
        try {
          if (!proc.killed) proc.kill();
        } catch (_) {}
      }, 400);
    }
  }
}

module.exports = { MiniCmdController };
