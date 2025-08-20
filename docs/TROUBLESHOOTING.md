# Troubleshooting Guide

## Phone Cannot Connect
1. Verify signaling WebSocket reachable:
   - Desktop: open devtools console on viewer, run: `fetch('http://' + location.host)` (should succeed) then create a raw WS: `new WebSocket('ws://' + location.hostname + ':8888')` (expect `open`).
   - If it fails, ensure the signaling container is up: `docker compose ps`.
2. Check laptop IP correctness:
   - Run `./scripts/print_local_ip.sh` (or `ipconfig` / `ip addr`). Use that IP in `http://<IP>:3000/mobile.html`.
3. Firewall:
   - Temporarily disable local firewall or allow inbound on ports 3000 (HTTP) and 8888 (WS). On Windows: Windows Defender Firewall → Allow app.
4. Mixed networks:
   - Ensure phone and laptop on same Wi‑Fi. Guest networks often block peer traffic.
5. TURN/ICE issues:
   - STUN server used is `stun:stun.l.google.com:19302`. If corporate network blocks UDP, try another network or add TURN.
6. ngrok fallback:
   - Run `./start.sh --ngrok` then use the printed HTTPS URL + `/mobile.html`.

## Verifying getStats
1. Open chrome://webrtc-internals in a new tab before starting the session.
2. Start the viewer + phone stream.
3. Find your PeerConnection ID in the left panel.
4. Inspect:
   - `inbound-rtp` (video) → `bytesReceived`, `framesDecoded`.
   - `data-channel` (detections) → `bytesSent` / `bytesReceived`.
5. Compare with values exported via `window.__METRICS__()` (uplink_kbps / downlink_kbps) for consistency.

## Measurements Mapping
| Metric | Source |
|--------|--------|
| e2e_latency_ms p50/p95 | `window.__METRICS__()` / `metrics.json` (capture→overlay) |
| processed_fps | metrics summary (detections per second) |
| uplink_kbps | RTCPeerConnection.getStats inbound-rtp bytes diff |
| downlink_kbps | getStats data-channel bytes diff (detections DC) |
| server_latency_ms | Only in server mode: recv→inference end |
| network_latency_ms | capture→recv (frame arrival) |

## Simulating High Latency / Loss (Linux tc)
Add 200ms one-way delay + 2% packet loss on interface `wlan0` (adjust interface name):
```bash
sudo tc qdisc add dev wlan0 root netem delay 200ms loss 2%
```
Remove it:
```bash
sudo tc qdisc del dev wlan0 root netem
```
Expected effects:
- `network_latency_ms` p95 increases approximately by injected delay * 2.
- `e2e_latency_ms` rises proportionally; processed_fps may drop if jitter causes frame bursts.
- If delay very high, single-frame buffer keeps latency bounded (older frames dropped).

## Overlay Misalignment
- Confirm detection bbox values in logs are within [0,1].
- Ensure model input scaling consistent (source scaled uniformly to 320×320 before inference).
- Check you are not mixing ms vs seconds for timestamps (use Date.now() for ms everywhere client-side).

## High CPU
- Lower FPS (`targetFps` in wasm-infer).
- Reduce capture resolution (320×240) and/or quantize model.
- Switch to server mode so heavy work happens in Python process.

## No Model Loaded
- Verify network tab shows 200 for `/models/yolov5n.onnx`.
- Check path: should be in `frontend/public/models` pre-build.

---
Collect `metrics.json` after a bench run and attach when reporting issues.
