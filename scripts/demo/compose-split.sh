#!/usr/bin/env bash
# Compose the recorded Before/After clips into a 1280x720 split-screen MP4 and GIF.
#
# Usage:
#   compose-split.sh BEFORE.mp4 AFTER.mp4 [OUTPUT.mp4] [OUTPUT.gif]
#
# Optional tools:
#   FFMPEG=/path/to/ffmpeg
#   GIFSKI=/path/to/gifski        (falls back to ffmpeg palette GIF when absent)
#   GIF_START=0 GIF_DURATION=15
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 BEFORE.mp4 AFTER.mp4 [OUTPUT.mp4] [OUTPUT.gif]" >&2
  exit 2
fi

BEFORE="$1"
AFTER="$2"
OUT_MP4="${3:-assets/demo-comparison.mp4}"
OUT_GIF="${4:-assets/demo.gif}"
FFMPEG="${FFMPEG:-$(command -v ffmpeg || true)}"
GIFSKI="${GIFSKI:-$(command -v gifski || true)}"
FONT="${FONT:-/System/Library/Fonts/Helvetica.ttc}"
GIF_START="${GIF_START:-0}"
GIF_DURATION="${GIF_DURATION:-15}"

if [[ -z "${FFMPEG}" || ! -x "${FFMPEG}" ]]; then
  echo "ffmpeg is required (set FFMPEG=/path/to/ffmpeg)" >&2
  exit 1
fi
for input in "${BEFORE}" "${AFTER}"; do
  if [[ ! -f "${input}" ]]; then
    echo "Missing input: ${input}" >&2
    exit 1
  fi
done

mkdir -p "$(dirname "${OUT_MP4}")" "$(dirname "${OUT_GIF}")"

"${FFMPEG}" -y -hide_banner -loglevel error \
  -i "${BEFORE}" -i "${AFTER}" \
  -filter_complex "\
[0:v]scale=640:664:force_original_aspect_ratio=increase,crop=640:664,setsar=1,\
pad=640:720:0:56:color=0x0b1220,\
drawbox=x=0:y=0:w=640:h=56:color=0x7f1d1d:t=fill,\
drawtext=fontfile=${FONT}:text='WITHOUT dsh-cua-guard (Native DSH 0.3.0)':fontcolor=white:fontsize=21:x=(w-text_w)/2:y=(56-text_h)/2[l];\
[1:v]scale=640:664:force_original_aspect_ratio=increase,crop=640:664,setsar=1,\
pad=640:720:0:56:color=0x0b1220,\
drawbox=x=0:y=0:w=640:h=56:color=0x166534:t=fill,\
drawtext=fontfile=${FONT}:text='WITH dsh-cua-guard':fontcolor=white:fontsize=24:x=(w-text_w)/2:y=(56-text_h)/2[r];\
[l][r]hstack=inputs=2[v]" \
  -map "[v]" -an -c:v libx264 -pix_fmt yuv420p -movflags +faststart "${OUT_MP4}"

echo "Wrote ${OUT_MP4}"

if [[ -n "${GIFSKI}" && -x "${GIFSKI}" ]]; then
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR}"' EXIT
  "${FFMPEG}" -y -hide_banner -loglevel error \
    -ss "${GIF_START}" -t "${GIF_DURATION}" -i "${OUT_MP4}" -vf "fps=12" "${TMP_DIR}/frame-%04d.png"
  "${GIFSKI}" --fps 12 --quality 80 --width 960 --output "${OUT_GIF}" "${TMP_DIR}"/frame-*.png
else
  "${FFMPEG}" -y -hide_banner -loglevel error \
    -ss "${GIF_START}" -t "${GIF_DURATION}" -i "${OUT_MP4}" \
    -vf "fps=12,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=160[p];[s1][p]paletteuse=dither=bayer" \
    "${OUT_GIF}"
fi

echo "Wrote ${OUT_GIF}"
