/**
 * wasm-infer.ts
 * High-level ONNXRuntime Web (onnxruntime-web) inference utilities.
 * - Prefers WebGPU for acceleration; falls back to WASM.
 * - Maintains a SINGLE-ELEMENT frame buffer to enforce real-time semantics (drop old frames if slow).
 * - Provides YOLO-style postprocessing + NMS and DataChannel emission with agreed JSON schema.
 *
 * BACKPRESSURE STRATEGY: We only ever store 1 pending frame. If a new frame arrives while inference
 * is busy, the old pending frame is replaced. This minimizes end-to-end (E2E) latency by avoiding
 * queue buildup that would otherwise cause the viewer to see stale detections.
 *
 * TIMESTAMPS & LATENCY: capture_ts & frame_id (sourced from the capture side) combined with local
 * recv_ts / inference_ts allow computation of pipeline latency (capture -> inference output).
 */

import * as ort from 'onnxruntime-web';

// ---------------------------- Types & Interfaces ----------------------------

export interface Detection {
  label: string;
  score: number;            // 0..1
  xmin: number;             // normalized [0,1]
  ymin: number;             // normalized [0,1]
  xmax: number;             // normalized [0,1]
  ymax: number;             // normalized [0,1]
}

export interface InferenceOptions {
  detectionsChannel: RTCDataChannel;        // DataChannel named 'detections'
  modelInputSize?: { w: number; h: number }; // default 320x320
  targetFps?: number;                       // default 12
  maxScoreThreshold?: number;               // default 0.3 (post-NMS score filter)
  iouThreshold?: number;                    // NMS IoU threshold, default 0.45
  classLabels?: string[];                   // Optional array mapping class index -> label
  debug?: boolean;                          // Enable per-inference timing logs
  /** Optional override send hook; else default JSON send */
  sendDetections?: (dc: RTCDataChannel, payload: DetectionMessage) => void;
}

export interface DetectionMessage {
  frame_id: number;        // matches meta channel frame id
  capture_ts: number;      // capture timestamp (ms or s depending on source; pass-through)
  recv_ts: number;         // Date.now() when frame accepted into inference loop
  inference_ts: number;    // Date.now() after inference completes
  detections: Detection[]; // detection list
}

interface PendingFrame {
  source: ImageBitmap | HTMLVideoElement | HTMLCanvasElement;
  frame_id: number;
  capture_ts: number; // Provided by caller; left as-is for downstream alignment
}

// ---------------------------- Global Single Buffer --------------------------
let pendingFrame: PendingFrame | null = null; // holds the latest frame awaiting processing
let busy = false;                             // inference in progress flag
let frameCounter = 0;                         // fallback frame id if source doesn't supply

/**
 * Submit a frame for inference. Replaces any currently pending frame (drop policy).
 * This enforces real-time behavior (no queue growth). Optionally pass metadata.
 */
export function submitFrame(
  bitmap: ImageBitmap | HTMLVideoElement | HTMLCanvasElement,
  meta?: { frame_id?: number; capture_ts?: number }
): void {
  pendingFrame = {
    source: bitmap,
    frame_id: meta?.frame_id ?? frameCounter++,
    capture_ts: meta?.capture_ts ?? Date.now(),
  };
}

// ---------------------------- Model Initialization --------------------------

/**
 * Initialize an ONNX model session, preferring WebGPU then WASM fallback.
 * WebGPU typically offers lower latency via GPU acceleration. If unavailable, WASM
 * provides broad compatibility with acceptable performance for modest models.
 */
export async function initModel(modelUrl: string): Promise<ort.InferenceSession> {
  // Optional: set custom WASM path hosting (comment if using default CDN/bundled workers)
  // (window as any).ort = ort; // for debugging
  // @ts-ignore - some builds expose env shape differently
  if (ort.env?.wasm) {
    // Example: ort.env.wasm.wasmPaths = '/onnx-wasm/';
    // Leaving default so assets resolve automatically in this environment.
  }

  const providers: ort.InferenceSession.SessionOptions['executionProviders'] = ['webgpu', 'wasm'];
  try {
    const session = await ort.InferenceSession.create(modelUrl, { executionProviders: providers });
    return session;
  } catch (e) {
    console.warn('[infer] Failed WebGPU+WASM combo create, retrying WASM only', e);
    const session = await ort.InferenceSession.create(modelUrl, { executionProviders: ['wasm'] });
    return session;
  }
}

// ---------------------------- Inference Loop -------------------------------

