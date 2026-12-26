import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A background service can put an older Node first in its PATH. Those do not guess that a file is a module.
test('the command runs on a Node that does not guess the module type', () => {
  const cli = fileURLToPath(new URL('../../cli/forge', import.meta.url));
  const run = spawnSync(process.execPath, ['--no-experimental-detect-module', cli, 'thread', 'send'], { encoding: 'utf8', input: '' });
  assert.doesNotMatch(run.stderr, /SyntaxError|outside a module/);
  assert.match(run.stderr, /thread send needs text/);
});
