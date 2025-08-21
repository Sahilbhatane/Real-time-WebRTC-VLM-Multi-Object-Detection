import { connectSignaling, sendToRoom } from './signaling.js';
import { drawDetections } from './overlay.js';
import { initDetector, runDetections } from './detector.js';
// Legacy YOLO pipeline fully removed. This viewer now supports:
//  * Local in‑browser COCO-SSD detection (default) – no outbound detections DataChannel
//  * (Optional) server inference mode where detections arrive over the 'detections' DataChannel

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
let detectionsChannel: RTCDataChannel | null = null; // used only if server mode supplies detections
const frameMetaCache = new Map<number, FrameMeta>();
let latestMeta: FrameMeta | null = null;

// Metrics accumulators
const latencySamples: number[] = []; // end‑to‑end (capture_ts -> draw) if meta timestamps available
let processedFrames = 0;            // frames with a detection result (including empty)
let emptyDetectionFrames = 0;       // consecutive empty detection frames (for diag box)
let startTs = performance.now();
let uplinkKbps = 0;                 // approximate inbound video bitrate
let lastStatsCollected = 0;

function percentile(arr:number[], p:number) {
  if (!arr.length) return 0; const sorted=[...arr].sort((a,b)=>a-b); const idx=Math.min(sorted.length-1, Math.floor(p*(sorted.length-1))); return sorted[idx];
}

function getMetricsSummary(durationSec?: number) {
  const dur = durationSec ?? (performance.now() - startTs) / 1000;
  return {
    mode: inferMode,
    duration_s: +dur.toFixed(2),
    e2e_latency_ms: {
      p50: +percentile(latencySamples, 0.5).toFixed(1),
      p95: +percentile(latencySamples, 0.95).toFixed(1)
    },
    processed_fps: +(processedFrames / dur).toFixed(2),
    uplink_kbps: +uplinkKbps.toFixed(1)
  };
}
window.__METRICS__ = getMetricsSummary;

// Determine inference mode from query (?mode=server for server inference; default = coco)
const uspGlobal = new URLSearchParams(location.search);
const inferMode = (uspGlobal.get('mode') === 'server') ? 'server' : 'coco';

