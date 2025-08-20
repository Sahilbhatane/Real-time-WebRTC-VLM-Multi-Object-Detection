/* WebSocket signaling utility for WebRTC peers. */

export interface SignalingOptions {
  url?: string;               // override full ws:// URL
  maxRetries?: number;        // reconnection attempts
  retryDelayMs?: number;      // delay between retries
}

export interface ResilientSocket extends WebSocket {
  _retries?: number;
  _intentionalClose?: boolean;
}

/** Connect to signaling server and auto-retry basic transient disconnects. */
export function connectSignaling(room: string, opts: SignalingOptions = {}): Promise<WebSocket> {
  const host = typeof location !== 'undefined' ? location.hostname : 'localhost';
  const proto = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss' : 'ws';
  // Support overriding via Vite env (define in .env or npm scripts). Avoid direct Node process types.
  const envPort = (import.meta as any).env?.VITE_SIGNAL_PORT;
  const envHost = (import.meta as any).env?.VITE_SIGNAL_HOST;
  const port = envPort || 8888;
  const finalHost = envHost || host;
  const url = opts.url || `${proto}://${finalHost}:${port}`;
  const maxRetries = opts.maxRetries ?? 5;
  const retryDelayMs = opts.retryDelayMs ?? 2000;

  return new Promise((resolve, reject) => {
    let settled = false;
    function attempt(attemptNo: number) {
      const ws: ResilientSocket = new WebSocket(url);
      ws._retries = attemptNo;

      ws.onopen = () => {
        sendToRoom(ws, { type: 'join', room });
        if (!settled) { settled = true; resolve(ws); }
      };

      ws.onmessage = (ev) => {
        // The application layer will add its own listener. We leave raw here.
        // Could parse system events if needed.
      };

      ws.onerror = (ev) => {
        console.warn('[signaling] socket error', ev);
      };

      ws.onclose = () => {
        if (ws._intentionalClose) return;
        if (attemptNo < maxRetries) {
          console.log(`[signaling] retry ${attemptNo + 1}/${maxRetries} in ${retryDelayMs}ms`);
          setTimeout(() => attempt(attemptNo + 1), retryDelayMs);
        } else if (!settled) {
          reject(new Error('Unable to connect signaling server'));
        }
      };
    }
    attempt(0);
  });
}

/** JSON stringify + send helper with guard. */
export function sendToRoom(ws: WebSocket, msg: any) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}
