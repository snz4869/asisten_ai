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
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;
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

  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] public struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }
  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  public struct CHAR_INFO {
    [FieldOffset(0)] public char UnicodeChar;
    [FieldOffset(2)] public ushort Attributes;
  }
  [StructLayout(LayoutKind.Sequential)] public struct CSBIEX {
    public uint cbSize; public COORD dwSize; public COORD dwCursorPosition; public ushort wAttributes;
    public SMALL_RECT srWindow; public COORD dwMaximumWindowSize; public ushort wPopupAttributes;
    public int bFullscreenSupported;
    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public uint[] ColorTable;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CONSOLE_FONT_INFOEX {
    public uint cbSize; public uint nFont; public COORD dwFontSize; public uint FontFamily; public uint FontWeight;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string FaceName;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct CONSOLE_SELECTION_INFO {
    public uint dwFlags; public COORD dwSelectionAnchor; public SMALL_RECT srSelection;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct CONSOLE_CURSOR_INFO {
    public uint dwSize; public bool bVisible;
  }
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool GetConsoleScreenBufferInfoEx(IntPtr h, ref CSBIEX info);
  [DllImport("kernel32.dll")] public static extern bool SetConsoleScreenBufferInfoEx(IntPtr h, ref CSBIEX info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool GetCurrentConsoleFontEx(IntPtr h, bool maxWin, ref CONSOLE_FONT_INFOEX info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SetCurrentConsoleFontEx(IntPtr h, bool maxWin, ref CONSOLE_FONT_INFOEX info);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleSelectionInfo(out CONSOLE_SELECTION_INFO info);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleCursorInfo(IntPtr h, out CONSOLE_CURSOR_INFO info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool ReadConsoleOutput(IntPtr h, [Out] CHAR_INFO[] buf, COORD bufSize, COORD bufCoord, ref SMALL_RECT readRegion);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool WriteConsoleOutputAttribute(IntPtr h, ushort[] attrs, uint len, COORD coord, out uint written);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleWindowInfo(IntPtr h, bool bAbsolute, ref SMALL_RECT rect);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

  static readonly object _consoleLock = new object();
  static int _clickMoveSeq = 0;

  public static int NextClickMoveSeq() {
    return Interlocked.Increment(ref _clickMoveSeq);
  }

  public static int ApplyFontSize(uint pid, IntPtr hWnd, short fontSize) {
    if (pid == 0) return -1;
    short clamped = fontSize < 10 ? (short)10 : (fontSize > 32 ? (short)32 : fontSize);
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return -1;
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return -1;
        try {
          var fi = new CONSOLE_FONT_INFOEX();
          fi.cbSize = (uint)Marshal.SizeOf(typeof(CONSOLE_FONT_INFOEX));
          if (!GetCurrentConsoleFontEx(hOut, false, ref fi)) return -1;
          fi.dwFontSize.X = 0;
          fi.dwFontSize.Y = clamped;
          if (!SetCurrentConsoleFontEx(hOut, false, ref fi)) return -1;
          var fiAfter = new CONSOLE_FONT_INFOEX();
          fiAfter.cbSize = (uint)Marshal.SizeOf(typeof(CONSOLE_FONT_INFOEX));
          if (GetCurrentConsoleFontEx(hOut, false, ref fiAfter) && fiAfter.dwFontSize.Y > 0) {
            clamped = fiAfter.dwFontSize.Y;
          }
        } finally { CloseHandle(hOut); }
      } finally { FreeConsole(); }
    }
    if (hWnd != IntPtr.Zero && IsWindow(hWnd)) {
      HideScrollbarsIfNeeded(hWnd);
      InvalidateRect(hWnd, IntPtr.Zero, true);
    }
    return clamped;
  }

  static List<string> ReadBufferLines(uint pid, int lastLines) {
    if (pid == 0) return new List<string>();
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return new List<string>();
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return new List<string>();
        try {
          var info = new CSBIEX();
          info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (!GetConsoleScreenBufferInfoEx(hOut, ref info)) return new List<string>();
          int width = info.dwSize.X;
          int maxRow = Math.Min(info.dwSize.Y - 1, Math.Max((int)info.dwCursorPosition.Y, (int)info.srWindow.Bottom));
          if (width <= 0 || maxRow < 0) return new List<string>();

          int chunkRows = Math.Max(1, Math.Min(64, 16000 / Math.Max(1, width)));
          var buf = new CHAR_INFO[width * chunkRows];
          var lines = new List<string>(maxRow + 1);
          var sb = new StringBuilder(width);
          for (int r = 0; r <= maxRow; r += chunkRows) {
            int rowsToRead = Math.Min(chunkRows, maxRow - r + 1);
            var region = new SMALL_RECT { Left = 0, Top = (short)r, Right = (short)(width - 1), Bottom = (short)(r + rowsToRead - 1) };
            if (!ReadConsoleOutput(hOut, buf, new COORD { X = (short)width, Y = (short)rowsToRead }, new COORD { X = 0, Y = 0 }, ref region)) {
              continue;
            }
            for (int y = 0; y < rowsToRead; y++) {
              int rowOff = y * width;
              sb.Length = 0;
              for (int c = 0; c < width; c++) {
                var cell = buf[rowOff + c];
                if ((cell.Attributes & 0x0200) != 0) continue;
                sb.Append(cell.UnicodeChar == '\\0' ? ' ' : cell.UnicodeChar);
              }
              lines.Add(sb.ToString().TrimEnd(' '));
            }
          }
          while (lines.Count > 0 && lines[lines.Count - 1].Length == 0) {
            lines.RemoveAt(lines.Count - 1);
          }
          if (lastLines > 0 && lines.Count > lastLines) {
            lines = lines.GetRange(lines.Count - lastLines, lastLines);
          }
          return lines;
        } finally { CloseHandle(hOut); }
      } finally { FreeConsole(); }
    }
  }

  public static string ReadBufferText(uint pid, int lastLines) {
    var lines = ReadBufferLines(pid, lastLines);
    if (lines.Count == 0) return "";
    return string.Join("\\r\\n", lines.ToArray());
  }

  static void AppendJsonEscaped(StringBuilder sb, string s) {
    if (string.IsNullOrEmpty(s)) return;
    for (int i = 0; i < s.Length; i++) {
      char ch = s[i];
      switch (ch) {
        case '\\\\': sb.Append("\\\\\\\\"); break;
        case '"': sb.Append("\\\\\\""); break;
        case '\\r': sb.Append("\\\\r"); break;
        case '\\n': sb.Append("\\\\n"); break;
        case '\\t': sb.Append("\\\\t"); break;
        default:
          if (ch < 0x20 || ch > 0x7E) sb.Append("\\\\u").Append(((int)ch).ToString("x4"));
          else sb.Append(ch);
          break;
      }
    }
  }

  public static void WriteReadOutputResp(int id, uint pid, int lastLines) {
    var lines = ReadBufferLines(pid, lastLines);
    int totalLen = 96;
    for (int i = 0; i < lines.Count; i++) totalLen += lines[i].Length + 4;
    var sb = new StringBuilder(totalLen);
    sb.Append("{\\"id\\":").Append(id).Append(",\\"ok\\":true,\\"alive\\":true,\\"lineCount\\":").Append(lines.Count).Append(",\\"text\\":\\"");
    for (int i = 0; i < lines.Count; i++) {
      if (i > 0) sb.Append("\\\\r\\\\n");
      AppendJsonEscaped(sb, lines[i]);
    }
    sb.Append("\\"}");
    WriteJsonLine(sb.ToString());
  }

  static bool IsClickSeqCurrent(int seq) {
    return seq == 0 || Volatile.Read(ref _clickMoveSeq) == seq;
  }

  static double ResolvePhysicalCellSize(int clientSpan, int visCount, int logicalFontSpan, uint dpi) {
    if (clientSpan <= 0 || visCount <= 0) return 1.0;
    if (logicalFontSpan > 0) {
      double scale = (dpi > 0 ? dpi : 96u) / 96.0;
      int est = (int)Math.Round(logicalFontSpan * scale);
      int[] candidates = new int[] { est, est - 1, est + 1 };
      for (int i = 0; i < candidates.Length; i++) {
        int cand = candidates[i];
        if (cand > 0 && visCount * cand <= clientSpan && clientSpan < (visCount + 1) * cand) {
          return (double)cand;
        }
      }
    }
    int floorSpan = clientSpan / visCount;
    if (floorSpan > 0 && visCount * floorSpan <= clientSpan && clientSpan < (visCount + 1) * floorSpan) {
      return (double)floorSpan;
    }
    return (double)clientSpan / visCount;
  }

  public static void SendArrowKeys(uint pid, IntPtr hWnd, uint vk, int count, uint inMode) {
    if (count <= 0) return;
    bool vtInput = (inMode & 0x0200u) != 0;
    ushort scan = (ushort)MapVirtualKey(vk, 0);
    if (!vtInput && pid != 0) {
      bool sent = false;
      lock (_consoleLock) {
        FreeConsole();
        if (AttachConsole(pid)) {
          try {
            IntPtr hIn = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (hIn != new IntPtr(-1)) {
              try {
                var recs = new List<INPUT_RECORD>(count * 2);
                for (int i = 0; i < count; i++) {
                  recs.Add(new INPUT_RECORD { EventType = 1, KeyEvent = new KEY_EVENT_RECORD { bKeyDown = true, wRepeatCount = 1, wVirtualKeyCode = (ushort)vk, wVirtualScanCode = scan, UnicodeChar = '\\0', dwControlKeyState = 0x0100 } });
                  recs.Add(new INPUT_RECORD { EventType = 1, KeyEvent = new KEY_EVENT_RECORD { bKeyDown = false, wRepeatCount = 1, wVirtualKeyCode = (ushort)vk, wVirtualScanCode = scan, UnicodeChar = '\\0', dwControlKeyState = 0x0100 } });
                }
                const int chunkSize = 64;
                sent = true;
                for (int off = 0; off < recs.Count; off += chunkSize) {
                  int n = Math.Min(chunkSize, recs.Count - off);
                  var chunk = recs.GetRange(off, n).ToArray();
                  uint written = 0;
                  if (!WriteConsoleInput(hIn, chunk, (uint)n, out written)) { sent = false; break; }
                }
              } finally { CloseHandle(hIn); }
            }
          } finally { FreeConsole(); }
        }
      }
      if (sent) return;
    }
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return;
    IntPtr lpDown = (IntPtr)(1 | ((uint)scan << 16) | (1u << 24));
    IntPtr lpUp = (IntPtr)(1 | ((uint)scan << 16) | (1u << 24) | (1u << 30) | (1u << 31));
    for (int i = 0; i < count; i++) {
      PostMessage(hWnd, 0x0100, (IntPtr)vk, lpDown);
      PostMessage(hWnd, 0x0101, (IntPtr)vk, lpUp);
      if ((i + 1) % 12 == 0 && i + 1 < count) {
        Thread.Sleep(1);
      }
    }
  }

  static bool IsHorizBorderLine(CHAR_INFO[] row, int width) {
    int nonSpace = 0;
    int borderChars = 0;
    for (int c = 0; c < width; c++) {
      char ch = row[c].UnicodeChar;
      if (ch == '\\0' || ch == ' ') continue;
      nonSpace++;
      if (ch == '\\u2500' || ch == '\\u2550' || ch == '-' || ch == '_' || ch == '\\u2502' || ch == '\\u2503' || ch == '\\u2551' || ch == '\\u256d' || ch == '\\u256e' || ch == '\\u2570' || ch == '\\u256f' || ch == '\\u250c' || ch == '\\u2510' || ch == '\\u2514' || ch == '\\u2518') {
        borderChars++;
      }
    }
    return nonSpace == 0 || (nonSpace >= 6 && borderChars * 10 >= nonSpace * 8);
  }

  static bool IsVertBorderChar(char ch) {
    return ch == '\\u2502' || ch == '\\u2503' || ch == '\\u2551';
  }

  static bool IsPromptGlyph(char ch) {
    return ch == '>' || ch == '\\u276f' || ch == '\\u203a' || ch == '$' || ch == '#';
  }

  static void GetRowBounds(CHAR_INFO[] row, int width, out int startCol, out int endCol, out int contentStart) {
    int s = 0;
    int e = width;
    if (e > 0 && IsVertBorderChar(row[0].UnicodeChar)) s = 1;
    if (e > s && IsVertBorderChar(row[e - 1].UnicodeChar)) e--;
    while (e > s && (row[e - 1].UnicodeChar == ' ' || row[e - 1].UnicodeChar == '\\0')) e--;
    int cs = s;
    while (cs < e && (row[cs].UnicodeChar == ' ' || row[cs].UnicodeChar == '\\0')) cs++;
    if (cs < e && IsPromptGlyph(row[cs].UnicodeChar)) {
      if (cs + 1 < e && (row[cs + 1].UnicodeChar == ' ' || row[cs + 1].UnicodeChar == '\\0')) {
        cs += 2;
        while (cs < e && (row[cs].UnicodeChar == ' ' || row[cs].UnicodeChar == '\\0')) cs++;
      }
    }
    if (cs > e) cs = e;
    startCol = s;
    endCol = e;
    contentStart = cs;
  }

  static int CountStepsOnRow(CHAR_INFO[] row, int fromCol, int toCol) {
    if (fromCol == toCol) return 0;
    int len = row.Length;
    int lo = Math.Max(0, Math.Min(fromCol, toCol));
    int hi = Math.Min(len, Math.Max(fromCol, toCol));
    int count = 0;
    for (int c = lo; c < hi; c++) {
      if ((row[c].Attributes & 0x0200) != 0) continue; // COMMON_LVB_TRAILING_BYTE
      count++;
    }
    return toCol > fromCol ? count : -count;
  }

  static int GetDominantRowBg(CHAR_INFO[] row, int innerL, int innerR) {
    int[] counts = new int[16];
    for (int c = innerL; c < innerR; c++) {
      ushort a = row[c].Attributes;
      if ((a & 0x0200) != 0) continue;
      if ((a & 0x4000) != 0) continue;
      int bg = (a >> 4) & 0x0F;
      counts[bg]++;
    }
    int bestBg = 0;
    int bestCount = -1;
    for (int i = 0; i < 16; i++) {
      if (counts[i] > bestCount) { bestCount = counts[i]; bestBg = i; }
    }
    return bestBg;
  }

  static bool TryLocateCaretOnce(uint pid, int clickRow, out int curX, out int curY, out bool isHardware, out uint inMode, out CSBIEX csbiOut) {
    curX = -1;
    curY = -1;
    isHardware = false;
    inMode = 0;
    csbiOut = new CSBIEX();
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return false;
        IntPtr hIn = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        try {
          if (hIn != new IntPtr(-1)) {
            GetConsoleMode(hIn, out inMode);
          }
          var csbi = new CSBIEX();
          csbi.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (!GetConsoleScreenBufferInfoEx(hOut, ref csbi)) return false;
          csbiOut = csbi;
          int width = csbi.dwSize.X;
          if (width <= 0 || clickRow < csbi.srWindow.Top || clickRow > csbi.srWindow.Bottom) return false;

          CONSOLE_CURSOR_INFO curInfo;
          bool hasCurInfo = GetConsoleCursorInfo(hOut, out curInfo);
          if (hasCurInfo && curInfo.bVisible) {
            curX = csbi.dwCursorPosition.X;
            curY = csbi.dwCursorPosition.Y;
            isHardware = true;
            return true;
          }

          // Software caret detection for TUI apps with hidden hardware cursor.
          int scanTop = Math.Max((int)csbi.srWindow.Top, clickRow - 5);
          int scanBot = Math.Min((int)csbi.srWindow.Bottom, clickRow + 5);
          int scanRows = scanBot - scanTop + 1;
          var scanBuf = new CHAR_INFO[width * scanRows];
          var scanReg = new SMALL_RECT { Left = 0, Top = (short)scanTop, Right = (short)(width - 1), Bottom = (short)scanBot };
          if (!ReadConsoleOutput(hOut, scanBuf, new COORD { X = (short)width, Y = (short)scanRows }, new COORD { X = 0, Y = 0 }, ref scanReg)) {
            return false;
          }

          var rows = new CHAR_INFO[scanRows][];
          for (int y = 0; y < scanRows; y++) {
            rows[y] = new CHAR_INFO[width];
            Array.Copy(scanBuf, y * width, rows[y], 0, width);
          }

          int clickIdx = clickRow - scanTop;
          if (IsHorizBorderLine(rows[clickIdx], width)) return false;
          int blockTop = clickIdx;
          while (blockTop > 0 && !IsHorizBorderLine(rows[blockTop - 1], width)) blockTop--;
          int blockBot = clickIdx;
          while (blockBot < scanRows - 1 && !IsHorizBorderLine(rows[blockBot + 1], width)) blockBot++;

          var tier1 = new List<COORD>();
          var tier2 = new List<COORD>();
          for (int y = blockTop; y <= blockBot; y++) {
            var row = rows[y];
            int innerL = (width > 0 && IsVertBorderChar(row[0].UnicodeChar)) ? 1 : 0;
            int innerR = (width > innerL && IsVertBorderChar(row[width - 1].UnicodeChar)) ? width - 1 : width;
            int rowBg = GetDominantRowBg(row, innerL, innerR);
            for (int c = innerL; c < innerR; c++) {
              ushort a = row[c].Attributes;
              if ((a & 0x0200) != 0) continue;
              int nextC = (((a & 0x0100) != 0) && c + 1 < innerR) ? c + 2 : c + 1;
              bool isRev = (a & 0x4000) != 0;
              if (isRev) {
                bool leftOk = (c == innerL) || ((row[c - 1].Attributes & 0x4000) == 0);
                bool rightOk = (nextC >= innerR) || ((row[nextC].Attributes & 0x4000) == 0);
                if (leftOk && rightOk) {
                  tier1.Add(new COORD { X = (short)c, Y = (short)(scanTop + y) });
                }
              } else {
                int bg = (a >> 4) & 0x0F;
                if (bg != rowBg) {
                  bool leftOk = (c == innerL) || ((((row[c - 1].Attributes >> 4) & 0x0F) == rowBg) && ((row[c - 1].Attributes & 0x4000) == 0));
                  bool rightOk = (nextC >= innerR) || ((((row[nextC].Attributes >> 4) & 0x0F) == rowBg) && ((row[nextC].Attributes & 0x4000) == 0));
                  if (leftOk && rightOk) {
                    tier2.Add(new COORD { X = (short)c, Y = (short)(scanTop + y) });
                  }
                }
              }
              if (nextC == c + 2) c++;
            }
          }

          var chosen = tier1.Count > 0 ? tier1 : tier2;
          if (chosen.Count == 1) {
            curX = chosen[0].X;
            curY = chosen[0].Y;
            return true;
          }
          if (chosen.Count > 1) {
            int sameRowCount = 0;
            COORD match = new COORD();
            for (int i = 0; i < chosen.Count; i++) {
              if (chosen[i].Y == clickRow) { match = chosen[i]; sameRowCount++; }
            }
            if (sameRowCount == 1) {
              curX = match.X;
              curY = match.Y;
              return true;
            }
          }
          // Do NOT fall back to csbi.dwCursorPosition when hardware cursor is hidden.
          return false;
        } finally {
          if (hIn != new IntPtr(-1)) CloseHandle(hIn);
          CloseHandle(hOut);
        }
      } finally { FreeConsole(); }
    }
  }

  static bool TryLocateCaretWithRetry(uint pid, IntPtr hWnd, int clickRow, int seq, int maxAttempts, int retryDelayMs, out int curX, out int curY, out bool isHardware, out uint inMode, out CSBIEX csbiOut) {
    curX = -1;
    curY = -1;
    isHardware = false;
    inMode = 0;
    csbiOut = new CSBIEX();
    for (int attempt = 0; attempt < maxAttempts; attempt++) {
      if (!IsClickSeqCurrent(seq) || !IsWindow(hWnd)) return false;
      if (TryLocateCaretOnce(pid, clickRow, out curX, out curY, out isHardware, out inMode, out csbiOut)) {
        return true;
      }
      if (attempt + 1 < maxAttempts) {
        Thread.Sleep(retryDelayMs);
      }
    }
    return false;
  }

  static bool ReadRowsRange(uint pid, int minR, int maxR, out int width, out CHAR_INFO[][] rowArrays) {
    width = 0;
    rowArrays = null;
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return false;
        try {
          var csbi = new CSBIEX();
          csbi.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (!GetConsoleScreenBufferInfoEx(hOut, ref csbi)) return false;
          width = csbi.dwSize.X;
          if (width <= 0 || minR < 0 || maxR < minR || maxR >= csbi.dwSize.Y) return false;
          int rCount = maxR - minR + 1;
          var rowsBuf = new CHAR_INFO[width * rCount];
          var reg = new SMALL_RECT { Left = 0, Top = (short)minR, Right = (short)(width - 1), Bottom = (short)maxR };
          if (!ReadConsoleOutput(hOut, rowsBuf, new COORD { X = (short)width, Y = (short)rCount }, new COORD { X = 0, Y = 0 }, ref reg)) {
            return false;
          }
          rowArrays = new CHAR_INFO[rCount][];
          for (int i = 0; i < rCount; i++) {
            rowArrays[i] = new CHAR_INFO[width];
            Array.Copy(rowsBuf, i * width, rowArrays[i], 0, width);
          }
          return true;
        } finally { CloseHandle(hOut); }
      } finally { FreeConsole(); }
    }
  }

  static bool GetSelectionState(uint pid, out bool active, out bool isSingleCell, out short selLeft, out short selTop) {
    active = false;
    isSingleCell = false;
    selLeft = -1;
    selTop = -1;
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      try {
        CONSOLE_SELECTION_INFO sel;
        if (GetConsoleSelectionInfo(out sel) && (sel.dwFlags & 1u) != 0) {
          active = true;
          isSingleCell = (sel.srSelection.Left == sel.srSelection.Right && sel.srSelection.Top == sel.srSelection.Bottom);
          selLeft = sel.srSelection.Left;
          selTop = sel.srSelection.Top;
        }
        return true;
      } finally { FreeConsole(); }
    }
  }

  static bool MoveCursorToCellInternal(uint pid, IntPtr hWnd, int clickCol, int clickRow, bool cancelQuickEditMark, int seq) {
    if (pid == 0 || hWnd == IntPtr.Zero || !IsWindow(hWnd) || !IsClickSeqCurrent(seq)) return false;

    if (cancelQuickEditMark) {
      bool selActive, isSingle;
      short sl, st;
      if (GetSelectionState(pid, out selActive, out isSingle, out sl, out st) && selActive) {
        if (!isSingle) {
          return false; // Preserve user text selection.
        }
        uint escScan = MapVirtualKey(0x1B, 0);
        IntPtr lpEscDown = (IntPtr)(1 | (escScan << 16));
        IntPtr lpEscUp = (IntPtr)(1 | (escScan << 16) | (1u << 30) | (1u << 31));
        PostMessage(hWnd, 0x0100, (IntPtr)0x1B, lpEscDown);
        PostMessage(hWnd, 0x0101, (IntPtr)0x1B, lpEscUp);
        bool cleared = false;
        for (int i = 0; i < 10; i++) {
          Thread.Sleep(8);
          if (!IsClickSeqCurrent(seq) || !IsWindow(hWnd)) return false;
          if (GetSelectionState(pid, out selActive, out isSingle, out sl, out st) && !selActive) {
            cleared = true;
            break;
          }
        }
        if (!cleared) return false;
      }
    }

    int curX = -1, curY = -1;
    bool isHardware = false;
    uint inMode = 0;
    CSBIEX csbi;
    if (!TryLocateCaretWithRetry(pid, hWnd, clickRow, seq, 9, 65, out curX, out curY, out isHardware, out inMode, out csbi)) {
      return false;
    }

    bool movedAny = false;
    int prevX = curX, prevY = curY, prevDelta = 0;
    for (int pass = 0; pass < 3; pass++) {
      if (!IsClickSeqCurrent(seq) || !IsWindow(hWnd)) return movedAny;
      if (clickCol < 0 || clickCol >= csbi.dwSize.X || clickRow < csbi.srWindow.Top || clickRow > csbi.srWindow.Bottom) break;
      if (Math.Abs(clickRow - curY) > 6) break;

      int minR = Math.Min(clickRow, curY);
      int maxR = Math.Max(clickRow, curY);
      int width;
      CHAR_INFO[][] rowArrays;
      if (!ReadRowsRange(pid, minR, maxR, out width, out rowArrays)) break;

      int rCount = maxR - minR + 1;
      var starts = new int[rCount];
      var ends = new int[rCount];
      var contentStarts = new int[rCount];
      for (int i = 0; i < rCount; i++) {
        GetRowBounds(rowArrays[i], width, out starts[i], out ends[i], out contentStarts[i]);
      }

      if (clickRow != curY) {
        bool hitBorder = false;
        for (int i = 0; i < rCount; i++) {
          if (IsHorizBorderLine(rowArrays[i], width)) { hitBorder = true; break; }
        }
        if (hitBorder) break;
      }

      int clickIdx = clickRow - minR;
      int curIdx = curY - minR;
      int minTarget = (clickRow == curY) ? starts[clickIdx] : contentStarts[clickIdx];
      int maxTarget = (clickRow == curY) ? Math.Max(curX, ends[clickIdx]) : ends[clickIdx];
      int targetCol = Math.Max(minTarget, Math.Min(clickCol, Math.Max(minTarget, maxTarget)));

      int delta = 0;
      if (clickRow == curY) {
        delta = CountStepsOnRow(rowArrays[clickIdx], curX, targetCol);
      } else if (clickRow < curY) {
        int steps = CountStepsOnRow(rowArrays[curIdx], contentStarts[curIdx], Math.Max(contentStarts[curIdx], curX));
        for (int i = clickIdx + 1; i < curIdx; i++) {
          steps += CountStepsOnRow(rowArrays[i], contentStarts[i], Math.Max(contentStarts[i], ends[i]));
        }
        steps += CountStepsOnRow(rowArrays[clickIdx], targetCol, Math.Max(targetCol, ends[clickIdx]));
        delta = -steps;
      } else {
        int steps = CountStepsOnRow(rowArrays[curIdx], curX, Math.Max(curX, ends[curIdx]));
        for (int i = curIdx + 1; i < clickIdx; i++) {
          steps += CountStepsOnRow(rowArrays[i], contentStarts[i], Math.Max(contentStarts[i], ends[i]));
        }
        steps += CountStepsOnRow(rowArrays[clickIdx], contentStarts[clickIdx], targetCol);
        delta = steps;
      }

      if (delta == 0) {
        return movedAny;
      }
      if (Math.Abs(delta) > 250) break;
      if (pass > 0) {
        if (curX == prevX && curY == prevY) break; // Caret stuck at prompt boundary / EOL.
        if (Math.Abs(delta) >= Math.Abs(prevDelta)) break; // Not converging.
      }

      prevX = curX;
      prevY = curY;
      prevDelta = delta;

      SendArrowKeys(pid, hWnd, delta < 0 ? 0x25u : 0x27u, Math.Abs(delta), inMode);
      movedAny = true;

      Thread.Sleep(35);
      if (!IsClickSeqCurrent(seq) || !IsWindow(hWnd)) return movedAny;
      int newX, newY;
      bool newHw;
      uint newInMode;
      CSBIEX newCsbi;
      if (!TryLocateCaretWithRetry(pid, hWnd, clickRow, seq, 3, 45, out newX, out newY, out newHw, out newInMode, out newCsbi)) {
        break;
      }
      curX = newX;
      curY = newY;
      isHardware = newHw;
      inMode = newInMode;
      csbi = newCsbi;
      if (curX == targetCol && curY == clickRow) break;
    }

    return movedAny;
  }

  public static bool MoveCursorToCell(uint pid, IntPtr hWnd, int clickCol, int clickRow, bool cancelQuickEditMark) {
    return MoveCursorToCellInternal(pid, hWnd, clickCol, clickRow, cancelQuickEditMark, 0);
  }

  public static bool MoveCursorToScreenPoint(uint pid, IntPtr hWnd, int screenX, int screenY, int seq = 0) {
    if (pid == 0 || hWnd == IntPtr.Zero || !IsWindow(hWnd) || !IsClickSeqCurrent(seq)) return false;
    RECT cr;
    if (!GetClientRect(hWnd, out cr)) return false;
    var origin = new POINT { X = 0, Y = 0 };
    if (!ClientToScreen(hWnd, ref origin)) return false;
    int clientW = cr.Right - cr.Left;
    int clientH = cr.Bottom - cr.Top;
    int relX = screenX - origin.X;
    int relY = screenY - origin.Y;
    if (clientW <= 0 || clientH <= 0 || relX < 0 || relY < 0 || relX >= clientW || relY >= clientH) return false;

    int clickCol = -1, clickRow = -1;
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return false;
        try {
          var csbi = new CSBIEX();
          csbi.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (!GetConsoleScreenBufferInfoEx(hOut, ref csbi)) return false;
          // Ignore clicks when user has scrolled up into history so click-to-move never sends arrows into input.
          if (csbi.srWindow.Bottom < csbi.dwCursorPosition.Y - 2) return false;

          CONSOLE_SELECTION_INFO sel;
          if (GetConsoleSelectionInfo(out sel) && (sel.dwFlags & 1u) != 0) {
            if (sel.srSelection.Left != sel.srSelection.Right || sel.srSelection.Top != sel.srSelection.Bottom) {
              return false; // Preserve dragged / double-clicked text selection.
            }
            clickCol = sel.srSelection.Left;
            clickRow = sel.srSelection.Top;
          } else {
            int visCols = csbi.srWindow.Right - csbi.srWindow.Left + 1;
            int visRows = csbi.srWindow.Bottom - csbi.srWindow.Top + 1;
            if (visCols <= 0 || visRows <= 0) return false;

            uint dpi = 96;
            try { dpi = GetDpiForWindow(hWnd); } catch {}
            int fontW = 0, fontH = 0;
            var fi = new CONSOLE_FONT_INFOEX();
            fi.cbSize = (uint)Marshal.SizeOf(typeof(CONSOLE_FONT_INFOEX));
            if (GetCurrentConsoleFontEx(hOut, false, ref fi) && fi.dwFontSize.X > 0 && fi.dwFontSize.Y > 0) {
              fontW = fi.dwFontSize.X;
              fontH = fi.dwFontSize.Y;
            }
            double cellW = ResolvePhysicalCellSize(clientW, visCols, fontW, dpi);
            double cellH = ResolvePhysicalCellSize(clientH, visRows, fontH, dpi);
            int rawCol = csbi.srWindow.Left + (int)(relX / cellW);
            int rawRow = csbi.srWindow.Top + (int)(relY / cellH);
            clickCol = Math.Max((int)csbi.srWindow.Left, Math.Min((int)csbi.srWindow.Right, rawCol));
            clickRow = Math.Max((int)csbi.srWindow.Top, Math.Min((int)csbi.srWindow.Bottom, rawRow));
          }
        } finally { CloseHandle(hOut); }
      } finally { FreeConsole(); }
    }

    if (clickCol < 0 || clickRow < 0) return false;
    return MoveCursorToCellInternal(pid, hWnd, clickCol, clickRow, true, seq);
  }

  static readonly object _outLock = new object();
  public static void WriteJsonLine(string json) {
    lock (_outLock) {
      Console.Out.WriteLine(json);
      Console.Out.Flush();
    }
  }

  public static bool CanAttach(uint pid) {
    if (pid == 0) return false;
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      FreeConsole();
      return true;
    }
  }

  public struct SearchMatch { public short Row; public short Col; public short Len; }
  public class SavedHighlight { public short Row; public short Col; public ushort[] Attrs; public char[] Chars; }
  public class SearchResult {
    public bool Ok;
    public int Count;
    public int Index;
    public int CurrentRow;
    public bool InvalidRegex;
    public string Error;
  }

  static List<SearchMatch> _lastMatches = new List<SearchMatch>();
  static int _lastIndex = -1;
  static readonly List<SavedHighlight> _savedHighlights = new List<SavedHighlight>();

  public static void ResetSearchState() {
    _lastMatches.Clear();
    _lastIndex = -1;
    _savedHighlights.Clear();
  }

  static void RestoreHighlights(IntPtr hOut, CSBIEX info) {
    for (int i = _savedHighlights.Count - 1; i >= 0; i--) {
      var item = _savedHighlights[i];
      int len = item.Attrs.Length;
      if (len <= 0 || item.Row < 0 || item.Row >= info.dwSize.Y || item.Col < 0 || item.Col + len > info.dwSize.X) continue;
      var cur = new CHAR_INFO[len];
      var region = new SMALL_RECT { Left = item.Col, Top = item.Row, Right = (short)(item.Col + len - 1), Bottom = item.Row };
      if (!ReadConsoleOutput(hOut, cur, new COORD { X = (short)len, Y = 1 }, new COORD { X = 0, Y = 0 }, ref region)) continue;
      bool matches = true;
      for (int j = 0; j < len; j++) {
        if (cur[j].UnicodeChar != item.Chars[j]) { matches = false; break; }
      }
      if (matches) {
        uint written = 0;
        WriteConsoleOutputAttribute(hOut, item.Attrs, (uint)len, new COORD { X = item.Col, Y = item.Row }, out written);
      }
    }
    _savedHighlights.Clear();
  }

  // Scrolls ONLY conhost's user viewport via WM_VSCROLL SB_THUMBPOSITION without shifting
  // conhost's internal VT Virtual Viewport, preventing VT CUP redraws from overwriting history.
  static bool ScrollViewportOnly(IntPtr hWnd, int targetTop) {
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    int clamped = targetTop < 0 ? 0 : (targetTop > 65535 ? 65535 : targetTop);
    const uint WM_VSCROLL = 0x0115;
    const uint SB_THUMBPOSITION = 4;
    const uint SMTO_ABORTIFHUNG = 0x0002;
    IntPtr wParam = (IntPtr)((clamped << 16) | (int)SB_THUMBPOSITION);
    IntPtr res;
    IntPtr ok = SendMessageTimeout(hWnd, WM_VSCROLL, wParam, IntPtr.Zero, SMTO_ABORTIFHUNG, 400, out res);
    HideScrollbarsIfNeeded(hWnd);
    InvalidateRect(hWnd, IntPtr.Zero, false);
    return ok != IntPtr.Zero;
  }

  static int HighlightAndComputeTargetTop(IntPtr hOut, CSBIEX info, int matchIdx) {
    if (_lastMatches.Count == 0 || matchIdx < 0 || matchIdx >= _lastMatches.Count) return -1;
    var active = _lastMatches[matchIdx];
    int winH = info.srWindow.Bottom - info.srWindow.Top + 1;
    if (winH < 1) winH = 1;
    int maxMeaningfulBottom = Math.Max((int)info.dwCursorPosition.Y, (int)info.srWindow.Bottom);
    int maxTop = Math.Max(0, info.dwSize.Y - winH);
    int maxScrollTop = Math.Max(0, Math.Min(maxTop, maxMeaningfulBottom - winH + 1));

    int targetTop = active.Row - (winH / 2);
    if (targetTop < 0) targetTop = 0;
    if (targetTop > maxScrollTop) targetTop = maxScrollTop;
    if (active.Row < targetTop) targetTop = active.Row;
    if (active.Row > targetTop + winH - 1) targetTop = Math.Max(0, active.Row - winH + 1);
    int targetBottom = Math.Min(info.dwSize.Y - 1, targetTop + winH - 1);

    const int maxHighlights = 400;
    int hlCount = 0;

    // Always highlight the active match first so it is guaranteed even when >400 matches are visible.
    Action<int> highlightOne = (k) => {
      var m = _lastMatches[k];
      int len = Math.Min((int)m.Len, info.dwSize.X - m.Col);
      if (len <= 0 || m.Row < 0 || m.Row >= info.dwSize.Y || m.Col < 0) return;
      var cur = new CHAR_INFO[len];
      var region = new SMALL_RECT { Left = m.Col, Top = m.Row, Right = (short)(m.Col + len - 1), Bottom = m.Row };
      if (!ReadConsoleOutput(hOut, cur, new COORD { X = (short)len, Y = 1 }, new COORD { X = 0, Y = 0 }, ref region)) return;
      var origAttrs = new ushort[len];
      var origChars = new char[len];
      var hlAttrs = new ushort[len];
      ushort color = (k == matchIdx) ? (ushort)0xE0 : (ushort)0x1F;
      for (int j = 0; j < len; j++) {
        origAttrs[j] = cur[j].Attributes;
        origChars[j] = cur[j].UnicodeChar;
        hlAttrs[j] = (ushort)((cur[j].Attributes & 0x0300) | color);
      }
      _savedHighlights.Add(new SavedHighlight { Row = m.Row, Col = m.Col, Attrs = origAttrs, Chars = origChars });
      uint written = 0;
      WriteConsoleOutputAttribute(hOut, hlAttrs, (uint)len, new COORD { X = m.Col, Y = m.Row }, out written);
      hlCount++;
    };

    if (active.Row >= targetTop && active.Row <= targetBottom) {
      highlightOne(matchIdx);
    }
    for (int k = 0; k < _lastMatches.Count && hlCount < maxHighlights; k++) {
      if (k == matchIdx) continue;
      var m = _lastMatches[k];
      if (m.Row >= targetTop && m.Row <= targetBottom) {
        highlightOne(k);
      }
    }

    return targetTop;
  }

  public static bool ScrollToRow(uint pid, IntPtr hWnd, int targetRow, int col, int len, int topMargin) {
    if (pid == 0 || hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    int scrollTargetTop = -1;
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return false;
        try {
          var info = new CSBIEX();
          info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (!GetConsoleScreenBufferInfoEx(hOut, ref info)) return false;
          RestoreHighlights(hOut, info);

          int winH = info.srWindow.Bottom - info.srWindow.Top + 1;
          if (winH < 1) winH = 1;
          int maxMeaningfulBottom = Math.Max((int)info.dwCursorPosition.Y, (int)info.srWindow.Bottom);
          int maxTop = Math.Max(0, info.dwSize.Y - winH);
          int maxScrollTop = Math.Max(0, Math.Min(maxTop, maxMeaningfulBottom - winH + 1));

          int row = Math.Max(0, Math.Min(info.dwSize.Y - 1, targetRow));
          int margin = Math.Max(0, topMargin);
          int targetTop = Math.Max(0, Math.Min(maxScrollTop, row - margin));
          if (row < targetTop) targetTop = row;
          if (row > targetTop + winH - 1) targetTop = Math.Max(0, row - winH + 1);
          scrollTargetTop = targetTop;

          int hlCol = Math.Max(0, Math.Min(info.dwSize.X - 1, col));
          int hlLen = len;
          if (hlLen <= 0) {
            var fullRow = new CHAR_INFO[info.dwSize.X];
            var reg = new SMALL_RECT { Left = 0, Top = (short)row, Right = (short)(info.dwSize.X - 1), Bottom = (short)row };
            if (ReadConsoleOutput(hOut, fullRow, new COORD { X = info.dwSize.X, Y = 1 }, new COORD { X = 0, Y = 0 }, ref reg)) {
              int first = 0;
              while (first < info.dwSize.X && (fullRow[first].UnicodeChar == ' ' || fullRow[first].UnicodeChar == '\\0')) first++;
              int last = info.dwSize.X - 1;
              while (last >= first && (fullRow[last].UnicodeChar == ' ' || fullRow[last].UnicodeChar == '\\0')) last--;
              if (last >= first) {
                hlCol = first;
                hlLen = last - first + 1;
              }
            }
          }
          if (hlLen > 0) {
            hlLen = Math.Min(hlLen, info.dwSize.X - hlCol);
            var cur = new CHAR_INFO[hlLen];
            var reg = new SMALL_RECT { Left = (short)hlCol, Top = (short)row, Right = (short)(hlCol + hlLen - 1), Bottom = (short)row };
            if (ReadConsoleOutput(hOut, cur, new COORD { X = (short)hlLen, Y = 1 }, new COORD { X = 0, Y = 0 }, ref reg)) {
              var origAttrs = new ushort[hlLen];
              var origChars = new char[hlLen];
              var hlAttrs = new ushort[hlLen];
              for (int j = 0; j < hlLen; j++) {
                origAttrs[j] = cur[j].Attributes;
                origChars[j] = cur[j].UnicodeChar;
                hlAttrs[j] = (ushort)((cur[j].Attributes & 0x0300) | 0xE0);
              }
              _savedHighlights.Add(new SavedHighlight { Row = (short)row, Col = (short)hlCol, Attrs = origAttrs, Chars = origChars });
              uint written = 0;
              WriteConsoleOutputAttribute(hOut, hlAttrs, (uint)hlLen, new COORD { X = (short)hlCol, Y = (short)row }, out written);
            }
          }
        } finally { CloseHandle(hOut); }
      } finally { FreeConsole(); }
    }
    if (scrollTargetTop < 0) return false;
    return ScrollViewportOnly(hWnd, scrollTargetTop);
  }

  public static bool ScrollToBottom(uint pid, IntPtr hWnd) {
    if (pid == 0 || hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    int scrollTargetTop = -1;
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return false;
        try {
          var info = new CSBIEX();
          info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (!GetConsoleScreenBufferInfoEx(hOut, ref info)) return false;
          RestoreHighlights(hOut, info);

          int winH = info.srWindow.Bottom - info.srWindow.Top + 1;
          if (winH < 1) winH = 1;
          int maxMeaningfulBottom = Math.Max((int)info.dwCursorPosition.Y, (int)info.srWindow.Bottom);
          int maxTop = Math.Max(0, info.dwSize.Y - winH);
          scrollTargetTop = Math.Max(0, Math.Min(maxTop, maxMeaningfulBottom - winH + 1));
        } finally { CloseHandle(hOut); }
      } finally { FreeConsole(); }
    }
    if (scrollTargetTop < 0) return false;
    return ScrollViewportOnly(hWnd, scrollTargetTop);
  }

  public static bool ScrollByPage(uint pid, IntPtr hWnd, int direction) {
    if (pid == 0 || hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    int scrollTargetTop = -1;
    lock (_consoleLock) {
      FreeConsole();
      if (!AttachConsole(pid)) return false;
      try {
        IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hOut == new IntPtr(-1)) return false;
        try {
          var info = new CSBIEX();
          info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (!GetConsoleScreenBufferInfoEx(hOut, ref info)) return false;
          RestoreHighlights(hOut, info);

          int winH = info.srWindow.Bottom - info.srWindow.Top + 1;
          if (winH < 1) winH = 1;
          int maxMeaningfulBottom = Math.Max((int)info.dwCursorPosition.Y, (int)info.srWindow.Bottom);
          int maxTop = Math.Max(0, info.dwSize.Y - winH);
          int maxScrollTop = Math.Max(0, Math.Min(maxTop, maxMeaningfulBottom - winH + 1));

          int step = Math.Max(1, winH - 3);
          int targetTop = info.srWindow.Top + (direction < 0 ? -step : step);
          if (targetTop < 0) targetTop = 0;
          if (targetTop > maxScrollTop) targetTop = maxScrollTop;
          scrollTargetTop = targetTop;
        } finally { CloseHandle(hOut); }
      } finally { FreeConsole(); }
    }
    if (scrollTargetTop < 0) return false;
    return ScrollViewportOnly(hWnd, scrollTargetTop);
  }

  public static SearchResult SearchConsole(uint pid, IntPtr hWnd, string query, bool caseSensitive, bool useRegex) {
    var result = new SearchResult { Ok = false, Count = 0, Index = -1, CurrentRow = -1, InvalidRegex = false, Error = "" };
    int scrollTargetTop = -1;
    lock (_consoleLock) {
    FreeConsole();
    if (!AttachConsole(pid)) {
      result.Error = "AttachConsole failed";
      return result;
    }
    try {
      IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (hOut == new IntPtr(-1)) {
        result.Error = "CreateFile CONOUT$ failed";
        return result;
      }
      try {
        var info = new CSBIEX();
        info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
        if (!GetConsoleScreenBufferInfoEx(hOut, ref info)) {
          result.Error = "GetConsoleScreenBufferInfoEx failed";
          return result;
        }
        RestoreHighlights(hOut, info);
        _lastMatches.Clear();
        _lastIndex = -1;

        if (string.IsNullOrEmpty(query)) {
          InvalidateRect(hWnd, IntPtr.Zero, false);
          result.Ok = true;
          return result;
        }

        Regex rx = null;
        if (useRegex) {
          try {
            var opts = (caseSensitive ? RegexOptions.None : RegexOptions.IgnoreCase) | RegexOptions.CultureInvariant;
            rx = new Regex(query, opts, TimeSpan.FromMilliseconds(250));
          } catch (ArgumentException) {
            InvalidateRect(hWnd, IntPtr.Zero, false);
            result.Ok = true;
            result.InvalidRegex = true;
            return result;
          }
        }

        int width = info.dwSize.X;
        int maxRow = Math.Min(info.dwSize.Y - 1, Math.Max((int)info.dwCursorPosition.Y, (int)info.srWindow.Bottom));
        if (width <= 0 || maxRow < 0) {
          result.Ok = true;
          return result;
        }

        const int maxMatches = 2000;
        int chunkRows = Math.Max(1, Math.Min(64, 16000 / Math.Max(1, width)));
        var buf = new CHAR_INFO[width * chunkRows];
        var chars = new List<char>(width);
        var cols = new List<short>(width);
        var widths = new List<short>(width);
        var cmp = caseSensitive ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;

        for (int r = 0; r <= maxRow && _lastMatches.Count < maxMatches; r += chunkRows) {
          int rowsToRead = Math.Min(chunkRows, maxRow - r + 1);
          var region = new SMALL_RECT { Left = 0, Top = (short)r, Right = (short)(width - 1), Bottom = (short)(r + rowsToRead - 1) };
          if (!ReadConsoleOutput(hOut, buf, new COORD { X = (short)width, Y = (short)rowsToRead }, new COORD { X = 0, Y = 0 }, ref region)) {
            continue;
          }
          for (int y = 0; y < rowsToRead && _lastMatches.Count < maxMatches; y++) {
            int rowIdx = r + y;
            int rowOff = y * width;
            chars.Clear();
            cols.Clear();
            widths.Clear();
            for (int c = 0; c < width; c++) {
              var cell = buf[rowOff + c];
              if ((cell.Attributes & 0x0200) != 0) continue; // COMMON_LVB_TRAILING_BYTE
              chars.Add(cell.UnicodeChar == '\\0' ? ' ' : cell.UnicodeChar);
              cols.Add((short)c);
              widths.Add((short)(((cell.Attributes & 0x0100) != 0) ? 2 : 1));
            }
            int end = chars.Count - 1;
            while (end >= 0 && chars[end] == ' ') end--;
            if (end < 0) continue;
            string line = new string(chars.ToArray(), 0, end + 1);

            if (rx != null) {
              try {
                var matches = rx.Matches(line);
                for (int mi = 0; mi < matches.Count && _lastMatches.Count < maxMatches; mi++) {
                  var mt = matches[mi];
                  if (mt.Length <= 0) continue;
                  int start = mt.Index;
                  int endIdx = start + mt.Length - 1;
                  if (endIdx >= cols.Count) continue;
                  short mCol = cols[start];
                  short mLen = (short)Math.Min(width - mCol, Math.Max(1, cols[endIdx] + widths[endIdx] - mCol));
                  _lastMatches.Add(new SearchMatch { Row = (short)rowIdx, Col = mCol, Len = mLen });
                }
              } catch (RegexMatchTimeoutException) { }
            } else {
              int pos = 0;
              while (pos <= line.Length - query.Length && _lastMatches.Count < maxMatches) {
                int found = line.IndexOf(query, pos, cmp);
                if (found < 0) break;
                int endIdx = found + query.Length - 1;
                if (endIdx < cols.Count) {
                  short mCol = cols[found];
                  short mLen = (short)Math.Min(width - mCol, Math.Max(1, cols[endIdx] + widths[endIdx] - mCol));
                  _lastMatches.Add(new SearchMatch { Row = (short)rowIdx, Col = mCol, Len = mLen });
                }
                pos = found + query.Length;
              }
            }
          }
        }

        result.Ok = true;
        result.Count = _lastMatches.Count;
        if (_lastMatches.Count == 0) {
          InvalidateRect(hWnd, IntPtr.Zero, false);
          return result;
        }

        // Start at the newest match at or above the current viewport bottom (most relevant for CLI output).
        int initialIdx = -1;
        for (int i = _lastMatches.Count - 1; i >= 0; i--) {
          if (_lastMatches[i].Row <= info.srWindow.Bottom) {
            initialIdx = i;
            break;
          }
        }
        if (initialIdx < 0) initialIdx = _lastMatches.Count - 1;
        _lastIndex = initialIdx;
        scrollTargetTop = HighlightAndComputeTargetTop(hOut, info, _lastIndex);
        result.Index = _lastIndex;
        result.CurrentRow = _lastMatches[_lastIndex].Row;
      } finally { CloseHandle(hOut); }
    } finally { FreeConsole(); }
    }
    if (scrollTargetTop >= 0) ScrollViewportOnly(hWnd, scrollTargetTop);
    return result;
  }

  public static SearchResult NavigateSearch(uint pid, IntPtr hWnd, int delta) {
    var result = new SearchResult { Ok = true, Count = 0, Index = -1, CurrentRow = -1, Error = "" };
    if (_lastMatches.Count == 0) return result;
    int scrollTargetTop = -1;
    lock (_consoleLock) {
    FreeConsole();
    if (!AttachConsole(pid)) {
      result.Ok = false;
      result.Error = "AttachConsole failed";
      return result;
    }
    try {
      IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (hOut == new IntPtr(-1)) {
        result.Ok = false;
        result.Error = "CreateFile CONOUT$ failed";
        return result;
      }
      try {
        var info = new CSBIEX();
        info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
        if (!GetConsoleScreenBufferInfoEx(hOut, ref info)) {
          result.Ok = false;
          result.Error = "GetConsoleScreenBufferInfoEx failed";
          return result;
        }
        RestoreHighlights(hOut, info);
        _lastMatches.RemoveAll(m => m.Row < 0 || m.Row >= info.dwSize.Y || m.Col < 0 || m.Col >= info.dwSize.X);
        if (_lastMatches.Count == 0) {
          _lastIndex = -1;
          InvalidateRect(hWnd, IntPtr.Zero, false);
          return result;
        }
        int count = _lastMatches.Count;
        int baseIdx = (_lastIndex >= 0 && _lastIndex < count) ? _lastIndex : 0;
        _lastIndex = ((baseIdx + delta) % count + count) % count;
        scrollTargetTop = HighlightAndComputeTargetTop(hOut, info, _lastIndex);
        result.Count = count;
        result.Index = _lastIndex;
        result.CurrentRow = _lastMatches[_lastIndex].Row;
      } finally { CloseHandle(hOut); }
    } finally { FreeConsole(); }
    }
    if (scrollTargetTop >= 0) ScrollViewportOnly(hWnd, scrollTargetTop);
    return result;
  }

  public static bool ClearSearch(uint pid, IntPtr hWnd) {
    lock (_consoleLock) {
    FreeConsole();
    if (!AttachConsole(pid)) {
      ResetSearchState();
      return false;
    }
    try {
      IntPtr hOut = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (hOut != new IntPtr(-1)) {
        try {
          var info = new CSBIEX();
          info.cbSize = (uint)Marshal.SizeOf(typeof(CSBIEX));
          if (GetConsoleScreenBufferInfoEx(hOut, ref info)) {
            RestoreHighlights(hOut, info);
          }
        } finally { CloseHandle(hOut); }
      }
      _lastMatches.Clear();
      _lastIndex = -1;
      if (hWnd != IntPtr.Zero) InvalidateRect(hWnd, IntPtr.Zero, false);
      return true;
    } finally { FreeConsole(); }
    }
  }

  // Re-enable QuickEdit mode on CONIN$ so mouse drag selects/blocks text & Enter/right-click copies
  // without disabling ENABLE_VIRTUAL_TERMINAL_INPUT needed by AGY TUI.
  public static bool EnableQuickEdit(uint pid) {
    lock (_consoleLock) {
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
  }

  // Recolor the 16-color console palette of the console that 'pid' is attached to.
  public static bool ApplyPalette(uint pid, uint[] colors) {
    lock (_consoleLock) {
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

  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  public struct KEY_EVENT_RECORD {
    [FieldOffset(0)] public bool bKeyDown;
    [FieldOffset(4)] public ushort wRepeatCount;
    [FieldOffset(6)] public ushort wVirtualKeyCode;
    [FieldOffset(8)] public ushort wVirtualScanCode;
    [FieldOffset(10)] public char UnicodeChar;
    [FieldOffset(12)] public uint dwControlKeyState;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUT_RECORD {
    [FieldOffset(0)] public ushort EventType;
    [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool WriteConsoleInput(IntPtr hConsoleInput, INPUT_RECORD[] lpBuffer, uint nLength, out uint lpNumberOfEventsWritten);

  public static bool WriteTextToConsoleInput(uint pid, string text, bool submit) {
    if (pid == 0) return false;
    lock (_consoleLock) {
    FreeConsole();
    if (!AttachConsole(pid)) return false;
    try {
      IntPtr hIn = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (hIn == new IntPtr(-1)) return false;
      try {
        var recs = new List<INPUT_RECORD>();
        if (!string.IsNullOrEmpty(text)) {
          foreach (char ch in text) {
            if (ch == '\\r') continue;
            char c = ch == '\\n' ? '\\r' : ch;
            ushort vk = c == '\\r' ? (ushort)0x0D : (ushort)0;
            recs.Add(new INPUT_RECORD { EventType = 1, KeyEvent = new KEY_EVENT_RECORD { bKeyDown = true, wRepeatCount = 1, wVirtualKeyCode = vk, UnicodeChar = c } });
            recs.Add(new INPUT_RECORD { EventType = 1, KeyEvent = new KEY_EVENT_RECORD { bKeyDown = false, wRepeatCount = 1, wVirtualKeyCode = vk, UnicodeChar = c } });
          }
        }
        if (submit) {
          recs.Add(new INPUT_RECORD { EventType = 1, KeyEvent = new KEY_EVENT_RECORD { bKeyDown = true, wRepeatCount = 1, wVirtualKeyCode = 0x0D, UnicodeChar = '\\r' } });
          recs.Add(new INPUT_RECORD { EventType = 1, KeyEvent = new KEY_EVENT_RECORD { bKeyDown = false, wRepeatCount = 1, wVirtualKeyCode = 0x0D, UnicodeChar = '\\r' } });
        }
        if (recs.Count == 0) return true;
        const int chunkSize = 128;
        for (int offset = 0; offset < recs.Count; offset += chunkSize) {
          int count = Math.Min(chunkSize, recs.Count - offset);
          var chunk = recs.GetRange(offset, count).ToArray();
          uint written = 0;
          if (!WriteConsoleInput(hIn, chunk, (uint)count, out written)) return false;
        }
        return true;
      } finally { CloseHandle(hIn); }
    } finally { FreeConsole(); }
    }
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

  public delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct MSLLHOOKSTRUCT {
    public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT pt);

  const int HOTKEY_PASTE_ID = 0x4D56;
  const int HOTKEY_FIND_ID = 0x4D46;
  const int HOTKEY_FIND_SHIFT_ID = 0x4D47;
  const int HOTKEY_NEW_TAB_ID = 0x4D54;
  const int HOTKEY_CLOSE_TAB_ID = 0x4D57;
  const int HOTKEY_NEXT_TAB_ID = 0x4D09;
  const int HOTKEY_PREV_TAB_ID = 0x4D0A;
  const int HOTKEY_TAB_1_ID = 0x4D31;
  const int HOTKEY_VOICE_ID = 0x4D4D;
  const int HOTKEY_ZOOM_IN_ID = 0x4D6B;
  const int HOTKEY_ZOOM_IN_NUM_ID = 0x4D6C;
  const int HOTKEY_ZOOM_OUT_ID = 0x4D6D;
  const int HOTKEY_ZOOM_OUT_NUM_ID = 0x4D6E;
  const int HOTKEY_ZOOM_RESET_ID = 0x4D6F;
  const int HOTKEY_ZOOM_RESET_NUM_ID = 0x4D70;
  const int WH_MOUSE_LL = 14;
  const int WM_LBUTTONDOWN = 0x0201;
  const int WM_LBUTTONUP = 0x0202;
  const uint MOD_ALT = 0x0001;
  const uint MOD_CONTROL = 0x0002;
  const uint MOD_SHIFT = 0x0004;
  const uint MOD_NOREPEAT = 0x4000;
  const uint VK_V = 0x56;
  const uint VK_F = 0x46;
  const uint VK_T = 0x54;
  const uint VK_W = 0x57;
  const uint VK_M = 0x4D;
  const uint VK_TAB = 0x09;
  const uint VK_1 = 0x31;
  const uint VK_OEM_PLUS = 0xBB;
  const uint VK_OEM_MINUS = 0xBD;
  const uint VK_ADD = 0x6B;
  const uint VK_SUBTRACT = 0x6D;
  const uint VK_0 = 0x30;
  const uint VK_NUMPAD0 = 0x60;
  const uint WM_HOTKEY = 0x0312;
  const uint WM_QUIT = 0x0012;
  const uint WM_APP_SYNC = 0x8001;
  const uint WM_COMMAND = 0x0111;
  const uint WM_CHAR = 0x0102;
  const uint CF_UNICODETEXT = 13;
  const uint EVENT_SYSTEM_FOREGROUND = 0x0003;

  static readonly object _lock = new object();
  static IntPtr _targetHwnd = IntPtr.Zero;
  static uint _targetPid = 0;
  static bool _clickMoveEnabled = true;
  static uint _threadId = 0;
  static bool _pasteReg = false;
  static bool _findReg = false;
  static bool _findShiftReg = false;
  static bool _newTabReg = false;
  static bool _closeTabReg = false;
  static bool _nextTabReg = false;
  static bool _prevTabReg = false;
  static bool _voiceReg = false;
  static bool _zoomInReg = false;
  static bool _zoomInNumReg = false;
  static bool _zoomOutReg = false;
  static bool _zoomOutNumReg = false;
  static bool _zoomResetReg = false;
  static bool _zoomResetNumReg = false;
  static readonly bool[] _tabNumReg = new bool[8];
  static WinEventDelegate _winEventCb = null;
  static LowLevelMouseProc _mouseProc = null;
  static IntPtr _mouseHook = IntPtr.Zero;
  static bool _trackingClick = false;
  static POINT _downPt;
  static POINT _lastClickPt;
  static int _downTick = 0;
  static int _lastClickTick = 0;

  public static void SetTarget(IntPtr hWnd, uint pid = 0) {
    lock (_lock) {
      _targetHwnd = hWnd;
      _targetPid = pid;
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

  public static void SetClickMoveEnabled(bool enabled) {
    lock (_lock) {
      _clickMoveEnabled = enabled;
      if (_threadId != 0) {
        PostThreadMessage(_threadId, WM_APP_SYNC, IntPtr.Zero, IntPtr.Zero);
      }
    }
  }

  public static void Stop() {
    lock (_lock) {
      _targetHwnd = IntPtr.Zero;
      _targetPid = 0;
      if (_threadId != 0) {
        PostThreadMessage(_threadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
        _threadId = 0;
      }
    }
  }

  static bool IsModifierHeld() {
    return ((MikuWin32.GetAsyncKeyState(0x10) & 0x8000) != 0)
        || ((MikuWin32.GetAsyncKeyState(0x11) & 0x8000) != 0)
        || ((MikuWin32.GetAsyncKeyState(0x12) & 0x8000) != 0);
  }

  static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && _clickMoveEnabled) {
      int msg = wParam.ToInt32();
      IntPtr target = _targetHwnd;
      if (target != IntPtr.Zero && IsWindow(target) && GetForegroundWindow() == target) {
        if (msg == WM_LBUTTONDOWN) {
          if (IsModifierHeld()) {
            _trackingClick = false;
          } else {
            var hs = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            if (WindowFromPoint(hs.pt) == target) {
              _downPt = hs.pt;
              _downTick = Environment.TickCount;
              _trackingClick = true;
            } else {
              _trackingClick = false;
            }
          }
        } else if (msg == WM_LBUTTONUP && _trackingClick) {
          _trackingClick = false;
          if (!IsModifierHeld()) {
            var hs = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            int now = Environment.TickCount;
            int dx = Math.Abs(hs.pt.X - _downPt.X);
            int dy = Math.Abs(hs.pt.Y - _downPt.Y);
            uint elapsed = unchecked((uint)(now - _downTick));
            uint sinceLast = unchecked((uint)(now - _lastClickTick));
            bool isDoubleClickSameSpot = (Math.Abs(hs.pt.X - _lastClickPt.X) <= 6 && Math.Abs(hs.pt.Y - _lastClickPt.Y) <= 6 && sinceLast <= 500);
            if (dx <= 4 && dy <= 4 && elapsed < 400 && !isDoubleClickSameSpot && WindowFromPoint(hs.pt) == target) {
              _lastClickTick = now;
              _lastClickPt = hs.pt;
              IntPtr h = target;
              uint p = _targetPid;
              int cx = hs.pt.X;
              int cy = hs.pt.Y;
              int seq = MikuWin32.NextClickMoveSeq();
              ThreadPool.QueueUserWorkItem(_ => {
                Thread.Sleep(35);
                if (_targetHwnd == h && GetForegroundWindow() == h && _clickMoveEnabled && p != 0) {
                  try { MikuWin32.MoveCursorToScreenPoint(p, h, cx, cy, seq); } catch {}
                }
              });
            }
          }
        }
      } else {
        _trackingClick = false;
      }
    }
    return CallNextHookEx(_mouseHook, nCode, wParam, lParam);
  }

  static void UnregisterAll() {
    if (_pasteReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_PASTE_ID); _pasteReg = false; }
    if (_findReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_FIND_ID); _findReg = false; }
    if (_findShiftReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_FIND_SHIFT_ID); _findShiftReg = false; }
    if (_newTabReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_NEW_TAB_ID); _newTabReg = false; }
    if (_closeTabReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_CLOSE_TAB_ID); _closeTabReg = false; }
    if (_nextTabReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_NEXT_TAB_ID); _nextTabReg = false; }
    if (_prevTabReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_PREV_TAB_ID); _prevTabReg = false; }
    if (_voiceReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_VOICE_ID); _voiceReg = false; }
    if (_zoomInReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_IN_ID); _zoomInReg = false; }
    if (_zoomInNumReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_IN_NUM_ID); _zoomInNumReg = false; }
    if (_zoomOutReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_OUT_ID); _zoomOutReg = false; }
    if (_zoomOutNumReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_OUT_NUM_ID); _zoomOutNumReg = false; }
    if (_zoomResetReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_RESET_ID); _zoomResetReg = false; }
    if (_zoomResetNumReg) { UnregisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_RESET_NUM_ID); _zoomResetNumReg = false; }
    for (int i = 0; i < 8; i++) {
      if (_tabNumReg[i]) { UnregisterHotKey(IntPtr.Zero, HOTKEY_TAB_1_ID + i); _tabNumReg[i] = false; }
    }
    if (_mouseHook != IntPtr.Zero) {
      UnhookWindowsHookEx(_mouseHook);
      _mouseHook = IntPtr.Zero;
      _trackingClick = false;
    }
  }

  static void SyncHotkey() {
    IntPtr target = _targetHwnd;
    bool shouldReg = target != IntPtr.Zero && IsWindow(target) && GetForegroundWindow() == target;
    if (shouldReg) {
      if (!_pasteReg) _pasteReg = RegisterHotKey(IntPtr.Zero, HOTKEY_PASTE_ID, MOD_CONTROL | MOD_NOREPEAT, VK_V);
      if (!_findReg) _findReg = RegisterHotKey(IntPtr.Zero, HOTKEY_FIND_ID, MOD_CONTROL | MOD_NOREPEAT, VK_F);
      if (!_findShiftReg) _findShiftReg = RegisterHotKey(IntPtr.Zero, HOTKEY_FIND_SHIFT_ID, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_F);
      if (!_newTabReg) _newTabReg = RegisterHotKey(IntPtr.Zero, HOTKEY_NEW_TAB_ID, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_T);
      if (!_closeTabReg) _closeTabReg = RegisterHotKey(IntPtr.Zero, HOTKEY_CLOSE_TAB_ID, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_W);
      if (!_nextTabReg) _nextTabReg = RegisterHotKey(IntPtr.Zero, HOTKEY_NEXT_TAB_ID, MOD_CONTROL | MOD_NOREPEAT, VK_TAB);
      if (!_prevTabReg) _prevTabReg = RegisterHotKey(IntPtr.Zero, HOTKEY_PREV_TAB_ID, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_TAB);
      if (!_voiceReg) _voiceReg = RegisterHotKey(IntPtr.Zero, HOTKEY_VOICE_ID, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_M);
      if (!_zoomInReg) _zoomInReg = RegisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_IN_ID, MOD_CONTROL | MOD_NOREPEAT, VK_OEM_PLUS);
      if (!_zoomInNumReg) _zoomInNumReg = RegisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_IN_NUM_ID, MOD_CONTROL | MOD_NOREPEAT, VK_ADD);
      if (!_zoomOutReg) _zoomOutReg = RegisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_OUT_ID, MOD_CONTROL | MOD_NOREPEAT, VK_OEM_MINUS);
      if (!_zoomOutNumReg) _zoomOutNumReg = RegisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_OUT_NUM_ID, MOD_CONTROL | MOD_NOREPEAT, VK_SUBTRACT);
      if (!_zoomResetReg) _zoomResetReg = RegisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_RESET_ID, MOD_CONTROL | MOD_NOREPEAT, VK_0);
      if (!_zoomResetNumReg) _zoomResetNumReg = RegisterHotKey(IntPtr.Zero, HOTKEY_ZOOM_RESET_NUM_ID, MOD_CONTROL | MOD_NOREPEAT, VK_NUMPAD0);
      for (int i = 0; i < 8; i++) {
        if (!_tabNumReg[i]) _tabNumReg[i] = RegisterHotKey(IntPtr.Zero, HOTKEY_TAB_1_ID + i, MOD_CONTROL | MOD_NOREPEAT, VK_1 + (uint)i);
      }
      if (_clickMoveEnabled && _mouseHook == IntPtr.Zero) {
        if (_mouseProc == null) _mouseProc = new LowLevelMouseProc(MouseHookCallback);
        _mouseHook = SetWindowsHookEx(WH_MOUSE_LL, _mouseProc, IntPtr.Zero, 0);
      } else if (!_clickMoveEnabled && _mouseHook != IntPtr.Zero) {
        UnhookWindowsHookEx(_mouseHook);
        _mouseHook = IntPtr.Zero;
        _trackingClick = false;
      }
    } else {
      UnregisterAll();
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
      } else if (msg.message == WM_HOTKEY) {
        int hkId = msg.wParam.ToInt32();
        IntPtr target = _targetHwnd;
        if (target != IntPtr.Zero && IsWindow(target) && GetForegroundWindow() == target) {
          if (hkId == HOTKEY_PASTE_ID) {
            if (IsClipboardFormatAvailable(CF_UNICODETEXT)) {
              PostMessage(target, WM_COMMAND, (IntPtr)0xFFF1, IntPtr.Zero);
            } else {
              // Clipboard has non-text (e.g. image): forward Ctrl+V (0x16) to AGY CLI
              PostMessage(target, WM_CHAR, (IntPtr)0x16, IntPtr.Zero);
            }
          } else if (hkId == HOTKEY_FIND_ID || hkId == HOTKEY_FIND_SHIFT_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"search-shortcut\\\"}");
          } else if (hkId == HOTKEY_NEW_TAB_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"tab-shortcut\\\",\\\"action\\\":\\\"new\\\"}");
          } else if (hkId == HOTKEY_CLOSE_TAB_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"tab-shortcut\\\",\\\"action\\\":\\\"close\\\"}");
          } else if (hkId == HOTKEY_NEXT_TAB_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"tab-shortcut\\\",\\\"action\\\":\\\"next\\\"}");
          } else if (hkId == HOTKEY_PREV_TAB_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"tab-shortcut\\\",\\\"action\\\":\\\"prev\\\"}");
          } else if (hkId == HOTKEY_VOICE_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"voice-shortcut\\\"}");
          } else if (hkId == HOTKEY_ZOOM_IN_ID || hkId == HOTKEY_ZOOM_IN_NUM_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"zoom-shortcut\\\",\\\"action\\\":\\\"in\\\"}");
          } else if (hkId == HOTKEY_ZOOM_OUT_ID || hkId == HOTKEY_ZOOM_OUT_NUM_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"zoom-shortcut\\\",\\\"action\\\":\\\"out\\\"}");
          } else if (hkId == HOTKEY_ZOOM_RESET_ID || hkId == HOTKEY_ZOOM_RESET_NUM_ID) {
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"zoom-shortcut\\\",\\\"action\\\":\\\"reset\\\"}");
          } else if (hkId >= HOTKEY_TAB_1_ID && hkId < HOTKEY_TAB_1_ID + 8) {
            int tabIdx = hkId - HOTKEY_TAB_1_ID;
            MikuWin32.WriteJsonLine("{\\\"event\\\":\\\"tab-shortcut\\\",\\\"action\\\":\\\"index\\\",\\\"index\\\":" + tabIdx + "}");
          }
        } else {
          SyncHotkey();
        }
      } else {
        TranslateMessage(ref msg);
        DispatchMessage(ref msg);
      }
    }

    UnregisterAll();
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

