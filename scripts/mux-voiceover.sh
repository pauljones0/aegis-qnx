#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <voiceover.(wav|m4a|mp3)> [--burn-subs] [output.mp4]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BASE_MP4="$ROOT_DIR/assets/aegis-qnx-demo.mp4"
VTT_PATH="$ROOT_DIR/assets/aegis-qnx-demo.vtt"

VOICE_IN="$1"
shift

BURN_SUBS=0
OUT_MP4="$ROOT_DIR/assets/aegis-qnx-demo-voiced.mp4"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --burn-subs)
      BURN_SUBS=1
      ;;
    *)
      OUT_MP4="$1"
      ;;
  esac
  shift
done

if [ ! -f "$BASE_MP4" ]; then
  echo "Missing $BASE_MP4 — run 'npm run build:video' first." >&2
  exit 2
fi
if [ ! -f "$VOICE_IN" ]; then
  echo "Voiceover input not found: $VOICE_IN" >&2
  exit 3
fi

if [ "$BURN_SUBS" -eq 1 ]; then
  VTT_ESC="${VTT_PATH//:/\\:}"
  /usr/bin/ffmpeg -y -i "$BASE_MP4" -i "$VOICE_IN" \
    -map 0:v:0 -map 1:a:0 \
    -vf "subtitles='${VTT_ESC}':force_style='FontName=Inter,FontSize=15,PrimaryColour=&H00F8FAFC,BackColour=&H99090D16,BorderStyle=4,MarginV=24'" \
    -c:v libx264 -preset medium -crf 19 -pix_fmt yuv420p \
    -af "loudnorm=I=-16:TP=-1.5:LRA=11" \
    -c:a aac -ar 48000 -b:a 192k \
    -shortest -movflags +faststart \
    "$OUT_MP4"
else
  /usr/bin/ffmpeg -y -i "$BASE_MP4" -i "$VOICE_IN" \
    -map 0:v:0 -map 1:a:0 \
    -c:v copy \
    -af "loudnorm=I=-16:TP=-1.5:LRA=11" \
    -c:a aac -ar 48000 -b:a 192k \
    -shortest -movflags +faststart \
    "$OUT_MP4"
fi

echo "[PASS] Wrote voiced demo video -> $OUT_MP4"
