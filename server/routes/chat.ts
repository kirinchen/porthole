/**
 * chat route — 對話。
 *  POST   /api/:repo/chat                   body {thread, prompt, link?, model?, effort?, pin?, context?} → SSE 串流 claude -p
 *                                           pin = 固定檔名(改名只改標題);context = {agent,view,item,route} 項目脈絡
 *                                           (agent/View 外殼;經 hub 來的一律 pin)
 *                                            (綁了終端機 session 的對話改走 hc send / --resume,SPEC §4.2.3)
 *  GET    /api/:repo/chat/threads           列 <repo>/doc/chat/*.md(含 title / link)
 *  GET    /api/:repo/chat/threads/:thread   讀某 thread(?turns=1 另附解析好的 turns)
 *  POST   /api/:repo/chat/threads/:t/rename body {to?} → 手動改名 / 自動命名
 *  DELETE /api/:repo/chat/threads/:thread   刪掉那條對話的檔(還在跑 → 409)
 *  GET    /api/:repo/chat/for-file?path=    某個檔的「預設對話」是哪一條(SPEC §4.2.1)
 *  GET    /api/:repo/chat/jobs/:thread      那輪還在跑嗎
 *  DELETE /api/:repo/chat/jobs/:thread      中斷那輪
 *  GET    /api/chat/engine                  可選的 model / effort(前端 ⚙ 用)
 *  GET    /api/chat/summary                 統一收件匣來源(契約 v1):全部 repo 的串
 *  POST   /api/:repo/chat/threads/:t/seen   Owner 打開 / 看著這條 → seen = now
 *
 * 寫入面收斂(SPEC §2):Chat 只寫 <repo>/doc/chat/,經 path-guard。
 * 紀錄格式:檔首一行 H1 = **顯示標題**(可中文),綁檔的再加一行 link 註記,
 * 之後 human / assistant 輪流 append markdown。見 SPEC §9.3。
 *
 * 檔名 vs 標題:**檔名一律英文 kebab-case slug**(跨工具 / git / URL 都安全),
 * 想看的中文放在檔案第一行 `# 標題` —— 顯示名跟著檔案走(搬移 / clone / 在 Explore
 * 看都還在),不必另存一份 index 去 drift。
 */
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { guard } from '../lib/path-guard.ts';
import { runClaude, MODELS, EFFORTS, type ClaudeRun } from '../lib/claude-p.ts';
import { safeThread, slugify, readH1, setH1, parseGenTitle } from '../lib/chat-title.ts';
import {
  readLink,
  setLink,
  linkSuffix,
  linkedThreadName,
  reslug,
  linkContext,
  mentionedAgents,
  agentContext,
  readPin,
  setPin,
  cleanItemContext,
  itemContext,
  itemTitle,
  relatedThreads,
} from '../lib/chat-link.ts';
import { viaHub } from '../lib/hub-gate.ts';
import { parseTurns, shortText, inboxState, type SummaryTurn } from '../lib/chat-summary.ts';
import { seenStore } from '../lib/chat-seen.ts';
import {
  findBinding,
  boundKeys,
  moveBinding,
  dropBinding,
  pidAlive,
  routeHint,
  decide,
  RELAY_MARK,
  type Binding,
} from '../lib/chat-bind.ts';
import { hcGet, hcSend } from '../lib/hc.ts';
import { HERDR_REPOS, openHerdr } from '../lib/herdr.ts';

const CHAT_DIR = 'doc/chat';
/** 檔頭讀多少就夠拿到 title + link(列表可能幾十個檔,不為兩行把整檔讀進來)。 */
const HEAD_BYTES = 4096;