/**
 * Run continuous inference loop respecting target FPS & single-frame buffer.
 * Always favors processing the MOST RECENT available frame (older pending frame replaced).
 */
export async function runInferenceLoop(
  session: ort.InferenceSession,
  options: InferenceOptions
): Promise<void> {
  const {
    detectionsChannel,
    modelInputSize = { w: 320, h: 320 },
    targetFps = 12,
    maxScoreThreshold = 0.3,
    iouThreshold = 0.45,
    classLabels,
    debug = false,
    sendDetections,
  } = options;

  const frameIntervalMs = 1000 / targetFps;
  let lastLoopTs = performance.now();

  // Reusable canvas (Offscreen if supported) for preprocessing.
  const offscreen = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(modelInputSize.w, modelInputSize.h)
    : (() => {
        const c = document.createElement('canvas');
        c.width = modelInputSize.w; c.height = modelInputSize.h; return c; })();
  const ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = (offscreen as any).getContext('2d');

  if (!ctx) {
    console.error('[infer] Failed to obtain 2D context');
    return;
  }

  async function loop() {
    const now = performance.now();
    const elapsed = now - lastLoopTs;
    if (elapsed < frameIntervalMs) {
      // Throttle: schedule next check without work.
      requestAnimationFrame(loop as any);
      return;
    }
    lastLoopTs = now;

    if (busy || !pendingFrame) {
      requestAnimationFrame(loop as any);
      return;
    }

    const frame = pendingFrame; // snapshot
    pendingFrame = null;        // clear buffer so new frames can arrive immediately
    busy = true;
    const recv_ts = Date.now(); // when inference started processing this frame

    let preprocessStart = performance.now();
    // Draw source scaled to model input size (simple fit). For higher accuracy, maintain aspect & letterbox.
  if (!ctx) { busy = false; requestAnimationFrame(loop as any); return; }
  ctx.drawImage(frame.source as any, 0, 0, modelInputSize.w, modelInputSize.h);
  const imageData = (ctx as any).getImageData(0, 0, modelInputSize.w, modelInputSize.h);
    const { data } = imageData; // RGBA layout

    // Convert to Float32 normalized [0,1] in [1,3,H,W] order (NCHW) expected by many YOLO ONNX exports.
    const size = modelInputSize.w * modelInputSize.h;
    const tensorData = new Float32Array(3 * size);
    for (let i = 0; i < size; i++) {
      const r = data[i * 4 + 0] / 255;
      const g = data[i * 4 + 1] / 255;
      const b = data[i * 4 + 2] / 255;
      tensorData[i] = r;                 // channel 0
      tensorData[size + i] = g;          // channel 1
      tensorData[size * 2 + i] = b;      // channel 2
    }
    const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, modelInputSize.h, modelInputSize.w]);
    const preprocessMs = performance.now() - preprocessStart;

    let inferStart = performance.now();
    let outputs: ort.InferenceSession.OnnxValueMapType;
    try {
      // Determine correct input name (many YOLO exports use 'images', some 'input', etc.)
      const inputName = session.inputNames?.[0] || 'images';
      outputs = await session.run({ [inputName]: inputTensor } as any);
    } catch (e) {
      console.error('[infer] session.run error', e);
      busy = false; requestAnimationFrame(loop as any); return;
    }
    const inferMs = performance.now() - inferStart;

    let postStart = performance.now();
    const detections = postprocessYolo(outputs, {
      maxScoreThreshold,
      iouThreshold,
      classLabels,
      inputSize: modelInputSize,
    });
    const postMs = performance.now() - postStart;

    const inference_ts = Date.now();

    // Emit detection message over DataChannel; safety guard on open state.
    if (detectionsChannel && detectionsChannel.readyState === 'open') {
      const payload: DetectionMessage = {
        frame_id: frame.frame_id,
        capture_ts: frame.capture_ts,
        recv_ts,
        inference_ts,
        detections,
      };
      try {
        if (sendDetections) sendDetections(detectionsChannel, payload);
        else detectionsChannel.send(JSON.stringify(payload));
      } catch (e) {
        console.warn('[infer] failed to send detections', e);
      }
    }

    if (debug) {
      console.log(`[infer] frame ${frame.frame_id} det=${detections.length} ` +
        `pre=${preprocessMs.toFixed(1)}ms infer=${inferMs.toFixed(1)}ms post=${postMs.toFixed(1)}ms`);
    }

    busy = false;
    requestAnimationFrame(loop as any);
  }

  requestAnimationFrame(loop as any);
}

