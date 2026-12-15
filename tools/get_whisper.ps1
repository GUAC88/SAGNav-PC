# Downloads the Whisper speech models SAG NAV uses for voice commands (one time, ~620 MB total).
#   base.en  (~145 MB) = "Fast"  recognition, ~1 s per command
#   small.en (~480 MB) = "Best"  recognition, ~4 s per command
$ErrorActionPreference = 'Stop'
$speech = Join-Path (Split-Path $PSScriptRoot -Parent) 'speech'
python -m pip install --quiet faster-whisper
foreach ($m in 'base.en', 'small.en') {
  $dst = Join-Path $speech "whisper-$m"
  if (Test-Path "$dst\model.bin") { Write-Host "$m already installed"; continue }
  Write-Host "Downloading Whisper $m ..."
  python -c "import sys; from faster_whisper import download_model; download_model(sys.argv[1], output_dir=sys.argv[2])" $m $dst
}
Write-Host 'Done. Restart SAG NAV.'
