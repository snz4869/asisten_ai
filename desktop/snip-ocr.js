const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SNIP_OCR_PS = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class MikuSnipDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr val);
}
'@
try { [MikuSnipDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch {}

$rawIn = [Console]::In.ReadToEnd()
$req = $rawIn | ConvertFrom-Json

function Send-Out($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 5))
}

if ($req.op -eq 'capture') {
  $x = [int]$req.x
  $y = [int]$req.y
  $w = [Math]::Max(1, [int]$req.width)
  $h = [Math]::Max(1, [int]$req.height)
  $outPath = [string]$req.outPath

  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)), [System.Drawing.CopyPixelOperation]::SourceCopy)
    $dir = Split-Path -Parent $outPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $g.Dispose()
    $bmp.Dispose()
  }
  Send-Out @{ ok = $true; path = $outPath; width = $w; height = $h }
  exit 0
}

if ($req.op -eq 'crop_ocr') {
  $srcPath = [string]$req.sourcePath
  $outPath = [string]$req.outCropPath
  $doOcr = [bool]$req.doOcr

  if (-not (Test-Path $srcPath)) {
    Send-Out @{ ok = $false; error = 'File tangkapan layar tidak ditemukan.' }
    exit 0
  }

  $srcBmp = [System.Drawing.Bitmap]::FromFile($srcPath)
  $ocrTempPath = ''
  try {
    $cx = [Math]::Max(0, [Math]::Min($srcBmp.Width - 1, [int]$req.x))
    $cy = [Math]::Max(0, [Math]::Min($srcBmp.Height - 1, [int]$req.y))
    $cw = [Math]::Max(1, [Math]::Min($srcBmp.Width - $cx, [int]$req.width))
    $ch = [Math]::Max(1, [Math]::Min($srcBmp.Height - $cy, [int]$req.height))

    $cropBmp = New-Object System.Drawing.Bitmap($cw, $ch, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($cropBmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $srcRect = New-Object System.Drawing.Rectangle($cx, $cy, $cw, $ch)
      $dstRect = New-Object System.Drawing.Rectangle(0, 0, $cw, $ch)
      $g.DrawImage($srcBmp, $dstRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
      $cropBmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
      $g.Dispose()
    }

    $ocrText = ''
    $lineCount = 0
    $langTag = ''
    if ($doOcr) {
      # Upscale small snippets 2x so small UI/code text is recognized accurately
      $ocrTargetPath = $outPath
      if ($cw -lt 520 -or $ch -lt 160) {
        $scale = 2
        $uw = [Math]::Min(3600, $cw * $scale)
        $uh = [Math]::Min(3600, $ch * $scale)
        $upBmp = New-Object System.Drawing.Bitmap($uw, $uh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $ug = [System.Drawing.Graphics]::FromImage($upBmp)
        try {
          $ug.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $ug.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
          $ug.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
          $ug.DrawImage($cropBmp, 0, 0, $uw, $uh)
          $ocrTempPath = $outPath + '.ocr2x.png'
          $upBmp.Save($ocrTempPath, [System.Drawing.Imaging.ImageFormat]::Png)
          $ocrTargetPath = $ocrTempPath
        } finally {
          $ug.Dispose()
          $upBmp.Dispose()
        }
      }

      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
      })[0]
      function Await-WinRT($WinRtTask, $ResultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        return $netTask.Result
      }

      [void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
      [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
      [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
      [void][Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]

      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if ($null -eq $engine) {
        $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
        if ($langs -and $langs.Count -gt 0) {
          $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs[0])
        }
      }
      if ($null -eq $engine) {
        Send-Out @{ ok = $false; error = 'Engine Windows OCR belum tersedia di perangkat ini.' }
        exit 0
      }

      $langTag = $engine.RecognizerLanguage.LanguageTag
      $sFile = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ocrTargetPath)) ([Windows.Storage.StorageFile])
      $stream = Await-WinRT ($sFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      try {
        $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $softBmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $ocrRes = Await-WinRT ($engine.RecognizeAsync($softBmp)) ([Windows.Media.Ocr.OcrResult])
        $lines = @($ocrRes.Lines | ForEach-Object { $_.Text })
        $lineCount = $lines.Count
        $ocrText = ($lines -join "\`n").Trim()
      } finally {
        $stream.Dispose()
      }
    }

    $cropBmp.Dispose()
    Send-Out @{
      ok = $true
      cropPath = $outPath
      width = $cw
      height = $ch
      text = $ocrText
      lineCount = $lineCount
      language = $langTag
    }
  } finally {
    $srcBmp.Dispose()
    if ($ocrTempPath -and (Test-Path $ocrTempPath)) {
      Remove-Item $ocrTempPath -Force -ErrorAction SilentlyContinue
    }
  }
  exit 0
}

Send-Out @{ ok = $false; error = 'Operasi tidak dikenali.' }
`;

function ensureHelperScript() {
  const hash = crypto.createHash('sha1').update(SNIP_OCR_PS).digest('hex').slice(0, 12);
  const scriptPath = path.join(os.tmpdir(), `miku-snip-ocr-${hash}.ps1`);
  if (!fs.existsSync(scriptPath)) {
    fs.writeFileSync(scriptPath, SNIP_OCR_PS, 'utf8');
  }
  return scriptPath;
}

function runSnipHelper(payload, timeoutMs = 20000) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'Quick Snip + OCR Offline hanya didukung di Windows.' });
  }
  let scriptPath;
  try {
    scriptPath = ensureHelperScript();
  } catch (err) {
    return Promise.resolve({ ok: false, error: `Gagal menyiapkan helper OCR: ${err.message}` });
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
        const errMsg = String(stderr || (err && err.message) || 'Gagal menjalankan helper Snip/OCR.').trim();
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

async function captureScreenRegion({ x, y, width, height, outPath }) {
  const targetPath = outPath || path.join(os.tmpdir(), `miku-snip-full-${Date.now()}.png`);
  return runSnipHelper({
    op: 'capture',
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    outPath: targetPath,
  });
}

async function cropAndOcr({ sourcePath, x, y, width, height, outCropPath, doOcr = true }) {
  const targetCrop = outCropPath || path.join(os.tmpdir(), `miku-snip-crop-${Date.now()}.png`);
  return runSnipHelper({
    op: 'crop_ocr',
    sourcePath,
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    outCropPath: targetCrop,
    doOcr: Boolean(doOcr),
  });
}

module.exports = {
  captureScreenRegion,
  cropAndOcr,
};
