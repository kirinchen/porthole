import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hubAllowed, viaHub } from './hub-gate.ts';

const R = ['foghorn', 'aura-stream'];

test('viaHub:看 X-Forwarded-Prefix', () => {
  assert.equal(viaHub({ 'x-forwarded-prefix': '/porthole' }), true);
  assert.equal(viaHub({}), false);
});

test('hubAllowed:對話那幾支 + 白名單 repo 才放', () => {
  assert.equal(hubAllowed('POST', '/api/foghorn/chat', R), true);
  assert.equal(hubAllowed('GET', '/api/aura-stream/chat/threads/clips-pj-018?turns=1', R), true);
  assert.equal(hubAllowed('HEAD', '/api/aura-stream/chat/threads/clips-pj-018', R), true);
  assert.equal(hubAllowed('POST', '/api/foghorn/chat/threads/drafts-ev-0004/seen', R), true);
  assert.equal(hubAllowed('GET', '/api/foghorn/chat/jobs/drafts-ev-0004', R), true);
  assert.equal(hubAllowed('DELETE', '/api/foghorn/chat/jobs/drafts-ev-0004', R), true);
});

test('hubAllowed:其餘一律擋', () => {
  assert.equal(hubAllowed('POST', '/api/kelp/chat', R), false); // 不在白名單的 repo
  assert.equal(hubAllowed('POST', '/api/%2e%2e/chat', R), false);
  assert.equal(hubAllowed('GET', '/api/foghorn/file?path=CLAUDE.md', R), false); // 檔案 API
  assert.equal(hubAllowed('PUT', '/api/foghorn/file', R), false);
  assert.equal(hubAllowed('DELETE', '/api/foghorn/chat/threads/x', R), false); // 刪對話
  assert.equal(hubAllowed('POST', '/api/foghorn/chat/threads/x/rename', R), false);
  assert.equal(hubAllowed('GET', '/api/foghorn/chat/threads', R), false); // 列全部
  assert.equal(hubAllowed('GET', '/api/chat/summary', R), false);
  assert.equal(hubAllowed('GET', '/', R), false); // SPA
  assert.equal(hubAllowed('GET', '/run/foghorn/x.html', R), false);
  assert.equal(hubAllowed('POST', '/api/foghorn/chat/', R), false);
});
