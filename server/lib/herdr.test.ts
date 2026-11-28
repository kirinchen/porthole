import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discussCommand, herdrName, herdrRunArgs, herdrTabName, placeInLayout, type AppSpace } from './herdr.ts';
import { hcEnv } from './hc.ts';

test('herdrName:hc 收的字元、≤32、同一條對話同一個名字、不同對話不撞', () => {
  const a = herdrName('repo-a', 'drafts-ev-0006');
  assert.match(a, /^[a-z0-9_-]{1,32}$/);
  assert.equal(a, herdrName('repo-a', 'drafts-ev-0006'));
  assert.notEqual(a, herdrName('repo-b', 'drafts-ev-0006'));
  const long = 'Very_Long_Thread_Name_That_Goes_On_And_On_Forever';
  assert.match(herdrName('r', long), /^[a-z0-9_-]{1,32}$/);
  assert.notEqual(herdrName('r', `${long}-1`), herdrName('r', `${long}-2`));
});

test('herdrRunArgs:旗標都在 -- 前,沒有 kill / force / skip-permissions', () => {
  const args = herdrRunArgs('ph-x-abc123', '/base/repo-a', 'drafts-ev-0006', 'claude');
  const dash = args.indexOf('--');
  assert.ok(args.indexOf('--json') < dash && args.indexOf('--name') < dash && args.indexOf('--cwd') < dash);
  assert.deepEqual(args.slice(dash + 1), ['claude', '/discuss:discuss --thread drafts-ev-0006']);
  for (const bad of ['--force', '--keep', '--dangerously-skip-permissions', 'kill', '--on']) assert.ok(!args.includes(bad));
});

test('herdrTabName:太長截掉', () => {
  assert.equal(herdrTabName('short'), 'short');
  assert.equal(herdrTabName('x'.repeat(40)).length, 24);
});

test('placeInLayout:找得到 folder 就加 Tab、沒有就建 Space、已放過回 null', () => {
  let n = 0;
  const id = (p: string) => `${p}${n++}`;
  const t = { address: 't9', name: 'chat', cwd: '/base/repo-a' };
  const added = placeInLayout([], t, id)!;
  assert.equal(added.length, 1);
  assert.equal(added[0].folder, '/base/repo-a');
  assert.equal(added[0].name, 'repo-a');
  assert.equal(placeInLayout(added, t, id), null);
  const other: AppSpace[] = [{ id: 's', name: 'repo-a', folder: '/base/repo-a', tabs: [] }];
  const into = placeInLayout(other, t, id)!;
  assert.equal(into.length, 1);
  assert.equal(into[0].tabs.length, 1);
});

test('hcEnv:剝 TMUX / CLAUDECODE / HC_TERMINAL_ID 與密鑰,其他留著', () => {
  const env = hcEnv({
    PATH: '/bin',
    HOME: '/h',
    TMUX: 'x',
    CLAUDECODE: '1',
    HC_TERMINAL_ID: 't1',
    ANTHROPIC_API_KEY: 's',
    GITHUB_TOKEN: 's',
    DB_PASSWORD: 's',
  });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
});

test('discussCommand:預設 /discuss:discuss;env 只收一個 /名字 token', () => {
  assert.equal(discussCommand(undefined), '/discuss:discuss');
  assert.equal(discussCommand(''), '/discuss:discuss');
  assert.equal(discussCommand('/discuss'), '/discuss');
  assert.equal(discussCommand('/my-plugin:discuss'), '/my-plugin:discuss');
  for (const bad of ['discuss', '/discuss rm -rf', '/a:b:c', '/x\n/y', '/discuss --thread x']) {
    assert.equal(discussCommand(bad), '/discuss:discuss');
  }
  const args = herdrRunArgs('n', '/r', 't', 'claude', '/x:y');
  assert.equal(args.at(-1), '/x:y --thread t');
});
