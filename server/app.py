#!/usr/bin/env python
"""Simple aiortc + aiohttp signaling + inference server.
POST /offer -> { sdp, type, room? } returns { sdp, type:'answer' }.
Accepts an incoming WebRTC PeerConnection (viewer side offer) with a video track.
Runs ONNX model (YOLO) on incoming frames and sends detection JSON over a
DataChannel named 'detections'. Single-room / single-session demo.

Dependencies (install via requirements.txt):
  python -m venv .venv
  .venv/Scripts/activate (Windows) or source .venv/bin/activate (Unix)
  pip install -r requirements.txt

Key packages:
  aiohttp - HTTP server for signaling (offer/answer exchange)
  aiortc - WebRTC stack in Python
  onnxruntime - Run ONNX model (CPU)
  av - Decode frames from WebRTC video track
  opencv-python (optional) - Could be used for image helpers (we use basic numpy resize)

Model: models/yolov5n.onnx expected relative to project root.
"""

import asyncio
import json
import logging
import os
import time
from typing import List, Tuple

import numpy as np
import onnxruntime as ort
from aiohttp import web
from aiortc import RTCPeerConnection, RTCSessionDescription
from aiortc.contrib.media import MediaBlackhole

try:
    import av  # type: ignore
except ImportError:
    raise SystemExit("Missing 'av' package. Install via requirements.txt")

logging.basicConfig(level=logging.INFO, format='[server] %(message)s')
log = logging.getLogger('server')

MODEL_PATH = os.path.join('models', 'yolov5n.onnx')
INPUT_SIZE = (320, 320)  # (w,h)
SCORE_THRESHOLD = 0.30
IOU_THRESHOLD = 0.45

# Session global (single demo). Load lazily & robustly so server can start even if model missing.
try:
    ort_session = ort.InferenceSession(MODEL_PATH, providers=['CPUExecutionProvider'])
    MODEL_INPUT_NAME = ort_session.get_inputs()[0].name
except Exception as e:
    log.error(f"Failed to load ONNX model at {MODEL_PATH}: {e}. Server will run but /offer will 500 until model present.")
    ort_session = None
    MODEL_INPUT_NAME = 'images'  # sensible default; will be replaced once model loads

pcs = set()

# Maps frame_id -> capture_ts if we later parse meta channel (not implemented full here)
frame_meta = {}

# Basic NMS ---------------------------------------------------------------

def iou(boxA, boxB):
    xA = max(boxA[0], boxB[0])
    yA = max(boxA[1], boxB[1])
    xB = min(boxA[2], boxB[2])
    yB = min(boxA[3], boxB[3])
    interW = max(0, xB - xA)
    interH = max(0, yB - yA)
    inter = interW * interH
    areaA = (boxA[2] - boxA[0]) * (boxA[3] - boxA[1])
    areaB = (boxB[2] - boxB[0]) * (boxB[3] - boxB[1])
    union = areaA + areaB - inter
    return inter / union if union > 0 else 0.0

def non_max_suppression(dets: List[Tuple[List[float], float, str]], iou_thr: float):
    dets = sorted(dets, key=lambda x: x[1], reverse=True)
    keep = []
    for box, score, label in dets:
        discard = False
        for kbox, _, _ in keep:
            if iou(box, kbox) > iou_thr:
                discard = True
                break
        if not discard:
            keep.append((box, score, label))
    return keep

# YOLO Postprocess -------------------------------------------------------

def postprocess_yolo(output: np.ndarray) -> List[dict]:
    # output assumed shape [1, N, 5+classes]
    if output.ndim != 3:
        return []
    _, N, C = output.shape
    num_classes = C - 5
    res = []
    for i in range(N):
        cx, cy, w, h, obj = output[0, i, :5]
        if obj <= 0: continue
        scores = output[0, i, 5:]
        cls_idx = int(np.argmax(scores))
        cls_conf = scores[cls_idx] * obj
        if cls_conf < SCORE_THRESHOLD:
            continue
        label = f"cls{cls_idx}"
        # convert to xyxy normalized
        x0 = (cx - w/2) / INPUT_SIZE[0]
        y0 = (cy - h/2) / INPUT_SIZE[1]
        x1 = (cx + w/2) / INPUT_SIZE[0]
        y1 = (cy + h/2) / INPUT_SIZE[1]
        res.append(([max(0,x0), max(0,y0), min(1,x1), min(1,y1)], float(cls_conf), label))
    # NMS
    kept = non_max_suppression(res, IOU_THRESHOLD)
    out = []
    for box, score, label in kept:
        x0,y0,x1,y1 = box
        out.append({
            'class': label,
            'score': score,
            'bbox': {'x': x0, 'y': y0, 'w': x1-x0, 'h': y1-y0}
        })
    return out

