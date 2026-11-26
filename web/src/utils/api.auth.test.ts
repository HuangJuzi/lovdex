import assert from 'node:assert/strict';
import test from 'node:test';

import { shouldExpireSessionOn401 } from './api';

test('shouldExpireSessionOn401 expires when the stored token still matches the failing request', () => {
  assert.equal(shouldExpireSessionOn401('tok-A', 'tok-A'), true);
});

test('shouldExpireSessionOn401 ignores a stale 401 after the user re-logged in', () => {
  // The in-flight request carried the old token; storage already holds a fresh
  // token from a successful re-login. Wiping it would bounce the user straight
  // back to the login page — the repeated-login loop.
  assert.equal(shouldExpireSessionOn401('tok-old', 'tok-new'), false);
});

test('shouldExpireSessionOn401 ignores a 401 for a request that carried no token', () => {
  assert.equal(shouldExpireSessionOn401(null, null), false);
  assert.equal(shouldExpireSessionOn401(undefined, 'tok-new'), false);
  assert.equal(shouldExpireSessionOn401('', 'tok-new'), false);
});

test('shouldExpireSessionOn401 ignores when the token was already cleared', () => {
  assert.equal(shouldExpireSessionOn401('tok-A', null), false);
});
