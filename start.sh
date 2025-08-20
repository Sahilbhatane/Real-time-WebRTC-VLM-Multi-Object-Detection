#!/usr/bin/env bash
set -euo pipefail
# start.sh - convenience launcher for frontend + signaling (+ optional server inference)
# Usage: ./start.sh --mode wasm|server [--ngrok]
# Local dev (no Docker):
#   node signaling-server/server.js &
#   (cd frontend && npm run dev)
#   Open http://localhost:5173/viewer.html then phone at same host /mobile.html

MODE=wasm
USE_NGROK=0

while [[ $# -gt 0 ]]; do
	case $1 in
		--mode) MODE="$2"; shift 2;;
		--ngrok) USE_NGROK=1; shift;;
		*) echo "Unknown arg $1"; exit 1;;
	esac
done

export MODE
echo "[start] MODE=$MODE"

if [[ "$MODE" == "wasm" ]]; then
	echo "[start] Bringing up frontend+signaling only (ignore server service if present)"
	docker compose up --build -d frontend signaling
else
	echo "[start] Bringing up full stack (frontend + signaling + server)"
	docker compose up --build -d frontend signaling server
fi

LOCAL_URL="http://localhost:3000/viewer.html"
echo "[start] Viewer: $LOCAL_URL"
echo "[start] Mobile: http://localhost:3000/mobile.html"

if command -v qrencode >/dev/null 2>&1; then
	echo "$LOCAL_URL" | qrencode -o - -t UTF8
fi

if [[ $USE_NGROK -eq 1 ]]; then
	if ! command -v ngrok >/dev/null 2>&1; then
		echo "[start] ngrok not installed" >&2
	else
		echo "[start] Launching ngrok tunnel (background)"
		(ngrok http 3000 >/dev/null 2>&1 &)
		sleep 3
		curl -s http://127.0.0.1:4040/api/tunnels | grep -Eo 'https://[a-zA-Z0-9.-]+' | head -n1 | while read URL; do
			echo "[start] Public: $URL/viewer.html"
		done
	fi
fi

echo "[start] Done. Use 'docker compose logs -f' to tail logs."