function nowIso(): string {
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ *
 * job registry —— 「那輪還在跑嗎 / 停得掉嗎」
 *
 * SSE 連線隨 reload 斷掉,但後端那趟 claude -p 還在跑。只靠「檔尾是 Human turn」
 * 去猜(前端的 fallback)看不出是真的在跑還是當掉了,也沒辦法中斷。所以在記憶體
 * 記一份 in-flight 表:開 thread / 重整 / 另一台瀏覽器進來都問得到,也殺得掉。
 * 後端重啟 → 表隨記憶體消失(那支子程序也跟著死)。正常關機(SIGTERM)時 shutdownJobs
 * 先替每輪落一則「後端重啟,已中斷」;被 SIGKILL 等來不及寫的,下一次送出時 repairOrphan 補上。
 * 因為 jobs.delete 在 Assistant turn 落檔「之後」,「檔尾是 Human 且 job=null」= 那輪已經沒了。
 * ------------------------------------------------------------------ */
interface Job {
  state: 'running';
  startedAt: number;
  model?: string;
  effort?: string;
  run: ClaudeRun;
  /** 被 DELETE 中斷過 → 落檔時標「已中斷」,不寫成一則空的 Assistant turn。 */
  aborted?: boolean;
  /** 後端正在關機 → 落檔標「後端重啟,已中斷」。 */
  restarting?: boolean;
  /** 已寫出這輪的 Assistant turn(onEnd 與 shutdownJobs 誰先寫誰算,不重複)。 */
  finalized?: boolean;
  /** 目前收到的輸出(關機時要落檔)。 */
  out: string;
  file: string;
  /** 這輪是 `--resume` 接續終端機的 session(SPEC §4.2.3)→ 接不上時要把原因寫進回覆。 */
  resume?: boolean;
  /** stderr 尾段(接不上 session 時拿來說明原因)。 */
  err?: string;
  code?: number | null;
}
const jobs = new Map<string, Job>();
/** 送進終端機的那一下沒有 claude -p 子程序;佔著 registry 只是擋同一條對話同時再送一則。 */
const NO_RUN: ClaudeRun = { onChunk: () => {}, onError: () => {}, onEnd: () => {}, abort: () => {} };
const jobKey = (repo: string, thread: string) => `${repo}\u0000${thread}`;

/** 對外形狀(不把 run 這個 handle 洩出去)。 */
function jobView(j: Job | undefined) {
  if (!j) return null;
  return { state: j.state, startedAt: j.startedAt, model: j.model ?? null, effort: j.effort ?? null };
}

/** 落檔的 Assistant 內容:被中斷的輪標「已中斷」(沒任何輸出時不留一則空 turn)。 */
function assistantText(text: string, aborted: boolean, why = '已中斷'): string {
  if (!aborted) return text;
  return text.trim() ? `${text}\n\n_(${why})_` : `_(${why},沒有回覆)_`;
}

const RESTART_NOTE = '⚠️ 後端重啟,這輪已中斷';

/** 落這輪的 Assistant turn(只寫一次)。 */
async function finalizeJob(job: Job): Promise<string> {
  let text = job.restarting
    ? assistantText(job.out, true, RESTART_NOTE)
    : assistantText(job.out, !!job.aborted);
  // 接續終端機的 session 卻什麼都沒回(session 檔不在了等)→ 寫明原因,不留一則空的回覆。
  if (job.resume && !job.restarting && !job.aborted && !job.out.trim() && job.code !== 0) {
    const why = (job.err ?? '').trim().split('\n').slice(-1)[0]?.slice(0, 300) ?? '';
    text = `_(⚠️ 接不上終端機的那個 session${why ? `:${why}` : ''}。到終端機重新 /discuss 再綁一次。)_`;
  }
  if (job.finalized) return text;
  job.finalized = true;
  try {
    await fs.appendFile(job.file, `\n## 🤖 Assistant · ${nowIso()}\n\n${text}\n`);
  } catch {
    /* 寫檔失敗不阻斷回應 */
  }
  return text;
}

/** 關機前:替每輪還在跑的落一則「後端重啟,已中斷」(index.ts 的 SIGTERM handler 呼叫)。 */
export async function shutdownJobs(): Promise<void> {
  const all = [...jobs.values()];
  for (const j of all) j.restarting = true;
  await Promise.all(all.map(finalizeJob));
}

/** 檔尾停在 Human turn(且沒有 job)= 上一輪死在後端重啟裡、沒落 Assistant turn → 補一則。 */
export function repairOrphan(raw: string): string | null {
  const heads = [...raw.matchAll(/^## (🧑 (?:Human|You)|🤖 (?:Assistant|Claude))/gm)];
  const last = heads[heads.length - 1];
  if (!last || !last[1].startsWith('🧑')) return null;
  return `\n## 🤖 Assistant · ${nowIso()}\n\n_(${RESTART_NOTE},沒有回覆)_\n`;
}

/**
 * 用 claude -p 分析對話開頭,一次要到兩樣:**中文顯示標題** + **英文 kebab-case slug**。
 * 一次呼叫拿兩個(而非兩次 claude -p)—— 省一趟子程序,且標題與 slug 出自同一次理解。
 * 回傳 `{ title, slug }`;解析不出 slug 時 slug 為空字串(呼叫端據此維持原檔名)。
 */
function genTitle(content: string, cwd: string): Promise<{ title: string; slug: string }> {
  const excerpt = content.slice(0, 1500);
  const prompt =
    '根據下面這段對話的開頭,輸出剛好兩行,不要任何其他文字:\n' +
    '第一行:能代表主題的**繁體中文**標題(10-20 字,不要引號、不要句號)。\n' +
    '第二行:對應的英文檔名 slug(3-6 個英文單字、全小寫、連字號連接 kebab-case,' +
    '不要引號或副檔名)。\n\n' +
    excerpt;
  return new Promise((resolve) => {
    let out = '';
    const run = runClaude(prompt, cwd);
    run.onChunk((t) => (out += t));
    run.onEnd(() => resolve(parseGenTitle(out)));
  });
}

// 上文 context 上限(避免超長 thread 把 prompt 撐爆;取尾端最近的對話)。
const MAX_CTX = 120 * 1024;

/**
 * 把該 thread 先前的紀錄(porthole 的 turn markdown)組成 context,接上最新訊息。
 * claude -p 是 stateless 的一次性呼叫,不帶上文就「沒記憶」→ 這裡把對話餵回去。
 */
function buildContextPrompt(priorRaw: string, latest: string): string {
  let prior = priorRaw.trim();
  if (!prior) return latest; // 新 thread:無上文
  if (prior.length > MAX_CTX) prior = prior.slice(-MAX_CTX); // 只留最近
  const transcript = prior
    .replace(/^\s*##\s*🧑\s*(?:Human|You)\b.*$/gm, '\n[使用者]')
    .replace(/^\s*##\s*🤖\s*(?:Assistant|Claude)\b.*$/gm, '\n[你先前的回覆]')
    .trim();
  return (
    '以下是我們先前的對話紀錄,請延續它、保持脈絡與記憶來回答(不要重複問已知資訊):\n\n' +
    '===== 對話紀錄(舊→新)=====\n' +
    transcript +
    '\n===== 紀錄結束 =====\n\n' +
    '[使用者最新訊息]\n' +
    latest
  );
}

interface ThreadRow {
  name: string;
  mtime: number;
  title: string | null;
  link: string | null;
  /** 檔頭有 Human / Assistant turn。沒有 = 寫進 doc/chat 的筆記等,列表與收件匣都不列。 */
  hasTurns: boolean;
}

// `You` / `Claude` = claude-workbench chat plugin 0.1.0 寫的舊標頭,照樣認(SPEC §9.3)。
const TURN_HEAD = /^## (🧑 (?:Human|You)|🤖 (?:Assistant|Claude))/m;

/** 讀每個 thread 的檔頭,取 title(H1)與 link 註記。讀不到 → 兩者皆 null。 */
async function listThreads(repoRoot: string): Promise<ThreadRow[]> {
  const dir = path.join(repoRoot, CHAT_DIR);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const rows: ThreadRow[] = [];
  for (const n of names) {
    if (!n.endsWith('.md')) continue;
    const file = path.join(dir, n);
    let st;
    try {
      st = await fs.stat(file);
    } catch {
      continue; // 列完之後被刪掉
    }
    let title: string | null = null;
    let link: string | null = null;
    let hasTurns = false;
    try {
      const fh = await fs.open(file, 'r');
      try {
        const buf = Buffer.alloc(HEAD_BYTES);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString('utf8');
        title = readH1(head);
        link = readLink(head);
        hasTurns = TURN_HEAD.test(head);
      } finally {
        await fh.close();
      }
    } catch {
      /* 讀不到檔頭 → 前端退回顯示檔名 */
    }
    rows.push({ name: n.slice(0, -3), mtime: st.mtimeMs, title, link, hasTurns });
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  return rows;
}

/** 收件匣摘要用的解析快取:檔沒變(mtime + size)就不重讀 —— 收件匣 timeout 4 秒,全 repo 掃要快。 */
const summaryCache = new Map<string, { mtime: number; size: number; title: string | null; turns: SummaryTurn[] }>();

async function summaryRow(file: string) {
  const st = await fs.stat(file);
  const hit = summaryCache.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return { ...hit, mtime: st.mtimeMs };
  const md = await fs.readFile(file, 'utf8');
  const row = { mtime: st.mtimeMs, size: st.size, title: readH1(md), turns: parseTurns(md) };
  summaryCache.set(file, row);
  return row;
}

/** basePath 下的 repo(= 可 tag 的 agent),規則同 `GET /api/repos`。 */
async function listRepos(): Promise<string[]> {
  try {
    const entries = await fs.readdir(guard.base, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  } catch {
    return [];
  }
}

/** repo 相對路徑正規化(擋 `..`;真正的邊界仍由 path-guard 把關)。 */
function relPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const rel = raw.replace(/\\/g, '/').replace(/^\.?\/+/, '').trim();
  if (!rel || rel.split('/').some((seg) => seg === '..')) return null;
  return rel;
}

/** 對外的綁定狀態(畫面提示用;只看綁定表 + pid,不問 hc)。session id / pid 不外洩。 */
function bindingView(repo: string, thread: string) {
  const b = findBinding(repo, thread);
  if (!b) return null;
  return { terminal: b.terminal, route: routeHint(b, pidAlive(b.pid)) };
}

/** 綁定的 cwd 必須落在該 repo 內(path-guard);逃出去 → 丟 PathGuardError(403)。 */
function boundCwd(repo: string, b: Binding): string {
  const root = guard.repoRoot(repo);
  return guard.resolveInRepo(repo, path.relative(root, b.cwd) || '.');
}

export default async function chatRoutes(app: FastifyInstance) {
  // ⚙ 可選的 model / effort(白名單;前端只畫下拉,不自己編清單)。
  app.get('/api/chat/engine', async () => ({ engine: 'claude', models: MODELS, efforts: EFFORTS }));

  /**
   * 統一收件匣來源(契約 v1)。唯讀、零 LLM。
   * 列所有 repo 的 doc/chat/*.md 裡有對話的(同對話列表;刪掉的檔自然不列)。任一條出錯就跳過那條,
   * 不讓一個壞檔把整個 porthole 判成 unknown。
   */
  app.get('/api/chat/summary', async (req) => {
    const origin = `${req.protocol}://${req.headers.host ?? `${req.hostname}`}`;
    const rows: { key: string; repo: string; name: string; title: string | null; turns: SummaryTurn[]; updated: string }[] = [];
    for (const repo of await listRepos()) {
      let dir: string;
      let names: string[];
      try {
        dir = guard.resolveInRepo(repo, CHAT_DIR); // 經 path-guard(doc/chat 是 symlink 逃出去 → 不列)
        names = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith('.md')) continue;
        const name = n.slice(0, -3);
        try {
          const r = await summaryRow(path.join(dir, n));
          if (!r.turns.length) continue; // 沒有對話的檔不列(同對話列表)
          const lastAt = r.turns[r.turns.length - 1]?.at;
          const updated = lastAt ?? new Date(r.mtime).toISOString();
          rows.push({ key: `${repo}/${name}`, repo, name, title: r.title, turns: r.turns, updated });
        } catch {
          /* 列完被刪 / 讀不到 → 不列 */
        }
      }
    }
    seenStore.backfill(rows);
    // 綁著終端機 session、而且 session 還開著的對話:檔尾停在 Human 是「等那邊回」,不是死了(§4.2.3)。
    const bound = boundKeys();
    const waiting = (key: string, turns: SummaryTurn[]) => {
      const b = bound.get(key);
      return !!b && turns[turns.length - 1]?.role === 'user' && routeHint(b, pidAlive(b.pid)) !== 'resume';
    };
    const threads = rows.map((r) => {
      const seen = seenStore.get(r.key);
      return {
        id: r.key,
        title: r.title || r.name,
        url: `${origin}/${encodeURIComponent(r.repo)}?thread=${encodeURIComponent(r.name)}#chat`,
        state: inboxState(r.turns, jobs.has(jobKey(r.repo, r.name)) || waiting(r.key, r.turns), r.updated, seen),
        updated_at: r.updated,
        seen_at: seen,
        last: r.turns.slice(-2).map((t) => ({ role: t.role, text: shortText(t.text), at: t.at })),
      };
    });
    threads.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
    return { source: 'porthole', as_of: nowIso(), threads };
  });

  // Owner 在 porthole 打開 / 看著這條 → seen = now(收件匣據此把 awaiting 收掉)。
  app.post<{ Params: { repo: string; thread: string } }>(
    '/api/:repo/chat/threads/:thread/seen',
    async (req) => {
      guard.repoRoot(req.params.repo); // repo 名也過 path-guard
      return { seen_at: seenStore.mark(`${req.params.repo}/${safeThread(req.params.thread)}`) };
    },
  );

  // 只列真的有對話的檔;沒有 turn 的(筆記誤放 doc/chat)在檔案模式照樣看得到。
  // listThreads 本身不濾:改名 / 新名字防撞要看到全部檔。
  app.get<{ Params: { repo: string } }>('/api/:repo/chat/threads', async (req) => ({
    threads: (await listThreads(guard.repoRoot(req.params.repo))).filter((t) => t.hasTurns),
  }));

  /**
   * 某個檔的「預設對話」是哪一條(SPEC §4.2.1)。
   * 以 link 註記為準(權威),註記缺了才退回檔名後綴;都沒有 → 回一個**還不存在**的建議名字
   * (前端照它開新對話,第一次送出才落檔)。
   * `?new=1`:不要找既有的,直接給一個沒被占用的新名字 —— 同一個檔要再開一條時用。
   */
  app.get<{ Params: { repo: string }; Querystring: { path?: string; new?: string } }>(
    '/api/:repo/chat/for-file',
    async (req, reply) => {
      const rel = relPath(req.query.path);
      if (!rel) return reply.code(400).send({ error: 'bad path' });
      const rows = await listThreads(guard.repoRoot(req.params.repo));
      const wantNew = req.query.new === '1';
      if (!wantNew) {
        const byLink = rows.find((r) => r.link === rel);
        if (byLink) return { name: byLink.name, title: byLink.title, exists: true };
        const suf = linkSuffix(rel);
        // 後綴對得上、且沒被別的檔占用(link 註記指到別處)才算是這個檔的
        const bySuffix = rows.find((r) => r.name.endsWith(suf) && (r.link === null || r.link === rel));
        if (bySuffix) return { name: bySuffix.name, title: bySuffix.title, exists: true };
      }
      // 給一個沒被占用的新名字(第一次送出才真的落檔)
      const taken = new Set(rows.map((r) => r.name));
      const base = linkedThreadName(rel);
      let name = base;
      for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
      return { name, title: null, exists: false };
    },
  );

  // agent page 一個項目的多條對話(SPEC §4.2.4):只回 <base> 與 <base>__<n>,不列整個 repo(經 hub 也放行)。
  app.get<{ Params: { repo: string; thread: string } }>(
    '/api/:repo/chat/threads/:thread/related',
    async (req, reply) => {
      const base = req.params.thread;
      if (safeThread(base) !== base) return reply.code(400).send({ error: 'bad thread name' });
      const root = guard.repoRoot(req.params.repo);
      guard.resolveInRepo(req.params.repo, CHAT_DIR); // doc/chat 是 symlink 逃出 repo → 403
      const rows = await listThreads(root);
      return {
        threads: relatedThreads(rows, base).map((r) => ({ name: r.name, title: r.title, mtime: Math.round(r.mtime) })),
      };
    },
  );

  app.get<{ Params: { repo: string; thread: string }; Querystring: { turns?: string } }>(
    '/api/:repo/chat/threads/:thread',
    async (req, reply) => {
      const rel = `${CHAT_DIR}/${safeThread(req.params.thread)}.md`;
      const target = guard.resolveInRepo(req.params.repo, rel);
      try {
        const content = await fs.readFile(target, 'utf8');
        const binding = bindingView(req.params.repo, safeThread(req.params.thread));
        // ?turns=1:外殼(hub)不必自己解析 markdown(role = user / assistant,同收件匣摘要)
        if (req.query.turns === '1') return { content, binding, title: readH1(content), turns: parseTurns(content) };
        return { content, binding };
      } catch {
        return reply.code(404).send({ error: 'thread not found' });
      }
    },
  );

  // 刪對話:只刪 doc/chat/<thread>.md(經 path-guard);那輪還在跑就拒絕,免得 onEnd 又把檔寫回來。
  app.delete<{ Params: { repo: string; thread: string } }>(
    '/api/:repo/chat/threads/:thread',
    async (req, reply) => {
      const name = safeThread(req.params.thread);
      if (jobs.has(jobKey(req.params.repo, name))) return reply.code(409).send({ error: 'thread is running' });
      const target = guard.resolveInRepo(req.params.repo, `${CHAT_DIR}/${name}.md`);
      try {
        await fs.unlink(target);
      } catch {
        return reply.code(404).send({ error: 'thread not found' });
      }
      dropBinding(req.params.repo, name); // 不然終端機那邊的 hook 會把檔又寫回來
      return { ok: true };
    },
  );

  app.get<{ Params: { repo: string; thread: string } }>(
    '/api/:repo/chat/jobs/:thread',
    async (req) => ({ job: jobView(jobs.get(jobKey(req.params.repo, safeThread(req.params.thread)))) }),
  );

  // 中斷:SIGTERM 那支 claude -p。已 append 的 turn 不回捲(SPEC §4.2)。
  app.delete<{ Params: { repo: string; thread: string } }>(
    '/api/:repo/chat/jobs/:thread',
    async (req, reply) => {
      const j = jobs.get(jobKey(req.params.repo, safeThread(req.params.thread)));
      if (!j) return reply.code(404).send({ error: 'no running job' });
      j.aborted = true;
      j.run.abort();
      return { ok: true };
    },
  );

  // 轉 Herdr(SPEC §4.2.5,預設關閉):開一個 herdr 終端機跑 claude,由那個 session 自己 /discuss --thread 綁上這條。
  // porthole 不寫綁定表;同名終端機活著 / 已綁著還開著的 session → 不另開。
  const opening = new Set<string>();
  app.post<{ Params: { repo: string; thread: string }; Body: { context?: unknown; pin?: boolean } }>(
    '/api/:repo/chat/threads/:thread/herdr',
    async (req, reply) => {
      const repo = req.params.repo;
      if (!HERDR_REPOS.length) return reply.code(404).send({ error: '轉 Herdr 沒有打開(PORTHOLE_HERDR_REPOS)', code: 'disabled' });
      if (!HERDR_REPOS.includes(repo)) return reply.code(403).send({ error: `${repo} 不在可轉 Herdr 的名單`, code: 'not-allowed' });
      const thread = safeThread(req.params.thread);
      const cwd = guard.repoRoot(repo); // repo 名過 path-guard;終端機一律開在 repo root
      const file = guard.resolveInRepo(repo, `${CHAT_DIR}/${thread}.md`);
      const key = jobKey(repo, thread);
      if (jobs.has(key)) return reply.code(409).send({ error: '這條對話正在回覆,等它回完再轉', code: 'running' });

      const bind = findBinding(repo, thread);
      if (bind && !bind.ended_at && pidAlive(bind.pid) !== false) {
        return { exists: true, bound: true, terminal: bind.terminal, name: null, placed: true };
      }
      if (opening.has(key)) return reply.code(409).send({ error: '正在開,稍等', code: 'opening' });
      opening.add(key);
      try {
        // 對話檔不在就先建(固定檔名 + 標題),讓 /discuss --thread 有檔可綁。寫入面仍是 doc/chat/。
        let raw: string | null = null;
        try {
          raw = await fs.readFile(file, 'utf8');
        } catch {
          /* 還沒有 */
        }
        const pin = req.body?.pin === true || viaHub(req.headers);
        if (raw === null || (pin && !readPin(raw))) {
          const ctx = cleanItemContext(req.body?.context);
          const title = ctx ? itemTitle(ctx, thread) : thread;
          const next = pin ? setPin(raw ?? '', title) : (raw ?? `# ${title}\n`);
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, next, 'utf8');
        }
        const r = await openHerdr(repo, thread, cwd);
        if (!r.ok) return reply.code(r.code === 'no-hc' ? 503 : 502).send({ error: r.error, code: r.code });
        return { exists: r.exists, bound: false, terminal: r.terminal, name: r.name, placed: r.placed };
      } finally {
        opening.delete(key);
      }
    },
  );

  // thread 改名:body 給 {to} → 手動改名;否則用 claude 分析主題自動命名。寫入面仍鎖 doc/chat/。
  app.post<{ Params: { repo: string; thread: string }; Body: { to?: string } }>(
    '/api/:repo/chat/threads/:thread/rename',
    async (req, reply) => {
      const repo = req.params.repo;
      const oldName = safeThread(req.params.thread);
      const oldFile = guard.resolveInRepo(repo, `${CHAT_DIR}/${oldName}.md`);
      let content: string;
      try {
        content = await fs.readFile(oldFile, 'utf8');
      } catch {
        return reply.code(404).send({ error: 'thread not found' });
      }

      const manual = (req.body?.to ?? '').trim();
      // 自動:claude 一次給中文標題 + 英文 slug。
      // 手動:使用者輸入即標題(可中文);檔名取 `slugify` 的結果(與自動命名同一套 kebab-case)
      // —— 中英混排如「3090 24G 價格走勢」會得到 `3090-24g`,而不是 `safeThread` 把中文逐字
      // 換成底線的 `3090_24G_____`。slug 為空(純中文)→ 檔名維持原樣,只改標題。
      const auto = manual ? null : await genTitle(content, guard.repoRoot(repo));
      const title = manual || auto?.title || '';
      const slug = manual ? slugify(manual) : (auto?.slug ?? '');

      // 標題寫進檔首 H1(先寫,檔名改不改都要有標題)。
      if (title) {
        const next = setH1(content, title);
        if (next !== content) {
          await fs.writeFile(oldFile, next, 'utf8');
          content = next;
        }
      }
      const done = () => ({ name: oldName, title: title || readH1(content), link: readLink(content) });
      if (!slug) return done(); // 只改標題,檔名不動
      if (readPin(content)) return done(); // 固定檔名(外殼的 <view>-<item>):只改標題

      // 綁檔的 thread:只換 `<slug>` 段,`-<file>-<hex12>` 後綴保持不動(SPEC §4.2.1)。
      const link = readLink(content);
      const base = (link && reslug(oldName, link, slug)) || slug;

      // 命名衝突 → 加 -2/-3…;與原名相同則免改。
      let name = base;
      for (let i = 2; ; i++) {
        const candidate = safeThread(name);
        if (candidate === oldName) return done();
        const target = guard.resolveInRepo(repo, `${CHAT_DIR}/${candidate}.md`);
        if (!existsSync(target)) {
          await fs.rename(oldFile, target);
          seenStore.move(`${repo}/${oldName}`, `${repo}/${candidate}`);
          moveBinding(repo, oldName, candidate); // 綁著終端機 session 的 → 綁定跟著搬(§4.2.3)
          return { name: candidate, title: title || readH1(content), link };
        }
        name = `${base}-${i}`;
      }
    },
  );

  app.post<{
    Params: { repo: string };
    Body: {
      thread?: string;
      prompt?: string;
      link?: string;
      model?: string;
      effort?: string;
      pin?: boolean;
      context?: unknown;
    };
  }>('/api/:repo/chat', async (req, reply) => {
    const repo = req.params.repo;
    const prompt = (req.body?.prompt ?? '').trim();
    const thread = safeThread(req.body?.thread ?? 'default');
    if (!prompt) return reply.code(400).send({ error: 'empty prompt' });

    const key = jobKey(repo, thread);
    if (jobs.has(key)) return reply.code(409).send({ error: 'this thread already has a running job' });

    // model / effort 走白名單:argv 不經 shell 已擋掉注入,但也不該把任意字串當 flag 丟給 CLI。
    const model = MODELS.includes(req.body?.model as never) ? req.body?.model : undefined;
    const effort = EFFORTS.includes(req.body?.effort as never) ? req.body?.effort : undefined;
    // 綁檔對話:link = 那個檔的 repo 相對路徑(SPEC §4.2.1)。
    const link = relPath(req.body?.link);
    // agent/View 外殼:項目脈絡 + 固定檔名。經 hub 來的一律固定(外殼靠檔名找回那條)。
    const ctx = cleanItemContext(req.body?.context);
    const pin = req.body?.pin === true || viaHub(req.headers);

    let cwd = guard.repoRoot(repo); // CWD = repo root
    const file = guard.resolveInRepo(repo, `${CHAT_DIR}/${thread}.md`); // 寫入面:只允許 doc/chat/
    await fs.mkdir(path.dirname(file), { recursive: true });

    // 綁了終端機 session 的對話(SPEC §4.2.3):session 還開著 → 送進那個終端機(同一個 agent 回);
    // 已結束 → 下面用 --resume 接續;不能送 → 409,什麼都不寫。
    const bind = findBinding(repo, thread);
    let resume: string | undefined;
    if (bind) {
      cwd = boundCwd(repo, bind); // 逃出 repo → 403
      const alive = pidAlive(bind.pid);
      // session 明確結束了就不必問 hc(那台可能根本沒有 hc)
      const hc = bind.ended_at || alive === false || !bind.terminal ? null : await hcGet(bind.terminal);
      const d = decide(bind, alive, hc);
      if (d.route === 'refuse') return reply.code(409).send({ error: d.error, code: d.code });
      if (d.route === 'terminal') {
        jobs.set(key, { state: 'running', startedAt: Date.now(), run: NO_RUN, out: '', file, finalized: true });
        try {
          const sent = await hcSend(d.terminal, RELAY_MARK + prompt);
          if (!sent.ok) return reply.code(409).send({ error: sent.error, code: sent.code });
          // 送成功才寫 Human turn(終端機那邊的 hook 看到 [porthole] 開頭不會再記一次)。
          await fs.appendFile(file, `\n## 🧑 Human · ${nowIso()}\n\n${prompt}\n`);
        } finally {
          jobs.delete(key);
        }
        return { routed: 'terminal', terminal: d.terminal, queued: d.queued };
      }
      resume = bind.session_id;
    }

    // 取先前對話當 context(在寫入本輪 human turn「之前」讀,故是純粹的上文)。
    let priorRaw = '';
    try {
      priorRaw = await fs.readFile(file, 'utf8');
    } catch {
      /* 新 thread,無上文 */
    }

    // 上一輪沒落 Assistant turn(後端重啟殺掉)→ 先補一則,本輪的 Human 才不會接在 Human 後面。
    // 綁定的對話不補:檔尾的 Human 可能是送進終端機、那邊還沒回完就關了,不是後端重啟。
    const orphan = bind ? null : repairOrphan(priorRaw);
    if (orphan) {
      await fs.appendFile(file, orphan);
      priorRaw += orphan;
    }

    // 綁檔的 thread:確保 link 註記在檔裡(第一次送出時寫進去;檔名只是給人看的)。
    if (link && readLink(priorRaw) !== link) {
      priorRaw = setLink(priorRaw, link);
      await fs.writeFile(file, priorRaw, 'utf8');
    }
    if (pin && !readPin(priorRaw)) {
      priorRaw = setPin(priorRaw, ctx ? itemTitle(ctx, thread) : thread);
      await fs.writeFile(file, priorRaw, 'utf8');
    }

    // 先寫 human turn
    await fs.appendFile(file, `\n## 🧑 Human · ${nowIso()}\n\n${prompt}\n`);

    // SSE headers
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      try {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* client 已斷線 → 這輪照跑,回覆由下面的 appendFile 落檔 */
      }
    };

    let assistant = '';
    // 帶上文:把先前對話 + 最新訊息一起給 claude -p(否則 stateless 沒記憶)。
    // 綁檔的再前綴一段脈絡區塊(開著哪個檔 / 可以改它 / 要回報)。
    // yolo:讓 chat agent 能實際用工具(否則多數功能被權限提示卡住);CWD 受 path-guard。
    // composer 的 `@<repo>` = tag 那個兄弟 repo 的 agent → 補一段 `@x = ../x` 對照,
    // 否則 claude 不知道 @kelp 指的是 CWD 外面哪個目錄。
    const agents = mentionedAgents(prompt, await listRepos(), repo);
    // 接續終端機的 session:它自己記得上文與綁的檔,不再把整條 thread 餵一次。
    // PORTHOLE_RELAY=1 → discuss 的 hook 這輪只推進 cursor、不寫檔(Human / Assistant 由這裡寫)。
    const item = ctx ? itemContext(ctx) : '';
    const full = resume
      ? item + agentContext(agents) + prompt
      : (link ? linkContext(repo, link) : '') + item + agentContext(agents) + buildContextPrompt(priorRaw, prompt);
    const run = runClaude(full, cwd, {
      yolo: true,
      model,
      effort,
      ...(resume ? { resume, env: { PORTHOLE_RELAY: '1' } } : {}),
    });
    const job: Job = { state: 'running', startedAt: Date.now(), model, effort, run, out: '', file, resume: !!resume };
    jobs.set(key, job);

    // **client 斷線不 kill 子程序**:關分頁 / 重整 / 切去別的 thread 都要讓這輪跑完並 append
    // 到檔案(SPEC §4.2「切走那輪不中斷」)。要停就明確打 DELETE /chat/jobs/:thread。
    // 斷線後 reply.raw.write 會失敗 → 吞掉,別讓它炸掉整個 handler(回覆仍會寫進檔案)。

    run.onChunk((text) => {
      assistant += text;
      job.out = assistant;
      send('delta', { text });
    });
    run.onError((text) => {
      job.err = ((job.err ?? '') + text).slice(-2000);
      send('stderr', { text });
    });

    await new Promise<void>((resolve) => {
      run.onEnd(async (code) => {
        job.out = assistant;
        job.code = code;
        const text = await finalizeJob(job);
        jobs.delete(key); // 落檔「之後」才移出 registry(見檔頭 job registry 註解)
        const aborted = !!job.aborted || !!job.restarting;
        send('done', { code, aborted, text });
        try {
          reply.raw.end();
        } catch {
          /* 已斷線 */
        }
        resolve();
      });
    });
    return reply;
  });
}