// ---------------------------- YOLO Postprocessing --------------------------
interface PostprocessOpts {
  maxScoreThreshold: number;
  iouThreshold: number;
  classLabels?: string[];
  inputSize: { w: number; h: number };
}

/**
 * Postprocess YOLO-like outputs.
 * ASSUMPTION: One output with shape [1, N, (5 + numClasses)] OR [1, (5+numClasses), N].
 * Box format expected: (cx, cy, w, h) in model input coordinate space.
 * Values converted to normalized [0,1] XYXY.
 */
export function postprocessYolo(
  outputs: ort.InferenceSession.OnnxValueMapType,
  opts: PostprocessOpts
): Detection[] {
  const outTensors = Object.values(outputs).filter(v => v?.dims?.length); // choose first numeric
  if (!outTensors.length) return [];
  const out: any = outTensors[0];
  const data = out.data as Float32Array | number[];
  const dims = out.dims as number[];

  let n = 0, boxLen = 0, numClasses = 0, transposed = false;
  if (dims.length === 3) {
    // [1, N, 5+classes]
    if (dims[0] === 1) {
      n = dims[1];
      boxLen = dims[2];
    } else if (dims[1] === 1) { // possibly [C,1,N] style (rare)
      n = dims[2];
      boxLen = dims[0];
      transposed = true;
    }
  } else if (dims.length === 2) { // [N, 5+classes]
    n = dims[0]; boxLen = dims[1];
  }
  if (!n || boxLen < 6) return [];
  numClasses = boxLen - 5; // (cx,cy,w,h,obj) + classes

  const dets: { score: number; label: string; xmin: number; ymin: number; xmax: number; ymax: number }[] = [];
  const { maxScoreThreshold, classLabels, inputSize } = opts;

  for (let i = 0; i < n; i++) {
    const base = transposed ? i + n * 0 : i * boxLen; // simplified; adjust if encountering alt layout
    const cx = data[base + 0];
    const cy = data[base + 1];
    const w = data[base + 2];
    const h = data[base + 3];
    const obj = data[base + 4];
    if (obj <= 0) continue;

    let bestScore = -1; let bestClass = -1;
    for (let c = 0; c < numClasses; c++) {
      const clsScore = data[base + 5 + c];
      const prob = clsScore * obj; // standard YOLO combination
      if (prob > bestScore) { bestScore = prob; bestClass = c; }
    }
    if (bestScore < maxScoreThreshold) continue;

    const label = classLabels?.[bestClass] ?? `cls${bestClass}`;
    // Convert center format to corner, then normalize
    const x0 = (cx - w / 2) / inputSize.w;
    const y0 = (cy - h / 2) / inputSize.h;
    const x1 = (cx + w / 2) / inputSize.w;
    const y1 = (cy + h / 2) / inputSize.h;

    dets.push({
      score: bestScore,
      label,
      xmin: clamp01(x0), ymin: clamp01(y0), xmax: clamp01(x1), ymax: clamp01(y1)
    });
  }

  // Apply Non-Max Suppression (NMS)
  return nonMaxSuppression(dets, opts.iouThreshold);
}

function clamp01(v: number) { return v < 0 ? 0 : v > 1 ? 1 : v; }

/** Standard IoU for axis-aligned boxes */
function iou(a: Detection, b: Detection): number {
  const xx1 = Math.max(a.xmin, b.xmin);
  const yy1 = Math.max(a.ymin, b.ymin);
  const xx2 = Math.min(a.xmax, b.xmax);
  const yy2 = Math.min(a.ymax, b.ymax);
  const w = Math.max(0, xx2 - xx1);
  const h = Math.max(0, yy2 - yy1);
  const inter = w * h;
  const areaA = (a.xmax - a.xmin) * (a.ymax - a.ymin);
  const areaB = (b.xmax - b.xmin) * (b.ymax - b.ymin);
  const union = areaA + areaB - inter;
  return union <= 0 ? 0 : inter / union;
}

/** Non-Max Suppression retaining highest-score boxes with IoU threshold. */
function nonMaxSuppression(dets: Detection[], iouThreshold: number): Detection[] {
  const sorted = [...dets].sort((a,b) => b.score - a.score);
  const keep: Detection[] = [];
  for (const det of sorted) {
    let discard = false;
    for (const kept of keep) {
      if (iou(det, kept) > iouThreshold) { discard = true; break; }
    }
    if (!discard) keep.push(det);
  }
  return keep;
}
