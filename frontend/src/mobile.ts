import { connectSignaling, sendToRoom } from './signaling.js';
import { initDetector, runDetections } from './detector.js';
import { drawDetections } from './overlay.js';

interface FrameMeta { frame_id: number; capture_ts: number; }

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
let metaChannel: RTCDataChannel;
let frameId = 0;

const debugInfoEl = document.getElementById('debug-info');
function dbg(msg: string) { if (debugInfoEl) debugInfoEl.textContent = (debugInfoEl.textContent||'') + msg + "\n"; }

async function init() {
  const videoEl = document.getElementById('local') as HTMLVideoElement;
  const notice = document.querySelector('.notice');
  function setNotice(msg: string) { if (notice) (notice as HTMLElement).textContent = msg; }

  // Legacy getUserMedia polyfill (some older webviews / embedded browsers)
  if (typeof navigator !== 'undefined' && !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
    const legacy = (navigator as any).getUserMedia || (navigator as any).webkitGetUserMedia || (navigator as any).mozGetUserMedia;
    if (legacy) {
      (navigator as any).mediaDevices = (navigator as any).mediaDevices || {};
      (navigator as any).mediaDevices.getUserMedia = (constraints: any) => new Promise((resolve, reject) => legacy.call(navigator, constraints, resolve, reject));
    }
  }

  // getUserMedia requires secure context (HTTPS) on mobile (non-localhost). Give early hint.
  if (location.protocol !== 'https:' && location.hostname !== 'localhost') {
    setNotice('Non-HTTPS context detected. Many mobile browsers block camera on http:// IP; use HTTPS (ngrok/localtunnel)');
  }
  async function attemptGetUserMedia(): Promise<MediaStream> {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('navigator.mediaDevices.getUserMedia not available (insecure context or unsupported browser)');
    }
    const attempts: MediaStreamConstraints[] = [
      { video: { facingMode: { ideal: 'environment' } }, audio: false },
      { video: { facingMode: 'environment' }, audio: false },
      { video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
      { video: true, audio: false }
    ];
    let lastErr: any;
    for (let i=0;i<attempts.length;i++) {
      try {
        console.log('[mobile] getUserMedia attempt', i, attempts[i]);
        const s = await navigator.mediaDevices.getUserMedia(attempts[i]);
        console.log('[mobile] success with attempt', i);
        return s;
      } catch (e) {
        lastErr = e;
        console.warn('[mobile] attempt failed', i, (e as any)?.name, (e as any)?.message);
      }
    }
    throw lastErr || new Error('Unknown getUserMedia failure');
  }
  try {
    const stream = await attemptGetUserMedia();
    videoEl.srcObject = stream;
    try { await videoEl.play(); } catch {}
    setNotice('Camera streaming in room: ' + room);
    dbg('Room: ' + room);

    pc = new RTCPeerConnection({
      iceServers: [ { urls: [ 'stun:stun.l.google.com:19302' ] } ]
    });

    // Add all tracks to peer connection.
    stream.getTracks().forEach(t => pc.addTrack(t, stream));

    metaChannel = pc.createDataChannel('meta');
    metaChannel.onopen = () => {
      console.log('[mobile] meta channel open');
      startMetaLoop();
    };

    pc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => {
      if (ev.candidate) {
        signalingPromise.then((ws: WebSocket) => sendToRoom(ws, { type:'candidate', candidate: ev.candidate }));
      }
    };

    // Connect signaling then create offer.
    const ws = await signalingPromise;
    dbg('Signaling open: ' + (ws.url||''));
    pc.onconnectionstatechange = () => console.log('[mobile] pc state', pc.connectionState);
  ws.addEventListener('close', () => setNotice('Signaling closed. Retrying or reload.'));
  ws.addEventListener('error', () => setNotice('Signaling error (WS). Check IP / firewall.'));

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendToRoom(ws, { type: 'offer', sdp: offer.sdp });

  ws.addEventListener('message', async (ev: MessageEvent) => {
      let msg: any; try { msg = JSON.parse(ev.data as string); } catch { return; }
      if (msg._system) return; // ignore system events
      if (msg.type === 'answer' && msg.sdp) {
        await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        console.log('[mobile] remote answer set');
      } else if (msg.type === 'candidate' && msg.candidate) {
        try { await pc.addIceCandidate(msg.candidate); } catch (e) { console.warn('addIceCandidate failed', e); }
      }
    });

  // Start local detection loop (COCO) for on-phone preview
  startLocalPreviewDetection(videoEl);
  } catch (e) {
    console.error('Failed to init mobile capture', e);
    let reason = (e as any)?.name || (e as any)?.message || String(e);
    if ((e as any)?.name === 'TypeError') {
      reason += ' (often unsupported constraint or insecure context)';
    } else if ((e as any)?.name === 'NotAllowedError') {
      reason += ' (permission denied – check camera permission or blocked insecure context)';
    } else if ((e as any)?.name === 'NotFoundError') {
      reason += ' (no camera device found)';
    } else if ((e as any)?.name === 'NotReadableError') {
      reason += ' (camera busy or in use by another app)';
    } else if ((e as any)?.name === 'SecurityError') {
      reason += ' (insecure context – needs HTTPS)';
    }
    setNotice('Camera init failed: ' + reason);
    // Try enumerating devices for extra diagnostics (permission may be needed)
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      console.log('[mobile] devices:', devs.map(d=>({kind:d.kind,label:d.label,deviceId:d.deviceId})));
    } catch {}
  }
}

function startMetaLoop() {
  // ~15 FPS meta send of frame id + capture timestamp.
  const interval = 1000 / 15;
  setInterval(() => {
    if (metaChannel?.readyState === 'open') {
      const payload: FrameMeta = { frame_id: frameId++, capture_ts: performance.now()/1000 };
      metaChannel.send(JSON.stringify(payload));
    }
  }, interval);
}

const signalingPromise = connectSignaling(room);

init();

// ---------------- Local preview detection (optional) ------------------
async function startLocalPreviewDetection(videoEl: HTMLVideoElement) {
  const canvasEl = document.getElementById('overlay') as HTMLCanvasElement | null;
  const statsEl = document.getElementById('mob-stats') as HTMLElement | null;
  if (!canvasEl) return; // UI not present
  const overlayCanvas: HTMLCanvasElement = canvasEl; // non-null alias
  const ctx = overlayCanvas.getContext('2d');
  if (!ctx) return; // cannot draw
  await initDetector();
  const slider = document.getElementById('thrSlider') as HTMLInputElement | null;
  const thrVal = document.getElementById('thrVal');
  let thr = 0.4;
  if (slider) {
    slider.addEventListener('input', () => { thr = parseFloat(slider.value); if (thrVal) thrVal.textContent = thr.toFixed(2); });
  }
  let frameIdLocal = 0;
  function loop() {
    if (videoEl.readyState >= 2) {
      runDetections(videoEl, thr).then(dets => {
        const msg = { frame_id: frameIdLocal++, capture_ts: performance.now()/1000, recv_ts: Date.now(), inference_ts: Date.now(), mode: 'coco', detections: dets } as any;
        drawDetections(msg, videoEl, overlayCanvas, ctx as CanvasRenderingContext2D);
        if (statsEl && frameIdLocal % 10 === 0) {
          statsEl.textContent = `thr=${thr.toFixed(2)}\nboxes=${dets.length}\nframes=${frameIdLocal}`;
        }
      }).catch(()=>{});
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}
