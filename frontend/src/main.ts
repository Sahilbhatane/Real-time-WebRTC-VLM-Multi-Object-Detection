import { connectSignaling, sendToRoom } from './signaling.js';
import { drawDetections } from './overlay.js';
import { initModel, submitFrame, runInferenceLoop, Detection as YoloDet } from './wasm-infer.js';

interface FrameMeta { frame_id: number; capture_ts: number; }
interface OverlayDetection { class: string; score: number; bbox: { x:number; y:number; w:number; h:number }; }
interface DetectionMessage { frame_id:number; capture_ts:number; recv_ts:number; inference_ts:number; mode:string; detections: OverlayDetection[]; }

declare global { interface Window { __METRICS__?: any; } }

function resolveRoom(): string {
  try {
    const sp = new URLSearchParams(location.search);
    const r = sp.get('room');
    if (r) return r;
  } catch {}
  return 'room1';
}
const room = resolveRoom();
let pc: RTCPeerConnection;
let detectionsChannel: RTCDataChannel | null = null; // channel we create (wasm -> phone or future peer)
const frameMetaCache = new Map<number, FrameMeta>();
let latestMeta: FrameMeta | null = null;

// Metrics accumulators
const latencySamples: number[] = []; // ms
let processedFrames = 0;
let startTs = performance.now();
let lastStatsSample: any = null;
let lastStatsTime = 0;
let uplinkKbps = 0;   // video coming in
let downlinkKbps = 0; // detections out

function percentile(arr:number[], p:number) {
  if (!arr.length) return 0; const sorted=[...arr].sort((a,b)=>a-b); const idx=Math.min(sorted.length-1, Math.floor(p*(sorted.length-1))); return sorted[idx];
}

function getMetricsSummary(durationSec?: number) {
  const dur = durationSec ?? (performance.now()-startTs)/1000;
  return {
    mode: 'wasm',
    duration_s: +dur.toFixed(2),
    e2e_latency_ms: { p50: +percentile(latencySamples,0.5).toFixed(1), p95: +percentile(latencySamples,0.95).toFixed(1) },
    processed_fps: +(processedFrames / dur).toFixed(2),
    uplink_kbps: +uplinkKbps.toFixed(1),
    downlink_kbps: +downlinkKbps.toFixed(1)
  };
}
window.__METRICS__ = getMetricsSummary;

async function init() {
  const videoEl = document.getElementById('remote') as HTMLVideoElement;
  const canvasEl = document.getElementById('overlay') as HTMLCanvasElement;
  const ctx = canvasEl.getContext('2d')!;
  const statsEl = document.getElementById('stats')!;

  pc = new RTCPeerConnection({ iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });

  pc.ontrack = (ev) => {
    if (!videoEl.srcObject) {
      videoEl.srcObject = ev.streams[0];
      videoEl.onplaying = () => { setupFrameCapture(videoEl); }; // start capture when frames render
    }
  };

  pc.ondatachannel = (ev) => {
    const ch = ev.channel;
    if (ch.label === 'meta') {
      ch.onmessage = (mev) => { try { const meta: FrameMeta = JSON.parse(mev.data); frameMetaCache.set(meta.frame_id, meta); latestMeta = meta; trimCache(); } catch {} };
    } else if (ch.label === 'detections') {
      // In server inference mode detections may arrive here; reuse handler.
      ch.onmessage = (mev) => handleDetectionsMessage(mev.data, videoEl, canvasEl, ctx, statsEl);
    }
  };

  pc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => { if (ev.candidate) signalingPromise.then((ws: WebSocket) => sendToRoom(ws, { type:'candidate', candidate: ev.candidate })); };
  pc.onconnectionstatechange = () => { /* optionally log */ };

  const ws = await signalingPromise;
  ws.addEventListener('message', async (ev: MessageEvent) => {
    let msg: any; try { msg = JSON.parse(ev.data as string); } catch { return; }
    if (msg._system) return;
    if (msg.type === 'offer' && msg.sdp) {
      // Create detections channel BEFORE answer so it's negotiated.
      if (!detectionsChannel) {
        detectionsChannel = pc.createDataChannel('detections');
      }
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sendToRoom(ws, { type: 'answer', sdp: answer.sdp });
      // After negotiation, init model + inference loop.
      initWasmInference(videoEl, canvasEl, ctx, statsEl).catch(e => console.error('initWasmInference failed', e));
    } else if (msg.type === 'candidate' && msg.candidate) {
      try { await pc.addIceCandidate(msg.candidate); } catch (e) { /* ignore */ }
    }
  });
}

