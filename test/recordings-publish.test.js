// The dev → production recordings publish is guarded by a shared secret.
import test from 'node:test';
import assert from 'node:assert/strict';
import { publishSecretOk } from '../src/api/routes/internal.js';

const SECRET = 'a'.repeat(32);

test('publish secret: exact match only', () => {
  assert.equal(publishSecretOk(SECRET, SECRET), true);
  assert.equal(publishSecretOk(`${SECRET}x`, SECRET), false);
  assert.equal(publishSecretOk(SECRET.slice(1), SECRET), false);
  assert.equal(publishSecretOk('', SECRET), false);
  assert.equal(publishSecretOk(undefined, SECRET), false);
});

test('publish secret: an unset or short configured secret never matches', () => {
  assert.equal(publishSecretOk('', ''), false);
  assert.equal(publishSecretOk('short', 'short'), false);
});
