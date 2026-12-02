import test from 'node:test';
import assert from 'node:assert/strict';
import { accountLabel } from '../src/agents.js';

test('account label comes from the home suffix and never collides with the bare home', () => {
  assert.equal(accountLabel('/x/.agent-12'), 'cuenta 12');
  assert.equal(accountLabel('/x/.agent-2.parked-20260101'), 'cuenta 2');
  assert.equal(accountLabel('/x/.agent'), 'principal');
  assert.equal(accountLabel(null), null);
});
