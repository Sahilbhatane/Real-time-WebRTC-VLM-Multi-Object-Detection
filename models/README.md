# Models Directory

This directory holds server-side copies of ONNX models.

Automatically populated by `npm run fetch-model` (triggered on `npm install`).

- `yolov5n.onnx` (YOLOv5 nano) is downloaded both here and to `frontend/public/models/` for in-browser WASM inference.
- Add additional models as needed; update `scripts/fetch_model.js` if you want to fetch more than one.

Git ignores large `.onnx` binaries by default (see `.gitignore`).
