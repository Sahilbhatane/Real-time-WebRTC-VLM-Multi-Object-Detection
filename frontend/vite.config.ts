import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '0.0.0.0', // allow LAN devices to load mobile.html
    port: 5173,
  },
  define: {
    'import.meta.env.VITE_SIGNAL_PORT': JSON.stringify(process.env.VITE_SIGNAL_PORT || '8888'),
    'import.meta.env.VITE_SIGNAL_HOST': JSON.stringify(process.env.VITE_SIGNAL_HOST || ''),
  }
});
