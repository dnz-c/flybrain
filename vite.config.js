import { defineConfig } from 'vite';

// In dev, API/MCP/live calls go to the local FlyBrain server (npm run serve) if it is running.
const server = 'http://127.0.0.1:8787';

// Answer the page's server probe quietly when the local server isn't running (no 502 in the console).
const healthProbe = {
  name: 'flybrain-health-probe',
  configureServer(vite) {
    vite.middlewares.use('/api/health', async (req, res, next) => {
      try {
        const r = await fetch(`${server}/api/health`);
        if (r.ok) return next();
      } catch { /* not running */ }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ app: null, note: 'local FlyBrain server not running' }));
    });
  },
};

export default defineConfig({
  base: './',
  plugins: [healthProbe],
  worker: { format: 'es' },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': server,
      '/mcp': server,
      '/live': { target: server.replace('http', 'ws'), ws: true },
    },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
});
