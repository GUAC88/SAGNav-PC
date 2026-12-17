#!/usr/bin/env bash
# Installs SAG NAV on Linux, in this folder. Run it again any time to update or finish an interrupted download.
#   ./install-linux.sh              everything (about 1.8 GB of downloads)
#   ./install-linux.sh --small      skip the offline map and the better speech models
#   ./install-linux.sh --uninstall  remove the menu entries and command (your routes and settings stay)
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
HERE=$PWD
BIN="$HOME/.local/bin"; APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
SMALL=0
case "${1:-}" in
  --small) SMALL=1 ;;
  --uninstall) rm -f "$BIN/sagnav" "$APPS/sagnav.desktop" "$APPS/sagnav-demo.desktop"; rm -rf .venv
    echo "Removed. Your routes and settings are still in ~/.config/OKNav. You can delete this folder: $HERE"; exit 0 ;;
  "") ;;
  *) echo "Unknown option: $1"; exit 1 ;;
esac
[ "$(id -u)" != 0 ] || { echo "Run this as yourself, not with sudo. It asks for your password when it needs it."; exit 1; }
say() { printf '\n== %s\n' "$*"; }

say "System packages (asks for your password)"
if command -v apt-get >/dev/null; then
  sudo apt-get update -q
  ALSA=libasound2; apt-cache show libasound2t64 >/dev/null 2>&1 && ALSA=libasound2t64
  sudo apt-get install -y -q python3-venv curl unzip xdg-utils xdg-user-dirs alsa-utils libportaudio2 "$ALSA" libnss3 libegl1 libgl1 \
    libxkbcommon-x11-0 libxcb-cursor0 libxcb-icccm4 libxcb-keysyms1 libxcb-shape0 libxcb-xinerama0 libxkbfile1 libxcomposite1 libxdamage1 libxrandr2 libxtst6 libdbus-1-3
elif command -v dnf >/dev/null; then
  sudo dnf install -y python3 python3-pip curl unzip xdg-utils xdg-user-dirs alsa-utils portaudio nss mesa-libEGL mesa-libGL \
    libxkbcommon-x11 xcb-util-cursor xcb-util-wm xcb-util-keysyms libxkbfile libXcomposite libXdamage libXrandr libXtst
elif command -v pacman >/dev/null; then
  sudo pacman -S --needed --noconfirm python curl unzip xdg-utils xdg-user-dirs alsa-utils portaudio nss libxkbcommon-x11 xcb-util-cursor xcb-util-wm xcb-util-keysyms libxkbfile libxcomposite libxdamage libxrandr libxtst noto-fonts-emoji ||
    { echo "pacman could not finish. Update the system first (sudo pacman -Syu), then run this again."; exit 1; }
else
  echo "Not Debian/Ubuntu, Fedora or Arch. Install Python 3.10+ with venv, portaudio, alsa-utils, curl, unzip and xcb-util-cursor yourself."
fi
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo "SAG NAV needs Python 3.10 or newer (Ubuntu 22.04, Debian 12, or later)."; exit 1; }

say "SAG NAV's Python parts"
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/python -m pip install -q --upgrade pip
.venv/bin/python -m pip install -q "pywebview[qt]==6.2.1" pyserial piper-tts vosk sounddevice faster-whisper aprslib

# get URL FILE: downloads to a .part file first, so a broken download is never mistaken for a good one
get() { [ -s "$2" ] && return 0; mkdir -p "$(dirname "$2")"; curl -fL --retry 4 --progress-bar -o "$2.part" "$1"; mv "$2.part" "$2"; }

say "Spoken directions"
HF=https://huggingface.co/rhasspy/piper-voices/resolve/main/en
voices="en_GB/alan"; [ $SMALL = 1 ] || voices="en_GB/alan en_GB/northern_english_male en_US/ryan en_US/lessac en_US/amy"
for v in $voices; do
  f="${v%/*}-${v#*/}-medium.onnx"
  get "$HF/$v/medium/$f.json" "voices/$f.json"; get "$HF/$v/medium/$f" "voices/$f"
done

say "Voice commands"
if [ ! -d speech/vosk-model-small-en-us-0.15 ]; then
  get https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip speech/vosk.zip
  rm -rf speech/unpack; unzip -q speech/vosk.zip -d speech/unpack
  mv speech/unpack/vosk-model-small-en-us-0.15 speech/; rm -rf speech/unpack speech/vosk.zip
fi
if [ $SMALL = 0 ]; then
  for m in base.en small.en; do
    [ -s "speech/whisper-$m/model.bin" ] || .venv/bin/python -c 'import sys; from faster_whisper import download_model; download_model(sys.argv[1], output_dir=sys.argv[2])' "$m" "speech/whisper-$m"
  done

  say "Offline Oklahoma map"
  if [ ! -s web/offline/oklahoma.pmtiles ]; then
    case "$(uname -m)" in x86_64) A=x86_64 ;; aarch64) A=arm64 ;; *) echo "No map tool for $(uname -m)"; exit 1 ;; esac
    if [ ! -x tools/pmtiles ]; then
      url=$(curl -fsSL https://api.github.com/repos/protomaps/go-pmtiles/releases/latest | grep -o "https://[^\"]*Linux_$A.tar.gz" | head -1)
      curl -fsSL --retry 4 "$url" | tar -xz -C tools pmtiles
    fi
    day=$(curl -fsSL https://build-metadata.protomaps.dev/builds.json | python3 -c 'import json,sys; print(max(b["key"] for b in json.load(sys.stdin)))')
    tools/pmtiles extract "https://build.protomaps.com/$day" web/offline/oklahoma.pmtiles.part --bbox=-103.35,33.30,-94.10,37.30 --download-threads=8
    mv web/offline/oklahoma.pmtiles.part web/offline/oklahoma.pmtiles
  fi
fi

say "Menu entries"
mkdir -p "$BIN" "$APPS"
printf '#!/bin/sh\nexec "%s/.venv/bin/python" "%s/oknav.py" "$@"\n' "$HERE" "$HERE" > "$BIN/sagnav"; chmod +x "$BIN/sagnav"
entry() { printf '[Desktop Entry]\nType=Application\nName=%s\nComment=%s\nExec="%s/sagnav"%s\nIcon=%s/web/manual/logo.png\nCategories=Utility;HamRadio;\nTerminal=false\n' "$1" "$2" "$BIN" "$3" "$HERE" > "$APPS/$4.desktop"; }
entry "SAG NAV" "Bike event navigation and command post" "" sagnav
entry "SAG NAV Demo" "SAG NAV with simulated SAGs" " --demo" sagnav-demo

# A GPS or radio on USB belongs to this group
RESTART=0
for g in dialout uucp; do
  if getent group "$g" >/dev/null && ! id -nG "$(id -un)" | grep -qw "$g"; then sudo usermod -aG "$g" "$(id -un)"; RESTART=1; fi
done

say "Checking"
.venv/bin/python oknav.py --selftest; cat selftest.txt
say "Done. Open SAG NAV from your applications menu, or run: $BIN/sagnav"
[ $RESTART = 0 ] || echo "Restart the computer once before using a USB GPS or radio."
