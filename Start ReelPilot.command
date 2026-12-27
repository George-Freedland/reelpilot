#!/bin/bash
# Double-click this file to start ReelPilot on a Mac (or run it on Linux).
# It installs what is missing the first time, starts the app and opens it in your browser.
# Keep this window open while you use ReelPilot; close it to stop.
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
PORT="${PORT:-4747}"
URL="http://127.0.0.1:$PORT"
open_page() { if command -v open >/dev/null 2>&1; then open "$1"; elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$1" >/dev/null 2>&1; fi; }
stop_here() { echo; read -r -p "Press Return to close this window." _; exit "${1:-1}"; }

if ! command -v node >/dev/null 2>&1; then
  echo "ReelPilot needs Node.js (version 20 or newer), which is not installed yet."
  echo "Install the LTS version from https://nodejs.org, then double-click this file again."
  open_page "https://nodejs.org/en/download"
  stop_here 1
fi
if [ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 20')" != "true" ]; then
  echo "ReelPilot needs Node.js 20 or newer. This computer has $(node -v)."
  echo "Install the LTS version from https://nodejs.org, then double-click this file again."
  stop_here 1
fi

if curl -s -o /dev/null --max-time 2 "$URL/"; then
  echo "ReelPilot is already running. Opening $URL"
  open_page "$URL"
  exit 0
fi

if [ ! -d node_modules ]; then
  echo "First start: installing ReelPilot's parts. This takes a minute or two."
  npm install --no-fund --no-audit || { echo "The install did not finish. Check your internet connection and try again."; stop_here 1; }
fi
command -v ffmpeg >/dev/null 2>&1 || echo "Note: ffmpeg is not installed. Videos still post, but picture posts and thumbnails need it (https://ffmpeg.org)."

echo "Starting ReelPilot at $URL (keep this window open; close it to stop)."
( for _ in $(seq 1 60); do curl -s -o /dev/null --max-time 1 "$URL/" && { open_page "$URL"; break; }; sleep 0.5; done ) &
node server/index.js
stop_here $?
