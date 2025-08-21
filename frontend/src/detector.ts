
export interface DetResult { class: string; score: number; bbox:{x:number;y:number;w:number;h:number}; }
let model: any = null;
let loading: Promise<void> | null = null;

// Note: We suppress TS module resolution errors for coco-ssd with @ts-ignore pragmas.

export async function initDetector() {
  if (model) return;
  if (loading) return loading;
  loading = (async () => {
    // Ensure TFJS core/backends registered before loading model
    // @ts-ignore
    const tf = await import('@tensorflow/tfjs');
    // Attempt preferred backend order
    try { await (tf as any).setBackend('webgl'); } catch {}
    if ((tf as any).getBackend() !== 'webgl') {
      try { await (tf as any).setBackend('cpu'); } catch {}
    }
    await (tf as any).ready();
    console.log('[detector] TFJS backend:', (tf as any).getBackend());
    // @ts-ignore
    const coco = await import('@tensorflow-models/coco-ssd');
    model = await (coco as any).load({ base: 'lite_mobilenet_v2' });
    console.log('[detector] COCO-SSD model loaded');
  })();
  return loading;
}

export async function runDetections(video: HTMLVideoElement, scoreThreshold = 0.3): Promise<DetResult[]> {
  if (!model || !video.videoWidth) return [];
  // @ts-ignore
  const preds = await model.detect(video);
  return preds.filter((p:any) => p.score >= scoreThreshold).map((p:any) => ({
    class: p.class || p.className,
    score: p.score,
    bbox: { x: p.bbox[0]/video.videoWidth, y: p.bbox[1]/video.videoHeight, w: p.bbox[2]/video.videoWidth, h: p.bbox[3]/video.videoHeight }
  }));
}
