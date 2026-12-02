/**
 * 經 hub(反向代理)進來的請求只放行「agent/View 外殼右邊的對話」那幾支(SPEC §2、§4.2.4)。
 *
 * 為什麼要擋:hub 上還有別的服務與各 repo 自己寫的頁面。porthole 整包掛在 hub 上,跟那些頁面
 * 同源的 JS 就能讀寫所有 repo 的檔、在任何 repo 起 claude -p(SPEC §2「repo 的 HTML 不得與
 * porthole 同源」)。所以經 hub 來的請求(hub 一律加 X-Forwarded-Prefix,且不轉送 client 自帶的
 * x-forwarded-*)只認對話 API + 白名單 repo,其餘 403。直連(沒有這個 header)照舊。
 */

/** 外殼能對話的 repo,`.env` 的 `PORTHOLE_HUB_REPOS`(逗號分隔)。沒設 = 經 hub 一律不放行。 */
export const HUB_REPOS: readonly string[] = (process.env.PORTHOLE_HUB_REPOS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export function viaHub(headers: Record<string, string | string[] | undefined>): boolean {
  return headers['x-forwarded-prefix'] !== undefined;
}

const ROUTES: readonly { method: string; re: RegExp }[] = [
  { method: 'POST', re: /^\/api\/([^/]+)\/chat$/ }, // 送出(SSE)
  { method: 'GET', re: /^\/api\/([^/]+)\/chat\/threads\/[^/]+$/ }, // 讀那條
  { method: 'GET', re: /^\/api\/([^/]+)\/chat\/threads\/[^/]+\/related$/ }, // 同一項目的多條對話
  { method: 'POST', re: /^\/api\/([^/]+)\/chat\/threads\/[^/]+\/seen$/ }, // 看過
  { method: 'GET', re: /^\/api\/([^/]+)\/chat\/jobs\/[^/]+$/ }, // 還在跑嗎
  { method: 'DELETE', re: /^\/api\/([^/]+)\/chat\/jobs\/[^/]+$/ }, // 中斷
  { method: 'POST', re: /^\/api\/([^/]+)\/chat\/threads\/[^/]+\/herdr$/ }, // 轉 Herdr(另受 PORTHOLE_HERDR_REPOS 管)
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
