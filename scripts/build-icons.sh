#!/usr/bin/env bash
# 从 SVG 源码生成 PNG / ICO 图标。
#
# SVG 是唯一真源（web/public/icons/nexusdock.svg）；其余格式都是产物，
# 与之保持一致。改完 SVG 跑一次本脚本，再 `npm run web:build` 把产物复制进 public/。
#
# 依赖 ImageMagick（brew install imagemagick）。
set -euo pipefail

cd "$(dirname "$0")/.."

SRC="web/public/icons/nexusdock.svg"
OUT="web/public"

command -v magick >/dev/null 2>&1 || {
  echo "需要 ImageMagick：brew install imagemagick" >&2
  exit 1
}

[ -f "$SRC" ] || { echo "缺少图标源码：$SRC" >&2; exit 1; }

cp "$SRC" "$OUT/favicon.svg"
magick -background none "$SRC" -resize 192x192 "$OUT/icons/nexusdock-192.png"
magick -background none "$SRC" -resize 512x512 "$OUT/icons/nexusdock-512.png"
magick -background none "$SRC" -resize 180x180 "$OUT/apple-touch-icon.png"
magick -background none "$SRC" -define icon:auto-resize=32,16 "$OUT/favicon.ico"

echo "图标已生成："
ls -la "$OUT/favicon.svg" "$OUT/favicon.ico" "$OUT/apple-touch-icon.png" "$OUT"/icons/
echo "接着跑：npm run web:build"
