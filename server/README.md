# Server (aiortc Inference)

Simple Python WebRTC answer + inference server.

## Features
- POST /offer returns SDP answer for viewer offer (JSON: {sdp,type}).
- Receives video track, runs YOLO ONNX (yolov5n.onnx) via onnxruntime CPU.
- Sends detection JSON over DataChannel `detections` using project contract.
- Single session / demo focus.

## Install & Run
```bash
python -m venv .venv
# Windows: .venv\Scripts\activate
# Unix: source .venv/bin/activate
pip install -r requirements.txt
python app.py  # PORT=8080 override with environment variable
```

## Offer Flow
1. Browser (viewer) gathers offer (JS) and POSTs -> /offer.
2. Server sets remote desc, creates answer, returns JSON.
3. Video track flows; server decodes frames, performs inference, emits detections.

## Detection Message
Matches repo README contract: frame_id, capture_ts, recv_ts, inference_ts, mode, detections[].

## Notes
- Not optimized for scale or multiple rooms.
- Add TURN/STUN on viewer side if needed for NAT traversal.
- Extend by parsing a meta DataChannel to forward original capture_ts instead of local now.
