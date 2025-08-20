#!/usr/bin/env node
/**
 * Minimal WebRTC signaling server.
 * ---------------------------------
 * WebRTC peers exchange SDP offers/answers and ICE candidates *out of band* before
 * a direct P2P connection can be established. This process is called signaling
 * and is NOT defined by the WebRTC standard; apps choose any transport (WebSocket,
 * HTTP polling, etc). Here we use a lightweight WebSocket server to:
 *   1. Let a client join a logical "room".
 *   2. Relay every subsequent JSON message (offer/answer/candidate or custom)
 *      to all *other* peers in that same room.
 * No persistence or auth is included; this is intentionally tiny for demos / local dev.
 */

const http = require('http');
const WebSocket = require('ws');

// In-memory room registry: roomName -> Set<WebSocket>
const rooms = new Map();

function joinRoom(ws, room) {
	// Leave any previous room first.
	if (ws._room && rooms.has(ws._room)) {
		const prev = rooms.get(ws._room);
		prev.delete(ws);
		log(`leave ${ws._room} (switch)`);
		broadcastSystem(ws._room, { type: 'peer-left' });
		if (!prev.size) rooms.delete(ws._room);
	}

	if (!rooms.has(room)) rooms.set(room, new Set());
	rooms.get(room).add(ws);
	ws._room = room; // attach for quick lookup
	log(`join ${room} (peers=${rooms.get(room).size})`);
	// Notify existing peers someone joined.
	broadcastSystem(room, { type: 'peer-joined' }, ws);
}

function broadcastSystem(room, payload, exclude) {
	const peers = rooms.get(room);
	if (!peers) return;
	const msg = JSON.stringify({ ...payload, _system: true });
	for (const peer of peers) {
		if (peer === exclude || peer.readyState !== WebSocket.OPEN) continue;
		peer.send(msg);
	}
}

function forwardToRoom(ws, raw) {
	const room = ws._room;
	if (!room || !rooms.has(room)) return;
	const peers = rooms.get(room);
	for (const peer of peers) {
		if (peer === ws || peer.readyState !== WebSocket.OPEN) continue;
		peer.send(raw); // forward raw JSON string unmodified
	}
	log(`forward room=${room} size=${peers.size - 1}`);
}

function log(...args) {
	console.log('[signaling]', ...args);
}

function start(port = process.env.PORT || 8888) {
	const server = http.createServer();
	const wss = new WebSocket.Server({ server });

	wss.on('connection', (ws) => {
		log('client connect');

		ws.on('message', (data) => {
			let text = data.toString();
			let msg;
			try {
				msg = JSON.parse(text);
			} catch (e) {
				log('malformed JSON ignored');
				safeSend(ws, JSON.stringify({ type: 'error', error: 'malformed_json' }));
				return;
			}

			if (msg && msg.type === 'join' && typeof msg.room === 'string') {
				joinRoom(ws, msg.room);
				safeSend(ws, JSON.stringify({ type: 'joined', room: msg.room }));
				return;
			}

			// Forward any other message types to peers in the same room.
			forwardToRoom(ws, text);
		});

		ws.on('close', () => {
			if (ws._room && rooms.has(ws._room)) {
				const set = rooms.get(ws._room);
				set.delete(ws);
				log(`leave ${ws._room}`);
				broadcastSystem(ws._room, { type: 'peer-left' });
				if (!set.size) rooms.delete(ws._room);
			}
		});

		ws.on('error', (err) => {
			log('socket error', err.message);
		});
	});

	server.listen(port, () => log(`listening on :${port}`));
	return { server, wss };
}

function safeSend(ws, msg) {
	try { ws.send(msg); } catch (_) { /* ignore */ }
}

module.exports = { start };

// Allow local run: `node server.js`
if (require.main === module) {
	start();
}

