import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTurns, shortText, inboxState } from './chat-summary.ts';

const md = `# 標題

## 🧑 Human · 2026-11-11T09:00:00.000Z

問題

## 🤖 Assistant · 2026-11-11T09:01:00.000Z

回答
第二行
`;

test('parseTurns:Human → user,帶時間與內文', () => {
  const t = parseTurns(md);
  assert.equal(t.length, 2);
  assert.deepEqual(t[0], { role: 'user', text: '問題', at: '2026-11-11T09:00:00.000Z' });
  assert.equal(t[1].role, 'assistant');
  assert.equal(t[1].text, '回答\n第二行');
});

test('parseTurns:沒有 turn 的筆記檔 → []', () => {
  assert.deepEqual(parseTurns('# 筆記\n\n## 工具身分\n\n內容'), []);
});

test('shortText:收空白、截 80 字補 …', () => {
  assert.equal(shortText('a\n\n  b'), 'a b');
  assert.equal(shortText('字'.repeat(81)), '字'.repeat(80) + '…');
  assert.equal(shortText('字'.repeat(80)), '字'.repeat(80));
});

test('inboxState', () => {
  const t = parseTurns(md);
  const u = '2026-11-11T09:01:00.000Z';
  assert.equal(inboxState(t, true, u, null), 'running');
  assert.equal(inboxState(t, false, u, null), 'awaiting');
  assert.equal(inboxState(t, false, u, '2026-11-11T09:00:30.000Z'), 'awaiting');
  assert.equal(inboxState(t, false, u, '2026-11-11T09:02:00.000Z'), 'idle');
  assert.equal(inboxState(t.slice(0, 1), false, u, null), 'error'); // 檔尾 Human 又沒 job
  const restart = [...t.slice(0, 1), { role: 'assistant' as const, text: '_(⚠️ 後端重啟,這輪已中斷)_', at: u }];
  assert.equal(inboxState(restart, false, u, u), 'error');
  assert.equal(inboxState([], false, u, null), 'idle');
});
