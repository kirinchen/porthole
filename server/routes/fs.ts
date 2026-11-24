/**
 * fs route — Explore tab(唯讀)。
 * GET /api/repos                     列 basePath 下的 repo
 * GET /api/:repo/tree?path=<rel>     列某目錄的子項(lazy,一層)
 * GET /api/:repo/file?path=<rel>     讀檔(回傳內容 + 是否 markdown)
 * GET /api/:repo/file/rev?path=<rel> 只問版本戳(編輯器輪詢「檔被別人改了嗎」)
 * PUT /api/:repo/file                寫檔(body {path, content, base?, force?};可覆寫既存或新增;
 *                                    帶 base 而磁碟上的版本不同 → 409,不蓋掉別人的改動)
 * 全部經 path-guard;逃逸 → 403。寫入面鎖在 active repo root 內(SPEC §2)。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { guard } from '../lib/path-guard.ts';
import { sandboxCsp } from '../lib/sandbox.ts';
import { fileRev, writeConflict } from '../lib/file-rev.ts';

const MAX_FILE = 2 * 1024 * 1024; // 2MB 上限,避免讀爆

// 原始串流的 content-type(主要給圖片);其餘 application/octet-stream。
const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  // 媒體:預覽區用 <audio> / <video> / <iframe> 直接吃 raw(支援 Range 才能拖進度條)
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  // HTML 原型「▶ 執行」(/run)與它引用的資源。HTML 一律帶 CSP sandbox(lib/sandbox.ts)。
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * `Range: bytes=a-b` → [start, end](含)。不支援 / 超出 → null(呼叫端回 416)。
 * 只處理單一區段;`bytes=-500`(尾端 500)與 `bytes=500-`(到尾)都吃。
 */
function parseRange(header: string, size: number): [number, number] | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start <= end && start < size ? [start, end] : null;
}

interface Entry {
  name: string;
  path: string; // 相對 repo root
  type: 'dir' | 'file';
  mtime?: number; // 修改時間(ms);僅 ?stat=1 時附上
  size?: number; // 檔案大小(bytes);dir 省略,僅 ?stat=1 時附上
}

// 預設略過的雜訊目錄
const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', '.vite']);

// 內容搜尋上限(避免大 repo 掃爆 / 回應過大)
const SEARCH_MAX_MATCHES = 2000; // 命中總數上限,達到即截斷
const SEARCH_MAX_FILE = 2 * 1024 * 1024; // 單檔 > 2MB 不掃
const SEARCH_SNIPPET = 300; // 回傳每行片段最長字元數
const BINARY_SNIFF = 8000; // 判斷 binary:前 N bytes 出現 NUL → 視為二進位跳過

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface SearchMatch {
  line: number; // 1-based
  col: number; // 命中在(可能截斷的)片段內的起始 index
  len: number; // 命中長度
  text: string; // 該行片段(過長則以命中為中心開窗,前綴 …)
}
interface SearchFile {
  path: string; // 相對 repo root
  matches: SearchMatch[];
  /** 路徑(含檔名)本身符合查詢 —— 二進位 / 太大的檔也照樣列(只是沒有內容命中)。 */
  name?: boolean;
}

// 遞迴掃某目錄下所有檔:相對路徑符合 re → 標 name;再逐行比對內容。有任一命中收進 out。
// 達 SEARCH_MAX_MATCHES 即停(truncated;路徑命中也算一筆)。
/** 讀成行陣列以比對內容;太大 / 二進位 / 讀不到 → 空(這種檔只比路徑)。 */
async function readSearchable(full: string): Promise<string[]> {
  try {
    const st = await fs.stat(full);
    if (st.size > SEARCH_MAX_FILE) return [];
    const buf = await fs.readFile(full);
    if (buf.subarray(0, BINARY_SNIFF).includes(0)) return []; // binary
    return buf.toString('utf8').split(/\r?\n/);
  } catch {
    return []; // broken symlink / 讀取失敗
  }
}

