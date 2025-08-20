#!/usr/bin/env bash
set -euo pipefail
URL="http://localhost:5173/viewer.html"
DURATION=30
MODE="wasm"

while [[ $# -gt 0 ]]; do
	case $1 in
		--url) URL="$2"; shift 2;;
		--duration) DURATION="$2"; shift 2;;
		--mode) MODE="$2"; shift 2;;
		*) echo "Unknown arg $1"; exit 1;;
	esac
done

echo "[run_bench] URL=$URL duration=$DURATION mode=$MODE"
node bench/bench.js --url "$URL" --duration "$DURATION"
