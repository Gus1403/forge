import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runHook } from '../src/hooks.js';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const exists = (path: string) => readFile(path).then(() => true, () => false);

// A hook's own children (the sender it calls) die with it: a hook Forge gave up on never acts afterwards.
async function hookWithLateChild(dir: string, marker: string) {
  const hook = join(dir, 'hook');
  await writeFile(hook, `#!/bin/sh\n(sleep 1; echo sent > '${marker}') &\nwait\n`);
  await chmod(hook, 0o755);
  return hook;
}

test('a hook that times out leaves no child running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hook-timeout-'));
  try {
    const marker = join(dir, 'sent');
    await assert.rejects(runHook(await hookWithLateChild(dir, marker), [], 200), /hook timeout/);
    await pause(1500);
    assert.equal(await exists(marker), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an aborted hook leaves no child running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hook-abort-'));
  try {
    const marker = join(dir, 'sent');
    const controller = new AbortController();
    const run = runHook(await hookWithLateChild(dir, marker), [], 10000, controller.signal);
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(run);
    await pause(1500);
    assert.equal(await exists(marker), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a hook that finishes in time still returns its output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hook-ok-'));
  try {
    const hook = join(dir, 'hook');
    await writeFile(hook, '#!/bin/sh\necho "{\\"notifyId\\":\\"n-1\\"}"\n');
    await chmod(hook, 0o755);
    assert.equal(JSON.parse(await runHook(hook, [], 5000)).notifyId, 'n-1');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