async function searchDir(
  dir: string,
  repoRoot: string,
  re: RegExp,
  out: SearchFile[],
  state: { count: number; truncated: boolean },
): Promise<void> {
  if (state.truncated) return;
  const dirents = await fs.readdir(dir, { withFileTypes: true });
  for (const d of dirents) {
    if (state.truncated) return;
    if (SKIP.has(d.name)) continue;
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      await searchDir(full, repoRoot, re, out, state);
      continue;
    }
    if (!d.isFile()) continue;
    const rel = path.relative(repoRoot, full);
    re.lastIndex = 0;
    const name = re.test(rel);
    if (name) state.count++;
    const fileMatches: SearchMatch[] = [];
    const lines = await readSearchable(full);
    for (let i = 0; i < lines.length && !state.truncated; i++) {
      re.lastIndex = 0;
      const m = re.exec(lines[i]);
      if (!m) continue;
      let text = lines[i];
      let col = m.index;
      if (text.length > SEARCH_SNIPPET) {
        const start = Math.max(0, col - 40);
        text = (start > 0 ? '…' : '') + text.slice(start, start + SEARCH_SNIPPET);
        col = (start > 0 ? 1 : 0) + (col - start);
      }
      fileMatches.push({ line: i + 1, col, len: m[0].length, text });
      state.count++;
      if (state.count >= SEARCH_MAX_MATCHES) {
        state.truncated = true;
        break;
      }
    }
    if (name || fileMatches.length) {
      out.push({ path: rel, matches: fileMatches, ...(name ? { name: true } : {}) });
    }
    if (state.count >= SEARCH_MAX_MATCHES) state.truncated = true;
  }
}

