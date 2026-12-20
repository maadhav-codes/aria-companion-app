#!/usr/bin/env bash
set -euo pipefail

# Checks for manually downloaded Live2D Cubism Core and Hiyori sample model assets.
# Live2D SDK assets are proprietary and must NOT be committed to git.
#
# Usage:
#   ./scripts/setup-live2d.sh [path-to-cubism-core-js] [path-to-hiyori-dir]

TARGET_DIR="frontend/public/live2d"
mkdir -p "$TARGET_DIR"

if [[ $# -ge 1 && -f "$1" ]]; then
  cp "$1" "$TARGET_DIR/live2dcubismcore.min.js"
  echo "Copied live2dcubismcore.min.js -> $TARGET_DIR/"
fi

if [[ $# -ge 2 && -d "$2" ]]; then
  rm -rf "$TARGET_DIR/Hiyori"
  cp -R "$2" "$TARGET_DIR/Hiyori"
  echo "Copied Hiyori model directory -> $TARGET_DIR/Hiyori/"
fi

MISSING=0
if [[ ! -f "$TARGET_DIR/live2dcubismcore.min.js" ]]; then
  echo "MISSING: $TARGET_DIR/live2dcubismcore.min.js"
  echo "  Download Live2D Cubism SDK for Web from https://www.live2d.com/en/sdk/download/web/"
  echo "  Extract Core/live2dcubismcore.min.js into $TARGET_DIR/"
  MISSING=1
fi

MODEL_JSON=$(find "$TARGET_DIR/Hiyori" -name "*.model3.json" 2>/dev/null | head -n 1 || true)
if [[ -z "$MODEL_JSON" ]]; then
  echo "MISSING: Hiyori .model3.json under $TARGET_DIR/Hiyori/"
  echo "  Download the official free Hiyori sample from https://www.live2d.com/en/learn/sample/"
  echo "  Extract its runtime folder into $TARGET_DIR/Hiyori/"
  MISSING=1
fi

if [[ "$MISSING" -eq 0 ]]; then
  echo "OK: Live2D assets present:"
  echo "  - $TARGET_DIR/live2dcubismcore.min.js"
  echo "  - $MODEL_JSON"
else
  exit 1
fi