function handleDetectionsMessage(raw: string, videoEl: HTMLVideoElement, canvasEl: HTMLCanvasElement, ctx: CanvasRenderingContext2D, statsEl: HTMLElement) {
  try {
  const msg: DetectionMessage = JSON.parse(raw);
    drawDetections(msg, videoEl, canvasEl, ctx);
    processedFrames++;
    const fm = frameMetaCache.get(msg.frame_id);
    if (fm) {
      const nowMs = performance.now();
      const captureMs = fm.capture_ts < 1e12 ? fm.capture_ts * 1000 : fm.capture_ts; // normalize seconds->ms once
      const latency = nowMs - captureMs;
      latencySamples.push(latency);
    }
  } catch (e) { /* ignore */ }
}

function trimCache() { if (frameMetaCache.size > 500) { const keys = [...frameMetaCache.keys()].sort((a,b)=>a-b); for (let i=0;i<keys.length-500;i++) frameMetaCache.delete(keys[i]); } }

// Frame capture for local WASM inference.
const targetCaptureFps = 12; // align with inference loop
let capturing = false;
function setupFrameCapture(videoEl: HTMLVideoElement) {
  if (capturing) return; capturing = true;
  const intervalMs = 1000/targetCaptureFps;
  function capture() {
    if (videoEl.readyState >= 2 && latestMeta) {
      createImageBitmap(videoEl).then(bmp => {
        submitFrame(bmp, { frame_id: latestMeta!.frame_id, capture_ts: latestMeta!.capture_ts });
      }).catch(()=>{});
    }
  }
  function loopRAF() { capture(); setTimeout(loopRAF, intervalMs); }
  // Prefer requestVideoFrameCallback for better pacing.
  // @ts-ignore
  if (videoEl.requestVideoFrameCallback) {
    // @ts-ignore
    const rvfc = (time: any, meta: any) => { capture(); videoEl.requestVideoFrameCallback(rvfc); };
    // @ts-ignore
    videoEl.requestVideoFrameCallback(rvfc);
  } else {
    loopRAF();
  }
}

async function initWasmInference(videoEl: HTMLVideoElement, canvasEl: HTMLCanvasElement, ctx: CanvasRenderingContext2D, statsEl: HTMLElement) {
  try {
    const session = await initModel('/models/yolov5n.onnx');
    runInferenceLoop(session, {
      detectionsChannel: detectionsChannel as RTCDataChannel,
      targetFps: 12,
      maxScoreThreshold: 0.3,
  sendDetections: (dc: RTCDataChannel, payload: any) => {
        // Map YOLO detection format to overlay detection schema before local drawing.
        const mapped: DetectionMessage = {
          frame_id: payload.frame_id,
          capture_ts: payload.capture_ts,
          recv_ts: payload.recv_ts,
          inference_ts: payload.inference_ts,
          mode: 'wasm',
          detections: (payload.detections as any as YoloDet[]).map(d => ({
            class: d.label,
            score: d.score,
            bbox: { x: d.xmin, y: d.ymin, w: (d.xmax - d.xmin), h: (d.ymax - d.ymin) }
          }))
        };
        // Send outward if channel open.
        if (dc.readyState === 'open') {
          try { dc.send(JSON.stringify(mapped)); } catch {}
        }
        // Handle locally (overlay + metrics)
        handleDetectionsMessage(JSON.stringify(mapped), videoEl, canvasEl, ctx, statsEl);
      }
  }).catch((e: any) => console.error('runInferenceLoop error', e));
    scheduleStats(pc, statsEl);
  } catch (e) {
    console.error('initModel failed', e);
  }
}

async function scheduleStats(pc: RTCPeerConnection, statsEl: HTMLElement) {
  async function sample() {
    try {
      const now = Date.now();
      const stats = await pc.getStats();
      let inboundVideoBytes = 0; let outboundDataBytes = 0;
      stats.forEach((r:any) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video') inboundVideoBytes += r.bytesReceived || 0;
        if (r.type === 'outbound-rtp' && r.kind === 'application') outboundDataBytes += r.bytesSent || 0;
        if (r.type === 'data-channel' && r.label === 'detections') outboundDataBytes += (r.bytesSent || 0);
      });
      if (lastStatsSample) {
        const dt = (now - lastStatsTime)/1000;
        if (dt > 0) {
          uplinkKbps = ((inboundVideoBytes - lastStatsSample.inboundVideoBytes) * 8 / 1000) / dt;
          downlinkKbps = ((outboundDataBytes - lastStatsSample.outboundDataBytes) * 8 / 1000) / dt;
        }
      }
      lastStatsSample = { inboundVideoBytes, outboundDataBytes }; lastStatsTime = now;
      const metrics = getMetricsSummary();
      statsEl.textContent = `FPS ${metrics.processed_fps} p50 ${metrics.e2e_latency_ms.p50}ms p95 ${metrics.e2e_latency_ms.p95}ms`;
    } catch {}
    setTimeout(sample, 1000);
  }
  sample();
}

const signalingPromise = connectSignaling(room);
init();
