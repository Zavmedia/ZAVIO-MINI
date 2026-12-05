#!/usr/bin/env bash
# ZAVIO Mini — optional voice add-on: whisper.cpp (speech → text) + Piper (text → speech) + ffmpeg.
# Everything runs on this server; no cloud API. Idempotent. Run after install-linux.sh:
#   sudo bash scripts/install-voice-linux.sh
# Options (env): WHISPER_MODEL_NAME=small-q5_1 (default) | medium-q5_0 (better Malayalam, ~2x slower, ~1 GB RAM)
#                WHISPER_REF=master   PIPER_VOICE=en_US-lessac-medium
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)." >&2; exit 1; }
VOICE_DIR=/opt/zavio-voice
CONF=/etc/zavio-mini/zavio-mini.env
MODEL_NAME="${WHISPER_MODEL_NAME:-small-q5_1}"
WHISPER_REF="${WHISPER_REF:-master}"
PIPER_VERSION=2023.11.14-2
PIPER_VOICE="${PIPER_VOICE:-en_US-lessac-medium}"
case "$(uname -m)" in
  x86_64) PIPER_ARCH=x86_64 ;;
  aarch64|arm64) PIPER_ARCH=aarch64 ;;
  *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
esac

echo "==> Packages"
apt-get update -y
apt-get install -y ffmpeg cmake build-essential git curl

install -d -m 0755 "$VOICE_DIR" "$VOICE_DIR/models"

echo "==> whisper.cpp (${WHISPER_REF})"
if [[ ! -d "$VOICE_DIR/whisper.cpp/.git" ]]; then
  git clone --depth 1 --branch "$WHISPER_REF" https://github.com/ggml-org/whisper.cpp "$VOICE_DIR/whisper.cpp"
fi
cmake -S "$VOICE_DIR/whisper.cpp" -B "$VOICE_DIR/whisper.cpp/build" -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF
cmake --build "$VOICE_DIR/whisper.cpp/build" -j"$(nproc)" --config Release --target whisper-cli
WHISPER_BIN="$VOICE_DIR/whisper.cpp/build/bin/whisper-cli"
[[ -x "$WHISPER_BIN" ]] || { echo "whisper-cli build failed" >&2; exit 1; }

echo "==> Whisper model ${MODEL_NAME} (multilingual: English + Malayalam)"
MODEL="$VOICE_DIR/models/ggml-${MODEL_NAME}.bin"
[[ -s "$MODEL" ]] || curl -fL --retry 3 -o "$MODEL" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${MODEL_NAME}.bin"

echo "==> Piper ${PIPER_VERSION} + voice ${PIPER_VOICE}"
if [[ ! -x "$VOICE_DIR/piper/piper" ]]; then
  curl -fL --retry 3 "https://github.com/rhasspy/piper/releases/download/${PIPER_VERSION}/piper_linux_${PIPER_ARCH}.tar.gz" | tar -xz -C "$VOICE_DIR"
fi
# en_US-lessac-medium → en / en_US / lessac / medium
LANG_REGION="${PIPER_VOICE%%-*}"
REST="${PIPER_VOICE#*-}"
SPEAKER="${REST%-*}"
QUALITY="${REST##*-}"
LANG_CODE="${LANG_REGION%%_*}"
VOICE_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/main/${LANG_CODE}/${LANG_REGION}/${SPEAKER}/${QUALITY}/${PIPER_VOICE}"
for ext in onnx onnx.json; do
  [[ -s "$VOICE_DIR/models/${PIPER_VOICE}.${ext}" ]] || curl -fL --retry 3 -o "$VOICE_DIR/models/${PIPER_VOICE}.${ext}" "${VOICE_BASE}.${ext}"
done

echo "==> Self-test (1 s of silence → whisper; a sentence → piper)"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
ffmpeg -nostdin -loglevel error -f lavfi -i anullsrc=r=16000:cl=mono -t 1 -c:a pcm_s16le "$TMP/s.wav"
"$WHISPER_BIN" -m "$MODEL" -f "$TMP/s.wav" -l auto -nt -np >/dev/null
echo "ZAVIO voice check" | "$VOICE_DIR/piper/piper" --model "$VOICE_DIR/models/${PIPER_VOICE}.onnx" --output_file "$TMP/t.wav" >/dev/null 2>&1
[[ -s "$TMP/t.wav" ]] || { echo "piper produced no audio" >&2; exit 1; }

echo "==> Configuration ($CONF)"
set_conf() { grep -q "^$1=" "$CONF" && sed -i "s|^$1=.*|$1=$2|" "$CONF" || echo "$1=$2" >> "$CONF"; }
set_conf WHISPER_BIN "$WHISPER_BIN"
set_conf WHISPER_MODEL "$MODEL"
set_conf WHISPER_THREADS "$(nproc)"
set_conf PIPER_BIN "$VOICE_DIR/piper/piper"
set_conf PIPER_MODEL "$VOICE_DIR/models/${PIPER_VOICE}.onnx"
chmod -R a+rX "$VOICE_DIR"

systemctl restart zavio-mini 2>/dev/null || true
echo
echo "Voice installed. Check: curl -s http://127.0.0.1:8787/status | jq .checks.voice"
echo "Then hold the mic in Telegram (or send a Discord voice message) and say: \"what's on today\"."
