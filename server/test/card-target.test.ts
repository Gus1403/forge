import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validCardTarget } from '../src/http.js';

test('card targets are single, bounded path segments before URL normalization', () => {
  for (const suffix of ['', '/restore', '/unread', '/seen', '/end', '/close', '/place', '/order',
    '/move', '/reopen', '/wake', '/send', '/message', '/uploads/sample/finish', '/conversation']) {
    const target = (id: string) => '/api/cards/' + id + suffix;
    for (const invalid of ['../other', '..%2Fother', '%2e%2e', 'one%2ftwo', '%00', '%zz', 'x'.repeat(10000)]) {
      assert.equal(validCardTarget(target(invalid)), false, suffix);
    }
    // A name is opaque. Membership and session identity are separate checks.
    for (const id of ['sample', 'other', '__proto__', 'constructor']) assert.equal(validCardTarget(target(id)), true);
  }
  for (const path of ['/api/host/protocol-path/', '/ws/term?card=', '/api/events?conversation=']) {
    for (const invalid of ['../other', 'one%2Ftwo', '%00', 'x'.repeat(10000)]) {
      assert.equal(validCardTarget(path + invalid), false, path);
    }
    assert.equal(validCardTarget(path + 'other'), true);
  }
  assert.equal(validCardTarget('/api/cards/sample/file?path=%2Fproject%2Freport'), true);
  assert.equal(validCardTarget('/api/deleted'), true);
});