async function init() {
  const videoEl = document.getElementById('remote') as HTMLVideoElement;
  const canvasEl = document.getElementById('overlay') as HTMLCanvasElement;
  const ctx = canvasEl.getContext('2d')!;
  const statsEl = document.getElementById('stats')!;
  const statusEl = document.getElementById('status');
  function status(msg: string) { if (statusEl) { statusEl.textContent = `[${new Date().toLocaleTimeString()}]\n${msg}`; } console.log('[viewer]', msg); }
  status('Initializing viewer...');

  pc = new RTCPeerConnection({ iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });

  pc.ontrack = (ev) => {
    status('Track event kind=' + ev.track.kind + ' id=' + ev.track.id);
    if (ev.track.kind === 'video' && !videoEl.srcObject) {
      videoEl.srcObject = ev.streams[0];
      videoEl.onloadedmetadata = () => status('Video metadata width=' + videoEl.videoWidth + ' height=' + videoEl.videoHeight);
      videoEl.onplaying = () => {
        status('Video playing; starting detection mode=' + inferMode);
        if (inferMode === 'coco') startLocalCocoLoop(videoEl, canvasEl, ctx, statsEl);
        // server mode relies on incoming 'detections' DataChannel messages only
      };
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

  pc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => { if (ev.candidate) { status('ICE candidate local -> signaling'); signalingPromise.then((ws: WebSocket) => sendToRoom(ws, { type:'candidate', candidate: ev.candidate })); } };
  pc.oniceconnectionstatechange = () => status('ICE state: ' + pc.iceConnectionState);
  pc.onconnectionstatechange = () => status('PC state: ' + pc.connectionState);

  const ws = await signalingPromise;
  ws.addEventListener('message', async (ev: MessageEvent) => {
    let msg: any; try { msg = JSON.parse(ev.data as string); } catch { return; }
    if (msg._system) return;
    if (msg.type === 'offer' && msg.sdp) {
      if (inferMode === 'server' && !detectionsChannel) {
        try { detectionsChannel = pc.createDataChannel('detections'); } catch {}
      }
      status('Received offer; setting remote description');
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      status('Sent answer; waiting for ICE and video');
      sendToRoom(ws, { type: 'answer', sdp: answer.sdp });
    } else if (msg.type === 'candidate' && msg.candidate) {
      try { await pc.addIceCandidate(msg.candidate); status('Added remote ICE candidate'); } catch (e) { status('addIceCandidate failed'); }
    }
  });
  scheduleStatsSampling(statsEl);
}

function handleDetectionsMessage(raw: string, videoEl: HTMLVideoElement, canvasEl: HTMLCanvasElement, ctx: CanvasRenderingContext2D, statsEl: HTMLElement) {
  try {
    const msg: DetectionMessage = JSON.parse(raw);
    applyDetectionMessage(msg, videoEl, canvasEl, ctx, statsEl);
  } catch {}
}

function applyDetectionMessage(msg: DetectionMessage, videoEl: HTMLVideoElement, canvasEl: HTMLCanvasElement, ctx: CanvasRenderingContext2D, statsEl: HTMLElement) {
  drawDetections(msg, videoEl, canvasEl, ctx);
  processedFrames++;
  if (msg.detections.length === 0) {
    emptyDetectionFrames++;
    if (emptyDetectionFrames === 60) {
      const diag: DetectionMessage = { ...msg, detections: [ { class: 'diag-box', score: 1, bbox: { x:0.05, y:0.05, w:0.2, h:0.2 } } ] };
      drawDetections(diag, videoEl, canvasEl, ctx);
      console.warn('[viewer] No detections yet – diagnostic box drawn. If using server mode ensure it is running.');
    }
  } else {
    emptyDetectionFrames = 0;
  }
  const fm = frameMetaCache.get(msg.frame_id);
  if (fm) {
    const nowMs = performance.now();
    const captureMs = fm.capture_ts < 1e12 ? fm.capture_ts * 1000 : fm.capture_ts;
    const latency = nowMs - captureMs;
    latencySamples.push(latency);
  }
  // Update on-screen stats every second.
  const now = performance.now();
  if (now - lastStatsCollected > 1000) {
    lastStatsCollected = now;
    statsEl.textContent = JSON.stringify(getMetricsSummary(), null, 2);
  }
}

function trimCache() {
  if (frameMetaCache.size > 500) {
    const keys = [...frameMetaCache.keys()].sort((a, b) => a - b);
    for (let i = 0; i < keys.length - 500; i++) frameMetaCache.delete(keys[i]);
  }
}

// Local COCO detection loop -----------------------------------------------
async function startLocalCocoLoop(videoEl: HTMLVideoElement, canvasEl: HTMLCanvasElement, ctx: CanvasRenderingContext2D, statsEl: HTMLElement) {
  await initDetector();
  const initialThr = parseFloat(uspGlobal.get('thr') || '0.4');
  let scoreThr = isNaN(initialThr) ? 0.4 : Math.min(Math.max(initialThr, 0.01), 0.9);
  // Hook slider if present
  const slider = document.getElementById('thrSlider') as HTMLInputElement | null;
  const thrVal = document.getElementById('thrVal');
  if (slider) {
    slider.value = scoreThr.toFixed(2);
    if (thrVal) thrVal.textContent = scoreThr.toFixed(2);
    slider.addEventListener('input', () => {
      scoreThr = parseFloat(slider.value);
      if (thrVal) thrVal.textContent = scoreThr.toFixed(2);
    });
  }
  const targetFps = 8; // COCO-SSD is heavier; keep modest
  const frameIntervalMs = 1000 / targetFps;
  let lastInfer = 0;
  async function loop() {
    if (videoEl.readyState >= 2 && (performance.now() - lastInfer) >= frameIntervalMs) {
      lastInfer = performance.now();
      try {
  const dets = await runDetections(videoEl, scoreThr);
        const msg: DetectionMessage = {
          frame_id: latestMeta?.frame_id ?? processedFrames,
          capture_ts: latestMeta?.capture_ts ?? Date.now(),
          recv_ts: Date.now(),
          inference_ts: Date.now(),
          mode: 'coco',
          detections: dets.map(d => ({ class: d.class, score: d.score, bbox: d.bbox }))
        };
        applyDetectionMessage(msg, videoEl, canvasEl, ctx, statsEl);
      } catch (e) {
        console.warn('[coco] inference error', e);
      }
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}

// Periodic inbound video bitrate sampling
function scheduleStatsSampling(statsEl: HTMLElement) {
  async function sample() {
    if (!pc) return setTimeout(sample, 2000);
    try {
      const stats = await pc.getStats();
      stats.forEach(report => {
        if (report.type === 'inbound-rtp' && report.kind === 'video' && report.bytesReceived) {
          const now = performance.now();
            if ((report as any).timestamp && (report as any).bytesReceived) {
              // Not computing instantaneous delta due to lack of previous snapshot per report; simplified approach.
            }
        }
      });
      // Approximate: use track stats if available
      const videoStats = [...stats.values()].find(r => r.type === 'inbound-rtp' && (r as any).kind === 'video');
      if (videoStats && (videoStats as any).bytesReceived) {
        const now = performance.now();
        if ((videoStats as any).bytesReceivedPrev != null) {
          const deltaBytes = (videoStats as any).bytesReceived - (videoStats as any).bytesReceivedPrev;
          const deltaMs = now - (videoStats as any).tsPrev;
          if (deltaMs > 0) uplinkKbps = (deltaBytes * 8 / 1000) / (deltaMs / 1000);
        }
        (videoStats as any).bytesReceivedPrev = (videoStats as any).bytesReceived;
        (videoStats as any).tsPrev = now;
      }
      statsEl.textContent = JSON.stringify(getMetricsSummary(), null, 2);
    } catch {}
    setTimeout(sample, 2000);
  }
  sample();
}

const signalingPromise = connectSignaling(room);
init();
