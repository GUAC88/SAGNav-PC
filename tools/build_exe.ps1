# Builds SAGNav.exe (+ its _internal folder) into the app folder, and points the Desktop shortcut at it.
# The web page, voices, speech models and offline map stay as plain folders next to the exe.
# Needs: pip install pyinstaller pywebview pyserial piper-tts vosk sounddevice faster-whisper aprslib
# Run it in its own PowerShell window (not with its output redirected): PyInstaller's progress goes to stderr.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (Get-Process SAGNav, OKNav -ErrorAction SilentlyContinue) { throw 'Close SAG NAV first (its files are in use), then run this again.' }
$work = Join-Path $env:TEMP 'oknav-build'
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
New-Item -ItemType Directory $work | Out-Null

$collect = 'webview', 'clr_loader', 'pythonnet', 'vosk', 'piper_tts', 'faster_whisper', 'ctranslate2', 'onnxruntime', 'sounddevice', '_sounddevice_data', 'aprslib', 'tokenizers'
$args = @('-m', 'PyInstaller', '--noconfirm', '--onedir', '--windowed', '--name', 'SAGNav',
          '--distpath', "$work\dist", '--workpath', "$work\build", '--specpath', $work)
foreach ($c in $collect) { $args += @('--collect-all', $c) }
if (Test-Path "$root\tools\oknav.ico") { $args += @('--icon', "$root\tools\oknav.ico") }
$args += "$root\oknav.py"
& python @args
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed ($LASTEXITCODE)" }

# Replace the old exe + runtime (OKNav.exe was the app's old name)
Remove-Item -Recurse -Force "$root\_internal" -ErrorAction SilentlyContinue
Copy-Item -Recurse "$work\dist\SAGNav\_internal" "$root\_internal"
Copy-Item -Force "$work\dist\SAGNav\SAGNav.exe" "$root\SAGNav.exe"
Remove-Item -Force "$root\OKNav.exe" -ErrorAction SilentlyContinue

# Desktop shortcut "SAG NAV" (replaces the old "OKNav" one)
$desk = [Environment]::GetFolderPath('Desktop')
Remove-Item -Force "$desk\OKNav.lnk" -ErrorAction SilentlyContinue
$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut("$desk\SAG NAV.lnk")
$lnk.TargetPath = "$root\SAGNav.exe"; $lnk.WorkingDirectory = $root; $lnk.Description = 'SAG NAV'
$lnk.Save()
Write-Host "Built $root\SAGNav.exe"
