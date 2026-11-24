/**
 * 統一收件匣摘要(seamount 的 GET /api/chat/summary,Tide #228 契約 v1)的純函式部分。
 * 零 LLM、唯讀:只看對話檔的 turn 標頭 + job registry + seen 紀錄。
 */

export type InboxState = 'running' | 'error' | 'awaiting' | 'idle';
export interface SummaryTurn {
  role: 'user' | 'assistant';
  text: string;
  at: string | null;
}

/** 收件匣每則只給前幾個字。 */
export const SUMMARY_TEXT_MAX = 80;

/** 後端重啟殺掉的那輪(chat.ts 的 RESTART_NOTE 落檔)→ 算 error。 */
const RESTART_MARK = '⚠️ 後端重啟';

/** 對話檔 → turn 列表(Human → user)。沒有 turn 的檔(例如寫進 doc/chat 的筆記)回 []。 */
export function parseTurns(md: string): SummaryTurn[] {
  const out: SummaryTurn[] = [];
  // `You` / `Claude` = claude-workbench chat plugin 0.1.0 的舊標頭(SPEC §9.3)
  const re = /^## (🧑 (?:Human|You)|🤖 (?:Assistant|Claude))[^\n]*$/gm;
  const heads = [...md.matchAll(re)];
  heads.forEach((m, i) => {
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < heads.length ? (heads[i + 1].index ?? md.length) : md.length;
    const at = /·\s*(\S+)\s*$/.exec(m[0])?.[1] ?? null;
    out.push({
      role: m[1].startsWith('🧑') ? 'user' : 'assistant',
      text: md.slice(start, end).trim(),
      at: at && !Number.isNaN(Date.parse(at)) ? at : null,
    });
  });
  return out;
}

/** 收空白、截 SUMMARY_TEXT_MAX 字(超過補 …)。 */
export function shortText(text: string, n = SUMMARY_TEXT_MAX): string {
  const t = text.split(/\s+/).filter(Boolean).join(' ');
  const chars = [...t];
  return chars.length > n ? chars.slice(0, n).join('') + '…' : t;
}

/**
 * 狀態:running > error > awaiting > idle(契約 v1)。
 *  - error:最後一則是「後端重啟,已中斷」,或檔尾停在 Human 卻沒有 job(那輪死了,不會有回覆)。
 *  - awaiting:最後一則是 assistant,且 Owner 還沒看過(seen 空或早於 updated)。
 */
export function inboxState(
  turns: readonly SummaryTurn[],
  running: boolean,
  updatedAt: string,
  seenAt: string | null,
): InboxState {
  if (running) return 'running';
  const last = turns[turns.length - 1];
  if (!last) return 'idle';
  if (last.role === 'user') return 'error';
  if (last.text.includes(RESTART_MARK)) return 'error';
  if (!seenAt || Date.parse(seenAt) < Date.parse(updatedAt)) return 'awaiting';
  return 'idle';
}
