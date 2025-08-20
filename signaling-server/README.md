# Signaling Server

Minimal room-based WebRTC signaling server (WS) for the realtime-webrtc-detect project.

## Why Signaling?
WebRTC requires peers to exchange SDP offers/answers and ICE candidates before direct media/data channels can flow. That negotiation phase ("signaling") is not specified by the WebRTC standard; any transport works. We use a simple WebSocket server that relays JSON messages among all peers in the same logical room.

## Features
- Join with `{ "type": "join", "room": "room1" }`.
- Forwards all other JSON messages (offer / answer / candidate / custom) to other peers in the room.
- Broadcasts system events: `peer-joined`, `peer-left` (tagged with `_system: true`).
- Graceful handling of malformed JSON (emits `{ type: 'error', error: 'malformed_json' }`).
- No persistence; automatic room cleanup when last peer leaves.

## Install & Run
```bash
cd signaling-server
npm install
npm start            # PORT=8888 default; override via PORT=9000 npm start
```
(Windows cmd) set PORT=9000 && npm start

## Testing Manually
1. Start server.
2. Connect two WebSocket clients (browser devtools or wscat) to `ws://localhost:8888`.
3. Send a join message from both: `{"type":"join","room":"test"}`.
4. Send any JSON (e.g., SDP offer) from one client; it should appear at the other.

## Exported Helper
You can embed it programmatically:
```js
const { start } = require('./server');
const { wss } = start(9000);
```

## Message Flow Example
Client A -> `{type:"offer", sdp:"..."}` => relayed to all other peers in `room`.

---
This component is intentionally small for clarity & local development.
