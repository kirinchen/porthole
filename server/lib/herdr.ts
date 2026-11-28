/**
 * 轉 Herdr —— 把一條對話交給一個看得到、接得手的終端機 agent(SPEC §4.2.5)。
 *
 * 在 repo root 用 `hc run` 開一個 herdr terminal 跑互動式 claude,第一句是
 * `/discuss:discuss --thread <thread>`(指令名可用 `PORTHOLE_HERDR_DISCUSS` 換):由**那個 session 自己**把這條對話綁上去(綁定表仍然只有終端機那邊寫,
 * SPEC §2)。綁好之後網頁送的話照 §4.2.3 走 `hc send`。
 *
 * 邊界(全部靠 code):
 *  - 預設關閉:`.env` 的 `PORTHOLE_HERDR_REPOS` 沒設 → 404;只開名單裡的 repo。
 *  - 只開新的:同名 terminal 還活著就不碰它(回 exists)。這裡只有 `run` / `get` / `connect`(排版),
 *    沒有 kill 類指令,不帶 `--force`、不帶 `--dangerously-skip-permissions`(那個 agent 要權限會停下來等人)。
 *  - argv 直接 spawn、不經 shell;terminal 名、cwd 由 porthole 算(cwd 經 path-guard),瀏覽器決定不了。
 *  - 子程序環境照 hc.ts 的 `hcEnv`(剝 TMUX / CLAUDECODE / 密鑰)。
 */
import { createHash, randomBytes } from 'node:crypto';
import { runHc } from './hc.ts';

/** 可以轉 Herdr 的 repo(`.env`,逗號分隔)。沒設 = 整個功能關著。 */
export const HERDR_REPOS: readonly string[] = (process.env.PORTHOLE_HERDR_REPOS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/** 終端機裡跑的 claude(預設 PATH 上的;程式的環境來自 herdr-core,不是 porthole)。 */
const CLAUDE = process.env.PORTHOLE_HERDR_CLAUDE || 'claude';
/**
 * 綁對話用的 slash 指令(plugin 指令的全名;裝法不同名字可能不同 → `.env` 可換)。
 * 只收一個 `/名字` token,不合格就用預設 —— 這是要交給 agent 執行的第一句,不收任意字串。
 */
export function discussCommand(raw = process.env.PORTHOLE_HERDR_DISCUSS): string {
  return raw && /^\/[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)?$/.test(raw) ? raw : '/discuss:discuss';
}
const DISCUSS = discussCommand();
const RUN_TIMEOUT_MS = 20_000;
const RPC_TIMEOUT_MS = 8_000;

/**
 * terminal 名(純函式):`ph-<thread 前段>-<repo+thread 的 6 碼雜湊>`。
 * hc 只收 1–32 個 `a-z 0-9 - _`;雜湊讓截短後不同對話也不撞名,同一條對話永遠同一個名字(才擋得住重複開)。
 */
export function herdrName(repo: string, thread: string): string {
  const slug = thread.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 20).replace(/[-_]+$/, '') || 'chat';
  const h = createHash('sha1').update(`${repo}/${thread}`).digest('hex').slice(0, 6);
  return `ph-${slug}-${h}`;
}

/** `hc run` 的參數(純函式;`hc` 的旗標一定在 `--` 前,否則會變成 claude 的參數)。 */
export function herdrRunArgs(name: string, cwd: string, thread: string, claude = CLAUDE, discuss = DISCUSS): string[] {
  return ['run', '--bg', '--no-parent', '--name', name, '--cwd', cwd, '--json', '--', claude, `${discuss} --thread ${thread}`];
}

/** Herdr App 側邊欄的 Tab 名:對話名(太長截掉)。 */
export const herdrTabName = (thread: string) => (thread.length > 24 ? `${thread.slice(0, 23)}…` : thread);

/* ------------------------- Herdr App 排版(core 文件 herdr-app) ------------------------- */

type Json = Record<string, unknown>;
interface AppTab {
  id: string;
  name: string;
  root: Json;
}
export interface AppSpace {
  id: string;
  name: string;
  folder?: string;
  tabs: AppTab[];
  [k: string]: unknown;
}

const newId = (prefix: string) => prefix + randomBytes(16).toString('hex');

