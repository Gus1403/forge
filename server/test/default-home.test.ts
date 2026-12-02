import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentHome, pickHome } from '../src/agents.js';
import type { Config } from '../src/config.js';

// A Claude session started without CLAUDE_CONFIG_DIR uses the CLI's default home; Forge must know it (customer-010,
// 2026-10-29: "La conversación de esta sesión no está disponible").
test('an agent without its home variable gets the configured default home; the variable still wins', async () => {
  const env = { ...process.env }; delete env.FORJA_TEST_HOME_VAR;
  const without = spawn('sleep', ['30'], { env });
  const withVar = spawn('sleep', ['30'], { env: { ...env, FORJA_TEST_HOME_VAR: '/tmp/forja-explicit-home' } });
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(await agentHome(without.pid!, 'FORJA_TEST_HOME_VAR'), null, 'no default configured: unknown, as before');
    assert.equal(await agentHome(without.pid!, 'FORJA_TEST_HOME_VAR', '~/.claude'), join(homedir(), '.claude'));
    assert.equal(await agentHome(withVar.pid!, 'FORJA_TEST_HOME_VAR', '~/.claude'), '/tmp/forja-explicit-home');
    assert.equal(await agentHome(999999999, 'FORJA_TEST_HOME_VAR', '~/.claude'), null, 'a process that is gone has no home');
  } finally { without.kill(); withVar.kill(); }
});

test('account chooser accepts a suffixed home in the glob and rejects missing or outside paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-pick-home-'));
  const primary = join(dir, '.claude');
  const parked = join(dir, '.claude-5.parked-example');
  const outside = join(dir, 'outside');
  const file = join(dir, '.claude-file');
  const answer = join(dir, 'answer');
  const chooser = join(dir, 'chooser');
  try {
    await Promise.all([mkdir(primary), mkdir(parked), mkdir(outside), writeFile(file, '')]);
    await writeFile(chooser, `#!/bin/sh\ncat '${answer}'\n`);
    await chmod(chooser, 0o755);
    const config: Config = {
      listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [],
      agents: { claude: { label: 'Claude', process: 'claude', models: [], homesGlob: join(dir, '.claude*'), homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'claude' } },
      hooks: { pickAccount: chooser },
    };
    await writeFile(answer, parked);
    assert.equal(await pickHome(config, 'claude'), parked);
    for (const invalid of [outside, join(dir, '.claude-missing'), file, '.claude-5.parked-example']) {
      await writeFile(answer, invalid);
      assert.equal(await pickHome(config, 'claude'), primary, invalid);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
