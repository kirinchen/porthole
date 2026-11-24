/** porthole 自己的 state 目錄(不在任何 repo 裡)。`PORTHOLE_STATE_DIR` 可整個換掉(測試 / 第二個實例用)。 */
import os from 'node:os';
import path from 'node:path';

export function stateDir(): string {
  return (
    process.env.PORTHOLE_STATE_DIR ||
    path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'porthole')
  );
}