# Frame Preprocess -------------------------------------------------------

def preprocess_frame_bgr(frame_bgr: np.ndarray) -> ort.OrtValue:
    """Resize + normalize frame to model input.

    We prefer OpenCV for speed/quality. If unavailable fall back to a minimal
    pure-numpy nearest-neighbor scaler (avoids hidden PIL dependency present in
    previous version which could raise NameError).
    """
    resized = frame_bgr
    try:
        import cv2  # type: ignore
        resized = cv2.resize(frame_bgr, INPUT_SIZE, interpolation=cv2.INTER_LINEAR)
    except Exception:
        # Pure numpy nearest-neighbor resize
        h, w = frame_bgr.shape[:2]
        if (w, h) != INPUT_SIZE:
            target_w, target_h = INPUT_SIZE
            # Compute coordinate mapping once
            x_idx = (np.linspace(0, w - 1, target_w)).astype(np.int32)
            y_idx = (np.linspace(0, h - 1, target_h)).astype(np.int32)
            resized = frame_bgr[np.ix_(y_idx, x_idx)]
    # BGR -> RGB then float32 normalize
    rgb = resized[:, :, ::-1].astype('float32') / 255.0
    chw = np.transpose(rgb, (2, 0, 1))  # to CHW
    tensor = np.expand_dims(chw, 0)  # add batch
    return ort.OrtValue.ortvalue_from_numpy(tensor, 'cpu')

# Video Track Consumer ---------------------------------------------------

async def consume_track(track, dc):
    frame_id = 0
    while True:
        frame = await track.recv()
        frame_id += 1
        # decode to ndarray BGR
        bgr = frame.to_ndarray(format='bgr24')
        t0 = time.time()
        if ort_session is None:
            if frame_id % 60 == 0:  # log occasionally to avoid spam
                log.error('Model not loaded yet; skipping inference')
            continue
        ort_inputs = {MODEL_INPUT_NAME: preprocess_frame_bgr(bgr)}
        try:
            outputs = ort_session.run(None, ort_inputs)
        except Exception as e:
            log.error(f'inference error: {e}')
            continue
        dets = postprocess_yolo(outputs[0])
        now_ms = int(time.time()*1000)
        capture_ts = now_ms  # placeholder; could map via frame_meta if meta channel integrated
        msg = {
            'frame_id': frame_id,
            'capture_ts': capture_ts,
            'recv_ts': now_ms,
            'inference_ts': int(time.time()*1000),
            'mode': 'server',
            'detections': dets
        }
        try:
            if dc.readyState == 'open':
                dc.send(json.dumps(msg))
        except Exception as e:
            log.warning(f'dc send failed: {e}')
        # simple pacing to avoid runaway CPU if frames extremely fast
        if time.time() - t0 < 0.005:
            await asyncio.sleep(0.001)

# HTTP Handler -----------------------------------------------------------

async def offer_handler(request: web.Request):
    params = await request.json()
    sdp = params.get('sdp')
    typ = params.get('type')
    if not sdp or not typ:
        return web.json_response({'error': 'missing sdp/type'}, status=400)

    pc = RTCPeerConnection()
    pcs.add(pc)
    log.info('PeerConnection created (total=%d)', len(pcs))
    media_blackhole = MediaBlackhole()  # discard audio if any

    # Data channel for detections
    dc = pc.createDataChannel('detections')
    dc.on('open', lambda: log.info('detections DC open'))

    @pc.on('connectionstatechange')
    async def on_state_change():
        log.info('pc state %s', pc.connectionState)
        if pc.connectionState in ('failed', 'closed', 'disconnected'):
            await cleanup_pc(pc)

    @pc.on('track')
    async def on_track(track):
        log.info('Track received kind=%s', track.kind)
        if track.kind == 'video':
            asyncio.create_task(consume_track(track, dc))
        else:
            media_blackhole.addTrack(track)

    await pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type=typ))
    answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)

    return web.json_response({'sdp': pc.localDescription.sdp, 'type': pc.localDescription.type})

async def cleanup_pc(pc: RTCPeerConnection):
    if pc in pcs:
        pcs.discard(pc)
    try:
        await pc.close()
    except Exception:
        pass
    log.info('PeerConnection closed (remaining=%d)', len(pcs))

async def on_shutdown(app: web.Application):
    coros = [cleanup_pc(pc) for pc in list(pcs)]
    if coros:
        await asyncio.gather(*coros)

# App Setup --------------------------------------------------------------

def create_app():
    app = web.Application()
    app.router.add_post('/offer', offer_handler)
    app.on_shutdown.append(on_shutdown)
    return app

if __name__ == '__main__':
    port = int(os.getenv('PORT', '8080'))
    log.info('Starting server on 0.0.0.0:%d', port)
    web.run_app(create_app(), port=port)
