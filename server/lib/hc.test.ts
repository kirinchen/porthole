import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hcEnv } from './hc.ts';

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
