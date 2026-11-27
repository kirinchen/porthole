/**
 * 8443 hub(seamount/hub)代理進來的請求只放行「外殼右邊的對話」那幾支(Tide #298)。
 *
 * 為什麼要擋:hub 的 agent/View 外殼與各 agent 的 View iframe 都在 8443 同一個 origin,
 * View 是各 repo 自己寫的 HTML/JS(沒 sandbox)。porthole 整包掛上 8443 = 那些 JS 跟
 * porthole 同源,能讀寫所有 repo 的檔、在任何 repo 起 claude -p(SPEC §2「repo 的 HTML 不得與
 * porthole 同源」)。所以經 hub 來的請求(hub 一律加 X-Forwarded-Prefix,且不轉送 client 自帶的
 * x-forwarded-*)只認對話 API + 白名單 repo,其餘 403。tailnet 直連(沒有這個 header)照舊。
 */

/** 外殼能對話的 repo(agent 名 → repo 名由外殼對照:foghorn → foghorn、aura → aura-stream)。 */
export const HUB_REPOS: readonly string[] = (process.env.PORTHOLE_HUB_REPOS ?? 'foghorn,aura-stream')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export function viaHub(headers: Record<string, string | string[] | undefined>): boolean {
  return headers['x-forwarded-prefix'] !== undefined;
}

const ROUTES: readonly { method: string; re: RegExp }[] = [
  { method: 'POST', re: /^\/api\/([^/]+)\/chat$/ }, // 送出(SSE)
  { method: 'GET', re: /^\/api\/([^/]+)\/chat\/threads\/[^/]+$/ }, // 讀那條
  { method: 'POST', re: /^\/api\/([^/]+)\/chat\/threads\/[^/]+\/seen$/ }, // 看過
  { method: 'GET', re: /^\/api\/([^/]+)\/chat\/jobs\/[^/]+$/ }, // 還在跑嗎
  { method: 'DELETE', re: /^\/api\/([^/]+)\/chat\/jobs\/[^/]+$/ }, // 中斷
];

/** 經 hub 的這個請求放不放行。url 是 hub 去掉前綴後的 path(可帶 query)。 */
export function hubAllowed(method: string, url: string, repos: readonly string[] = HUB_REPOS): boolean {
  const pathname = url.split('?')[0];
  const m = method === 'HEAD' ? 'GET' : method;
  for (const r of ROUTES) {
    if (r.method !== m) continue;
    const hit = r.re.exec(pathname);
    if (!hit) continue;
    let repo: string;
    try {
      repo = decodeURIComponent(hit[1]);
    } catch {
      return false;
    }
    return repos.includes(repo);
  }
  return false;
}
