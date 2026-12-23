param(
  [switch]$SkipPython,
  [switch]$SkipModels,
  [switch]$SkipAgy,
  [switch]$NoLaunch,
  [switch]$NoShortcut,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$ManifestPath = Join-Path $ScriptDir 'models-manifest.json'
$BundledDir = Join-Path $ScriptDir 'voice-assets'
$ModelsRoot = Join-Path $env:APPDATA 'miku-agy-neon-high\models'

$Summary = New-Object System.Collections.ArrayList
$Notes = New-Object System.Collections.ArrayList

function Add-Status {
  param(
    [string]$Item,
    [string]$State,
    [string]$Detail
  )
  [void]$Summary.Add([PSCustomObject]@{
    Item   = $Item
    State  = $State
    Detail = $Detail
  })
}

function Write-Step {
  param([string]$Message)
  Write-Host ''
  Write-Host "=== $Message ===" -ForegroundColor Cyan
}

function Refresh-SessionPath {
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = @()
  if ($machinePath) { $parts += ($machinePath -split ';') }
  if ($userPath) { $parts += ($userPath -split ';') }
  if ($env:PATH) { $parts += ($env:PATH -split ';') }

  $extraPaths = @(
    (Join-Path $env:ProgramFiles 'nodejs'),
    (Join-Path $env:LOCALAPPDATA 'agy\bin'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\Scripts'),
    (Join-Path $env:ProgramFiles 'Git\cmd')
  )
  $parts += $extraPaths

  $seen = @{}
  $clean = @()
  foreach ($p in $parts) {
    if ([string]::IsNullOrWhiteSpace($p)) { continue }
    $norm = $p.Trim()
    $key = $norm.ToLowerInvariant().TrimEnd('\')
    if (-not $seen.ContainsKey($key)) {
      $seen[$key] = $true
      $clean += $norm
    }
  }
  $env:PATH = ($clean -join ';')
}

function Test-Winget {
  $cmd = Get-Command winget.exe -ErrorAction SilentlyContinue
  return ($null -ne $cmd)
}

function Get-NodeMajorVersion {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($null -eq $cmd) { $cmd = Get-Command node -ErrorAction SilentlyContinue }
  if ($null -eq $cmd) { return 0 }
  try {
    $raw = (& $cmd.Source -v 2>$null)
    if ($raw -match '^v?(\d+)\.') {
      return [int]$Matches[1]
    }
  } catch {}
  return 0
}

function Find-Python {
  $candidates = @(
    @{ Bin = 'py'; Args = @('-3') },
    @{ Bin = 'python'; Args = @() },
    @{ Bin = 'python3'; Args = @() }
  )
  foreach ($c in $candidates) {
    $cmd = Get-Command $c.Bin -ErrorAction SilentlyContinue
    if ($null -eq $cmd) { continue }
    try {
      $exeArgs = @()
      $exeArgs += $c.Args
      $exeArgs += '-c'
      $exeArgs += 'import sys; print(sys.executable)'
      $out = & $cmd.Source @exeArgs 2>$null
      if ($LASTEXITCODE -eq 0 -and $out) {
        $pyExe = ($out | Select-Object -First 1).ToString().Trim()
        if ($pyExe -and (Test-Path $pyExe)) {
          return $pyExe
        }
      }
    } catch {}
  }
  return $null
}

function Download-FileAtomic {
  param(
    [string]$Url,
    [string]$DestPath,
    [long]$MinBytes
  )
  $parent = Split-Path -Parent $DestPath
  if ($parent -and -not (Test-Path $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  $partPath = "$DestPath.part"
  if (Test-Path $partPath) {
    Remove-Item -Path $partPath -Force -ErrorAction SilentlyContinue
  }

  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  $downloaded = $false
  if ($null -ne $curl) {
    & $curl.Source -fL --retry 3 --retry-delay 2 -# -o $partPath $Url
    if ($LASTEXITCODE -eq 0 -and (Test-Path $partPath)) {
      $downloaded = $true
    }
  }

  if (-not $downloaded) {
    Write-Host "  (Fallback ke Invoke-WebRequest untuk mengunduh...)" -ForegroundColor Yellow
    $prevProg = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
      Invoke-WebRequest -Uri $Url -OutFile $partPath -UseBasicParsing
      if (Test-Path $partPath) { $downloaded = $true }
    } finally {
      $ProgressPreference = $prevProg
    }
  }

  if (-not $downloaded -or -not (Test-Path $partPath)) {
    throw "Gagal mengunduh: $Url"
  }

  $size = (Get-Item $partPath).Length
  if ($size -lt $MinBytes) {
    Remove-Item -Path $partPath -Force -ErrorAction SilentlyContinue
    throw "Ukuran file terlalu kecil ($size bytes < $MinBytes bytes): $Url"
  }

  Move-Item -Path $partPath -Destination $DestPath -Force
}

Write-Host '============================================================' -ForegroundColor Magenta
Write-Host '  MIKU / MAO DESKTOP COMPANION - SETUP 1 KLIK (WINDOWS)' -ForegroundColor Magenta
Write-Host '============================================================' -ForegroundColor Magenta
Write-Host "Repo   : $RepoRoot"
Write-Host "Models : $ModelsRoot"

Refresh-SessionPath
$hasWinget = Test-Winget

# 1. Node.js LTS
Write-Step '1/7 Cek & Install Node.js LTS (>= v18)'
$nodeMajor = Get-NodeMajorVersion
if ($nodeMajor -ge 18) {
  $nodeVer = (& node -v 2>$null).ToString().Trim()
  Write-Host "[OK] Node.js $nodeVer sudah terpasang." -ForegroundColor Green
  Add-Status 'Node.js' 'OK' $nodeVer
} else {
  if ($hasWinget) {
    Write-Host 'Menginstall Node.js LTS via winget...' -ForegroundColor Yellow
    & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    Refresh-SessionPath
    $nodeMajor = Get-NodeMajorVersion
  }
  if ($nodeMajor -ge 18) {
    $nodeVer = (& node -v 2>$null).ToString().Trim()
    Write-Host "[OK] Node.js $nodeVer berhasil terpasang." -ForegroundColor Green
    Add-Status 'Node.js' 'OK' "$nodeVer (baru dipasang)"
  } else {
    Write-Host '[ERROR] Node.js LTS (>= v18) belum tersedia.' -ForegroundColor Red
    Write-Host 'Silakan install manual dari https://nodejs.org/ lalu jalankan ulang Install-Miku.bat.' -ForegroundColor Red
    Add-Status 'Node.js' 'FAIL' 'Tidak ditemukan (install manual dari https://nodejs.org/)'
    exit 1
  }
}

# 2. Git
Write-Step '2/7 Cek & Install Git'
$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if ($null -eq $gitCmd) { $gitCmd = Get-Command git -ErrorAction SilentlyContinue }
if ($null -ne $gitCmd) {
  $gitVer = (& $gitCmd.Source --version 2>$null).ToString().Trim()
  Write-Host "[OK] $gitVer" -ForegroundColor Green
  Add-Status 'Git' 'OK' $gitVer
} elseif ($hasWinget) {
  Write-Host 'Menginstall Git via winget...' -ForegroundColor Yellow
  & winget install --id Git.Git -e --accept-source-agreements --accept-package-agreements
  Refresh-SessionPath
  $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($null -ne $gitCmd) {
    $gitVer = (& $gitCmd.Source --version 2>$null).ToString().Trim()
    Write-Host "[OK] $gitVer berhasil terpasang." -ForegroundColor Green
    Add-Status 'Git' 'OK' "$gitVer (baru dipasang)"
  } else {
    Write-Host '[WARN] Git belum terdeteksi di PATH. Fitur Git Changes / Rollback mungkin butuh restart terminal.' -ForegroundColor Yellow
    Add-Status 'Git' 'WARN' 'Install belum terdeteksi di PATH'
  }
} else {
  Write-Host '[WARN] Git tidak ditemukan dan winget tidak tersedia. Install manual dari https://git-scm.com/.' -ForegroundColor Yellow
  Add-Status 'Git' 'WARN' 'Tidak ditemukan (opsional untuk Changes/Rollback)'
}

# 3. AGY CLI
Write-Step '3/7 Cek & Install AGY CLI'
if ($SkipAgy) {
  Write-Host '[SKIP] Dilewati (--SkipAgy).' -ForegroundColor DarkGray
  Add-Status 'AGY CLI' 'SKIP' 'Dilewati via -SkipAgy'
} else {
  $agyExe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
  $agyCmd = Get-Command agy -ErrorAction SilentlyContinue
  $agyReady = ($null -ne $agyCmd) -or (Test-Path $agyExe)
  if ($agyReady) {
    $agyPath = if ($null -ne $agyCmd) { $agyCmd.Source } else { $agyExe }
    Write-Host "[OK] AGY CLI ditemukan: $agyPath" -ForegroundColor Green
    Add-Status 'AGY CLI' 'OK' $agyPath
  } else {
    Write-Host 'Menginstall AGY CLI dari https://antigravity.google/cli/install.ps1 ...' -ForegroundColor Yellow
    try {
      $installerScript = Invoke-RestMethod -Uri 'https://antigravity.google/cli/install.ps1' -UseBasicParsing
      Invoke-Expression $installerScript
      Refresh-SessionPath
    } catch {
      Write-Host "[WARN] Gagal menginstall AGY CLI otomatis: $($_.Exception.Message)" -ForegroundColor Yellow
    }
    $agyCmd = Get-Command agy -ErrorAction SilentlyContinue
    if (($null -ne $agyCmd) -or (Test-Path $agyExe)) {
      $agyPath = if ($null -ne $agyCmd) { $agyCmd.Source } else { $agyExe }
      Write-Host "[OK] AGY CLI berhasil terpasang: $agyPath" -ForegroundColor Green
      Add-Status 'AGY CLI' 'OK' "$agyPath (baru dipasang)"
    } else {
      Write-Host '[WARN] AGY CLI belum terdeteksi. Jalankan manual: irm https://antigravity.google/cli/install.ps1 | iex' -ForegroundColor Yellow
      Add-Status 'AGY CLI' 'WARN' 'Gagal install otomatis'
    }
  }

  $agyProfileDir = Join-Path $env:USERPROFILE '.gemini\antigravity-cli'
  if (-not (Test-Path $agyProfileDir)) {
    [void]$Notes.Add('Jalankan perintah "agy" sekali di terminal baru untuk login akun Google pada device ini.')
  }
}

# 4. npm & Electron packages
Write-Step '4/7 Cek & Install Paket npm + Electron'
Push-Location $RepoRoot
try {
  $electronExe = Join-Path $RepoRoot 'node_modules\electron\dist\electron.exe'
  $requiredPkgs = @(
    'node_modules\onnxruntime-node',
    'node_modules\pixi.js',
    'node_modules\pixi-live2d-display',
    'node_modules\express',
    'node_modules\ws'
  )
  $missingNpm = $Force -or (-not (Test-Path $electronExe))
  if (-not $missingNpm) {
    foreach ($rel in $requiredPkgs) {
      if (-not (Test-Path (Join-Path $RepoRoot $rel))) {
        $missingNpm = $true
        break
      }
    }
  }

  if (-not $missingNpm) {
    Write-Host '[OK] Semua paket npm & binary Electron sudah siap.' -ForegroundColor Green
    Add-Status 'npm + Electron' 'OK' 'Sudah lengkap'
  } else {
    Write-Host 'Menjalankan npm install...' -ForegroundColor Yellow
    $npmOk = $false
    if ((Test-Path (Join-Path $RepoRoot 'package-lock.json')) -and (-not $Force)) {
      & npm.cmd ci
      if ($LASTEXITCODE -eq 0) { $npmOk = $true }
    }
    if (-not $npmOk) {
      & npm.cmd install
      if ($LASTEXITCODE -eq 0) { $npmOk = $true }
    }
    if (-not $npmOk) {
      throw 'npm install gagal. Periksa koneksi internet Anda lalu coba lagi.'
    }

    $electronInstallJs = Join-Path $RepoRoot 'node_modules\electron\install.js'
    if ((-not (Test-Path $electronExe)) -and (Test-Path $electronInstallJs)) {
      Write-Host 'Mengunduh binary Electron...' -ForegroundColor Yellow
      & node $electronInstallJs
    }

    if (Test-Path $electronExe) {
      Write-Host '[OK] Paket npm & binary Electron siap digunakan.' -ForegroundColor Green
      Add-Status 'npm + Electron' 'OK' 'Terpasang'
    } else {
      throw 'Binary electron.exe tidak ditemukan setelah npm install.'
    }
  }
} finally {
  Pop-Location
}

# 5. Python 3 & pip packages
Write-Step '5/7 Cek & Install Python 3 + Praat + Whisper'
if ($SkipPython) {
  Write-Host '[SKIP] Dilewati (-SkipPython).' -ForegroundColor DarkGray
  Add-Status 'Python + Audio/Whisper' 'SKIP' 'Dilewati via -SkipPython'
} else {
  try {
    $pyExe = Find-Python
    if (-not $pyExe -and $hasWinget) {
      Write-Host 'Menginstall Python 3.12 via winget...' -ForegroundColor Yellow
      & winget install --id Python.Python.3.12 -e --accept-source-agreements --accept-package-agreements
      Refresh-SessionPath
      $pyExe = Find-Python
    }

    if (-not $pyExe) {
      Write-Host '[WARN] Python 3 tidak ditemukan. Fitur Praat voice filter & Whisper Meeting Notulen dinonaktifkan sampai Python dipasang.' -ForegroundColor Yellow
      Add-Status 'Python + Audio/Whisper' 'WARN' 'Python 3 tidak ditemukan (non-fatal)'
    } else {
      Write-Host "Python terdeteksi: $pyExe"
      $reqPath = Join-Path $RepoRoot 'requirements.txt'
      $needPip = [bool]$Force
      if (-not $needPip) {
        & $pyExe -c 'import numpy, parselmouth, faster_whisper; print("OK")' 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { $needPip = $true }
      }

      if (-not $needPip) {
        Write-Host '[OK] numpy, praat-parselmouth, dan faster-whisper sudah terpasang.' -ForegroundColor Green
        Add-Status 'Python + Audio/Whisper' 'OK' 'Semua modul siap'
      } elseif (Test-Path $reqPath) {
        Write-Host 'Menginstall dependensi Python dari requirements.txt...' -ForegroundColor Yellow
        & $pyExe -m pip install --upgrade -r $reqPath
        if ($LASTEXITCODE -eq 0) {
          Write-Host '[OK] Dependensi Python berhasil dipasang.' -ForegroundColor Green
          Add-Status 'Python + Audio/Whisper' 'OK' 'Terpasang dari requirements.txt'
        } else {
          Write-Host '[WARN] pip install mengalami error (non-fatal). Miku/Mao tetap bisa dijalankan.' -ForegroundColor Yellow
          Add-Status 'Python + Audio/Whisper' 'WARN' 'pip install gagal (non-fatal)'
        }
      }
    }
  } catch {
    Write-Host "[WARN] Setup Python dilewati karena error: $($_.Exception.Message)" -ForegroundColor Yellow
    Add-Status 'Python + Audio/Whisper' 'WARN' 'Error non-fatal'
  }
}

# 6. Neural TTS Models & Bundled Custom Mao Voice Styles
Write-Step '6/7 Pasang Model Suara Neural & Custom Voice Mao'
if ($SkipModels) {
  Write-Host '[SKIP] Dilewati (-SkipModels).' -ForegroundColor DarkGray
  Add-Status 'Model Suara Neural' 'SKIP' 'Dilewati via -SkipModels'
} else {
  if (-not (Test-Path $ManifestPath)) {
    throw "Manifest model tidak ditemukan: $ManifestPath"
  }
  $manifest = Get-Content -Path $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

  $copiedCount = 0
  $skippedBundled = 0
  foreach ($rel in $manifest.bundledAssets) {
    $relWin = $rel -replace '/', '\'
    $srcFile = Join-Path $BundledDir $relWin
    $dstFile = Join-Path $ModelsRoot $relWin
    if (-not (Test-Path $srcFile)) {
      Write-Host "[WARN] Aset suara bundled tidak ditemukan: $srcFile" -ForegroundColor Yellow
      continue
    }
    $srcSize = (Get-Item $srcFile).Length
    $needCopy = $Force -or (-not (Test-Path $dstFile)) -or ((Get-Item $dstFile).Length -ne $srcSize)
    if ($needCopy) {
      $dstParent = Split-Path -Parent $dstFile
      if (-not (Test-Path $dstParent)) {
        New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
      }
      Copy-Item -Path $srcFile -Destination $dstFile -Force
      $copiedCount++
    } else {
      $skippedBundled++
    }
  }
  Write-Host "[OK] Aset suara custom Mao: $copiedCount disalin, $skippedBundled sudah ada." -ForegroundColor Green

  $dlCount = 0
  $skippedRemote = 0
  $dlErrors = 0
  foreach ($model in $manifest.remoteModels) {
    $modelDir = Join-Path $ModelsRoot $model.name
    $baseUrl = $model.baseUrl
    foreach ($f in $model.files) {
      $relWin = $f.path -replace '/', '\'
      $dstFile = Join-Path $modelDir $relWin
      $minBytes = [long]$f.minBytes
      $alreadyOk = (-not $Force) -and (Test-Path $dstFile) -and ((Get-Item $dstFile).Length -ge $minBytes)
      if ($alreadyOk) {
        $skippedRemote++
        continue
      }
      $url = "$baseUrl$($f.path)"
      Write-Host "  Mengunduh $($model.name)/$($f.path) ..." -ForegroundColor Yellow
      try {
        Download-FileAtomic -Url $url -DestPath $dstFile -MinBytes $minBytes
        $dlCount++
      } catch {
        Write-Host "  [WARN] Gagal mengunduh $($model.name)/$($f.path): $($_.Exception.Message)" -ForegroundColor Yellow
        $dlErrors++
      }
    }
  }

  if ($dlErrors -eq 0) {
    Write-Host "[OK] Model ONNX siap ($dlCount diunduh, $skippedRemote sudah tersedia)." -ForegroundColor Green
    Add-Status 'Model Suara Neural' 'OK' "$dlCount diunduh, $skippedRemote sudah ada; custom Mao $copiedCount disalin/$skippedBundled ada"
  } else {
    Write-Host "[WARN] $dlErrors file model gagal diunduh. Jalankan ulang Install-Miku.bat saat koneksi stabil." -ForegroundColor Yellow
    Add-Status 'Model Suara Neural' 'WARN' "$dlErrors file gagal diunduh (lainnya OK)"
  }
}

# 7. Desktop Shortcut
Write-Step '7/7 Shortcut Desktop'
if ($NoShortcut) {
  Write-Host '[SKIP] Dilewati (-NoShortcut).' -ForegroundColor DarkGray
  Add-Status 'Shortcut Desktop' 'SKIP' 'Dilewati via -NoShortcut'
} else {
  try {
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    if (-not $desktopDir) { $desktopDir = Join-Path $env:USERPROFILE 'Desktop' }
    $shortcutPath = Join-Path $desktopDir 'MIKU-01 Companion.lnk'
    $vbsPath = Join-Path $RepoRoot 'Miku-Desktop.vbs'
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($shortcutPath)
    $sc.TargetPath = 'wscript.exe'
    $sc.Arguments = "`"$vbsPath`""
    $sc.WorkingDirectory = $RepoRoot
    $sc.Description = 'MIKU / Mao Desktop Companion untuk AGY CLI'
    $sc.Save()
    Write-Host "[OK] Shortcut dibuat: $shortcutPath" -ForegroundColor Green
    Add-Status 'Shortcut Desktop' 'OK' $shortcutPath
  } catch {
    Write-Host "[WARN] Gagal membuat shortcut Desktop: $($_.Exception.Message)" -ForegroundColor Yellow
    Add-Status 'Shortcut Desktop' 'WARN' $_.Exception.Message
  }
}

# Summary
Write-Host ''
Write-Host '============================================================' -ForegroundColor Magenta
Write-Host '  RINGKASAN SETUP MIKU / MAO COMPANION' -ForegroundColor Magenta
Write-Host '============================================================' -ForegroundColor Magenta
foreach ($row in $Summary) {
  $color = 'White'
  if ($row.State -eq 'OK') { $color = 'Green' }
  elseif ($row.State -eq 'WARN') { $color = 'Yellow' }
  elseif ($row.State -eq 'FAIL') { $color = 'Red' }
  elseif ($row.State -eq 'SKIP') { $color = 'DarkGray' }
  $padItem = $row.Item.PadRight(24)
  Write-Host "  [$($row.State.PadRight(4))] $padItem : $($row.Detail)" -ForegroundColor $color
}

if ($Notes.Count -gt 0) {
  Write-Host ''
  Write-Host 'Catatan:' -ForegroundColor Yellow
  foreach ($n in $Notes) {
    Write-Host "  - $n" -ForegroundColor Yellow
  }
}

# Launch
if (-not $NoLaunch) {
  $vbsPath = Join-Path $RepoRoot 'Miku-Desktop.vbs'
  if (Test-Path $vbsPath) {
    Write-Host ''
    Write-Host 'Menjalankan Miku / Mao Desktop Companion...' -ForegroundColor Cyan
    Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$vbsPath`"" -WorkingDirectory $RepoRoot
  }
} else {
  Write-Host ''
  Write-Host 'Selesai! (-NoLaunch aktif, aplikasi tidak dibuka otomatis.)' -ForegroundColor Cyan
}
