// metrics.ts - lightweight metrics collection for real-time pipeline.
// All timestamps assumed ms (Date.now()). capture_ts from meta may be ms or s; normalize if <1e12.

export type FrameMeta = { frame_id: string | number; capture_ts: number };
export interface Detection { class?: string; score?: number; bbox?: any; [k: string]: any }
export type DetectionMsg = {
  frame_id: string | number;
  capture_ts: number;    // from source (may be s -> normalized)
  recv_ts: number;       // when viewer got frame (ms)
  inference_ts: number;  // when inference finished (ms)
  detections: Detection[];
  mode?: string;         // 'wasm' | 'server'
};

const frameMetaMap = new Map<string | number, number>(); // frame_id -> capture_ts(ms)
const e2eLatencies: number[] = [];
const serverLatencies: number[] = [];
const networkLatencies: number[] = [];
const MAX_SAMPLES = 5000;
let processedCount = 0;
let startTime = Date.now();
let lastMode: string = 'wasm';
let uplinkKbps = 0; // inbound video kbps
let downlinkKbps = 0; // outbound detections kbps
let notes: string = '';

export function onMetaMessage(meta: FrameMeta) {
  const ts = normalizeCapture(meta.capture_ts);
  frameMetaMap.set(meta.frame_id, ts);
}

export function onDetectionMessage(msg: DetectionMsg) {
  processedCount++;
  lastMode = msg.mode || lastMode;
  const capRaw = frameMetaMap.get(msg.frame_id) ?? normalizeCapture(msg.capture_ts);
  const recv = normalizeMs(msg.recv_ts);
  const infer = normalizeMs(msg.inference_ts);
  const networkLatency = recv - capRaw; // capture -> viewer receive
  const serverLatency = infer - recv;   // viewer receive -> inference done (server mode)
  const displayTs = Date.now();
  const e2e = displayTs - capRaw;       // capture -> overlay draw now
  pushSample(e2eLatencies, e2e);
  pushSample(networkLatencies, networkLatency);
  if (lastMode === 'server') pushSample(serverLatencies, serverLatency);
}

function pushSample(arr: number[], v: number) {
  arr.push(v);
  if (arr.length > MAX_SAMPLES) arr.splice(0, arr.length - MAX_SAMPLES);
}

function normalizeCapture(ts: number): number { return ts < 1e12 ? ts * 1000 : ts; }
function normalizeMs(ts: number): number { return ts < 1e12 ? ts * 1000 : ts; }

export function computePercentile(arr: number[], p: number): number {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a,b)=>a-b);
  const idx = Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)));
  return sorted[idx];
}

export function updateBitrates(inKbps: number, outKbps: number) {
  uplinkKbps = inKbps; downlinkKbps = outKbps;
}

export function addNote(text: string) { notes = text; }

export function resetMetrics() {
  e2eLatencies.length = 0; serverLatencies.length = 0; networkLatencies.length = 0;
  processedCount = 0; startTime = Date.now(); notes='';
}

export function getSummary(durationSeconds?: number) {
  const dur = durationSeconds ?? (Date.now() - startTime)/1000;
  const pct = (arr: number[], p: number) => +computePercentile(arr, p).toFixed(1);
  const fps = dur > 0 ? processedCount / dur : 0;
  return {
    mode: lastMode,
    duration_s: +dur.toFixed(2),
    e2e_latency_ms: { p50: pct(e2eLatencies,0.5), p95: pct(e2eLatencies,0.95) },
    processed_fps: +fps.toFixed(2),
    uplink_kbps: +uplinkKbps.toFixed(1),
    downlink_kbps: +downlinkKbps.toFixed(1),
    server_latency_ms: { p50: pct(serverLatencies,0.5), p95: pct(serverLatencies,0.95) },
    network_latency_ms: { p50: pct(networkLatencies,0.5), p95: pct(networkLatencies,0.95) },
    notes
  };
}

// Metric meaning (concise):
// network_latency: capture->viewer receipt; server_latency: receipt->inference complete (server mode only);
// e2e: capture->overlay draw; processed_fps: detections per second; uplink/downlink: kbps video/data; percentiles over recent samples.

export function getMetrics() { return getSummary(); }
;(window as any).__METRICS__ = getMetrics;

export { frameMetaMap };
