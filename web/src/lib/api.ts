/**
 * api client — 對 Fastify 後端的薄封裝。
 * repo 走 URL path 第一段;API 路徑 /api/:repo/...
 */

export interface TreeItem {
  name: string;
  path: string;
  type: 'dir' | 'file';
  mtime?: number; // 修改時間(ms);僅帶 stat 時有
  size?: number; // 檔案大小(bytes);dir 無,僅帶 stat 時有
}

export interface SearchMatch {
  line: number; // 1-based
  col: number; // 命中在片段內的起始 index
  len: number; // 命中長度
  text: string; // 該行片段(過長則開窗 + 前綴 …)
}
export interface SearchFile {
  path: string;
  matches: SearchMatch[];
  /** 路徑(含檔名)符合查詢。 */
  name?: boolean;
}

export interface ThreadMeta {
  name: string;
  mtime: number;
  /** 顯示標題 = 檔首 H1(可中文);舊檔沒有 → null,顯示時退回 name。 */
  title?: string | null;
  /** 綁的檔(repo 相對路徑,來自檔內 `<!-- porthole:link -->`);沒綁 → null。 */
  link?: string | null;
}

/** 那一輪 claude -p 還在跑嗎(後端 job registry;後端重啟過 → null)。 */
export interface ChatJob {
  state: 'running';
  startedAt: number;
  model: string | null;
  effort: string | null;
}

/** 存檔被後端 409 擋下:磁碟上的版本不是你讀到的那一版(SPEC §4.1 存檔衝突)。 */
export class SaveConflictError extends Error {
  /** 磁碟上現在的版本;檔被刪了 → null。 */
  readonly rev: string | null;
  constructor(msg: string, rev: string | null) {
    super(msg);
    this.name = 'SaveConflictError';
    this.rev = rev;
  }
}

/** 對話綁的終端機 session(SPEC §4.2.3);route = 現在送出會走哪條路。 */
export interface ChatBinding {
  terminal: string | null;
  route: 'terminal' | 'oneway' | 'resume';
}

