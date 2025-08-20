# Architecture & Evaluation Report

## Summary
Real-time mobile (browser) camera → WebRTC uplink → desktop viewer. Inference runs either in-browser (WASM/WebGPU) or remotely (Python aiortc) and returns detection JSON via DataChannel for immediate canvas overlay.

## Rationale (WebGPU / WASM)
WASM (with optional WebGPU EP) enables low-latency inference directly in the viewer without server round trip, ideal for bandwidth / privacy and for a “low-resource” interview constraint. WebGPU when present accelerates matrix ops; fallback WASM remains portable.

## Low-Resource Mode
- Model: YOLOv5 nano ONNX (quantization optional).
- Input: 320×240 capture (scaled to 320×320 model input) to cap compute.
- Target FPS: 10–15 (meta channel pacing + inference throttle).
- Expected CPU (i5 / 8GB): <1 full core for processing; spikes on first load (JIT) then steady.
- Single-frame buffer ensures freshness > raw throughput.

## Backpressure Policy
Single pending frame (overwrite). Tradeoff: maximum freshness & bounded latency vs. potential missed intermediate motion. Beneficial in video analytics where most recent frame > historical backlog; prevents queue growth when inference slower than capture.

## Metrics
Collected via `metrics.ts`:
- e2e_latency_ms: capture → overlay draw.
- network_latency_ms: capture → viewer receipt (server jitter indicator).
- server_latency_ms: viewer receipt → inference complete (server mode only).
- processed_fps: detections / second.
- uplink/downlink_kbps: from RTCPeerConnection stats.
Percentiles (p50/p95) over sliding window.

## Failure Modes & Mitigations
- Clock skew: rely primarily on relative (e2e) viewer computations.
- CPU overload: drop old frames automatically (overwrite policy) + lower FPS.
- Network loss: empty detection arrays still emitted (pipeline alive signal).

## Security / Privacy Notes
No persistence; media flows P2P where possible. Server mode only processes frames transiently in-memory.

## Next Improvement (One Line)
Adopt WebTransport (or QUIC DataChannel fallback) + model quantization aware WebGPU kernels for lower jitter and reduced CPU.

## Loom Video Checklist
1. Show phone → viewer with boxes.
2. Open metrics.json (latency & fps).
3. Mention single-frame buffer & its benefit.
4. State improvement line (above).
