import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Dev-mode local bridge: proxies `/api/ce/*` directly to the local `ce` daemon
 * discovered from `~/.ce/daemon.json` (or `CE_HOME/daemon.json`) so browser dev
 * preview can interact with the real running `ce` service without CORS issues.
 */
function localCeProxyPlugin(): Plugin {
  return {
    name: 'mori-local-ce-proxy',
    configureServer(server) {
      server.middlewares.use('/api/ce', async (req, res) => {
        try {
          const ceHome = process.env.CE_HOME || join(homedir(), '.ce');
          const daemonPath = join(ceHome, 'daemon.json');
          const raw = readFileSync(daemonPath, 'utf8');
          const info = JSON.parse(raw) as { port?: number | null; starting?: boolean; pid?: number };

          if (!info.port || info.starting) {
            res.statusCode = 503;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ running: false, starting: Boolean(info.starting), error: 'ce daemon starting' }));
            return;
          }

          const targetUrl = `http://127.0.0.1:${info.port}/control${req.url || '/state'}`;
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
          const upstream = await fetch(targetUrl, {
            method: req.method || 'GET',
            headers: body ? { 'content-type': 'application/json' } : undefined,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
          });
          res.statusCode = upstream.status;
          res.setHeader('content-type', upstream.headers.get('content-type') || 'application/json');
          res.end(await upstream.text());
        } catch (err) {
          res.statusCode = 503;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ running: false, error: (err as Error).message }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), localCeProxyPlugin()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: '0.0.0.0',
  },
  build: {
    target: ['es2022', 'chrome115', 'safari15'],
    sourcemap: false,
  },
  test: {
    environment: 'happy-dom',
    globals: true,
  },
});
