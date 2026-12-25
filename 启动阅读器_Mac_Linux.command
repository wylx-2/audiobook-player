#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
PORT=8765
URL="http://127.0.0.1:${PORT}/"
echo "Starting Audiobook & EPUB Reader at ${URL} ..."
if command -v open >/dev/null 2>&1; then
  (sleep 1 && open "${URL}") &
elif command -v xdg-open >/dev/null 2>&1; then
  (sleep 1 && xdg-open "${URL}") &
fi
python3 -m http.server "${PORT}" --bind 127.0.0.1
