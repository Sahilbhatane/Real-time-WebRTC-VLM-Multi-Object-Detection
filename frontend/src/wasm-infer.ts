import * as ort from 'onnxruntime-web';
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
  /** Minimum confidence score threshold (alias retained: maxScoreThreshold for backward compat) */
  maxScoreThreshold?: number;               // legacy name (minimum acceptance threshold)
  scoreThreshold?: number;                  // preferred name
  iouThreshold?: number;                    // NMS IoU threshold, default 0.45
  classLabels?: string[];                   // Optional array mapping class index -> label
  debug?: boolean;                          // Enable per-inference timing logs
  classAgnosticNms?: boolean;               // default false; if true, NMS across classes
  preserveAspectRatio?: boolean;            // default true; letterbox resize instead of stretch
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
    classAgnosticNms = false,
    preserveAspectRatio = true,
    sendDetections,
    scoreThreshold
  } = options;

  const minScore = (typeof scoreThreshold === 'number') ? scoreThreshold : maxScoreThreshold;

  // Attempt to auto‑detect model input dimensions if caller passed default 320x320
  // and the ONNX model supplies static dims (common YOLO export e.g. 640x640).
  try {
    if (modelInputSize.w === 320 && modelInputSize.h === 320) {
      const first = session.inputNames?.[0];
      const meta: any = first && (session as any).inputMetadata ? (session as any).inputMetadata[first] : null;
      const dims: number[] | undefined = meta?.dimensions;
      if (Array.isArray(dims) && dims.length === 4) {
        const [n, c, h, w] = dims.map(d => (typeof d === 'number' ? d : -1));
        if (w > 0 && h > 0 && (w !== modelInputSize.w || h !== modelInputSize.h)) {
          (modelInputSize.w as number) = w;
          (modelInputSize.h as number) = h;
          if (debug) console.log(`[infer] Auto‑detected model input size ${w}x${h}`);
        }
      }
    }
  } catch (e) {
    if (debug) console.warn('[infer] model size auto-detect failed', e);
  }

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
    const src: any = frame.source as any;
    const srcW = (src.videoWidth || src.width || modelInputSize.w);
    const srcH = (src.videoHeight || src.height || modelInputSize.h);
    let scale = 1, padX = 0, padY = 0, drawW = modelInputSize.w, drawH = modelInputSize.h;
    if (preserveAspectRatio) {
      scale = Math.min(modelInputSize.w / srcW, modelInputSize.h / srcH);
      drawW = srcW * scale;
      drawH = srcH * scale;
      padX = (modelInputSize.w - drawW) / 2;
      padY = (modelInputSize.h - drawH) / 2;
      ctx.clearRect(0,0,modelInputSize.w, modelInputSize.h);
      ctx.drawImage(src, 0, 0, srcW, srcH, padX, padY, drawW, drawH);
    } else {
      ctx.drawImage(src, 0, 0, modelInputSize.w, modelInputSize.h);
      scale = modelInputSize.w / srcW; // treat as uniform (assume square target)
    }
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
      scoreThreshold: minScore,
      iouThreshold,
      classLabels,
      inputSize: modelInputSize,
      letterbox: preserveAspectRatio ? { padX, padY, scale, srcW, srcH } : undefined,
      classAgnosticNms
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
      const firstDet = detections[0];
      console.log(`[infer] frame ${frame.frame_id} det=${detections.length}` +
        ` pre=${preprocessMs.toFixed(1)}ms infer=${inferMs.toFixed(1)}ms post=${postMs.toFixed(1)}ms` +
        (firstDet ? ` sample=${firstDet.label}@${(firstDet.score*100).toFixed(1)}%` : '')); 
      if (!detections.length) {
        (globalThis as any).DEBUG_YOLO_SHAPE = true; // trigger variant logging in postprocess
      }
    }

    busy = false;
    requestAnimationFrame(loop as any);
  }

  requestAnimationFrame(loop as any);
}

// ---------------------------- YOLO Postprocessing --------------------------
interface PostprocessOpts {
  scoreThreshold: number;          // minimum probability after obj * class
  iouThreshold: number;
  classLabels?: string[];
  inputSize: { w: number; h: number };
  letterbox?: { padX: number; padY: number; scale: number; srcW: number; srcH: number };
  classAgnosticNms?: boolean;
}

