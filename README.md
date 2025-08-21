## Project Overview

Real-time WebRTC multi‑object detection from a mobile browser camera to a desktop viewer using an in‑browser COCO-SSD (TensorFlow.js) detector. Legacy YOLO (ONNX) code paths and assets have been pruned for a leaner setup.

### Core Components
* COCO-SSD local detector (lite_mobilenet_v2) executing client-side in the viewer.
* Phone → Viewer WebRTC pipeline (video uplink; optional server detections channel if using server mode).
* Signaling server (WebSocket) with QR join flow.
* Canvas overlay with real-time drawing (no queued backlog – last frame only semantics).
* Benchmark harness writing `metrics.json` (FPS + end‑to‑end latency estimates).
* Docker & helper scripts (`start.sh`).
* Optional server inference (`MODE=server`) returning detection JSON over `detections` DataChannel.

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

### Detection JSON Contract (Server Mode)
Local COCO mode does not transmit detections; they are drawn directly. If you enable server mode, the server must emit messages shaped as:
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
Rules:
* Coordinates normalized to [0,1].
* Monotonic `frame_id`; drops do not reuse IDs.
* Empty list allowed.
* Timestamps may be skewed – consumer must tolerate mixed clocks.

### Quick‑Run (Dev) – 5 Steps
1. Start signaling server: `node signaling-server/server.js`.
2. Start frontend (Vite dev): `npm run dev` (serves viewer + mobile pages).
3. Open viewer in desktop browser: `http://localhost:5173/viewer.html` (shows QR & overlay canvas).
4. Open phone capture page by scanning QR (or direct): `http://<LAN_HOST>:5173/mobile.html` (begins WebRTC uplink).
5. Run benchmark (30s) producing `metrics.json`: `bash bench/run_bench.sh` (ensure active session first).

> Model note: COCO-SSD is dynamically imported from a CDN (TensorFlow.js + model). No local model files are stored.

### Low‑Resource Constraints (Evaluator Note)
System must sustain ~10–15 FPS at 320×240 using a single-element frame buffer (new frame replaces pending) to bound latency and memory while preserving real-time responsiveness.

## One-Command Start
Local (COCO) mode (default):
```bash
./start.sh
```
Server mode (Python aiortc inference) if desired:
```bash
MODE=server ./start.sh --mode server
```

### Dev (no Docker) Quick Alternative
```bash
node signaling-server/server.js
cd frontend && npm install && npm run dev
```
Open: http://localhost:5173/viewer.html (desktop) and http://<LAN_IP>:5173/mobile.html (phone).

### Enabling HTTPS for Mobile Camera (getUserMedia)
Use a tunneling service that provides a trusted HTTPS URL (recommended: ngrok). This avoids local cert hassles and works across networks.

Steps (ngrok):
1. Install & auth: https://ngrok.com/download then `ngrok config add-authtoken <token>`.
2. Start local dev servers:
  ```cmd
  node signaling-server/server.js
  npm run dev
  ```
3. In another terminal expose Vite port (5173):
  ```cmd
  ngrok http 5173
  ```
4. Use the https://<random>.ngrok-free.app/mobile.html?room=room1 link on the phone.
5. (If signaling is on a different port and needs remote access) run a second tunnel:
  ```cmd
  ngrok http 8888
  ```
  Then set `?room=room1` and override signaling host via query or env (`VITE_SIGNAL_HOST=<ngrok_subdomain>` if you align hosts). Simpler: keep phone & desktop on same LAN so signaling can stay ws://<LAN_IP>:8888 while assets load over ngrok.

Alternative tunnels: Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:5173`), localtunnel (`npx localtunnel --port 5173`).

### Mobile Phone Cannot Reach `localhost`
QR codes generated from a dev machine default to `localhost` which a phone cannot resolve to your PC. Set an override host before starting Vite:
```cmd
set VITE_MOBILE_HOST=192.168.1.42
set DEV_HTTPS=1
npm run dev
```
Now the QR will embed `https://192.168.1.42:5173/mobile.html?...` so the phone connects directly.

You can also set `VITE_PUBLIC_HOST` (alias; same effect). For signaling across HTTPS you may export:
```cmd
set VITE_SIGNAL_HOST=192.168.1.42
```
If you enable `DEV_HTTPS=1` for Vite, you can also run the signaling server with TLS by setting the same var when starting it (it will attempt to load `frontend/cert/dev-cert.pem` & key). Otherwise it stays ws://; mixed content is allowed only if the viewer is also non-secure. Prefer upgrading both to HTTPS/WSS for consistency.

