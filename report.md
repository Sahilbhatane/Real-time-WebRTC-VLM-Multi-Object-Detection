# Architecture & Evaluation Report (Updated – COCO‑Only)

## 1. Summary
Realtime mobile browser camera stream → WebRTC uplink → desktop viewer. Object detection now runs client‑side in the **viewer** (and optionally in the **mobile preview**) using **TensorFlow.js COCO‑SSD (lite_mobilenet_v2)**. A legacy YOLO ONNX/WASM path was removed to shrink dependencies and simplify setup. An optional Python server mode can still supply detection JSON over a `detections` DataChannel, but is not required for the default flow.

```
Phone (mobile.html) --(WebRTC video)--> Viewer (viewer.html + COCO-SSD)
								   \--(optional DataChannel: detections if server mode)
```

## 2. Key Design Choices
| Concern | Choice | Rationale |
|---------|--------|-----------|
| Inference location | In‑browser (viewer) | Eliminates server round‑trip latency & infra cost; privacy (frames stay local). |
| Model | COCO‑SSD lite_mobilenet_v2 (TFJS) | Balanced size vs accuracy; quick cold start (<2–3s on typical desktop). |
| Backend selection | `webgl` → fallback `cpu` | Highest availability across browsers; no experimental flags required. |
| Threshold control | Live slider (viewer + mobile preview) | Instant feedback, tuning for scene or lighting without reload. |
| Metrics source | Lightweight JS accumulation | Avoids heavy analytics libs; just enough for FPS & latency snapshot. |
| Backpressure | Single most‑recent frame (overwrite) | Keeps latency bounded under load (no growing queue). |
| Mobile preview | Optional local COCO loop | User can confirm camera framing & detection quality before relying on viewer. |

## 3. Low‑Resource Mode & Efficiency Techniques
| Aspect | Technique |
|--------|-----------|
| Resolution | Typical mobile capture 320×240 to 640×480; viewer detection loop throttled to ~8 FPS by default (configurable). |
| Model size | Lite backbone reduces parameter count & memory; loaded once then reused. |
| Frame pacing | `requestAnimationFrame` + time gate (frameInterval) prevents runaway inference. |
| Adaptive threshold | User lowers `thr` to raise recall instead of increasing model size. |
| WebGL fallback | If WebGL unavailable (headless / restricted), CPU backend still works (lower FPS but functional). |
| Stats sampling | RTCPeerConnection stats polled every 2s (not every frame) to reduce overhead. |
| Mobile preview isolation | Preview loop does not send detections upstream—no extra bandwidth. |

Expected resource profile (desktop mid‑range CPU + integrated GPU): ~8 FPS COCO with <40% of a single core plus modest GPU fragment work; CPU fallback: ~3–5 FPS.

## 4. Backpressure Policy (Single Pending Frame)
**Policy:** For each loop iteration only the *latest* frame is processed; any intermediate captured frames are implicitly dropped. 

**Why:**
* Bounds end‑to‑end latency even when inference slows (no queue).
* Ensures overlay reflects current scene, not stale frames.
* Simplifies memory (no ring buffer / copy churn).

**Trade‑off:** Small fast motions between processed frames might be missed. Acceptable for a demonstration where freshness > exhaustive recall.

## 5. Metrics (Current Simplified Set)
Field | Description
------|------------
`processed_fps` | Inferred detections per second (viewer side).
`e2e_latency_ms.p50/p95` | Capture timestamp (from meta channel) → overlay draw percentile.
`uplink_kbps` | Approx incoming video bitrate (PC stats delta).
Duration is reported for context. (Downlink detections bitrate removed: local inference doesn’t transmit boxes.)

## 6. Failure Modes & Mitigations
| Risk | Symptom | Mitigation |
|------|---------|------------|
| WebGL blocked | Console: backend fallback CPU | Auto fallback; keep FPS modest. |
| High CPU / thermal | FPS drops | Lower threshold or target FPS; reduce camera resolution. |
| No detections | Empty boxes; stats show processed_fps>0 | Lower `thr`; confirm model loaded log; ensure adequate lighting. |
| Stalled metrics | processed_fps=0 | Video not playing or model load error (check console). |
| Clock skew (meta) | Latency spikes unrealistic | Percentiles robust; severity limited to display metrics only. |

## 7. Security & Privacy
Peer‑to‑peer media (STUN) preferred; no frame persistence. Local detection keeps raw frames off servers. Optional tunneling (ngrok) only proxies transport, not storage.

## 8. Next Improvement Ideas (Short List)
1. Add per‑class color coding & legend.
2. Dynamic FPS auto‑tuning (lower when idle scene / no detections).
3. Switch to a quantized WebAssembly backend for uniform CPU perf when WebGL absent.
4. Integrate WebRTC insertable streams for on‑device blurring / privacy masks.

---
**Demo Checklist**
1. Start viewer & mobile; show COCO boxes + live threshold slider.
2. Open stats panel (JSON) to cite FPS & latency.
3. Explain single-frame overwrite policy.
4. Mention one improvement (e.g., adaptive FPS) to close.
