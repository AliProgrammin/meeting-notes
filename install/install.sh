#!/bin/bash
# Installs Meeting Notes on a Mac or on Linux, with the AI models that fit the computer.
#
#   install.sh --check                 look at the computer and show the plan; change nothing
#   install.sh [--language en|ar]      install (ar: also get the speech model that knows Arabic)
#
# --no-models installs the app only. The app then downloads its models at the first start.
set -euo pipefail

BASE=https://github.com/AliProgrammin/meeting-notes/releases/latest/download
HF=https://huggingface.co
CHECK=0 MODELS=1 LANGUAGE=en
while [ $# -gt 0 ]; do
  case $1 in
    --check) CHECK=1 ;;
    --no-models) MODELS=0 ;;
    --language) LANGUAGE=${2:-}; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
case $LANGUAGE in en | ar) ;; *) echo "--language is en or ar" >&2; exit 2 ;; esac
stop() { echo "STOP: $*" >&2; exit 1; }

# ---------------------------------------------------------------- the computer
SYSTEM=$(uname -s) CPU=$(uname -m)
if [ "$SYSTEM" = Darwin ]; then
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ] || stop "This Mac has an Intel chip. The app needs an Apple chip (M1 or newer). Use the website."
  VERSION=$(sw_vers -productVersion)
  [ "$(printf '%s\n14.2\n' "$VERSION" | sort -V | head -1)" = 14.2 ] || stop "This Mac has macOS $VERSION. The app needs 14.2 or newer."
  RAM=$(($(sysctl -n hw.memsize) / 1073741824)) CORES=$(sysctl -n hw.ncpu) GPU="Apple"
  LOAD=$(sysctl -n vm.loadavg | awk '{print $2}')
  DATA="$HOME/Library/Application Support/co.meetingnotes.desktop"
  FILE=Meeting-Notes-mac.dmg
