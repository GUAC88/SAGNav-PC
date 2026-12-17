# Packs the app folder into installers\SAGNav-<version>-Full-Setup.exe
# Needs Inno Setup 6:  winget install JRSoftware.InnoSetup
# If oknav.py changed, run tools\build_exe.ps1 first.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$iscc = "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe" |
        Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 not found. Run: winget install JRSoftware.InnoSetup' }
if ((Get-Item "$root\oknav.py", "$root\softtnc.py" | Sort-Object LastWriteTime | Select-Object -Last 1).LastWriteTime -gt (Get-Item "$root\SAGNav.exe").LastWriteTime) {
    throw 'SAGNav.exe is older than oknav.py. Run tools\build_exe.ps1 first.'
}
& $iscc /Qp "$PSScriptRoot\installer.iss"
if ($LASTEXITCODE -ne 0) { throw "Full installer failed ($LASTEXITCODE)" }
Get-ChildItem "$root\installers\*.exe" | ForEach-Object { '{0}  {1:N0} MB' -f $_.FullName, ($_.Length / 1MB) }