export default async function fsRoutes(app: FastifyInstance) {
  app.get('/api/repos', async () => {
    const entries = await fs.readdir(guard.base, { withFileTypes: true });
    const repos = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
    return { base: guard.base, repos };
  });

  app.get<{ Params: { repo: string }; Querystring: { path?: string; stat?: string } }>(
    '/api/:repo/tree',
    async (req) => {
      const root = guard.resolveInRepo(req.params.repo, req.query.path ?? '.');
      const dirents = await fs.readdir(root, { withFileTypes: true });
      const repoRoot = guard.repoRoot(req.params.repo);
      // stat opt-in:資料夾視圖 list 模式要 mtime/size;左側 tree 不帶,免每筆 stat 拖慢。
      const withStat = req.query.stat === '1' || req.query.stat === 'true';
      const kept = dirents.filter((d) => !SKIP.has(d.name));
      const items: Entry[] = await Promise.all(
        kept.map(async (d) => {
          const isDir = d.isDirectory();
          const e: Entry = {
            name: d.name,
            path: path.relative(repoRoot, path.join(root, d.name)),
            type: isDir ? ('dir' as const) : ('file' as const),
          };
          if (withStat) {
            try {
              const st = await fs.stat(path.join(root, d.name));
              e.mtime = st.mtimeMs;
              if (!isDir) e.size = st.size;
            } catch {
              /* stat 失敗(broken symlink 等)→ 略過 meta,不擋清單 */
            }
          }
          return e;
        }),
      );
      items.sort((a, b) =>
        a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
      );
      return { items };
    },
  );

  // 跨檔內容搜尋(find in files;Eclipse Ctrl+H 式)。path-guard 鎖在 repo root 內,
  // 跳 SKIP 目錄 / 大檔 / binary;regex 可選、預設不分大小寫;命中依檔分組,達上限截斷。
  app.get<{
    Params: { repo: string };
    Querystring: { q?: string; regex?: string; case?: string };
  }>('/api/:repo/search', async (req, reply) => {
    const q = req.query.q ?? '';
    if (!q) return { results: [], truncated: false };
    const isRegex = req.query.regex === '1' || req.query.regex === 'true';
    const caseSensitive = req.query.case === '1' || req.query.case === 'true';
    let re: RegExp;
    try {
      re = new RegExp(isRegex ? q : escapeRegExp(q), 'g' + (caseSensitive ? '' : 'i'));
    } catch {
      return reply.code(400).send({ error: 'invalid regex' });
    }
    const repoRoot = guard.repoRoot(req.params.repo);
    const out: SearchFile[] = [];
    const state = { count: 0, truncated: false };
    await searchDir(repoRoot, repoRoot, re, out, state);
    // 路徑相符的排前面(找檔名通常就是要開那個檔);其餘維持走訪順序。
    out.sort((a, b) => Number(!!b.name) - Number(!!a.name));
    return { results: out, truncated: state.truncated };
  });

  app.get<{ Params: { repo: string }; Querystring: { path?: string } }>(
    '/api/:repo/file',
    async (req, reply) => {
      const target = guard.resolveInRepo(req.params.repo, req.query.path ?? '');
      const st = await fs.stat(target);
      if (st.isDirectory()) {
        return reply.code(400).send({ error: 'is a directory' });
      }
      if (st.size > MAX_FILE) {
        return reply.code(413).send({ error: 'file too large' });
      }
      const buf = await fs.readFile(target);
      // 二進位(前 8KB 有 NUL)不當文字回 —— 前端改顯示「無法預覽 + 下載」,不是一坨亂碼。
      if (buf.subarray(0, 8192).includes(0)) {
        return reply.code(415).send({ error: 'binary file' });
      }
      const content = buf.toString('utf8');
      const ext = path.extname(target).toLowerCase();
      const markdown = ext === '.md' || ext === '.markdown';
      return { content, markdown, ext, rev: fileRev(buf) };
    },
  );

  // 只問版本戳:編輯器 / 預覽每幾秒問一次「這個檔被別人(agent)改了嗎」。檔不在 → rev: null。
  app.get<{ Params: { repo: string }; Querystring: { path?: string } }>(
    '/api/:repo/file/rev',
    async (req) => {
      const target = guard.resolveInRepo(req.params.repo, req.query.path ?? '');
      try {
        const st = await fs.stat(target);
        if (st.isDirectory() || st.size > MAX_FILE) return { rev: null };
        return { rev: fileRev(await fs.readFile(target)) };
      } catch {
        return { rev: null };
      }
    },
  );

  // 原始位元組(圖片 <img>、<audio> / <video>、PDF、下載)。path-guard;依副檔名給 content-type。
  // **串流 + Range**:不整檔讀進記憶體,所以不設大小上限(33MB 的 wav 也照下);
  // <audio> / <video> 拖進度條靠 Range(206)。
  // HTML / SVG 帶 CSP sandbox(不同源,碰不到 /api);nosniff 避免瀏覽器把 octet-stream 猜成 HTML。
  async function sendRaw(
    target: string,
    req: FastifyRequest,
    reply: FastifyReply,
    opts: { download: boolean; run: boolean },
  ) {
    const st = await fs.stat(target);
    if (st.isDirectory()) return reply.code(400).send({ error: 'is a directory' });
    const ext = path.extname(target).toLowerCase();
    reply.header('content-type', MIME[ext] ?? 'application/octet-stream');
    reply.header('cache-control', 'no-cache');
    reply.header('accept-ranges', 'bytes');
    reply.header('x-content-type-options', 'nosniff');
    const csp = sandboxCsp(ext, opts.run);
    if (csp) reply.header('content-security-policy', csp);
    // download → 強制下載(attachment)+ 帶檔名(RFC5987,支援中文);否則 inline(預覽)。
    if (opts.download) {
      const fname = path.basename(target);
      reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
    }
    const range = req.headers.range;
    if (range) {
      const r = parseRange(range, st.size);
      if (!r) {
        reply.header('content-range', `bytes */${st.size}`);
        return reply.code(416).send();
      }
      const [start, end] = r;
      reply.code(206);
      reply.header('content-range', `bytes ${start}-${end}/${st.size}`);
      reply.header('content-length', end - start + 1);
      return reply.send(createReadStream(target, { start, end }));
    }
    reply.header('content-length', st.size);
    return reply.send(createReadStream(target));
  }

  app.get<{ Params: { repo: string }; Querystring: { path?: string; download?: string } }>(
    '/api/:repo/raw',
    async (req, reply) => {
      const target = guard.resolveInRepo(req.params.repo, req.query.path ?? '');
      const download = req.query.download === '1' || req.query.download === 'true';
      return sendRaw(target, req, reply, { download, run: false });
    },
  );

  // 執行網址(可分享):/run/<repo>/<路徑>。路徑式 → 原型裡的相對引用(./game.js、img/x.png)
  // 照樣解析到同一個 repo 底下。一律 CSP sandbox(opaque origin)。不放 /api 下:sandbox 文件
  // 載自己的資源是跨站請求,/api 會擋(index.ts);/run 只讀,path-guard 照樣把關。
  app.get<{ Params: { repo: string; '*': string } }>('/run/:repo/*', async (req, reply) => {
    const target = guard.resolveInRepo(req.params.repo, req.params['*'] ?? '');
    return sendRaw(target, req, reply, { download: false, run: true });
  });

  // 寫檔:path-guard 鎖在 repo root 內;可覆寫既存或新增(含建中間目錄)。
  // encoding=base64 → 寫二進位(上傳檔用);否則當 utf8 文字。
  app.put<{
    Params: { repo: string };
    Body: { path?: string; content?: string; encoding?: 'utf8' | 'base64'; base?: string; force?: boolean };
  }>(
    '/api/:repo/file',
    { bodyLimit: 8 * 1024 * 1024 }, // base64 膨脹 ~33% → 放寬,實際大小以解碼後 MAX_FILE 為準
    async (req, reply) => {
      const rel = req.body?.path ?? '';
      const content = req.body?.content ?? '';
      const encoding = req.body?.encoding === 'base64' ? 'base64' : 'utf8';
      if (!rel) return reply.code(400).send({ error: 'path required' });
      const buf = Buffer.from(content, encoding);
      if (buf.byteLength > MAX_FILE) {
        return reply.code(413).send({ error: 'content too large' });
      }
      const target = guard.resolveInRepo(req.params.repo, rel);
      let current: string | null = null;
      try {
        const st = await fs.stat(target);
        if (st.isDirectory()) return reply.code(400).send({ error: 'is a directory' });
        current = fileRev(await fs.readFile(target));
      } catch {
        /* 不存在 → 新檔,允許 */
      }
      // 存檔衝突(SPEC §4.1):呼叫端帶著「我上次讀到的版本」來,磁碟上的已經不是那一版
      // (agent 在你編輯期間改了檔)→ 409,不默默蓋掉。force 是使用者看過提示後明確選的。
      const base = typeof req.body?.base === 'string' ? req.body.base : undefined;
      if (!req.body?.force && writeConflict(base, current)) {
        return reply.code(409).send({
          error: current === null ? 'file was deleted' : base === '' ? 'file already exists' : 'file changed on disk',
          code: 'conflict',
          rev: current,
        });
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, buf);
      return { ok: true, rev: fileRev(buf) };
    },
  );

  // 新增目錄:path-guard 鎖在 repo root 內;recursive(含中間目錄)。
  app.post<{ Params: { repo: string }; Body: { path?: string } }>(
    '/api/:repo/dir',
    async (req, reply) => {
      const rel = req.body?.path ?? '';
      if (!rel) return reply.code(400).send({ error: 'path required' });
      const target = guard.resolveInRepo(req.params.repo, rel);
      await fs.mkdir(target, { recursive: true });
      return { ok: true };
    },
  );

  // 刪除檔 / 目錄(目錄連內容)。path-guard;不可刪 repo root。
  app.delete<{ Params: { repo: string }; Querystring: { path?: string } }>(
    '/api/:repo/fs',
    async (req, reply) => {
      const rel = req.query.path ?? '';
      if (!rel) return reply.code(400).send({ error: 'path required' });
      const target = guard.resolveInRepo(req.params.repo, rel);
      if (target === guard.repoRoot(req.params.repo)) {
        return reply.code(400).send({ error: 'cannot delete repo root' });
      }
      await fs.rm(target, { recursive: true, force: false });
      return { ok: true };
    },
  );

  // 改名 / 移動(repo 內)。path-guard 鎖兩端;拒覆蓋既存、拒動 repo root。
  app.post<{ Params: { repo: string }; Body: { from?: string; to?: string } }>(
    '/api/:repo/rename',
    async (req, reply) => {
      const from = req.body?.from ?? '';
      const to = req.body?.to ?? '';
      if (!from || !to) return reply.code(400).send({ error: 'from and to required' });
      const src = guard.resolveInRepo(req.params.repo, from);
      const dst = guard.resolveInRepo(req.params.repo, to);
      if (src === guard.repoRoot(req.params.repo)) {
        return reply.code(400).send({ error: 'cannot rename repo root' });
      }
      try {
        await fs.access(dst);
        return reply.code(409).send({ error: 'target exists' });
      } catch {
        /* 不存在 → 可改 */
      }
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.rename(src, dst);
      return { ok: true };
    },
  );
}
