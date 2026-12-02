import test from 'node:test';
import assert from 'node:assert/strict';
import { expiryDelay, expiryTimer } from '../src/http.js';

test('a 30-day identity is not closed immediately (setTimeout overflows above 24.8 days)', async () => {
  const now = Date.now();
  const thirtyDays = now / 1000 + 30 * 24 * 3600;
  assert.equal(expiryDelay(thirtyDays, now), 2 ** 31 - 1);
  let closed = false;
  const handle = expiryTimer(thirtyDays, () => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(closed, false);
  clearTimeout(handle!.timer);
  let soon = false;
  expiryTimer(now / 1000 + 0.05, () => { soon = true; });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(soon, true);
});