$script:tabs = @{}
$script:activeTabId = ''

function Send-Resp($obj) {
  [MikuWin32]::WriteJsonLine(($obj | ConvertTo-Json -Compress))
}

function Get-TabEntry($tabId) {
  $tid = if ($tabId) { [string]$tabId } else { $script:activeTabId }
  if (-not $tid -or -not $script:tabs.ContainsKey($tid)) { return $null }
  return $script:tabs[$tid]
}

function Get-TabAttachPid($entry) {
  if (-not $entry) { return [uint32]0 }
  if ($entry.attachPid -gt 0) { return [uint32]$entry.attachPid }
  if ($entry.conPid -gt 0 -and [MikuWin32]::CanAttach([uint32]$entry.conPid)) {
    $entry.attachPid = [int]$entry.conPid
    return [uint32]$entry.conPid
  }
  if ($entry.hostPid -gt 0) {
    $kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($entry.hostPid)" -ErrorAction SilentlyContinue
    foreach ($k in $kids) {
      if ([MikuWin32]::CanAttach([uint32]$k.ProcessId)) {
        $entry.attachPid = [int]$k.ProcessId
        return [uint32]$k.ProcessId
      }
    }
  }
  return [uint32]0
}

function Clear-TabSearch($entry) {
  if (-not $entry -or $entry.hwnd -eq [IntPtr]::Zero -or -not [MikuWin32]::IsWindow($entry.hwnd)) {
    [MikuWin32]::ResetSearchState()
    return $false
  }
  $apid = Get-TabAttachPid $entry
  if ($apid -gt 0) {
    return [bool]([MikuWin32]::ClearSearch($apid, $entry.hwnd))
  }
  [MikuWin32]::ResetSearchState()
  return $false
}

