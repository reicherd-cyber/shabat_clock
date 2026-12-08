// The dev → production recordings publish is guarded by a shared secret.
import test from 'node:test';
import assert from 'node:assert/strict';
import { publishSecretOk, isLocalCaller } from '../src/api/routes/internal.js';

const SECRET = 'a'.repeat(32);

test('publish secret: exact match only', () => {
  assert.equal(publishSecretOk(SECRET, SECRET), true);
  assert.equal(publishSecretOk(`${SECRET}x`, SECRET), false);
  assert.equal(publishSecretOk(SECRET.slice(1), SECRET), false);
  assert.equal(publishSecretOk('', SECRET), false);
  assert.equal(publishSecretOk(undefined, SECRET), false);
});

test('publish endpoint answers only a direct caller on this machine', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.equal(isLocalCaller(req('127.0.0.1')), true);
  assert.equal(isLocalCaller(req('::ffff:127.0.0.1')), true);
  assert.equal(isLocalCaller(req('::1')), true);
  // relayed by nginx (which runs on this machine too): the real caller is outside
  assert.equal(isLocalCaller(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })), false);
  assert.equal(isLocalCaller(req('203.0.113.9')), false);
  assert.equal(isLocalCaller(req(undefined)), false);
});

test('publish secret: an unset or short configured secret never matches', () => {
  assert.equal(publishSecretOk('', ''), false);
  assert.equal(publishSecretOk('short', 'short'), false);
});
