import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A fake `ps` first on PATH: it answers at once, or sleeps past the limit when the mode file says "slow", and counts
// its calls. The limit is set before the module loads (it is read once, like the real 5 s / 20 s platform limit).
const dir = await mkdtemp(join(tmpdir(), 'forja-ps-'));
const mode = join(dir, 'mode'), count = join(dir, 'count');
await writeFile(join(dir, 'ps'), `#!/bin/sh
echo x >> '${count}'
if [ "$(cat '${mode}')" = slow ]; then sleep 3; fi
echo "  101     1 Ss   claude claude --model opus"
echo "  102   101 S    node node worker.js"
`);
await chmod(join(dir, 'ps'), 0o755);
process.env.FORJA_PS_TIMEOUT_MS = '500';
const priorPath = process.env.PATH;
process.env.PATH = `${dir}:${priorPath}`;
const { processes, psCounters, resetProcessList } = await import('../src/agents.js');
const calls = async () => (await readFile(count, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;

test.after(async () => { process.env.PATH = priorPath; delete process.env.FORJA_PS_TIMEOUT_MS; await rm(dir, { recursive: true, force: true }); });

test('concurrent listings share one ps call', async () => {
  resetProcessList(); await writeFile(mode, 'fast'); await writeFile(count, '');
  const [a, b, c] = await Promise.all([processes(), processes(), processes()]);
  assert.equal(await calls(), 1);
  assert.deepEqual(a.map(p => p.pid), [101, 102]);
  assert.deepEqual(b, a); assert.deepEqual(c, a);
  assert.equal(psCounters.shared, 2);
});

test('a slow ps answers with the last good listing of the last minute instead of failing', async () => {
  resetProcessList(); await writeFile(mode, 'fast'); await writeFile(count, '');
  const good = await processes();
  await writeFile(mode, 'slow');
  const served = await processes();
  assert.deepEqual(served, good);
  assert.equal(psCounters.staleServed, 1);
  assert.equal(psCounters.failed, 0);
});

test('with no recent good listing a slow ps still fails', async () => {
  resetProcessList(); await writeFile(mode, 'slow'); await writeFile(count, '');
  await assert.rejects(processes());
  assert.equal(psCounters.failed, 1);
});