function Hide-TabEntry($entry, $isActive) {
  if (-not $entry -or $entry.hwnd -eq [IntPtr]::Zero) { return }
  $alive = [MikuWin32]::IsWindow($entry.hwnd)
  if ($isActive) {
    try { if ($alive) { Clear-TabSearch $entry | Out-Null } else { [MikuWin32]::ResetSearchState() } } catch {}
    try { [MikuPasteBridge]::SetTarget([IntPtr]::Zero) } catch {}
  }
  if ($alive) {
    [MikuWin32]::ShowWindow($entry.hwnd, $SW_HIDE) | Out-Null
  }
}

function Close-Tab($tabId) {
  $tid = [string]$tabId
  if (-not $tid -or -not $script:tabs.ContainsKey($tid)) { return }
  $entry = $script:tabs[$tid]
  $isActive = ($script:activeTabId -eq $tid)
  try {
    if ($isActive) {
      [MikuWin32]::ResetSearchState()
      [MikuPasteBridge]::SetTarget([IntPtr]::Zero)
      $script:activeTabId = ''
    }
    if ($entry.hwnd -ne [IntPtr]::Zero -and [MikuWin32]::IsWindow($entry.hwnd)) {
      [MikuWin32]::PostMessage($entry.hwnd, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    }
    if ($entry.conPid -gt 0) {
      Stop-Process -Id $entry.conPid -Force -ErrorAction SilentlyContinue
    }
  } catch {}
  $script:tabs.Remove($tid)
}

function Close-AllTabs() {
  $keys = @($script:tabs.Keys)
  foreach ($k in $keys) {
    Close-Tab $k
  }
  $script:activeTabId = ''
  try { [MikuWin32]::ResetSearchState() } catch {}
  try { [MikuPasteBridge]::SetTarget([IntPtr]::Zero) } catch {}
}

function Enable-QuickEditForTab($entry) {
  if (-not $entry -or $entry.hwnd -eq [IntPtr]::Zero) { return $false }
  $ok = $false
  if ($entry.conPid -gt 0) { $ok = [MikuWin32]::EnableQuickEdit([uint32]$entry.conPid) }
  if (-not $ok -and $entry.hostPid -gt 0) {
    $kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($entry.hostPid)" -ErrorAction SilentlyContinue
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

function Apply-ThemeForTab($entry, $cmd) {
  if (-not $cmd.palette -or -not $entry -or $entry.hwnd -eq [IntPtr]::Zero) { return $false }
  $colors = [uint32[]]@($cmd.palette)
  $ok = $false
  if ($entry.conPid -gt 0) { $ok = [MikuWin32]::ApplyPalette([uint32]$entry.conPid, $colors) }
  if (-not $ok -and $entry.hostPid -gt 0) {
    # Fallback: attach via the cmd.exe child of our conhost
    $kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($entry.hostPid)" -ErrorAction SilentlyContinue
    foreach ($k in $kids) {
      if ([MikuWin32]::ApplyPalette([uint32]$k.ProcessId, $colors)) { $ok = $true; break }
    }
  }
  if ($null -ne $cmd.border) {
    $b = [int]$cmd.border
    try { [MikuWin32]::DwmSetWindowAttribute($entry.hwnd, 34, [ref]$b, 4) | Out-Null } catch {}
  }
  Hide-Scrollbars $entry.hwnd
  [MikuWin32]::InvalidateRect($entry.hwnd, [IntPtr]::Zero, $true) | Out-Null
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
      $tabId = if ($cmd.tabId) { [string]$cmd.tabId } else { 'tab-1' }
      $activate = if ($null -ne $cmd.activate) { [bool]$cmd.activate } else { $true }
      $prevActiveId = $script:activeTabId
      $prevActiveEntry = if ($prevActiveId -and $prevActiveId -ne $tabId -and $script:tabs.ContainsKey($prevActiveId)) { $script:tabs[$prevActiveId] } else { $null }

      if ($script:tabs.ContainsKey($tabId)) {
        Close-Tab $tabId
      }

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

      $shellType = if ($cmd.shellType) { [string]$cmd.shellType } else { 'agy' }
      $cmdArgs = if ($shellType -eq 'powershell') {
        'powershell.exe -NoLogo -NoExit -Command "$Host.UI.RawUI.WindowTitle = ''' + $tag + '''"'
      } elseif ($shellType -eq 'cmd') {
        'cmd.exe /k "title ' + $tag + '"'
      } elseif ($agy) {
        'cmd.exe /k "title ' + $tag + ' & call %MIKU_CMD_AGY_Q%' + $autoYesFlag + $remoteControlFlag + $modeFlag + $effortFlag + $resumeFlag + '"'
      } else {
        'cmd.exe /k "title ' + $tag + '"'
      }

      $spParams = @{ FilePath = 'conhost.exe'; ArgumentList = $cmdArgs; PassThru = $true }
      if (-not $activate) { $spParams.WindowStyle = 'Hidden' }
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
        Send-Resp @{ id = $id; ok = $false; tabId = $tabId; error = 'Gagal menemukan jendela CMD.' }
        continue
      }

      $winPid = [uint32]0
      [MikuWin32]::GetWindowThreadProcessId($h, [ref]$winPid) | Out-Null
      $entry = @{
        hwnd = $h
        conPid = if ($winPid -gt 0) { [int]$winPid } elseif ($proc) { $proc.Id } else { 0 }
        hostPid = if ($proc) { $proc.Id } else { 0 }
        attachPid = 0
      }
      $script:tabs[$tabId] = $entry

      Apply-DockStyle $h $cmd.ownerHwnd
      $themed = $false
      try { $themed = [bool](Apply-ThemeForTab $entry $cmd) } catch {}
      $apid = Get-TabAttachPid $entry
      if ($null -ne $cmd.fontSize -and [int]$cmd.fontSize -gt 0 -and $apid -gt 0) {
        try { [MikuWin32]::ApplyFontSize($apid, $h, [int16]$cmd.fontSize) | Out-Null } catch {}
      }
      if ($null -ne $cmd.clickToMoveCursor) {
        try { [MikuPasteBridge]::SetClickMoveEnabled([bool]$cmd.clickToMoveCursor) } catch {}
      }
      $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
      if ($activate) {
        if ($prevActiveEntry -and [MikuWin32]::IsWindow($prevActiveEntry.hwnd)) {
          try { Clear-TabSearch $prevActiveEntry | Out-Null } catch {}
        }
        $flags = $SWP_FRAMECHANGED -bor $SWP_SHOWWINDOW
        [MikuWin32]::SetWindowPos($h, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $flags) | Out-Null
        Hide-Scrollbars $h
        if ($prevActiveEntry -and [MikuWin32]::IsWindow($prevActiveEntry.hwnd)) {
          [MikuWin32]::ShowWindow($prevActiveEntry.hwnd, $SW_HIDE) | Out-Null
        }
        $script:activeTabId = $tabId
        [MikuWin32]::SetForegroundWindow($h) | Out-Null
        try { [MikuPasteBridge]::SetTarget($h, $apid) } catch {}
      } else {
        $flags = $SWP_FRAMECHANGED -bor $SWP_NOACTIVATE
        [MikuWin32]::SetWindowPos($h, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $flags) | Out-Null
        Hide-Scrollbars $h
        [MikuWin32]::ShowWindow($h, $SW_HIDE) | Out-Null
      }
      try { Enable-QuickEditForTab $entry | Out-Null } catch {}
      Send-Resp @{ id = $id; ok = $true; tabId = $tabId; hwnd = $h.ToInt64(); pid = $entry.conPid; themed = $themed }
    }
    elseif ($op -eq 'switchtab') {
      $tabId = [string]$cmd.tabId
      $entry = Get-TabEntry $tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      if (-not $alive) {
        if ($tabId -and $script:tabs.ContainsKey($tabId)) { $script:tabs.Remove($tabId) }
        if ($script:activeTabId -eq $tabId) {
          $script:activeTabId = ''
          try { [MikuWin32]::ResetSearchState() } catch {}
          try { [MikuPasteBridge]::SetTarget([IntPtr]::Zero) } catch {}
        }
        Send-Resp @{ id = $id; ok = $false; alive = $false; tabId = $tabId }
        continue
      }
      $prevActiveId = $script:activeTabId
      $prevActiveEntry = if ($prevActiveId -and $prevActiveId -ne $tabId -and $script:tabs.ContainsKey($prevActiveId)) { $script:tabs[$prevActiveId] } else { $null }
      if ($prevActiveEntry) {
        try { Clear-TabSearch $prevActiveEntry | Out-Null } catch {}
      }
      $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
      [MikuWin32]::SetWindowPos($entry.hwnd, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $SWP_SHOWWINDOW) | Out-Null
      Hide-Scrollbars $entry.hwnd
      [MikuWin32]::ShowWindow($entry.hwnd, $SW_SHOW) | Out-Null
      if ($prevActiveEntry -and [MikuWin32]::IsWindow($prevActiveEntry.hwnd)) {
        [MikuWin32]::ShowWindow($prevActiveEntry.hwnd, $SW_HIDE) | Out-Null
      }
      $script:activeTabId = $tabId
      if ($cmd.focus) { [MikuWin32]::SetForegroundWindow($entry.hwnd) | Out-Null }
      $apid = Get-TabAttachPid $entry
      try { [MikuPasteBridge]::SetTarget($entry.hwnd, $apid) } catch {}
      Send-Resp @{ id = $id; ok = $true; alive = $true; tabId = $tabId }
    }
    elseif ($op -eq 'closetab') {
      $tabId = if ($cmd.tabId) { [string]$cmd.tabId } else { $script:activeTabId }
      if ($tabId) { Close-Tab $tabId }
      Send-Resp @{ id = $id; ok = $true; tabId = $tabId; remaining = $script:tabs.Count }
    }
    elseif ($op -eq 'move') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      if ($alive) {
        $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
        $flags = $SWP_NOACTIVATE
        if ($cmd.show) { $flags = $flags -bor $SWP_SHOWWINDOW }
        [MikuWin32]::SetWindowPos($entry.hwnd, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $flags) | Out-Null
        Hide-Scrollbars $entry.hwnd
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive }
    }
    elseif ($op -eq 'show') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      if ($alive) {
        $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
        [MikuWin32]::SetWindowPos($entry.hwnd, $insertAfter, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, $SWP_SHOWWINDOW) | Out-Null
        Hide-Scrollbars $entry.hwnd
        [MikuWin32]::ShowWindow($entry.hwnd, $SW_SHOW) | Out-Null
        if ($cmd.focus) { [MikuWin32]::SetForegroundWindow($entry.hwnd) | Out-Null }
        $apid = Get-TabAttachPid $entry
        try { [MikuPasteBridge]::SetTarget($entry.hwnd, $apid) } catch {}
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive }
    }
    elseif ($op -eq 'hide') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      if ($entry) {
        Hide-TabEntry $entry ($true)
      }
      Send-Resp @{ id = $id; ok = $true; alive = $alive }
    }
    elseif ($op -eq 'topmost') {
      $insertAfter = if ($cmd.topmost) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }
      $anyAlive = $false
      foreach ($k in @($script:tabs.Keys)) {
        $entry = $script:tabs[$k]
        if ($entry -and $entry.hwnd -ne [IntPtr]::Zero -and [MikuWin32]::IsWindow($entry.hwnd)) {
          [MikuWin32]::SetWindowPos($entry.hwnd, $insertAfter, 0, 0, 0, 0, $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE) | Out-Null
          $anyAlive = $true
        }
      }
      Send-Resp @{ id = $id; ok = $anyAlive; alive = $anyAlive }
    }
    elseif ($op -eq 'theme') {
      $anyAlive = $false
      $applied = $false
      foreach ($k in @($script:tabs.Keys)) {
        $entry = $script:tabs[$k]
        if ($entry -and $entry.hwnd -ne [IntPtr]::Zero -and [MikuWin32]::IsWindow($entry.hwnd)) {
          $anyAlive = $true
          if (Apply-ThemeForTab $entry $cmd) { $applied = $true }
        }
      }
      Send-Resp @{ id = $id; ok = $anyAlive; applied = $applied }
    }
    elseif ($op -eq 'ping') {
      $aliveIds = New-Object System.Collections.Generic.List[string]
      $deadIds = New-Object System.Collections.Generic.List[string]
      foreach ($k in @($script:tabs.Keys)) {
        $entry = $script:tabs[$k]
        $isAlive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
        if ($isAlive) {
          $aliveIds.Add([string]$k)
          if ($k -eq $script:activeTabId) { Hide-Scrollbars $entry.hwnd }
        } else {
          $deadIds.Add([string]$k)
          $script:tabs.Remove($k)
          if ($script:activeTabId -eq $k) {
            $script:activeTabId = ''
            try { [MikuWin32]::ResetSearchState() } catch {}
            try { [MikuPasteBridge]::SetTarget([IntPtr]::Zero) } catch {}
          }
        }
      }
      Send-Resp @{
        id = $id
        ok = $true
        alive = ($aliveIds.Count -gt 0)
        activeAlive = ($script:activeTabId -ne '')
        aliveTabs = $aliveIds.ToArray()
        deadTabs = $deadIds.ToArray()
      }
    }
    elseif ($op -eq 'sendtext') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $sent = $false
      if ($alive) {
        [MikuWin32]::SetForegroundWindow($entry.hwnd) | Out-Null
        $apid = Get-TabAttachPid $entry
        if ($apid -gt 0) {
          $sent = [bool]([MikuWin32]::WriteTextToConsoleInput($apid, [string]$cmd.text, [bool]$cmd.submit))
        }
        if (-not $sent) {
          $sent = [bool]([MikuWin32]::SendTextToConsole($entry.hwnd, [string]$cmd.text, [bool]$cmd.submit))
        }
      }
      Send-Resp @{ id = $id; ok = $sent; alive = $alive }
    }
    elseif ($op -eq 'quickedit') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $applied = $false
      if ($alive) { $applied = [bool](Enable-QuickEditForTab $entry) }
      Send-Resp @{ id = $id; ok = $alive; applied = $applied; alive = $alive }
    }
    elseif ($op -eq 'paste') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $pasted = $false
      if ($alive) {
        [MikuWin32]::SetForegroundWindow($entry.hwnd) | Out-Null
        $pasted = [bool]([MikuWin32]::PasteToConsole($entry.hwnd))
      }
      Send-Resp @{ id = $id; ok = $pasted; alive = $alive }
    }
    elseif ($op -eq 'search') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      if (-not $alive) {
        Send-Resp @{ id = $id; ok = $false; alive = $false; count = 0; index = -1 }
      } else {
        $apid = Get-TabAttachPid $entry
        if ($apid -eq 0) {
          Send-Resp @{ id = $id; ok = $false; alive = $true; count = 0; index = -1; error = 'No console pid' }
        } else {
          $sr = [MikuWin32]::SearchConsole($apid, $entry.hwnd, [string]$cmd.query, [bool]$cmd.caseSensitive, [bool]$cmd.regex)
          if (-not $sr.Ok -and $sr.Error -eq 'AttachConsole failed') { $entry.attachPid = 0 }
          Send-Resp @{ id = $id; ok = $sr.Ok; alive = $true; count = $sr.Count; index = $sr.Index; currentRow = $sr.CurrentRow; invalidRegex = $sr.InvalidRegex; error = $sr.Error }
        }
      }
    }
    elseif ($op -eq 'searchnav') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      if (-not $alive) {
        Send-Resp @{ id = $id; ok = $false; alive = $false; count = 0; index = -1 }
      } else {
        $apid = Get-TabAttachPid $entry
        if ($apid -eq 0) {
          Send-Resp @{ id = $id; ok = $false; alive = $true; count = 0; index = -1; error = 'No console pid' }
        } else {
          $sr = [MikuWin32]::NavigateSearch($apid, $entry.hwnd, [int]$cmd.delta)
          if (-not $sr.Ok -and $sr.Error -eq 'AttachConsole failed') { $entry.attachPid = 0 }
          Send-Resp @{ id = $id; ok = $sr.Ok; alive = $true; count = $sr.Count; index = $sr.Index; currentRow = $sr.CurrentRow; error = $sr.Error }
        }
      }
    }
    elseif ($op -eq 'searchclear') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $ok = $false
      if ($alive) {
        $ok = [bool](Clear-TabSearch $entry)
      } else {
        [MikuWin32]::ResetSearchState()
        $ok = $true
      }
      Send-Resp @{ id = $id; ok = $ok; alive = $alive }
    }
    elseif ($op -eq 'fontsize') {
      $targetSize = [int16]$cmd.fontSize
      $appliedSize = -1
      $anyOk = $false
      foreach ($k in @($script:tabs.Keys)) {
        $entry = $script:tabs[$k]
        if ($entry -and $entry.hwnd -ne [IntPtr]::Zero -and [MikuWin32]::IsWindow($entry.hwnd)) {
          $apid = Get-TabAttachPid $entry
          if ($apid -gt 0) {
            $resSz = [MikuWin32]::ApplyFontSize($apid, $entry.hwnd, $targetSize)
            if ($resSz -gt 0) {
              $appliedSize = $resSz
              $anyOk = $true
            }
          }
        }
      }
      Send-Resp @{ id = $id; ok = $anyOk; fontSize = $appliedSize }
    }
    elseif ($op -eq 'readoutput') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      if (-not $alive) {
        Send-Resp @{ id = $id; ok = $false; alive = $false; text = ''; lineCount = 0 }
      } else {
        $apid = Get-TabAttachPid $entry
        if ($apid -eq 0 -or -not [MikuWin32]::CanAttach($apid)) {
          $entry.attachPid = 0
          $apid = Get-TabAttachPid $entry
        }
        if ($apid -eq 0) {
          Send-Resp @{ id = $id; ok = $false; alive = $true; text = ''; lineCount = 0 }
        } else {
          [MikuWin32]::WriteReadOutputResp([int]$id, $apid, [int]$cmd.lastLines)
        }
      }
    }
    elseif ($op -eq 'clickcursor') {
      $en = [bool]$cmd.enabled
      try { [MikuPasteBridge]::SetClickMoveEnabled($en) } catch {}
      Send-Resp @{ id = $id; ok = $true; enabled = $en }
    }
    elseif ($op -eq 'movecursor') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $moved = $false
      if ($alive) {
        $apid = Get-TabAttachPid $entry
        if ($apid -gt 0) {
          $moved = [bool]([MikuWin32]::MoveCursorToCell($apid, $entry.hwnd, [int]$cmd.col, [int]$cmd.row, [bool]$cmd.cancelMark))
        }
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive; moved = $moved }
    }
    elseif ($op -eq 'scrollrow') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $scrolled = $false
      if ($alive) {
        $apid = Get-TabAttachPid $entry
        if ($apid -eq 0 -or -not [MikuWin32]::CanAttach($apid)) {
          $entry.attachPid = 0
          $apid = Get-TabAttachPid $entry
        }
        if ($apid -gt 0) {
          $scrolled = [bool]([MikuWin32]::ScrollToRow($apid, $entry.hwnd, [int]$cmd.row, [int]$cmd.col, [int]$cmd.len, [int]$cmd.topMargin))
        }
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive; scrolled = $scrolled }
    }
    elseif ($op -eq 'scrollbottom') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $scrolled = $false
      if ($alive) {
        $apid = Get-TabAttachPid $entry
        if ($apid -eq 0 -or -not [MikuWin32]::CanAttach($apid)) {
          $entry.attachPid = 0
          $apid = Get-TabAttachPid $entry
        }
        if ($apid -gt 0) {
          $scrolled = [bool]([MikuWin32]::ScrollToBottom($apid, $entry.hwnd))
        }
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive; scrolled = $scrolled }
    }
    elseif ($op -eq 'scrollpage') {
      $entry = Get-TabEntry $cmd.tabId
      $alive = ($null -ne $entry) -and ($entry.hwnd -ne [IntPtr]::Zero) -and [MikuWin32]::IsWindow($entry.hwnd)
      $scrolled = $false
      if ($alive) {
        $apid = Get-TabAttachPid $entry
        if ($apid -eq 0 -or -not [MikuWin32]::CanAttach($apid)) {
          $entry.attachPid = 0
          $apid = Get-TabAttachPid $entry
        }
        if ($apid -gt 0) {
          $scrolled = [bool]([MikuWin32]::ScrollByPage($apid, $entry.hwnd, [int]$cmd.direction))
        }
      }
      Send-Resp @{ id = $id; ok = $alive; alive = $alive; scrolled = $scrolled }
    }
    elseif ($op -eq 'close') {
      if ($cmd.tabId) {
        Close-Tab ([string]$cmd.tabId)
      } else {
        Close-AllTabs
      }
      Send-Resp @{ id = $id; ok = $true; remaining = $script:tabs.Count }
    }
    elseif ($op -eq 'quit') {
      try { [MikuPasteBridge]::Stop() } catch {}
      Close-AllTabs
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
  constructor({ onExited, onTabExited, onSearchShortcut, onTabShortcut, onVoiceShortcut, onZoomShortcut } = {}) {
    this.onExited = onExited || (() => {});
    this.onTabExited = onTabExited || (() => {});
    this.onSearchShortcut = onSearchShortcut || (() => {});
    this.onTabShortcut = onTabShortcut || (() => {});
    this.onVoiceShortcut = onVoiceShortcut || (() => {});
    this.onZoomShortcut = onZoomShortcut || (() => {});
    this.ps = null;
    this.readyPromise = null;
    this.pending = new Map();
    this.nextId = 1;
    this.tabs = new Map();
    this.activeTabId = '';
    this.hasSession = false;
    this.visible = false;
    this.cwd = '';
    this.autoYes = false;
    this.remoteControl = false;
    this.agyMode = '';
    this.agyEffort = '';
    this.shellType = 'agy';
    this.pollTimer = null;
    this.quickEditTimers = new Map();
  }

  _syncActiveProps() {
    this.hasSession = this.tabs.size > 0;
    const active = (this.activeTabId && this.tabs.get(this.activeTabId)) || this.tabs.values().next().value || null;
    if (active) {
      this.activeTabId = active.id;
      this.cwd = active.cwd || '';
      this.autoYes = Boolean(active.autoYes);
      this.remoteControl = Boolean(active.remoteControl);
      this.agyMode = active.agyMode || '';
      this.agyEffort = active.agyEffort || '';
      this.shellType = active.shellType || 'agy';
    } else {
      this.activeTabId = '';
      this.cwd = '';
      this.autoYes = false;
      this.remoteControl = false;
      this.agyMode = '';
      this.agyEffort = '';
      this.shellType = 'agy';
    }
  }

  _clearQuickEditTimers(tabId) {
    if (tabId) {
      const timers = this.quickEditTimers.get(tabId);
      if (timers) {
        for (const t of timers) clearTimeout(t);
        this.quickEditTimers.delete(tabId);
      }
      return;
    }
    for (const timers of this.quickEditTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    this.quickEditTimers.clear();
  }

  _scheduleQuickEdit(tabId) {
    this._clearQuickEditTimers(tabId);
    const list = [];
    // Re-apply QuickEdit after AGY CLI finishes initializing its TUI console mode
    for (const delay of [1400, 3200, 6000]) {
      const t = setTimeout(() => {
        if (this.tabs.has(tabId) && this.ps) {
          this._send({ op: 'quickedit', tabId }).catch(() => {});
        }
      }, delay);
      list.push(t);
    }
    this.quickEditTimers.set(tabId, list);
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
          if (msg.event === 'search-shortcut') {
            this.onSearchShortcut();
            continue;
          }
          if (msg.event === 'voice-shortcut') {
            this.onVoiceShortcut();
            continue;
          }
          if (msg.event === 'zoom-shortcut') {
            this.onZoomShortcut(String(msg.action || ''));
            continue;
          }
          if (msg.event === 'tab-shortcut') {
            this.onTabShortcut(String(msg.action || ''), typeof msg.index === 'number' ? msg.index : -1);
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
        this._clearQuickEditTimers();
        this.tabs.clear();
        this._syncActiveProps();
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
      if (this.tabs.size === 0 || !this.ps) return;
      const res = await this._send({ op: 'ping' });
      if (!this.ps) return;
      const deadList = Array.isArray(res.deadTabs)
        ? res.deadTabs
        : (res.deadTabs ? [res.deadTabs] : []);
      for (const rawId of deadList) {
        const tid = String(rawId || '');
        if (!tid) continue;
        this._clearQuickEditTimers(tid);
        if (this.tabs.delete(tid)) {
          if (this.activeTabId === tid) this.activeTabId = '';
          this._syncActiveProps();
          this.onTabExited(tid);
        }
      }
      if (this.tabs.size === 0 || !res.alive) {
        this._clearQuickEditTimers();
        this.tabs.clear();
        this._syncActiveProps();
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
    tabId = 'tab-1',
    activate = true,
    shellType = 'agy',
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
    fontSize = 16,
    clickToMoveCursor = true,
    ownerHwnd = '',
  }) {
    const resolvedTabId = String(tabId || 'tab-1');
    const shouldActivate = activate !== false;
    const resolvedShellType = ['agy', 'powershell', 'cmd'].includes(shellType) ? shellType : 'agy';
    const themeChanged = Boolean(theme && theme !== this.theme);
    this.theme = theme;
    const resolvedCwd = cwd && fs.existsSync(cwd) ? cwd : path.resolve(__dirname, '..');
    const resolvedAutoYes = resolvedShellType === 'agy' ? Boolean(autoYes) : false;
    const resolvedRemoteControl = resolvedShellType === 'agy' ? Boolean(remoteControl) : false;
    const resolvedMode = resolvedShellType === 'agy' && ['auto', 'plan', 'accept-edits'].includes(agyMode) ? agyMode : '';
    const resolvedEffort = resolvedShellType === 'agy' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(agyEffort) ? agyEffort : '';
    const existing = this.tabs.get(resolvedTabId);
    if (
      existing &&
      !restart &&
      existing.shellType === resolvedShellType &&
      resolvedCwd === existing.cwd &&
      resolvedAutoYes === existing.autoYes &&
      resolvedRemoteControl === existing.remoteControl &&
      resolvedMode === existing.agyMode &&
      resolvedEffort === existing.agyEffort
    ) {
      if (themeChanged) {
        await this._send({ op: 'theme', ...themePayload(theme) });
      }
      if (shouldActivate) {
        const shown = resolvedTabId !== this.activeTabId
          ? await this.switchTab(resolvedTabId, { rect, topmost, focus: true })
          : await this.show({ tabId: resolvedTabId, rect, topmost, focus: true });
        if (shown.alive) return shown;
      } else {
        return { ok: true, alive: true, tabId: resolvedTabId };
      }
    }

    const safeResumeId = resolvedShellType === 'agy' && typeof resumeConversationId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(resumeConversationId.trim())
      ? resumeConversationId.trim()
      : '';
    const tag = `MIKU_CMD_${crypto.randomBytes(4).toString('hex')}`;
    const res = await this._send({
      op: 'open',
      tabId: resolvedTabId,
      activate: shouldActivate,
      shellType: resolvedShellType,
      tag,
      cwd: resolvedCwd,
      agy: resolvedShellType === 'agy' ? (agyPath || '') : '',
      autoYes: resolvedAutoYes,
      remoteControl: resolvedRemoteControl,
      agyMode: resolvedMode,
      agyEffort: resolvedEffort,
      resumeConversationId: safeResumeId,
      continueLast: resolvedShellType === 'agy' && Boolean(!safeResumeId && continueLast),
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      topmost: Boolean(topmost),
      fontSize: Math.max(10, Math.min(32, Number(fontSize) || 16)),
      clickToMoveCursor: clickToMoveCursor !== false,
      ownerHwnd: ownerHwnd ? String(ownerHwnd) : '',
      ...themePayload(theme),
    });

    if (res.ok) {
      this.tabs.set(resolvedTabId, {
        id: resolvedTabId,
        shellType: resolvedShellType,
        cwd: resolvedCwd,
        autoYes: resolvedAutoYes,
        remoteControl: resolvedRemoteControl,
        agyMode: resolvedMode,
        agyEffort: resolvedEffort,
      });
      if (shouldActivate) {
        this.activeTabId = resolvedTabId;
        this.visible = true;
      }
      this._syncActiveProps();
      this._startPolling();
      this._scheduleQuickEdit(resolvedTabId);
    }
    return res;
  }

  async switchTab(tabId, { rect, topmost = true, focus = true } = {}) {
    const resolvedTabId = String(tabId || '');
    if (!resolvedTabId || !this.tabs.has(resolvedTabId) || !this.ps) {
      return { ok: false, alive: false, tabId: resolvedTabId };
    }
    const res = await this._send({
      op: 'switchtab',
      tabId: resolvedTabId,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      topmost: Boolean(topmost),
      focus: Boolean(focus),
    });
    if (!res.alive) {
      this._clearQuickEditTimers(resolvedTabId);
      this.tabs.delete(resolvedTabId);
      if (this.activeTabId === resolvedTabId) this.activeTabId = '';
      this._syncActiveProps();
      if (this.tabs.size === 0) {
        this.visible = false;
        this._stopPolling();
      }
    } else if (res.ok) {
      this.activeTabId = resolvedTabId;
      this.visible = true;
      this._syncActiveProps();
    }
    return res;
  }

  async closeTab(tabId) {
    const resolvedTabId = String(tabId || this.activeTabId || '');
    if (!resolvedTabId) return { ok: true, remaining: this.tabs.size };
    this._clearQuickEditTimers(resolvedTabId);
    this.tabs.delete(resolvedTabId);
    if (this.activeTabId === resolvedTabId) this.activeTabId = '';
    this._syncActiveProps();
    if (this.tabs.size === 0) {
      this.visible = false;
      this._stopPolling();
    }
    if (!this.ps) return { ok: true, remaining: this.tabs.size };
    return this._send({ op: 'closetab', tabId: resolvedTabId });
  }

  async sendText(text, { submit = true, tabId = '' } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false };
    return this._send({
      op: 'sendtext',
      tabId: String(tabId || this.activeTabId || ''),
      text: String(text || ''),
      submit: Boolean(submit),
    });
  }

  async search(query, { caseSensitive = false, regex = false, tabId = '' } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false, count: 0, index: -1 };
    return this._send({
      op: 'search',
      tabId: String(tabId || this.activeTabId || ''),
      query: String(query || ''),
      caseSensitive: Boolean(caseSensitive),
      regex: Boolean(regex),
    });
  }

  async navigateSearch(delta = 1, tabId = '') {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false, count: 0, index: -1 };
    return this._send({
      op: 'searchnav',
      tabId: String(tabId || this.activeTabId || ''),
      delta: Number(delta) || 1,
    });
  }

  async clearSearch(tabId = '') {
    if (!this.hasSession || !this.ps) return { ok: true, alive: false };
    return this._send({ op: 'searchclear', tabId: String(tabId || this.activeTabId || '') });
  }

  async setFontSize(fontSize) {
    const clamped = Math.max(10, Math.min(32, Math.round(Number(fontSize) || 16)));
    if (!this.hasSession || !this.ps) return { ok: false, fontSize: clamped };
    return this._send({ op: 'fontsize', fontSize: clamped });
  }

  async readOutput({ lastLines = 0, tabId = '' } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false, text: '', lineCount: 0 };
    return this._send({
      op: 'readoutput',
      tabId: String(tabId || this.activeTabId || ''),
      lastLines: Math.max(0, Math.floor(Number(lastLines) || 0)),
    });
  }

  async setClickMoveCursor(enabled) {
    if (!this.hasSession || !this.ps) return { ok: true, enabled: Boolean(enabled) };
    return this._send({ op: 'clickcursor', enabled: Boolean(enabled) });
  }

  async moveCursorToCell(col, row, { tabId = '', cancelMark = false } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false, moved: false };
    return this._send({
      op: 'movecursor',
      tabId: String(tabId || this.activeTabId || ''),
      col: Math.floor(Number(col)),
      row: Math.floor(Number(row)),
      cancelMark: Boolean(cancelMark),
    });
  }

  async scrollToRow(row, { col = 0, len = 0, topMargin = 2, tabId = '' } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false, scrolled: false };
    return this._send({
      op: 'scrollrow',
      tabId: String(tabId || this.activeTabId || ''),
      row: Math.max(0, Math.floor(Number(row) || 0)),
      col: Math.max(0, Math.floor(Number(col) || 0)),
      len: Math.max(0, Math.floor(Number(len) || 0)),
      topMargin: Math.max(0, Math.floor(Number(topMargin) || 0)),
    });
  }

  async scrollToBottom({ tabId = '' } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false, scrolled: false };
    return this._send({
      op: 'scrollbottom',
      tabId: String(tabId || this.activeTabId || ''),
    });
  }

  async scrollByPage(direction = -1, { tabId = '' } = {}) {
    if (!this.hasSession || !this.ps) return { ok: false, alive: false, scrolled: false };
    return this._send({
      op: 'scrollpage',
      tabId: String(tabId || this.activeTabId || ''),
      direction: Number(direction) >= 0 ? 1 : -1,
    });
  }

  async show({ tabId = '', rect, topmost = true, focus = true }) {
    const targetId = String(tabId || this.activeTabId || '');
    if (!this.hasSession || !targetId) return { ok: false, alive: false };
    const res = await this._send({
      op: 'show',
      tabId: targetId,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      topmost: Boolean(topmost),
      focus: Boolean(focus),
    });
    if (!res.alive) {
      this._clearQuickEditTimers(targetId);
      this.tabs.delete(targetId);
      if (this.activeTabId === targetId) this.activeTabId = '';
      this._syncActiveProps();
      if (this.tabs.size === 0) {
        this.visible = false;
        this._stopPolling();
      }
    } else {
      this.visible = true;
    }
    return res;
  }

  async move({ tabId = '', rect, topmost = true, show = false }) {
    const targetId = String(tabId || this.activeTabId || '');
    if (!this.hasSession || !targetId || (!this.visible && !show)) return { ok: false };
    return this._send({
      op: 'move',
      tabId: targetId,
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
    return this._send({ op: 'hide', tabId: String(this.activeTabId || '') });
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

  async close(tabId = '') {
    if (tabId) return this.closeTab(tabId);
    this._stopPolling();
    this._clearQuickEditTimers();
    this.tabs.clear();
    this._syncActiveProps();
    this.visible = false;
    if (!this.ps) return;
    await this._send({ op: 'close' });
  }

  dispose() {
    this._stopPolling();
    this._clearQuickEditTimers();
    this.tabs.clear();
    this._syncActiveProps();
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

function formatDroppedPathsForTerminal(paths) {
  if (!Array.isArray(paths)) return '';
  const formatted = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim();
    if (!p) continue;
    if (/[ \t&();'"`$#@,^!=%]/.test(p)) {
      formatted.push(`"${p.replace(/"/g, '\\"')}"`);
    } else {
      formatted.push(p);
    }
  }
  return formatted.length > 0 ? formatted.join(' ') + ' ' : '';
}

function normalizeOcrTextForTerminal(text) {
  if (typeof text !== 'string') return '';
  return text.trim().replace(/\r?\n+/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

const TAB_CONV_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function buildTerminalTabsSnapshot({
  tabs = [],
  activeTabId = '',
  openMiniCmd = false,
  wasFullscreen = false,
  fallbackCwd = '',
  fallbackConversationId = '',
  fallbackContinueLast = false,
  maxTabs = 8,
} = {}) {
  const limit = Math.max(1, Math.floor(Number(maxTabs) || 8));
  const rawList = Array.isArray(tabs) ? tabs.slice(0, limit) : [];

  const serialized = rawList.map((tab) => {
    const shellType = ['agy', 'powershell', 'cmd'].includes(tab && tab.shellType) ? tab.shellType : 'agy';
    const isAgy = shellType === 'agy';
    const rawConv = isAgy && typeof tab.conversationId === 'string' ? tab.conversationId.trim() : '';
    const conversationId = TAB_CONV_ID_RE.test(rawConv) ? rawConv : '';
    const wantsContinue = isAgy && !conversationId && !tab.awaitingNewConversation && (tab.continueLast !== false);
    return {
      title: typeof (tab && tab.title) === 'string' ? tab.title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40) : '',
      shellType,
      cwd: typeof (tab && tab.cwd) === 'string' ? tab.cwd.trim() : '',
      autoYes: isAgy ? Boolean(tab && tab.autoYes) : false,
      remoteControl: isAgy ? Boolean(tab && tab.remoteControl) : false,
      agyMode: isAgy && ['auto', 'plan', 'accept-edits'].includes(tab && tab.agyMode) ? tab.agyMode : '',
      agyEffort: isAgy && ['low', 'medium', 'high', 'xhigh', 'max'].includes(tab && tab.agyEffort) ? tab.agyEffort : '',
      conversationId,
      continueLast: wantsContinue,
    };
  });

  let activeIndex = rawList.findIndex((t) => t && t.id === activeTabId);
  if (serialized.length === 0 && fallbackCwd) {
    const cleanFallbackConv = typeof fallbackConversationId === 'string' && TAB_CONV_ID_RE.test(fallbackConversationId.trim())
      ? fallbackConversationId.trim()
      : '';
    serialized.push({
      title: '',
      shellType: 'agy',
      cwd: String(fallbackCwd).trim(),
      autoYes: false,
      remoteControl: false,
      agyMode: '',
      agyEffort: '',
      conversationId: cleanFallbackConv,
      continueLast: !cleanFallbackConv && Boolean(fallbackContinueLast),
    });
    activeIndex = 0;
  }

  if (serialized.length === 0) return null;
  if (activeIndex < 0 || activeIndex >= serialized.length) activeIndex = 0;

  // Ensure at most one AGY tab without a specific conversationId uses --continue (prefer the active tab).
  let continueAssigned = false;
  if (serialized[activeIndex].continueLast) {
    continueAssigned = true;
  }
  for (let i = 0; i < serialized.length; i++) {
    if (i === activeIndex) continue;
    if (serialized[i].continueLast) {
      if (continueAssigned) {
        serialized[i].continueLast = false;
      } else {
        continueAssigned = true;
      }
    }
  }

  const active = serialized[activeIndex];
  return {
    openMiniCmd: Boolean(openMiniCmd),
    wasFullscreen: Boolean(wasFullscreen),
    activeIndex,
    tabs: serialized,
    cwd: active.cwd || '',
    conversationId: active.conversationId || '',
    continueLast: Boolean(active.continueLast),
    savedAt: Date.now(),
  };
}

function normalizeRestoredTabsSnapshot(snapshot, { defaultCwd = '', maxTabs = 8 } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const limit = Math.max(1, Math.floor(Number(maxTabs) || 8));
  const rawTabs = Array.isArray(snapshot.tabs) && snapshot.tabs.length > 0
    ? snapshot.tabs.slice(0, limit)
    : (snapshot.cwd || snapshot.conversationId || snapshot.continueLast
      ? [{
          title: '',
          shellType: 'agy',
          cwd: snapshot.cwd || defaultCwd,
          conversationId: snapshot.conversationId || '',
          continueLast: Boolean(snapshot.continueLast),
        }]
      : []);

  if (rawTabs.length === 0) return null;

  const tabs = rawTabs.map((item) => {
    const shellType = ['agy', 'powershell', 'cmd'].includes(item && item.shellType) ? item.shellType : 'agy';
    const isAgy = shellType === 'agy';
    const rawConv = isAgy && typeof item.conversationId === 'string' ? item.conversationId.trim() : '';
    const conversationId = TAB_CONV_ID_RE.test(rawConv) ? rawConv : '';
    return {
      title: typeof (item && item.title) === 'string' ? item.title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40) : '',
      shellType,
      cwd: (typeof (item && item.cwd) === 'string' && item.cwd.trim()) ? item.cwd.trim() : String(defaultCwd || ''),
      autoYes: isAgy ? Boolean(item && item.autoYes) : false,
      remoteControl: isAgy ? Boolean(item && item.remoteControl) : false,
      agyMode: isAgy && ['auto', 'plan', 'accept-edits'].includes(item && item.agyMode) ? item.agyMode : '',
      agyEffort: isAgy && ['low', 'medium', 'high', 'xhigh', 'max'].includes(item && item.agyEffort) ? item.agyEffort : '',
      conversationId,
      continueLast: isAgy && !conversationId && Boolean(item && item.continueLast),
    };
  });

  let activeIndex = Number.isInteger(snapshot.activeIndex) ? snapshot.activeIndex : 0;
  if (activeIndex < 0 || activeIndex >= tabs.length) activeIndex = 0;

  let continueAssigned = false;
  if (tabs[activeIndex].continueLast) continueAssigned = true;
  for (let i = 0; i < tabs.length; i++) {
    if (i === activeIndex) continue;
    if (tabs[i].continueLast) {
      if (continueAssigned) tabs[i].continueLast = false;
      else continueAssigned = true;
    }
  }

  return {
    openMiniCmd: Boolean(snapshot.openMiniCmd),
    wasFullscreen: Boolean(snapshot.wasFullscreen),
    activeIndex,
    tabs,
    cwd: tabs[activeIndex].cwd || '',
    conversationId: tabs[activeIndex].conversationId || '',
    continueLast: Boolean(tabs[activeIndex].continueLast),
    savedAt: Number(snapshot.savedAt) || Date.now(),
  };
}

module.exports = {
  MiniCmdController,
  formatDroppedPathsForTerminal,
  normalizeOcrTextForTerminal,
  buildTerminalTabsSnapshot,
  normalizeRestoredTabsSnapshot,
};