## Phone Join
Find laptop IP:
```bash

QR Host Override:
Set `VITE_MOBILE_HOST` (or `VITE_PUBLIC_HOST`) before `npm run dev` so the QR code uses a public/tunnel host (e.g. ngrok domain) instead of the local machine name.
Windows CMD example:
```cmd
set VITE_MOBILE_HOST=my-app.ngrok-free.app
npm run dev
```
If you include protocol in the value (e.g. `https://my-app.ngrok-free.app`) it will be respected; otherwise current page protocol is used.

### Signaling Host Override
Signaling WebSocket host selection precedence:
1. `?signal_host=<host[:port]>` (or `?sh=` shortcut; optionally `&signal_proto=wss`)
2. `VITE_SIGNAL_HOST`
3. `VITE_MOBILE_HOST` / `VITE_PUBLIC_HOST`
4. `location.hostname`

To force the viewer to use the same ngrok domain for signaling (separate tunnel on port 8888):
```cmd
ngrok http 8888
set VITE_MOBILE_HOST=my-app.ngrok-free.app
set VITE_SIGNAL_HOST=my-app.ngrok-free.app
npm run dev
```
If you only tunnel the frontend (5173) but leave signaling on LAN IP, you can pass a query parameter to viewer:
`https://my-app.ngrok-free.app/viewer.html?room=room1&signal_host=192.168.1.42` (phone must reach that LAN IP).

### Detailed Run Guide (Development)
1. Install dependencies & model:
```cmd
npm install
```
2. Start signaling server (port 8888):
```cmd
node signaling-server/server.js
```
3. Start frontend dev server (port 5173):
```cmd
npm run dev
```
4. (Optional) Expose frontend via ngrok for phone HTTPS:
```cmd
ngrok http 5173
```
  Copy the HTTPS URL (e.g. `https://my-app.ngrok-free.app`).
5. (Optional) Expose signaling too if phone is not on same LAN:
```cmd
ngrok http 8888
```
6. Set host overrides (new terminal) if you want QR + signaling to use tunnel:
```cmd
set VITE_MOBILE_HOST=my-app.ngrok-free.app
set VITE_SIGNAL_HOST=my-app.ngrok-free.app
npm run dev
```
7. Open viewer (desktop) using tunnel or localhost:
```
https://my-app.ngrok-free.app/viewer.html?room=room1
```
8. Scan QR with phone; it loads `mobile.html` at the tunnel host and camera permission should appear.
9. Add `?debug=1&thr=0.2` to viewer URL for verbose inference logs and lower threshold.

### Common Connection Patterns
| Scenario | Frontend URL | Signaling Host | Action |
|---------|--------------|----------------|--------|
| Both local (same LAN) | http://localhost:5173 | LAN IP:8888 | No override needed; phone uses `http://<LAN_IP>:5173/mobile.html` directly (not HTTPS) |
| Frontend tunneled only | https://<tunnel>:5173 | LAN IP:8888 | Add `&signal_host=<LAN_IP>` to viewer URL or set `VITE_SIGNAL_HOST` before build |
| Both tunneled | https://<tunnel1> | wss://<tunnel2> | Set both env vars or query param; ensure second tunnel for 8888 |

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
Run with `MODE=server` (see above) – viewer will listen for a `detections` DataChannel. Local COCO loop is skipped in this mode.

## Troubleshooting
| Issue | Hint |
|-------|------|
| Phone cannot connect | Tunnel (ngrok) or ensure same LAN + correct QR host override. |
| Overlay misaligned | Verify server mode detection normalization (all coords 0–1). Local COCO inherently normalized. |
| High CPU | Close other tabs, lower camera resolution on phone (if implemented), or reduce detection FPS. |
| No detections (COCO) | Lower threshold `?thr=0.2`; ensure video playing. First model load can take a few seconds. |
| No detections (server) | Confirm server process running and `detections` DataChannel appears open in DevTools. |
| metrics.json empty | Let benchmark run full duration and ensure frames/detections occurred. |

## Legacy YOLO
The removed YOLO ONNX WebAssembly pipeline (wasm-infer) can be restored from git history if needed. It previously used `onnxruntime-web` with a dynamic frame submission buffer. This refactor eliminated that dependency for a simpler demo footprint.

## Loom Video Guidance Checklist
Record ~1 minute:
* Phone streaming to viewer overlay (COCO boxes visible).
* Brief look at `metrics.json` (FPS & latency).
* Note real-time (no backlog) processing and single-frame semantic.
* Mention a potential improvement (e.g., WebGPU-accelerated model or server batching).