function placedTerminals(node: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((v) => placedTerminals(v, acc));
  else if (node && typeof node === 'object') {
    const t = ((node as Json).content as Json | undefined)?.terminal;
    if (typeof t === 'string') acc.add(t);
    Object.values(node as Json).forEach((v) => placedTerminals(v, acc));
  }
  return acc;
}

/**
 * 把 terminal 放進排版(純函式;同 Tide 看板的「轉 Herdr」):folder = cwd 的 Space 加一個 Tab,
 * 沒有就建 Space。已經在排版裡 → null(不必寫)。只加,不刪、不重排既有排版。
 */
export function placeInLayout(
  spaces: AppSpace[],
  t: { address: string; name: string; cwd: string },
  id: (prefix: string) => string = newId,
): AppSpace[] | null {
  if (placedTerminals(spaces).has(t.address)) return null;
  const tabId = id('tb');
  const tab: AppTab = {
    id: tabId,
    name: t.name,
    root: { id: tabId, type: 'row', children: [{ id: id('pd'), type: 'block', content: { terminal: t.address } }] },
  };
  const i = spaces.findIndex((s) => s.folder === t.cwd);
  if (i >= 0) return spaces.map((s, j) => (j === i ? { ...s, tabs: [...(s.tabs ?? []), tab] } : s));
  const last = t.cwd.split('/').filter(Boolean).pop();
  return [...spaces, { id: id('sp'), name: last || t.cwd, folder: t.cwd, tabs: [tab] }];
}

async function hcRpc(method: string, params: Json): Promise<Json> {
  const r = await runHc(['connect'], RPC_TIMEOUT_MS, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
  const res = JSON.parse(r.out.split('\n')[0]) as { result?: Json; error?: unknown };
  if (res.error) throw new Error(`${method}: ${JSON.stringify(res.error)}`);
  return res.result ?? {};
}

/** 寫進 Herdr App 排版。doc.set 帶版本,App 同時在改會衝突 → 重讀重試。失敗回 false,不丟。 */
async function placeInApp(t: { address: string; name: string; cwd: string }): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const cur = await hcRpc('doc.get', { name: 'herdr-app' });
      const value = (cur.value ?? {}) as Json;
      const next = placeInLayout((value.spaces ?? []) as AppSpace[], t);
      if (!next) return true;
      await hcRpc('doc.set', { name: 'herdr-app', value: { ...value, spaces: next }, version: cur.version });
      return true;
    } catch {
      /* 版本衝突或 core 忙:再試 */
    }
  }
  return false;
}

/* ------------------------------------ 開 ------------------------------------ */

export type OpenResult =
  | { ok: true; name: string; terminal: string; exists: boolean; placed: boolean }
  | { ok: false; code: 'no-hc' | 'failed'; error: string };

/** 同名還活著 → 不碰,回 exists;否則 `hc run` 開一個,再寫進 App 排版。 */
export async function openHerdr(repo: string, thread: string, cwd: string): Promise<OpenResult> {
  const name = herdrName(repo, thread);
  const got = await runHc(['get', '--json', name], RPC_TIMEOUT_MS);
  if (got.missing) return { ok: false, code: 'no-hc', error: 'porthole 這邊找不到 hc 指令,沒辦法開 Herdr 終端機。' };
  if (got.code === 0) {
    try {
      const d = JSON.parse(got.out) as { state?: string; address?: string };
      if (d.state === 'live') return { ok: true, name, terminal: d.address ?? name, exists: true, placed: true };
    } catch {
      /* 讀不懂當作沒有 */
    }
  }
  const r = await runHc(herdrRunArgs(name, cwd, thread), RUN_TIMEOUT_MS);
  if (r.missing) return { ok: false, code: 'no-hc', error: 'porthole 這邊找不到 hc 指令,沒辦法開 Herdr 終端機。' };
  if (r.code !== 0) {
    const why = (r.err || r.out).trim().split('\n').slice(-1)[0] ?? '';
    return { ok: false, code: 'failed', error: `hc run 失敗(${r.code ?? 'timeout'})${why ? `:${why.slice(0, 200)}` : ''}` };
  }
  let terminal = name;
  try {
    terminal = (JSON.parse(r.out) as { address?: string }).address ?? name;
  } catch {
    /* 開成功但輸出不是 JSON:用名字 */
  }
  const placed = await placeInApp({ address: terminal, name: herdrTabName(thread), cwd });
  return { ok: true, name, terminal, exists: false, placed };
}
