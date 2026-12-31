/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { resolve, normalize, sep } from 'node:path';

/**
 * Dev-only: serves local media from /samples and /test/fixtures with HTTP Range support,
 * so the player can be exercised exactly as it will read from Google Drive.
 * Also accepts client logs on POST /__log (used when testing on the TV over the LAN), and relays
 * test commands (simulated remote keys) from this PC to the page: POST /__cmd (loopback only)
 * enqueues, GET /__cmd is long-polled by the pages.
 */
function localMedia(): Plugin {
  const roots: Record<string, string> = {
    '/samples/': resolve(import.meta.dirname, 'samples'),
    '/fixtures/': resolve(import.meta.dirname, 'test/fixtures'),
  };
  const commands: string[] = [];
  const waiting: ((cmd: string | null) => void)[] = [];
  return {
    name: 'local-media',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method === 'POST' && req.url === '/__log') {
          let body = '';
          req.on('data', (c) => (body += c));
          req.on('end', () => {
            console.log(`[client ${req.socket.remoteAddress}] ${body}`);
            res.end();
          });
          return;
        }
        if (req.url === '/__cmd') {
          if (req.method === 'POST') {
            const ip = req.socket.remoteAddress ?? '';
            if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) {
              res.statusCode = 403;
              return res.end();
            }
            let body = '';
            req.on('data', (c) => (body += c));
            req.on('end', () => {
              // Every open page gets the command (only the visible one acts on it).
              if (waiting.length) for (const w of waiting.slice()) w(body);
              else commands.push(body);
              res.end();
            });
            return;
          }
          const reply = (cmd: string | null) => {
            res.statusCode = cmd === null ? 204 : 200;
            res.end(cmd ?? '');
          };
          if (commands.length) return reply(commands.shift()!);
          const drop = () => {
            clearTimeout(timer);
            const i = waiting.indexOf(waiter);
            if (i >= 0) waiting.splice(i, 1);
          };
          const waiter = (cmd: string | null) => {
            drop();
            reply(cmd);
          };
          const timer = setTimeout(() => waiter(null), 25_000);
          waiting.push(waiter);
          res.on('close', drop); // page reloaded or navigated away
          return;
        }
        const url = decodeURIComponent((req.url ?? '').split('?')[0]);
        const prefix = Object.keys(roots).find((p) => url.startsWith(p));
        if (!prefix) return next();
        const root = roots[prefix];
        const file = normalize(resolve(root, url.slice(prefix.length)));
        if (!file.startsWith(root + sep) || !existsSync(file)) return next();

        const size = statSync(file).size;
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', 'application/octet-stream');
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
        if (!m) {
          res.setHeader('Content-Length', size);
          if (req.method === 'HEAD') return res.end();
          createReadStream(file).pipe(res);
          return;
        }
        const start = Number(m[1]);
        const end = Math.min(m[2] ? Number(m[2]) : size - 1, size - 1);
        if (start >= size || end < start) {
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${size}`);
          return res.end();
        }
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
        res.setHeader('Content-Length', end - start + 1);
        if (req.method === 'HEAD') return res.end();
        createReadStream(file, { start, end }).pipe(res);
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [localMedia()],
  server: { port: 5173, strictPort: true, host: true },
  build: {
    // LG webOS browsers are Chromium-based but can be old (webOS 5 = Chromium 68).
    target: 'chrome68',
    sourcemap: true,
  },
  test: {
    include: ['test/unit/**/*.test.ts'],
    testTimeout: 60_000,
  },
});
