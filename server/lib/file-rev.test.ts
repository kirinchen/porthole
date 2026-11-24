import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileRev, writeConflict } from './file-rev.ts';

test('fileRev:同內容同戳、不同內容不同戳', () => {
  assert.equal(fileRev('a'), fileRev(Buffer.from('a')));
  assert.notEqual(fileRev('a'), fileRev('b'));
  assert.equal(fileRev('a').length, 16);
});

test('writeConflict:沒給 base 不檢查', () => {
  assert.equal(writeConflict(undefined, null), false);
  assert.equal(writeConflict(undefined, 'x'), false);
});

test('writeConflict:base 空字串 = 以為是新檔', () => {
  assert.equal(writeConflict('', null), false);
  assert.equal(writeConflict('', 'x'), true);
});

test('writeConflict:版本不同或檔被刪 → 衝突', () => {
  assert.equal(writeConflict('x', 'x'), false);
  assert.equal(writeConflict('x', 'y'), true);
  assert.equal(writeConflict('x', null), true);
});