elif [ "$SYSTEM" = Linux ]; then
  [ "$CPU" = x86_64 ] || stop "This computer has a $CPU processor. The app needs a 64-bit Intel or AMD processor. Use the website."
  grep -qw avx2 /proc/cpuinfo || stop "This processor is too old (no AVX2). Use the website."
  [ "$(printf '%s\n2.35\n' "$(ldd --version | awk 'NR==1 {print $NF}')" | sort -V | head -1)" = 2.35 ] || stop "This Linux is too old. The app needs Ubuntu 22.04, Debian 12, Fedora 36 or newer."
  RAM=$(awk '/MemTotal/ {print int($2 / 1048576)}' /proc/meminfo) CORES=$(nproc)
  LOAD=$(cut -d' ' -f1 /proc/loadavg)
  GPU=$( (lspci 2>/dev/null || true) | grep -iE 'vga|3d controller' | grep -oiE 'nvidia|radeon rx' | head -1 || true)
  DATA="${XDG_DATA_HOME:-$HOME/.local/share}/co.meetingnotes.desktop"
  # The package needs an administrator. An AI assistant cannot type a password, so it gets the AppImage.
  admin() { [ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null || { [ -t 0 ] && id -nG | grep -qwE "sudo|admin|wheel"; }; }
  if command -v apt-get >/dev/null && admin; then FILE=Meeting-Notes-linux.deb; else FILE=Meeting-Notes-linux.AppImage; fi
else
  stop "This script is for Mac and Linux. On Windows use install.ps1."
fi
[ "$RAM" -ge 7 ] || stop "This computer has $RAM GB of memory. The app needs 8 GB. Use the website."

# ---------------------------------------------------------------- the models
# The summary model is the one that the app itself picks (14 GB is its limit), so nothing is downloaded two times.
if [ "$RAM" -ge 14 ]; then SUMMARY=Qwen3.5-4B SUMMARY_SHA=00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4 NEED=2740
else SUMMARY=Qwen3.5-2B SUMMARY_SHA=aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223 NEED=1280; fi
SPEECH="Parakeet v3 (English and 24 other European languages)"
NEED=$((NEED + 670)) WHISPER=""
if [ "$LANGUAGE" = ar ]; then
  if [ -n "$GPU" ] && [ "$RAM" -ge 14 ]; then WHISPER=large-v3-turbo-q5_0 WHISPER_SHA=394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2 NEED=$((NEED + 574))
  else WHISPER=small-q5_1 WHISPER_SHA=ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb NEED=$((NEED + 190)); fi
  SPEECH="$SPEECH, and Whisper $WHISPER (Arabic)"
fi
mkdir -p "$HOME"
FREE=$(df -Pk "$HOME" | awk 'NR==2 {print int($4 / 1048576)}')

echo "Computer:      $SYSTEM $CPU, $RAM GB memory, $CORES processor cores, graphics: ${GPU:-standard}, $FREE GB free disk"
echo "Installer:     $FILE"
if [ $MODELS = 1 ]; then
  echo "Speech model:  $SPEECH"
  echo "Summary model: $SUMMARY"
  echo "Download:      about $(((NEED + 999) / 1000)) GB of models"
fi
awk -v l="$LOAD" -v c="$CORES" 'BEGIN {exit !(l > c)}' && echo "Note: this computer is busy now (load $LOAD on $CORES cores). Close heavy programs before a meeting."
[ "$RAM" -ge 14 ] || echo "Note: with $RAM GB of memory, a summary can take some minutes. Close other programs first."
[ "$FREE" -ge 8 ] || stop "Only $FREE GB of disk is free. The app and its models need 8 GB."
[ $CHECK = 0 ] || { echo "Check only. Nothing was changed."; exit 0; }

# ---------------------------------------------------------------- install
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
BAR=--progress-bar; [ -t 2 ] || BAR=-sS
echo "Downloading the app..."
curl -fL --retry 3 $BAR -o "$WORK/$FILE" "$BASE/$FILE"
curl -fsSL --retry 3 -o "$WORK/sums" "$BASE/SHA256SUMS.txt"
WANT=$(awk -v f="$FILE" '$2 == f {print $1}' "$WORK/sums")
[ -n "$WANT" ] && [ "$(sha "$WORK/$FILE")" = "$WANT" ] || stop "The downloaded app is not the published one. Nothing was installed."

if [ "$SYSTEM" = Darwin ]; then
  if pgrep -xq meeting-notes; then stop "Meeting Notes is open. Close it and run this again."; fi
  mkdir "$WORK/dmg"
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$WORK/dmg" "$WORK/$FILE"
  trap 'hdiutil detach -quiet "$WORK/dmg" || true; rm -rf "$WORK"' EXIT
  TO=/Applications; [ -w "$TO" ] || { TO="$HOME/Applications"; mkdir -p "$TO"; }
  ditto "$WORK/dmg/Meeting Notes.app" "$WORK/new.app"
  if [ -d "$TO/Meeting Notes.app" ]; then mv "$TO/Meeting Notes.app" "$WORK/old.app"; fi
  mv "$WORK/new.app" "$TO/Meeting Notes.app"
  codesign --verify --deep --strict "$TO/Meeting Notes.app"
  OPEN="open \"$TO/Meeting Notes.app\""
elif [ "${FILE##*.}" = deb ]; then
  chmod 755 "$WORK"; chmod 644 "$WORK/$FILE"
  if [ "$(id -u)" = 0 ]; then apt-get install -y "$WORK/$FILE"; else sudo apt-get install -y "$WORK/$FILE"; fi
  OPEN=meeting-notes
else
  mkdir -p "$HOME/.local/bin" "$HOME/.local/share/applications"
  install -m 755 "$WORK/$FILE" "$HOME/.local/bin/meeting-notes"
  # Without the FUSE 2 library, an AppImage must unpack itself at each start.
  RUN=""; PATH="$PATH:/sbin:/usr/sbin" ldconfig -p | grep -q "libfuse.so.2" || RUN="env APPIMAGE_EXTRACT_AND_RUN=1 "
  printf '[Desktop Entry]\nType=Application\nName=Meeting Notes\nExec=%s"%s"\nCategories=Office;\n' "$RUN" "$HOME/.local/bin/meeting-notes" > "$HOME/.local/share/applications/meeting-notes.desktop"
  OPEN="$RUN$HOME/.local/bin/meeting-notes"
fi

# get <address> <file> <check>: the check is a SHA-256, or bytes:<size>. A stopped download goes on where it stopped.
get() {
  good() { case $2 in bytes:*) [ "$(wc -c < "$1" | tr -d ' ')" = "${2#bytes:}" ] ;; *) [ "$(sha "$1")" = "$2" ] ;; esac; }
  if [ -f "$2" ] && good "$2" "$3"; then echo "Have $(basename "$2")"; return; fi
  echo "Downloading $(basename "$2")..."
  mkdir -p "$(dirname "$2")"
  curl -fL --retry 5 $BAR -C - -o "$2.part" "$1"
  good "$2.part" "$3" || { rm -f "$2.part"; stop "$(basename "$2") is damaged. Run this again."; }
  mv "$2.part" "$2"
}
if [ $MODELS = 1 ]; then
  P=$HF/buckets/zackriya/parakeet-tdt-0.6b-v3-onnx-bucket/resolve D="$DATA/models/parakeet/parakeet-tdt-0.6b-v3-int8"
  get "$P/vocab.txt" "$D/vocab.txt" bytes:93939
  get "$P/nemo128.onnx" "$D/nemo128.onnx" bytes:139764
  get "$P/decoder_joint-model.int8.onnx" "$D/decoder_joint-model.int8.onnx" bytes:18202004
  get "$P/encoder-model.int8.onnx" "$D/encoder-model.int8.onnx" bytes:652183999
  get "$HF/unsloth/$SUMMARY-GGUF/resolve/main/$SUMMARY-Q4_K_M.gguf" "$DATA/models/summary/$SUMMARY-Q4_K_M.gguf" "$SUMMARY_SHA"
  [ -z "$WHISPER" ] || get "$HF/ggerganov/whisper.cpp/resolve/main/ggml-$WHISPER.bin" "$DATA/models/ggml-$WHISPER.bin" "$WHISPER_SHA"
fi

echo
echo "Installed. Open it with: $OPEN"
[ -z "$WHISPER" ] || echo "For Arabic: in the app open Settings, Transcription, pick Local Whisper and then $WHISPER."