async function jget<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) {
    const body = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${r.status}`);
  }
  return (await r.json()) as T;
}

export const api = {
  repos: () => jget<{ base: string; repos: string[] }>('/api/repos'),

  tree: (repo: string, path = '.', stat = false) =>
    jget<{ items: TreeItem[] }>(
      `/api/${repo}/tree?path=${encodeURIComponent(path)}${stat ? '&stat=1' : ''}`,
    ),

  file: (repo: string, path: string) =>
    jget<{ content: string; markdown: boolean; ext: string; rev: string }>(
      `/api/${repo}/file?path=${encodeURIComponent(path)}`,
    ),

  /** 只問版本戳(輪詢「檔被別人改了嗎」);檔不在 → null。 */
  fileRev: (repo: string, path: string) =>
    jget<{ rev: string | null }>(`/api/${repo}/file/rev?path=${encodeURIComponent(path)}`),

  /** 跨檔內容搜尋(find in files);path-guard 在後端把關。 */
  search: (
    repo: string,
    q: string,
    opts: { regex?: boolean; caseSensitive?: boolean } = {},
  ) =>
    jget<{ results: SearchFile[]; truncated: boolean }>(
      `/api/${encodeURIComponent(repo)}/search?q=${encodeURIComponent(q)}` +
        `${opts.regex ? '&regex=1' : ''}${opts.caseSensitive ? '&case=1' : ''}`,
    ),

  /** 原始位元組 URL(圖片 <img src> 用);path-guard 在後端把關。 */
  rawUrl: (repo: string, path: string) =>
    `/api/${encodeURIComponent(repo)}/raw?path=${encodeURIComponent(path)}`,

  /**
   * HTML 原型執行網址(可分享):`/run/<repo>/<路徑>`。後端一律帶 CSP sandbox → opaque origin,
   * 碰不到 porthole 的 /api(SPEC §2)。路徑式,原型裡的相對引用照樣解析。
   */
  runUrl: (repo: string, path: string) =>
    `/run/${encodeURIComponent(repo)}/${path.split('/').map(encodeURIComponent).join('/')}`,

  /** 下載 URL(attachment,帶檔名);給 <a download> 觸發瀏覽器下載。 */
  downloadUrl: (repo: string, path: string) =>
    `/api/${encodeURIComponent(repo)}/raw?path=${encodeURIComponent(path)}&download=1`,

  writeFile: async (
    repo: string,
    path: string,
    content: string,
    encoding: 'utf8' | 'base64' = 'utf8',
    /** base = 上次讀到的 rev(新檔給 '');不給 = 不檢查衝突。force = 使用者選了強制覆蓋。 */
    opts: { base?: string; force?: boolean } = {},
  ): Promise<{ rev: string }> => {
    const r = await fetch(`/api/${repo}/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content, encoding, ...opts }),
    });
    if (!r.ok) {
      const b = (await r.json().catch(() => ({}))) as { error?: string; code?: string; rev?: string | null };
      if (r.status === 409 && b.code === 'conflict') throw new SaveConflictError(b.error ?? 'conflict', b.rev ?? null);
      throw new Error(b.error ?? `HTTP ${r.status}`);
    }
    return (await r.json()) as { rev: string };
  },

  makeDir: async (repo: string, path: string) => {
    const r = await fetch(`/api/${repo}/dir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (!r.ok) {
      const b = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Error(b.error ?? `HTTP ${r.status}`);
    }
  },

  deletePath: async (repo: string, path: string) => {
    const r = await fetch(`/api/${repo}/fs?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
    if (!r.ok) {
      const b = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Error(b.error ?? `HTTP ${r.status}`);
    }
  },

  renamePath: async (repo: string, from: string, to: string) => {
    const r = await fetch(`/api/${repo}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    });
    if (!r.ok) {
      const b = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Error(b.error ?? `HTTP ${r.status}`);
    }
  },

  threads: (repo: string) => jget<{ threads: ThreadMeta[] }>(`/api/${repo}/chat/threads`),

  thread: (repo: string, name: string) =>
    jget<{ content: string; binding?: ChatBinding | null }>(
      `/api/${repo}/chat/threads/${encodeURIComponent(name)}`,
    ),

  /** to 有給 → 手動改名;否則 claude 依主題自動命名(中文標題 + 英文 slug)。
   *  回傳實際採用的檔名(可能加 -2 防衝突)與顯示標題;純中文輸入只改標題、檔名不動。
   *  綁檔的 thread 只換 `<slug>` 段,`-<file>-<hex12>` 後綴不動。 */
  renameThread: async (repo: string, name: string, to?: string) => {
    const r = await fetch(`/api/${repo}/chat/threads/${encodeURIComponent(name)}/rename`, {
      method: 'POST',
      headers: to ? { 'Content-Type': 'application/json' } : undefined,
      body: to ? JSON.stringify({ to }) : undefined,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()) as { name: string; title?: string | null; link?: string | null };
  },

  /** Owner 看著這條 → seen = now(seamount 統一收件匣的 awaiting 據此收掉)。失敗不重要,吞掉。 */
  markSeen: (repo: string, name: string) => {
    void fetch(`/api/${repo}/chat/threads/${encodeURIComponent(name)}/seen`, { method: 'POST' }).catch(() => {});
  },

  /** 刪掉那條對話的檔(還在跑 → 409)。 */
  deleteThread: async (repo: string, name: string) => {
    const r = await fetch(`/api/${repo}/chat/threads/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (!r.ok) {
      const b = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Error(b.error ?? `HTTP ${r.status}`);
    }
  },

  /** 某個檔的預設對話是哪一條(SPEC §4.2.1)。exists=false → 名字是建議值,還沒落檔。
   *  fresh=true:不要找既有的,給一個沒被占用的新名字(同一個檔要再開一條)。 */
  threadForFile: (repo: string, path: string, fresh = false) =>
    jget<{ name: string; title: string | null; exists: boolean }>(
      `/api/${encodeURIComponent(repo)}/chat/for-file?path=${encodeURIComponent(path)}${
        fresh ? '&new=1' : ''
      }`,
    ),

  /** 那輪還在跑嗎。 */
  chatJob: (repo: string, thread: string) =>
    jget<{ job: ChatJob | null }>(`/api/${repo}/chat/jobs/${encodeURIComponent(thread)}`),

  /** 中斷那輪(SIGTERM 那支 claude -p;已寫出的 turn 不回捲)。 */
  cancelChat: async (repo: string, thread: string) => {
    const r = await fetch(`/api/${repo}/chat/jobs/${encodeURIComponent(thread)}`, {
      method: 'DELETE',
    });
    if (!r.ok) {
      const b = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Error(b.error ?? `HTTP ${r.status}`);
    }
  },

  /** ⚙ 下拉的選項(model / effort 白名單由後端給,前端不自己編)。 */
  chatEngine: () =>
    jget<{ engine: string; models: string[]; efforts: string[] }>('/api/chat/engine'),
};
