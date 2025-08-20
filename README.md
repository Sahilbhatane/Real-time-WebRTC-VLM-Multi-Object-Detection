## Project Overview

Real-time WebRTC multi‑object detection from a mobile browser camera to a viewer with in‑browser WASM or remote server inference and immediate overlay of detection results.

### Deliverables (Scope Checklist)
- Dual inference modes: `MODE=wasm` (in‑browser WASM) and `MODE=server` (remote server / aiortc path).
- Phone → Viewer WebRTC pipeline (video + DataChannel return path for detections).
- Signaling server (WebSocket) + QR code join flow (phone URL scanning).
- Canvas overlay with single‑element frame buffer & backpressure (drop vs queue policy).
- Low‑resource mode: 320×240 @ ~10–15 FPS toggle.
- Benchmark harness (30s) producing `metrics.json` (latency/FPS stats).
- Docker + `docker-compose.yml` + `start.sh` convenience launcher.
- Optional server inference component (e.g., Python/aiortc) behind `MODE=server`.
- Strict JSON detection contract (see below) using normalized coordinates.

### Architecture
```
+-------------------+        (1) Offer/Answer        +------------------+
|   Phone Browser   |  ws    +--------------------+  |   Viewer Browser |
|  mobile.html      +<------>+   Signaling Server  +->| viewer.html      |
|  getUserMedia     |        +--------------------+  | RTCPeerConn      |
|  WebRTC (up)      |                ^   ^           | Video Track       |
+---------+---------+                |   |           | Frame -> Inference|
          | (2) Media (video)        |   |(4) Data   +----+--------------+
          v                          |   |  (detections JSON)  |
   (Optional TURN/STUN)              |   |                     |
                                     |   |                     v
                                 +---+---+---+        +----------------+
                                 |  Bench    |        |  Inference     |
                                 | run_bench |        |  WASM (MODE=wasm)
                                 +-----------+        |  or Server      |
                                                      |  (MODE=server)  |
                                                      +--------+--------+
                                                               |
                                                     (5) JSON Detections
```
Legend: (1) signaling; (2) WebRTC media uplink; (4) DataChannel return path; (5) detection payload applied to overlay.

### Detection JSON Contract
All detection messages sent WASM/server → viewer over DataChannel MUST conform:
```json
{
  "frame_id": 1234,                // Monotonic integer for the captured frame
  "capture_ts": 1734567890.123,    // POSIX seconds (float) when camera frame acquired (sender clock)
  "recv_ts": 1734567890.145,       // POSIX seconds when viewer received video frame (viewer clock)
  "inference_ts": 1734567890.150,  // POSIX seconds when inference completed (inference host clock)
  "mode": "wasm",                  // "wasm" | "server"
  "detections": [
    {
      "class": "person",          // Model label or class name
      "score": 0.92,               // Confidence (0–1)
      "bbox": {                    // Normalized coordinates relative to frame
        "x": 0.123,                // Left (0–1)
        "y": 0.200,                // Top (0–1)
        "w": 0.250,                // Width (0–1)
        "h": 0.400                 // Height (0–1)
      }
    }
    // ... more detections
  ],
  "metrics": {                     // Optional, may be omitted in per-frame messages
    "pipeline_latency_ms": 45.2,   // capture -> inference output (approx, if clocks aligned)
    "decode_latency_ms": 5.1,      // video frame arrival to inference start
    "inference_latency_ms": 18.7,  // model runtime
    "encode_send_latency_ms": 11.4 // (server mode) time to ship JSON back
  }
}
```
Contract rules:
- Coordinates normalized to [0,1]; omit detection if any value would fall outside range.
- `frame_id` strictly increments; dropped frames do not reuse IDs.
- Empty `detections: []` allowed (no objects found) — still counts toward metrics.
- Clocks may differ; metrics consumers must handle skew.

### Quick‑Run (Dev) – 5 Steps
1. Start signaling server: `node signaling-server/server.js`.
2. Start frontend (Vite dev): `npm run dev` (serves viewer + mobile pages).
3. Open viewer in desktop browser: `http://localhost:5173/viewer.html` (shows QR & overlay canvas).
4. Open phone capture page by scanning QR (or direct): `http://<LAN_HOST>:5173/mobile.html` (begins WebRTC uplink).
5. Run benchmark (30s) producing `metrics.json`: `bash bench/run_bench.sh` (ensure active session first).

> Model note: Running `npm install` now auto-downloads `yolov5n.onnx` (YOLOv5 nano) into both `frontend/public/models/` and `models/` via `scripts/fetch_model.js`. You can also run it manually with `npm run fetch-model` or override URL: `YOLO_MODEL_URL=https://... npm run fetch-model`.

### Low‑Resource Constraints (Evaluator Note)
System must sustain ~10–15 FPS at 320×240 using a single-element frame buffer (new frame replaces pending) to bound latency and memory while preserving real-time responsiveness.

## One-Command Start
WASM mode (in-browser inference):
```bash
MODE=wasm ./start.sh
# or
./start.sh --mode wasm
```
Server mode (Python aiortc inference):
```bash
MODE=server ./start.sh --mode server
```

### Dev (no Docker) Quick Alternative
```bash
node signaling-server/server.js
cd frontend && npm install && npm run dev
```
Open: http://localhost:5173/viewer.html (desktop) and http://<LAN_IP>:5173/mobile.html (phone).

## Phone Join
Find laptop IP:
```bash
# mac / linux
ip addr | grep inet
# windows
ipconfig
```
On phone browser: `http://<dev-laptop-ip>:3000/mobile.html` (Docker) or `:5173` (dev). Or scan the QR printed by `start.sh`.

## Benchmark
```bash
./bench/run_bench.sh --duration 30 --mode wasm
```
Creates `metrics.json` (root) using headless Chromium + page `window.__METRICS__`.

## Switch to Server Mode
Use `--mode server` to route inference to Python aiortc service; detections originate server-side and return over DataChannel `detections`.

## Troubleshooting
| Issue | Hint |
|-------|------|
| Phone cannot connect | Use `./start.sh --ngrok` (tunnels port 3000); ensure phone & laptop on same network otherwise. |
| Overlay misaligned | Check detection bbox normalization and confirm `capture_ts` units (ms vs s). All contract timestamps should be POSIX seconds (float) or ms consistently. |
| High CPU | Lower resolution to 320x240, reduce `targetFps` (wasm-infer), or switch to server mode. |
| No detections | Confirm model file at `frontend/public/models/yolov5n.onnx` and network tab shows it loaded. |
| metrics.json empty | Ensure viewer ran long enough (30s) and frames/detections flowed. |

## Model Conversion
See `scripts/convert_and_quantize.md` for exporting & quantizing YOLOv5 (nano) to ONNX and optional INT8.

## Loom Video Guidance Checklist
Record ~1 minute:
- Phone streaming to viewer overlay (boxes visible).
- Brief glance at `metrics.json` showing FPS & latency.
- Mention single-frame buffer backpressure.
- State one improvement (e.g., WebTransport or GPU quantized path).

