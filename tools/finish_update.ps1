# Copies the last build (from tools\build_exe.ps1) into the app folder. Close SAG NAV first.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$dist = Join-Path $env:TEMP 'oknav-build\dist\SAGNav'
# an installed copy running from another folder doesn't matter
if (Get-Process SAGNav, OKNav -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$root\*" }) { throw 'Close SAG NAV first, then run this again.' }
if (-not (Test-Path "$dist\SAGNav.exe")) { throw "No build found at $dist - run tools\build_exe.ps1" }
Remove-Item -Recurse -Force "$root\_internal"
Copy-Item -Recurse "$dist\_internal" "$root\_internal"
Copy-Item -Force "$dist\SAGNav.exe" "$root\SAGNav.exe"
Write-Host 'SAG NAV updated.'
