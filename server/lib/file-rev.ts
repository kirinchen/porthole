/**
 * file-rev — 檔案內容的版本戳(存檔衝突檢查用,SPEC §4.1「存檔衝突」)。
 * 用內容雜湊而不是 mtime:同樣內容重寫一次不該算「被改過」。
 */
import { createHash } from 'node:crypto';

export function fileRev(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

/**
 * 寫入前的衝突判斷(純函式)。
 *  - base 沒給(undefined)→ 不檢查(舊行為:上傳、貼圖等「就是要寫」的呼叫)。
 *  - base = ''   → 呼叫端以為這是新檔;磁碟上已經有 → 衝突。
 *  - base = 版本戳 → 磁碟上的版本不一樣(或檔被刪了)→ 衝突。
 * current = 磁碟上現在的版本戳;檔不存在 → null。
 */
export function writeConflict(base: string | undefined, current: string | null): boolean {
  if (base === undefined) return false;
  if (base === '') return current !== null;
  return current !== base;
}
