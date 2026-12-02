import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationParity } from '../src/conversation-parity.js';
test('a lane still running after 24h is rechecked and later reports failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rev-lane-')); const home = join(dir, 'home'); const state = join(dir, 'state'); const script = join(dir, 'systemctl');
  await copyFile('/bin/sleep', join(dir, 'codex')); await chmod(join(dir, 'codex'), 0o755);
  const codex = spawn(join(dir, 'codex'), ['300'], { stdio: 'ignore' });
  const realNow = Date.now; let offset = 0; Date.now = () => realNow() + offset;
  try {
    const at = Math.floor(realNow() / 1000) * 1000 - 23 * 3600000;
    await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
    await writeFile(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ sessionId: 'lane-session' }));
    const unit = 'cx-long';
    await writeFile(join(home, 'projects', 'p', 'lane-session.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: `systemd-run --user --unit=${unit} -- exec true` } }] } }) + '\n' +
      JSON.stringify({ type: 'user', timestamp: new Date(at + 1000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: `Running as unit: ${unit}.service` }] } }) + '\n');
    await writeFile(state, 'active');
    await writeFile(script, `#!/bin/sh\nif [ "$(cat '${state}')" = active ]; then printf 'ActiveState=active\\nMainPID=${codex.pid}\\nControlGroup=\\nExecMainStartTimestamp=@${at / 1000}\\nResult=success\\n'; else printf 'ActiveState=inactive\\nMainPID=0\\nControlGroup=\\nExecMainStartTimestamp=@${at / 1000}\\nResult=exit-code\\n'; fi\n`); await chmod(script, 0o700);
    process.env.FORJA_SYSTEMCTL_BIN = script;
    const board = { config: { agents: {}, listen: { host: '127.0.0.1', port: 0 } }, card: (id: string) => id === 'c' ? { id, kind: 'session', agent: 'claude', conversation: true } : null, conversationSource: () => ({ home, pid: process.pid, id: 'lane-session' }), pane: () => undefined } as any;
    const parity = new ConversationParity(board);
    const show = async () => { const l = await parity.tasks('c'); return l.tasks.find((t: any) => t.id === unit)?.status; };
    assert.equal(await show(), 'running');
    offset = 2 * 3600000; await new Promise(r => setTimeout(r, 1100));
    assert.equal(await show(), 'running');
    await writeFile(state, 'inactive'); offset = 3 * 3600000;
    await new Promise(r => setTimeout(r, 1100)); assert.equal(await show(), 'failed');
    await new Promise(r => setTimeout(r, 1100)); assert.equal(await show(), 'failed');
  } finally { Date.now = realNow; codex.kill(); delete process.env.FORJA_SYSTEMCTL_BIN; await rm(dir, { recursive: true, force: true }); }
});
