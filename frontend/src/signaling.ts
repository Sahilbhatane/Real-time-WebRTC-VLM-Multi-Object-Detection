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
  // Determine host precedence:
  // 1. Explicit opts.url (full ws[s]://)
  // 2. Query param ?signal_host=<host[:port]> (or sh=)
  // 3. VITE_SIGNAL_HOST env
  // 4. Fallback to VITE_MOBILE_HOST / VITE_PUBLIC_HOST (so tunnels auto apply to signaling)
  // 5. location.hostname
  const locAvailable = typeof location !== 'undefined';
  let baseProto = (locAvailable && location.protocol === 'https:') ? 'wss' : 'ws';
  const env = (import.meta as any).env || {};
  const envPort = env.VITE_SIGNAL_PORT;
  const envSignalHost = env.VITE_SIGNAL_HOST?.trim();
  const envMobileHost = (env.VITE_MOBILE_HOST || env.VITE_PUBLIC_HOST || '').trim();
  const envSignalPath = (env as any).VITE_SIGNAL_PATH || '/_signal';
  let qpHost: string | null = null; let qpPort: string | null = null;
  if (locAvailable) {
    try {
      const usp = new URLSearchParams(location.search);
      const raw = usp.get('signal_host') || usp.get('sh');
      if (raw) {
        // Allow host:port form
        const parts = raw.split(':');
        qpHost = parts[0];
        if (parts.length > 1) qpPort = parts[1];
      }
      const forceProto = usp.get('signal_proto');
      if (forceProto === 'ws' || forceProto === 'wss') baseProto = forceProto;
    } catch {}
  }
  // Full URL override via query (?signal_url=) or env (VITE_SIGNAL_URL)
  let qpFullUrl: string | null = null;
  if (locAvailable) {
    try { const u = new URLSearchParams(location.search).get('signal_url'); if (u) qpFullUrl = u; } catch {}
  }
  const envFullUrl = env.VITE_SIGNAL_URL;

  const chosenHost = qpHost || envSignalHost || envMobileHost || (locAvailable ? location.hostname : 'localhost');
  const port = qpPort || envPort || 8888;
  // Heuristics: if host already includes a colon (host:port) or looks like a public tunnel domain and default port, omit appending :port.
  const hostHasPort = /:\d+$/.test(chosenHost);
  const isTunnelDomain = /\.ngrok(-free)?\.app$/i.test(chosenHost) || /\.trycloudflare\.com$/i.test(chosenHost);
  const omitPort = hostHasPort || (isTunnelDomain && (port === '8888' || port === '443' || port === 443));
  let derivedUrl = `${baseProto}://${chosenHost}${omitPort ? '' : ':' + port}`;
  // If no explicit host override (and not query provided) and we have a proxy path, prefer relative WS path so only one public tunnel needed.
  if (!qpHost && !envSignalHost && !envMobileHost && locAvailable) {
    // Use relative (protocol will auto pick ws/wss based on page) e.g., wss://origin/_signal
    derivedUrl = (baseProto + '://' + location.host + envSignalPath).replace(/([^:])\/\/+/, '$1/');
  } else if (envSignalHost === '' && qpHost === null && envSignalPath && envSignalPath !== '/_signal' && locAvailable) {
    // If only path changed
    derivedUrl = (baseProto + '://' + location.host + envSignalPath).replace(/([^:])\/\/+/, '$1/');
  }
  if (/^wss?:\/\//i.test(chosenHost)) { // if user passed protocol inside host var treat as full URL
    derivedUrl = chosenHost;
  }
  const url = opts.url || qpFullUrl || envFullUrl || derivedUrl;
  if (typeof console !== 'undefined') {
    console.log('[signaling] connecting', url, { room });
  }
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
