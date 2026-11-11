/**
 * seen 紀錄:Owner 在 porthole 打開某條對話的時間(收件匣的 awaiting 判斷用)。
 * 存 porthole 自己的 state 目錄(~/.local/state/porthole/seen.json),不寫進任何 repo。
 * key = "<repo>/<thread>"。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
  'porthole',
  'seen.json',
);

let cache: Record<string, string> | null = null;
/** 檔案不存在 = 第一次上線 → 呼叫端把現有的串全補成已讀(不洪水)。 */
let fresh = false;

function load(): Record<string, string> {
  if (cache) return cache;
  try {
    const d: unknown = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    cache = d && typeof d === 'object' ? (d as Record<string, string>) : {};
  } catch {
    cache = {};
    fresh = !fs.existsSync(FILE);
  }
  return cache;
}

function save(): void {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache ?? {}, null, 1));
  fs.renameSync(tmp, FILE);
}

export const seenStore = {
  get(key: string): string | null {
    return load()[key] ?? null;
  },
  mark(key: string, at = new Date().toISOString()): string {
    load()[key] = at;
    save();
    return at;
  },
  /** 改名:seen 跟著搬。 */
  move(from: string, to: string): void {
    const m = load();
    if (!(from in m)) return;
    m[to] = m[from];
    delete m[from];
    save();
  },
  /** 第一次上線:沒有紀錄的串一次補成 seen = updated(視為已讀)。之後新串照常 null。 */
  backfill(rows: readonly { key: string; updated: string }[]): void {
    const m = load();
    if (!fresh) return;
    for (const r of rows) if (!(r.key in m)) m[r.key] = r.updated;
    fresh = false;
    save();
  },
};
