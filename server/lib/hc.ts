/**
 * hc — herdr-core 的兩個動作(SPEC §2「2026-11-24 開回一條窄路」/ §4.2.3)。
 *
 * 這裡**只有 `get` 與 `send`**。不 `keys`、不 `read`、不 `kill`,也不帶 `--force`
 * (那會替人回答權限對話框)。argv 直接 spawn、不經 shell;目標位址由 chat-bind 驗過格式。
 * 唯一的 `run`(轉 Herdr,預設關閉)在 herdr.ts,共用這裡的 `runHc` / `hcEnv`(SPEC §4.2.5)。
 */
import { spawn } from 'node:child_process';
import type { HcView } from './chat-bind.ts';

const HC_BIN = process.env.HC_BIN || 'hc';
/** hc send 會等別人打到一半的草稿(預設最多 60 秒)→ 留一點餘裕。 */
const SEND_TIMEOUT_MS = 90_000;
const GET_TIMEOUT_MS = 8_000;

export interface Ran {
  code: number | null;
  out: string;
  err: string;
  /** 找不到 hc 這支程式。 */
  missing: boolean;
}

const DROP = new Set(['TMUX', 'CLAUDECODE', 'HC_TERMINAL_ID', 'HC_SCOPE']);
/** 看起來像密鑰的環境變數名(porthole 自己的密鑰不帶給 hc)。 */
const SECRET_RE = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|COOKIE|^ANTHROPIC_/i;

/**
 * hc 子程序的環境:拿掉 TMUX / CLAUDECODE / HC_TERMINAL_ID / HC_SCOPE(不讓 hc 以為自己在某個 agent 的終端機裡,
 * parent 關係會亂)與看起來像密鑰的變數。
 */
export function hcEnv(src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    if (DROP.has(k) || SECRET_RE.test(k)) continue;
    env[k] = v;
  }
  return env;
}

export function runHc(args: string[], timeoutMs: number, stdin?: string): Promise<Ran> {
  return new Promise((resolve) => {
    const env = hcEnv();
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: Ran) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(HC_BIN, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(stdin ?? '');
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ code: null, out, err: err || 'hc timed out', missing: false });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.on('data', (d: string) => (err += d));
    child.on('error', (e: NodeJS.ErrnoException) =>
      finish({ code: null, out, err: String(e), missing: e.code === 'ENOENT' }),
    );
    child.on('close', (code) => finish({ code, out, err, missing: false }));
  });
}

/** `hc get <t> --json` → 判斷要用的欄位。沒有那個終端機 → null;找不到 hc → 'no-hc'。 */
export async function hcGet(terminal: string): Promise<HcView | null | 'no-hc'> {
  const r = await runHc(['get', '--json', terminal], GET_TIMEOUT_MS);
  if (r.missing) return 'no-hc';
  if (r.code !== 0) return null;
  try {
    const d = JSON.parse(r.out) as {
      state?: string;
      pid?: number;
      cwd?: string;
      status?: { app?: string; state?: string } | null;
      foreground?: { pid?: number; cwd?: string } | null;
    };
    return {
      live: d.state === 'live',
      app: d.status?.app ?? null,
      state: d.status?.state ?? null,
      pids: [d.pid, d.foreground?.pid].filter((x): x is number => typeof x === 'number'),
      cwds: [d.cwd, d.foreground?.cwd].filter((x): x is string => typeof x === 'string'),
    };
  } catch {
    return null;
  }
}

export type SendResult = { ok: true } | { ok: false; code: 'blocked' | 'gone' | 'failed'; error: string };

/** `hc send <t> <text>`:貼上 + Enter。exit 9 = blocked(hc 自己也會擋),3 = 沒有那個終端機。 */
export async function hcSend(terminal: string, text: string): Promise<SendResult> {
  const r = await runHc(['send', '--json', '--', terminal, text], SEND_TIMEOUT_MS);
  if (r.code === 0) return { ok: true };
  if (r.code === 9) return { ok: false, code: 'blocked', error: `拒送:終端機 ${terminal} 停在權限對話框,要有人去那邊回答。` };
  if (r.code === 3) return { ok: false, code: 'gone', error: `終端機 ${terminal} 不見了。` };
  const why = (r.err || r.out).trim().split('\n').slice(-1)[0] ?? '';
  return { ok: false, code: 'failed', error: `hc send 失敗(${r.code ?? 'timeout'})${why ? `:${why.slice(0, 200)}` : ''}` };
}