export function postprocessYolo(
  outputs: ort.InferenceSession.OnnxValueMapType,
  opts: PostprocessOpts
): Detection[] {
  const outTensors = Object.values(outputs).filter(v => v?.dims?.length); // choose first numeric
  if (!outTensors.length) return [];
  const out: any = outTensors[0];
  const data = out.data as Float32Array | number[];
  const dims = out.dims as number[];
  const { scoreThreshold, classLabels, inputSize, letterbox, classAgnosticNms = false } = opts;
  let variant = '';
  const dets: Detection[] = [];
  // Track if we detect non-sigmoid style logits (values outside [0,1]).
  let sawLogit = false;

  function sigmoid(x:number) { return 1 / (1 + Math.exp(-x)); }

  function pushDet(cx:number, cy:number, w:number, h:number, obj:number, classScores:number[]) {
    // Detect if values appear to be raw logits (common if export skipped final sigmoid).
    if (obj > 1 || obj < 0) { sawLogit = true; }
    if (!sawLogit) {
      for (let i=0;i<classScores.length;i++) {
        const v = classScores[i]; if (v > 1 || v < 0) { sawLogit = true; break; }
      }
    }
    if (sawLogit) {
      obj = sigmoid(obj);
      for (let i=0;i<classScores.length;i++) classScores[i] = sigmoid(classScores[i]);
    }
    if (obj <= 0) return;
    let bestScore = -1, bestClass = -1;
    for (let c=0;c<classScores.length;c++) {
      const prob = classScores[c] * obj; if (prob > bestScore) { bestScore = prob; bestClass = c; }
    }
    if (bestScore < scoreThreshold) return;
    const label = classLabels?.[bestClass] ?? `cls${bestClass}`;
    // Undo letterbox (if applied) BEFORE normalizing to original frame dims.
    let xCenter = cx, yCenter = cy, bw = w, bh = h;
    let normWRef = inputSize.w, normHRef = inputSize.h; // fallback
    if (letterbox) {
      const { padX, padY, scale, srcW, srcH } = letterbox;
      xCenter = (cx - padX) / scale;
      yCenter = (cy - padY) / scale;
      bw = w / scale; bh = h / scale;
      normWRef = srcW; normHRef = srcH;
    }
    const x0 = (xCenter - bw/2) / normWRef;
    const y0 = (yCenter - bh/2) / normHRef;
    const x1 = (xCenter + bw/2) / normWRef;
    const y1 = (yCenter + bh/2) / normHRef;
    dets.push({ label, score: bestScore, xmin: clamp01(x0), ymin: clamp01(y0), xmax: clamp01(x1), ymax: clamp01(y1) });
  }

  if (dims.length === 3 && dims[0] === 1) {
    // [1, N, 5+classes]
    const N = dims[1]; const boxLen = dims[2]; const numClasses = boxLen - 5; variant = '1xNxC';
    for (let i=0;i<N;i++) {
      const base = i * boxLen;
      pushDet(data[base], data[base+1], data[base+2], data[base+3], data[base+4], data.slice(base+5, base+5+numClasses) as number[]);
    }
  } else if (dims.length === 3 && dims[2] === 1) {
    // Possibly [1, 5+classes, N] (rare) – not fully implemented; warn.
    variant = '1xCxN';
    if ((globalThis as any).DEBUG_YOLO_SHAPE) {
      console.warn('[postprocessYolo] Unimplemented variant 1xCxN dims=', dims);
    }
  } else if (dims.length === 2) {
    // [N, 5+classes]
    const N = dims[0]; const boxLen = dims[1]; const numClasses = boxLen - 5; variant = 'NxC';
    for (let i=0;i<N;i++) {
      const base = i * boxLen;
      pushDet(data[base], data[base+1], data[base+2], data[base+3], data[base+4], data.slice(base+5, base+5+numClasses) as number[]);
    }
  } else if (dims.length === 5 && dims[0] === 1) {
    // [1, anchors, gy, gx, 5+classes]
    const anchors = dims[1], gy = dims[2], gx = dims[3], boxLen = dims[4]; const numClasses = boxLen - 5; variant = '1xAxyC';
    let idx = 0;
    for (let a=0;a<anchors;a++) {
      for (let y=0;y<gy;y++) {
        for (let x=0;x<gx;x++) {
          const base = idx * boxLen; idx++;
          pushDet(data[base], data[base+1], data[base+2], data[base+3], data[base+4], data.slice(base+5, base+5+numClasses) as number[]);
        }
      }
    }
  } else {
    return [];
  }

  const nms = nonMaxSuppression(dets, opts.iouThreshold, classAgnosticNms);
  // If in debug mode via console, log variant if zero detections to help diagnose mismatched format.
  if (nms.length === 0 && (globalThis as any).DEBUG_YOLO_SHAPE) {
    console.warn('[postprocessYolo] zero detections variant=', variant, 'dims=', dims, 'threshold=', scoreThreshold);
  if (sawLogit) console.warn('[postprocessYolo] Detected raw logits, applied sigmoid. Consider verifying export flags.');
  }
  return nms;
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
function nonMaxSuppression(dets: Detection[], iouThreshold: number, classAgnostic: boolean): Detection[] {
  if (classAgnostic) {
    return nmsGroup(dets, iouThreshold);
  }
  const byClass = new Map<string, Detection[]>();
  for (const d of dets) {
    const arr = byClass.get(d.label) || []; arr.push(d); byClass.set(d.label, arr);
  }
  const result: Detection[] = [];
  for (const arr of byClass.values()) {
    result.push(...nmsGroup(arr, iouThreshold));
  }
  return result;
}

function nmsGroup(dets: Detection[], iouThreshold: number): Detection[] {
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
