/** Overlay utilities: draw detection bounding boxes over video frames.
 * Normalized coordinates [0,1] -> pixel space each frame.
 */

export interface BBox { x: number; y: number; w: number; h: number; }
export interface Detection { class: string; score: number; bbox: BBox; }
export interface DetectionMessage {
  frame_id: number;
  capture_ts: number; // seconds (float) when frame captured
  recv_ts: number;    // when viewer received frame (approx)
  inference_ts: number; // when inference done
  mode: string;       // "wasm" | "server"
  detections: Detection[];
  metrics?: Record<string, number>;
}

/** Draw detection boxes and labels on a 2D canvas. */
export function drawDetections(msg: DetectionMessage, video: HTMLVideoElement, canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  // Resize canvas to match displayed video each call (cheap, ensures accuracy on responsive layout).
  const vw = video.videoWidth || video.clientWidth;
  const vh = video.videoHeight || video.clientHeight;
  if (!vw || !vh) return;
  if (canvas.width !== vw || canvas.height !== vh) {
    canvas.width = vw; canvas.height = vh;
  }
  ctx.clearRect(0,0,canvas.width,canvas.height);
  ctx.lineWidth = 2;
  ctx.font = '12px system-ui, sans-serif';
  ctx.textBaseline = 'top';

  for (const det of msg.detections) {
    const { x,y,w,h } = det.bbox;
    // Clamp to [0,1]
    if ([x,y,w,h].some(v => v < 0 || v > 1)) continue;
    const px = x * vw;
    const py = y * vh;
    const pw = w * vw;
    const ph = h * vh;
    ctx.strokeStyle = '#00ff88';
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.strokeRect(px, py, pw, ph);
    const label = `${det.class} ${(det.score*100).toFixed(1)}%`;
    const tw = ctx.measureText(label).width + 6;
    const th = 14;
    ctx.fillRect(px, py - th < 0 ? py : py - th, tw, th);
    ctx.fillStyle = '#00ff88';
    ctx.fillText(label, px + 3, py - th < 0 ? py : py - th);
  }
}
