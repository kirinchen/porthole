import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBinding, pickBinding, routeHint, decide, type Binding, type HcView } from './chat-bind.ts';

const SID = '81aa343c-cc3d-4dbd-8346-20cf23d5f02a';
const base: Binding = {
  v: 1,
  session_id: SID,
  repo: 'demo',
  thread: 'discuss-foo-md-0123456789ab',
  link: 'foo.md',
  cwd: '/base/demo',
  terminal: 't7',
  pid: 4242,
  created_at: '2026-11-24T00:00:00Z',
  ended_at: null,
};
const hc = (over: Partial<HcView> = {}): HcView => ({
  live: true,
  app: 'claude-code',
  state: 'idle',
  pids: [4242],
  cwds: ['/base/demo'],
  ...over,
});

test('parseBinding:合格的原樣回來', () => {
  assert.deepEqual(parseBinding({ ...base, cursor: 12 }), base);
});

test('parseBinding:目標欄位不合格 → 整筆不認', () => {
  assert.equal(parseBinding({ ...base, session_id: '../../etc' }), null);
  assert.equal(parseBinding({ ...base, terminal: 'laptop/t7' }), null); // 不跨機
  assert.equal(parseBinding({ ...base, terminal: 't7; rm -rf' }), null);
  assert.equal(parseBinding({ ...base, terminal: 7 }), null);
  assert.equal(parseBinding({ ...base, repo: '../x' }), null);
  assert.equal(parseBinding({ ...base, thread: '../../x' }), null);
  assert.equal(parseBinding({ ...base, cwd: 'relative/dir' }), null);
  assert.equal(parseBinding(null), null);
});

test('parseBinding:沒有 hc 的那邊 terminal = null', () => {
  assert.equal(parseBinding({ ...base, terminal: null })?.terminal, null);
  assert.equal(parseBinding({ ...base, pid: 'x' })?.pid, null);
});

test('pickBinding:取還沒結束的,都結束取最新', () => {
  const old = { ...base, session_id: SID.replace('8', '9'), created_at: '2026-11-23T00:00:00Z' };
  const ended = { ...base, created_at: '2026-11-25T00:00:00Z', ended_at: '2026-11-25T01:00:00Z' };
  assert.equal(pickBinding([ended, old], 'demo', base.thread), old);
  assert.equal(pickBinding([ended, { ...old, ended_at: 'x' }], 'demo', base.thread), ended);
  assert.equal(pickBinding([base], 'demo', 'other'), null);
  assert.equal(pickBinding([base], 'other', base.thread), null);
});

test('routeHint', () => {
  assert.equal(routeHint(base, true), 'terminal');
  assert.equal(routeHint({ ...base, terminal: null }, true), 'oneway');
  assert.equal(routeHint({ ...base, terminal: null }, null), 'oneway');
  assert.equal(routeHint(base, false), 'resume');
  assert.equal(routeHint({ ...base, ended_at: 'x' }, true), 'resume');
});

test('decide:活著的 claude 終端機 → 送進去;忙碌 → queued', () => {
  assert.deepEqual(decide(base, true, hc()), { route: 'terminal', terminal: 't7', queued: false });
  assert.deepEqual(decide(base, true, hc({ state: 'working' })), { route: 'terminal', terminal: 't7', queued: true });
});

test('decide:停在權限對話框 → 拒送', () => {
  const d = decide(base, true, hc({ state: 'blocked' }));
  assert.equal(d.route, 'refuse');
  assert.equal(d.route === 'refuse' && d.code, 'blocked');
});

test('decide:終端機裡不是那個 session(claude 退出剩 shell / 換了程序 / 換了目錄)→ 不送', () => {
  for (const v of [hc({ app: null }), hc({ pids: [9999] })]) {
    const d = decide(base, true, v);
    assert.equal(d.route === 'refuse' && d.code, 'mismatch');
  }
});

test('decide:session 已結束 / 程序已死 → 接續;不問 hc', () => {
  assert.deepEqual(decide({ ...base, ended_at: 'x' }, true, hc()), { route: 'resume' });
  assert.deepEqual(decide(base, false, hc()), { route: 'resume' });
  assert.deepEqual(decide(base, false, 'no-hc'), { route: 'resume' });
});

test('decide:session 可能還開著就絕不 resume', () => {
  assert.equal(decide({ ...base, terminal: null }, true, null).route, 'refuse'); // 單向
  assert.equal(decide({ ...base, terminal: null }, null, null).route, 'refuse');
  assert.equal(decide(base, true, null).route, 'refuse'); // 終端機不見但程序還在
  assert.equal(decide(base, true, 'no-hc').route, 'refuse');
  // pid 沒登記 → 退回比 cwd
  assert.equal(decide({ ...base, pid: null }, null, hc()).route, 'terminal');
  assert.equal(decide({ ...base, pid: null }, null, hc({ cwds: ['/elsewhere'] })).route, 'refuse');
  // claude 從終端機裡的 shell 起:前景 pid 對得上就算
  assert.equal(decide(base, true, hc({ pids: [1000, 4242] })).route, 'terminal');
  // pid 沒登記、hc 也說沒有那個終端機 → 沒人開著 → 接續
  assert.deepEqual(decide({ ...base, pid: null }, null, null), { route: 'resume' });
});
