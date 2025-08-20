#!/usr/bin/env bash
set -euo pipefail
# Automated helper to export yolov5n to ONNX (320x320) and optional dynamic quantization.
# Usage: ./scripts/convert_yolov5_to_onnx.sh [OUTPUT_DIR]
# Requires: python, git, pip. (Run in venv for cleanliness.)

OUT_DIR=${1:-frontend/public/models}
MODEL=yolov5n
IMG=320

echo "[+] Creating output dir $OUT_DIR"
mkdir -p "$OUT_DIR"

if [ ! -d yolov5 ]; then
  echo "[+] Cloning yolov5"
  git clone --depth 1 https://github.com/ultralytics/yolov5.git
fi

cd yolov5
if [ ! -f requirements.installed ]; then
  echo "[+] Installing yolov5 requirements"
  pip install -r requirements.txt
  touch requirements.installed
fi

if [ ! -f ${MODEL}.onnx ]; then
  echo "[+] Exporting ${MODEL} to ONNX"
  python export.py --weights ${MODEL}.pt --include onnx --img ${IMG} ${IMG} --simplify
fi

cp -f ${MODEL}.onnx "../$OUT_DIR/${MODEL}.onnx"

echo "[+] (Optional) Dynamic quantization"
if command -v python >/dev/null 2>&1; then
  python - <<'PY'
import os, subprocess
onnx_file='yolov5n.onnx'
quant_file='yolov5n.dynamic.quant.onnx'
try:
  subprocess.check_call(['python','-m','pip','install','onnxruntime','onnxruntime-tools'], stdout=subprocess.DEVNULL)
  subprocess.check_call(['python','-m','onnxruntime_tools.transformers.quantize_dynamic','--input', onnx_file, '--output', quant_file, '--optimize_model'])
  print('[+] Quantized model created:', quant_file)
except Exception as e:
  print('[!] Quantization skipped:', e)
PY
  cp -f yolov5n.dynamic.quant.onnx "../$OUT_DIR/" 2>/dev/null || true
fi

echo "[+] Done. Models in $OUT_DIR"
