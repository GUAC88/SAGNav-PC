# Downloads / refreshes the offline Oklahoma map pack (web\offline\oklahoma.pmtiles)
# Uses the go-pmtiles CLI to pull only the Oklahoma area out of the latest Protomaps planet build.
$ErrorActionPreference = 'Stop'
$root  = Split-Path -Parent $PSScriptRoot
$tools = $PSScriptRoot
$out   = Join-Path $root 'web\offline\oklahoma.pmtiles'
$exe   = Join-Path $tools 'pmtiles.exe'

if (-not (Test-Path $exe)) {
    Write-Host 'Downloading pmtiles CLI...'
    $rel = Invoke-RestMethod https://api.github.com/repos/protomaps/go-pmtiles/releases/latest
    $asset = $rel.assets | Where-Object name -like '*Windows_x86_64.zip' | Select-Object -First 1
    $zip = Join-Path $env:TEMP $asset.name
    Invoke-WebRequest $asset.browser_download_url -OutFile $zip
    $x = Join-Path $env:TEMP 'pmtiles_cli'
    if (Test-Path $x) { Remove-Item -Recurse -Force $x }
    Expand-Archive $zip $x
    Copy-Item (Get-ChildItem $x -Recurse -Filter pmtiles.exe | Select-Object -First 1).FullName $exe
}

# Find the newest planet build
$builds = Invoke-RestMethod https://build-metadata.protomaps.dev/builds.json
$latest = ($builds | Sort-Object key -Descending | Select-Object -First 1).key
Write-Host "Latest planet build: $latest"

# Oklahoma plus ~0.3 degree margin so border areas still have map
$bbox = '-103.35,33.30,-94.10,37.30'
$tmp = "$out.part"
& $exe extract "https://build.protomaps.com/$latest" $tmp --bbox=$bbox --download-threads=8
if ($LASTEXITCODE -ne 0) { throw "pmtiles extract failed ($LASTEXITCODE)" }
Move-Item -Force $tmp $out
Write-Host ("Done: {0} ({1:N0} MB)" -f $out, ((Get-Item $out).Length / 1MB))
