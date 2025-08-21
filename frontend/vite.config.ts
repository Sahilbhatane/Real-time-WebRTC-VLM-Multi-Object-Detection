import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '0.0.0.0', // allow LAN devices to load mobile.html
    port: 5173,
    // Allow external tunnel hostnames (e.g. *.ngrok-free.app). Set VITE_ALLOWED_HOSTS="*" to allow all.
    allowedHosts: process.env.VITE_ALLOWED_HOSTS === '*'
      ? true
      : [
          'localhost',
          '127.0.0.1',
          '.ngrok-free.app',
          ...(process.env.VITE_ALLOWED_HOSTS ? process.env.VITE_ALLOWED_HOSTS.split(',') : [])
    ],
    proxy: {
      // Route same-origin websocket requests to local signaling server so only one public tunnel (5173) is needed.
      [process.env.VITE_SIGNAL_PATH || '/_signal'] : {
        target: `ws://localhost:${process.env.VITE_SIGNAL_PORT || '8888'}`,
        changeOrigin: true,
        ws: true,
        secure: false,
    rewrite: (p) => p.replace(process.env.VITE_SIGNAL_PATH || '/_signal', '') || '/' // pass through root
      }
    }
  },
  define: {
    'import.meta.env.VITE_SIGNAL_PORT': JSON.stringify(process.env.VITE_SIGNAL_PORT || '8888'),
  'import.meta.env.VITE_SIGNAL_HOST': JSON.stringify(process.env.VITE_SIGNAL_HOST || ''),
  'import.meta.env.VITE_MOBILE_HOST': JSON.stringify(process.env.VITE_MOBILE_HOST || process.env.VITE_PUBLIC_HOST || ''),
    'import.meta.env.VITE_SIGNAL_PATH': JSON.stringify(process.env.VITE_SIGNAL_PATH || '/_signal')
  }
});
