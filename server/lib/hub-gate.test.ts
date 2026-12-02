import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hubAllowed, viaHub, HUB_REPOS } from './hub-gate.ts';

const R = ['repo-a', 'repo-b'];

test('viaHub:看 X-Forwarded-Prefix', () => {
  assert.equal(viaHub({ 'x-forwarded-prefix': '/porthole' }), true);
  assert.equal(viaHub({}), false);
});

test('hubAllowed:對話那幾支 + 白名單 repo 才放', () => {
  assert.equal(hubAllowed('POST', '/api/repo-a/chat', R), true);
  assert.equal(hubAllowed('GET', '/api/repo-b/chat/threads/clips-pj-018?turns=1', R), true);
  assert.equal(hubAllowed('HEAD', '/api/repo-b/chat/threads/clips-pj-018', R), true);
  assert.equal(hubAllowed('POST', '/api/repo-a/chat/threads/drafts-ev-0004/seen', R), true);
  assert.equal(hubAllowed('GET', '/api/repo-a/chat/jobs/drafts-ev-0004', R), true);
  assert.equal(hubAllowed('DELETE', '/api/repo-a/chat/jobs/drafts-ev-0004', R), true);
  assert.equal(hubAllowed('POST', '/api/repo-a/chat/threads/drafts-ev-0004/herdr', R), true);
  assert.equal(hubAllowed('GET', '/api/repo-a/chat/threads/plan-x/related', R), true);
  assert.equal(hubAllowed('POST', '/api/repo-a/chat/threads/plan-x/related', R), false);
  assert.equal(hubAllowed('GET', '/api/kelp/chat/threads/plan-x/related', R), false);
  assert.equal(hubAllowed('GET', '/api/repo-a/chat/threads/drafts-ev-0004/herdr', R), false);
});

test('hubAllowed:其餘一律擋', () => {
  assert.equal(hubAllowed('POST', '/api/other/chat', R), false); // 不在白名單的 repo
  assert.equal(hubAllowed('POST', '/api/%2e%2e/chat', R), false);
  assert.equal(hubAllowed('GET', '/api/repo-a/file?path=CLAUDE.md', R), false); // 檔案 API
  assert.equal(hubAllowed('PUT', '/api/repo-a/file', R), false);
  assert.equal(hubAllowed('DELETE', '/api/repo-a/chat/threads/x', R), false); // 刪對話
  assert.equal(hubAllowed('POST', '/api/repo-a/chat/threads/x/rename', R), false);
  assert.equal(hubAllowed('GET', '/api/repo-a/chat/threads', R), false); // 列全部
  assert.equal(hubAllowed('GET', '/api/chat/summary', R), false);
  assert.equal(hubAllowed('GET', '/', R), false); // SPA
  assert.equal(hubAllowed('GET', '/run/repo-a/x.html', R), false);
  assert.equal(hubAllowed('POST', '/api/repo-a/chat/', R), false);
});

test('hubAllowed:沒設 PORTHOLE_HUB_REPOS → 經 hub 一律不放行', () => {
  assert.deepEqual(HUB_REPOS, []);
  assert.equal(hubAllowed('POST', '/api/repo-a/chat'), false);
});
