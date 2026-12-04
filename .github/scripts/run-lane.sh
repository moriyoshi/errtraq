#!/usr/bin/env bash
# Run an opt-in lane and fail if it skipped. The lanes print `SKIP...` and exit 0 when Docker,
# an image, helm or a browser is missing, which is right on a laptop but would hide a broken
# CI runner. Usage: run-lane.sh <pnpm script> [regex of SKIP lines that are allowed]
set -euo pipefail
script="$1"
allowed="${2:-}"
log="$(mktemp)"
pnpm "$script" 2>&1 | tee "$log"
skipped="$(grep -E '^SKIP' "$log" || true)"
if [[ -n "$allowed" && -n "$skipped" ]]; then
  skipped="$(grep -Ev "$allowed" <<<"$skipped" || true)"
fi
if [[ -n "$skipped" ]]; then
  echo "::error title=$script skipped::$(head -n 1 <<<"$skipped")"
  exit 1
fi
