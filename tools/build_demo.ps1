# Makes installers\SAGNav-Demo-Setup.exe: the demo version, to hand to other people.
# Needs Inno Setup 6 and an up-to-date SAGNav.exe (tools\build_exe.ps1).
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$iscc = "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe" |
        Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 not found. Run: winget install JRSoftware.InnoSetup' }
if ((Get-Item "$root\oknav.py", "$root\softtnc.py" | Sort-Object LastWriteTime | Select-Object -Last 1).LastWriteTime -gt (Get-Item "$root\SAGNav.exe").LastWriteTime) {
    throw 'SAGNav.exe is older than oknav.py. Run tools\build_exe.ps1 first.'
}
New-Item -ItemType Directory -Force "$PSScriptRoot\demo" | Out-Null
Set-Content -Encoding ascii "$PSScriptRoot\demo\demo.txt" 'This file makes SAG NAV start as the demo.'
# just the Oklahoma City area around the demo course, cut from the full offline map
& "$PSScriptRoot\pmtiles.exe" extract "$root\web\offline\oklahoma.pmtiles" "$PSScriptRoot\demo\oklahoma.pmtiles" --bbox=-97.85,35.25,-97.15,35.85
if ($LASTEXITCODE -ne 0) { throw "Map extract failed ($LASTEXITCODE)" }
& $iscc /Qp /DDemo "$PSScriptRoot\installer.iss"
if ($LASTEXITCODE -ne 0) { throw "Demo installer failed ($LASTEXITCODE)" }
Get-Item "$root\installers\SAGNav-Demo-Setup.exe" | ForEach-Object { '{0}  {1:N0} MB' -f $_.FullName, ($_.Length / 1MB) }
