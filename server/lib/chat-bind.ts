/**
 * chat-bind — 對話 ⇄ 終端機 session 的綁定(SPEC §4.2.3)。
 *
 * 綁定表:`${XDG_STATE_HOME:-~/.local/state}/porthole/bindings/<session_id>.json`,一個 session 一檔。
 * **porthole 只讀**(例外:改名時跟著改 thread、刪對話時刪那筆)。新增綁定、改目標只能由
 * 終端機那邊本機的 `/discuss` 做 —— 這個目錄不在 basePath 內,任何 porthole API 都寫不到(SPEC §2)。
 *
 * 判斷「送去哪」的部分是純函式(好測);碰 fs / 程序的另外放。
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeThread } from './chat-title.ts';
import { stateDir } from './state-dir.ts';

export interface Binding {
  v: 1;
  session_id: string;
  repo: string;
  thread: string;
  /** 綁的檔(repo 相對路徑);沒有 → null。 */
  link: string | null;
  /** 那個 session 的工作目錄(`claude -p --resume` 要在同一個目錄跑)。 */
  cwd: string;
  /** hc 終端機位址(本機,如 `t7`);那邊沒有 hc → null。 */
  terminal: string | null;
  /** 那支 claude 的 pid;抓不到 → null。 */
  pid: number | null;
  created_at: string;
  /** SessionEnd hook 寫的;還開著 → null。 */
  ended_at: string | null;
}

const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 只收本機位址(`t7`、`t5s`);`machine/t7` 不收 —— porthole 不替人跨機送字。 */
const TERMINAL_RE = /^t[0-9a-z]{1,8}$/;

export function bindingsDir(): string {
  return path.join(stateDir(), 'bindings');
}

/** 檔案內容 → Binding;任何一欄不合格就整筆不認(不是「盡量用」:這是要拿去送字的目標)。 */
export function parseBinding(raw: unknown): Binding | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : null);
  const session_id = str('session_id');
  const repo = str('repo');
  const thread = str('thread');
  const cwd = str('cwd');
  if (!session_id || !SESSION_RE.test(session_id)) return null;
  if (!repo || /[/\\\0]/.test(repo) || repo === '.' || repo === '..') return null;
  if (!thread || safeThread(thread) !== thread) return null;
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const terminal = str('terminal');
  if (terminal !== null && !TERMINAL_RE.test(terminal)) return null;
  if (o.terminal !== undefined && o.terminal !== null && terminal === null) return null;
  const pid = typeof o.pid === 'number' && Number.isInteger(o.pid) && o.pid > 1 ? o.pid : null;
  return {
    v: 1,
    session_id,
    repo,
    thread,
    link: str('link'),
    cwd,
    terminal,
    pid,
    created_at: str('created_at') ?? '',
    ended_at: str('ended_at'),
  };
}

/** 同一條對話有多筆(`/clear` 後又綁一次)→ 取還沒結束的;都結束了取最新的。 */
export function pickBinding(all: readonly Binding[], repo: string, thread: string): Binding | null {
  const mine = all.filter((b) => b.repo === repo && b.thread === thread);
  if (!mine.length) return null;
  const newest = (xs: readonly Binding[]) =>
    [...xs].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))[0];
  const open = mine.filter((b) => !b.ended_at);
  return newest(open.length ? open : mine);
}

export type Route = 'terminal' | 'oneway' | 'resume';

/**
 * 畫面提示用的路線(只看綁定表 + pid,不問 hc)。
 * pidAlive:true / false;抓不到 pid → null(當作還開著 —— 寧可拒送,不要兩個 agent 同時回)。
 */
export function routeHint(b: Binding, pidAlive: boolean | null): Route {
  if (b.ended_at || pidAlive === false) return 'resume';
  return b.terminal ? 'terminal' : 'oneway';
}

/** `hc get` 看到的那個終端機(只取判斷要用的欄位)。 */
export interface HcView {
  live: boolean;
  /** `status.app`,例如 `claude-code`;不是 agent → null。 */
  app: string | null;
  /** `status.state`:idle / working / blocked / done。 */
  state: string | null;
  /** 終端機的程式 pid + 前景程式 pid(claude 從終端機裡的 shell 起的話,兩個不一樣)。 */
  pids: number[];
  cwds: string[];
}

export type Decision =
  | { route: 'terminal'; terminal: string; queued: boolean }
  | { route: 'resume' }
  | { route: 'refuse'; code: 'blocked' | 'oneway' | 'mismatch' | 'gone' | 'no-hc'; error: string };

/**
 * 送出時真正的判斷(SPEC §4.2.3)。hc = `hc get` 的結果;'no-hc' = 這台找不到 hc;null = 沒有那個終端機。
 * 原則:**session 可能還開著就絕不 resume**(否則兩個 agent 同時改同一個檔)。
 */
