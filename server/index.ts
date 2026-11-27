/**
 * porthole 後端入口 — Fastify,單 port 4321。預設綁 127.0.0.1;
 * 設 HOST 環境變數可改綁特定介面(如 tailscale IP),見 SPEC §2。
 * serve 前端 build + REST/SSE;PathGuardError → 403。
 * 2026-10-25:CLI / Session(PTY + tmux + WebSocket)退場 → 動作面只剩 fs 與 claude -p 子程序。
 */
import './env.ts'; // 必須最先:載入 .env,須早於 path-guard 等讀 env 的模組
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PathGuardError, guard } from './lib/path-guard.ts';
import { stateDir } from './lib/state-dir.ts';
import { untrustedApiRequest } from './lib/sandbox.ts';
import fsRoutes from './routes/fs.ts';
import { viaHub, hubAllowed } from './lib/hub-gate.ts';
import chatRoutes, { shutdownJobs } from './routes/chat.ts';
import d2Routes from './routes/d2.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(__dirname, '../web/dist');
const PORT = Number(process.env.PORT ?? 4321);
const HOST = process.env.HOST ?? '127.0.0.1';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

// PathGuardError → 403
app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
  if (err instanceof PathGuardError) {
    return reply.code(403).send({ error: err.message });
  }
  const status = err.statusCode ?? 500;
  app.log.error(err);
  return reply.code(status).send({ error: err.message });
});

// /api 只收 porthole 自己頁面的請求:HTML 原型在 sandbox(opaque origin)裡跑,它送的
// simple request 不必過 CORS preflight 就會到後端 → 在這裡擋(SPEC §2,lib/sandbox.ts)。
app.addHook('onRequest', async (req, reply) => {
  if (req.raw.url?.startsWith('/api') && untrustedApiRequest(req.headers)) {
    return reply.code(403).send({ error: 'cross-origin request blocked' });
  }
});

// 經 hub 代理來的:只放外殼對話那幾支 + 白名單 repo(PORTHOLE_HUB_REPOS),其餘 403(lib/hub-gate.ts)。
app.addHook('onRequest', async (req, reply) => {
  if (viaHub(req.headers) && !hubAllowed(req.method, req.raw.url ?? '')) {
    return reply.code(403).send({ error: 'not available via hub' });
  }
});

// 路由
await app.register(fsRoutes);
await app.register(chatRoutes);
await app.register(d2Routes);

// prod:serve 前端 build + SPA fallback。dev 時 web/dist 不存在 → 略過,前端走 vite。
if (fs.existsSync(WEB_DIST)) {
  await app.register(fastifyStatic, {
    root: WEB_DIST,
    cacheControl: false, // 關掉內建 Cache-Control,改由下方 setHeaders 完全掌控
    // hashed assets(/assets/*)永久快取(immutable);index.html 等不快取,
    // 部署後一般重整就會拿到最新 chunk 參照 → 避免舊分頁踩失效 chunk。
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('cache-control', 'no-cache');
      }
    },
  });
  app.setNotFoundHandler((req, reply) => {
    // API 走原本 404;其餘(SPA route 如 /coral)回 index.html
    if (req.raw.url?.startsWith('/api')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.sendFile('index.html');
  });
} else {
  app.log.warn(`web/dist 不存在(${WEB_DIST});dev 模式請用 vite。`);
}

// 重啟 / 停止(systemctl 送 SIGTERM):先替跑著的 chat 輪落「後端重啟,已中斷」再退出,
// 否則檔尾停在 Human turn、前端一直以為還在等。
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    void shutdownJobs().finally(() => process.exit(0));
  });
}

try {
  await app.listen({ port: PORT, host: HOST });
  // 讓同一台的 /discuss 找得到這個 porthole(SPEC §4.2.3);寫不進去不影響服務。
  try {
    const dir = stateDir();
    fs.mkdirSync(dir, { recursive: true });
    const host = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
    fs.writeFileSync(
      path.join(dir, 'server.json'),
      JSON.stringify({
        url: `http://${host.includes(':') ? `[${host}]` : host}:${PORT}`,
        base: guard.base,
        pid: process.pid,
        started_at: new Date().toISOString(),
      }),
    );
  } catch (e) {
    app.log.warn(e);
  }
  app.log.info(`porthole on http://${HOST}:${PORT}  basePath=${guard.base}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