export function decide(b: Binding, pidAlive: boolean | null, hc: HcView | null | 'no-hc'): Decision {
  if (b.ended_at || pidAlive === false) return { route: 'resume' };
  if (!b.terminal) {
    return {
      route: 'refuse',
      code: 'oneway',
      error: '這條對話綁著的終端機沒有 hc,只能單向(終端機 → 這裡)。請到終端機說話;終端機關掉後可以從這裡接續同一個 session。',
    };
  }
  const t = b.terminal;
  if (hc === 'no-hc') {
    return { route: 'refuse', code: 'no-hc', error: `porthole 這邊找不到 hc 指令,沒辦法把訊息送進終端機 ${t}。` };
  }
  if (!hc || !hc.live) {
    // 終端機不在了。pid 抓不到時只能信 hc:沒有那個終端機 = session 沒人開著 → 接續。
    if (pidAlive === null) return { route: 'resume' };
    return {
      route: 'refuse',
      code: 'gone',
      error: `終端機 ${t} 不見了,但那個 session 的程序還在跑,不能另開一個 agent 接話。到那個終端機重新 /discuss,或把它關掉。`,
    };
  }
  // 驗身:pid 登記過就比 pid(最準);沒登記才退回比 cwd。
  const same = b.pid !== null ? hc.pids.includes(b.pid) : hc.cwds.includes(b.cwd);
  if (hc.app !== 'claude-code' || !same) {
    return {
      route: 'refuse',
      code: 'mismatch',
      error: `終端機 ${t} 現在跑的不是這條對話綁的那個 session(程式換過了),不送。到那個終端機重新 /discuss。`,
    };
  }
  if (hc.state === 'blocked') {
    return {
      route: 'refuse',
      code: 'blocked',
      error: `拒送:終端機 ${t} 停在權限對話框,要有人去那邊回答。porthole 不會替你按掉它。`,
    };
  }
  return { route: 'terminal', terminal: t, queued: hc.state === 'working' };
}

/** 送進終端機的文字前綴;終端機那邊的 hook 看到就不再記一次(去重)。 */
export const RELAY_MARK = '[porthole] ';

/* ---------------------------- fs / 程序 ---------------------------- */

function readAll(): { file: string; b: Binding }[] {
  const dir = bindingsDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: { file: string; b: Binding }[] = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const file = path.join(dir, n);
    try {
      const b = parseBinding(JSON.parse(fs.readFileSync(file, 'utf8')));
      // 檔名就是 session id;對不上的不認(有人手改過)。
      if (b && `${b.session_id}.json` === n) out.push({ file, b });
    } catch {
      /* 壞檔跳過 */
    }
  }
  return out;
}

export function findBinding(repo: string, thread: string): Binding | null {
  return pickBinding(
    readAll().map((x) => x.b),
    repo,
    thread,
  );
}

/** 有哪些對話綁著(收件匣一次掃全部用)。key = `<repo>/<thread>`。 */
export function boundKeys(): Map<string, Binding> {
  const all = readAll().map((x) => x.b);
  const out = new Map<string, Binding>();
  for (const b of all) {
    const key = `${b.repo}/${b.thread}`;
    if (!out.has(key)) {
      const pick = pickBinding(all, b.repo, b.thread);
      if (pick) out.set(key, pick);
    }
  }
  return out;
}

/** 對話改名 → 那幾筆的 thread 跟著改(只動 thread 欄,其餘原樣寫回,含 hook 的 cursor)。 */
export function moveBinding(repo: string, from: string, to: string): void {
  for (const { file, b } of readAll()) {
    if (b.repo !== repo || b.thread !== from) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      raw.thread = to;
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(raw, null, 2));
      fs.renameSync(tmp, file);
    } catch {
      /* 改不到就算了:下次 /discuss 會重綁 */
    }
  }
}

/** 對話被刪 → 綁定也刪(否則終端機那邊的 hook 會把檔又寫回來)。 */
export function dropBinding(repo: string, thread: string): void {
  for (const { file, b } of readAll()) {
    if (b.repo === repo && b.thread === thread) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* 已不在 */
      }
    }
  }
}

/** 那支程序還在嗎。pid 沒登記 → null。Linux 另看 cmdline 含 claude(防 pid 被別的程式撿走)。 */
export function pidAlive(pid: number | null): boolean | null {
  if (pid === null) return null;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  try {
    // 只看前兩個 argv:`claude …` 或 `node …/claude…`。整串找會誤中「某支程式的參數裡有 .claude/ 路徑」。
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return argv.slice(0, 2).some((a) => a.includes('claude'));
  } catch {
    return true; // 沒有 /proc(macOS)→ 只能信 kill(0)
  }
}
