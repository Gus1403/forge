import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, symlink, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationParity } from '../src/conversation-parity.js';
import type { Config } from '../src/config.js';

test('task list bounds unit checks and a legacy alias cannot supply another launch answer', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-lane-safety-'));
  const home = join(dir, 'home');
  const calls = join(dir, 'unit-calls.txt');
  const script = join(dir, 'systemctl');
  const now = Math.floor(Date.now() / 1000) * 1000;
  const recent = now - 1000;
  const legacy = now - 40000;
  const old = now - 2 * 86400000;
  const alias = join(dir, 'answer.answer');
  const otherRun = join(dir, 'answer.runB.answer');
  const transcript = join(home, 'projects', 'sample', 'lane-session.jsonl');
  const record = (value: object) => JSON.stringify(value) + '\n';
  try {
    await mkdir(join(home, 'sessions'), { recursive: true });
    await mkdir(join(home, 'projects', 'sample'), { recursive: true });
    await writeFile(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ sessionId: 'lane-session' }));
    await writeFile(otherRun, 'later-run-answer');
    await symlink(otherRun, alias);
    await writeFile(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$*" in *cx-legacy.service*) start=${Math.floor(legacy / 1000)};; *) start=${Math.floor(recent / 1000)};; esac\nprintf 'ActiveState=inactive\\nMainPID=0\\nControlGroup=\\nExecMainStartTimestamp=@%s\\nResult=success\\n' "$start"\n`);
    await chmod(script, 0o700);
    const rows: string[] = [];
    const launch = (unit: string, at: number, answer?: string) => {
      const callId = `tool-${unit}`;
      rows.push(record({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: `systemd-run --unit=${unit} --name ${unit}${answer ? ` --answer ${answer}` : ''} -- exec true` } }] } }));
      rows.push(record({ type: 'user', timestamp: new Date(at + 1000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: callId, content: `Running as unit: ${unit}.service` }] } }));
    };
    for (let n = 0; n < 40; n++) launch(`cx-old${n}`, old + n * 1000);
    for (let n = 0; n < 15; n++) launch(`cx-new${n}`, recent);
    launch('cx-legacy', legacy, alias);
    await writeFile(transcript, rows.join(''));
    const config = { agents: {}, listen: { host: '127.0.0.1', port: 0 } } as Config;
    const board = {
      config,
      card: (id: string) => id === 'lane-card' ? { id, kind: 'session', agent: 'claude', conversation: true } : null,
      conversationSource: () => ({ home, pid: process.pid, id: 'lane-session' }),
      pane: () => undefined,
    } as any;
    process.env.FORJA_SYSTEMCTL_BIN = script;
    const parity = new ConversationParity(board);
    const list = await parity.tasks('lane-card');
    assert.ok(list.tasks.some(task => task.id === 'cx-legacy'));
    const detail = await parity.task('lane-card', 'cx-legacy', null, 32768);
    const firstPassCalls = (await readFile(calls, 'utf8')).trim().split('\n').length;
    await t.test('caps historical unit checks', () => { assert.ok(firstPassCalls <= 16, `one list/detail pass checked ${firstPassCalls} units`); });
    await t.test('rejects another run answer', () => { assert.equal(detail.result, null); });
  } finally {
    delete process.env.FORJA_SYSTEMCTL_BIN;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a running lane past 24 hours gets a final state check and an old uncached lane gets one check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-lane-stale-'));
  const home = join(dir, 'home'), state = join(dir, 'unit-state'), calls = join(dir, 'calls'), script = join(dir, 'systemctl');
  const realNow = Date.now; let offset = 0;
  await copyFile('/bin/sleep', join(dir, 'codex')); await chmod(join(dir, 'codex'), 0o755);
  const codex = spawn(join(dir, 'codex'), ['300'], { stdio: 'ignore' });
  try {
    const at = Math.floor(realNow() / 1000) * 1000 - 23 * 3600000;
    await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
    await writeFile(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ sessionId: 'lane-session' }));
    const event = (unit: string, when: number) => JSON.stringify({ type: 'assistant', timestamp: new Date(when).toISOString(), message: { content: [{ type: 'tool_use', id: unit, name: 'Bash', input: { command: `systemd-run --user --unit=${unit} -- exec true` } }] } }) + '\n' + JSON.stringify({ type: 'user', timestamp: new Date(when + 1000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: unit, content: `Running as unit: ${unit}.service` }] } }) + '\n';
    await writeFile(join(home, 'projects', 'p', 'lane-session.jsonl'), event('cx-stale', at));
    await writeFile(state, 'active');
    await writeFile(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$*" in *cx-uncached-old*) started=${(at - 2 * 3600000) / 1000};; *) started=${at / 1000};; esac\nif [ "$(cat '${state}')" = active ]; then printf 'ActiveState=active\\nMainPID=${codex.pid}\\nControlGroup=\\nExecMainStartTimestamp=@%s\\nResult=success\\n' "$started"; else printf 'ActiveState=inactive\\nMainPID=0\\nControlGroup=\\nExecMainStartTimestamp=@%s\\nResult=exit-code\\n' "$started"; fi\n`); await chmod(script, 0o700);
    process.env.FORJA_SYSTEMCTL_BIN = script; Date.now = () => realNow() + offset;
    const board = { config: { agents: {}, listen: { host: '127.0.0.1', port: 0 } }, card: (id: string) => id === 'c' ? { id, kind: 'session', agent: 'claude', conversation: true } : null, conversationSource: () => ({ home, pid: process.pid, id: 'lane-session' }), pane: () => undefined } as any;
    const first = new ConversationParity(board);
    assert.equal((await first.tasks('c')).tasks.find(task => task.id === 'cx-stale')?.status, 'running');
    await writeFile(state, 'inactive'); offset = 2 * 3600000; await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal((await first.tasks('c')).tasks.find(task => task.id === 'cx-stale')?.status, 'failed');
    const checked = (await readFile(calls, 'utf8')).trim().split('\n').length;
    await new Promise(resolve => setTimeout(resolve, 1100)); await first.tasks('c');
    assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, checked);
    // A process restart has no lane cache; one bounded pass still discovers the old launch.
    await appendFile(join(home, 'projects', 'p', 'lane-session.jsonl'), event('cx-uncached-old', at - 2 * 3600000));
    await new Promise(resolve => setTimeout(resolve, 1100));
    const second = new ConversationParity(board);
    assert.equal((await second.tasks('c')).tasks.find(task => task.id === 'cx-uncached-old')?.status, 'failed');
    assert.equal((await readFile(calls, 'utf8')).split('\n').filter(line => line.includes('cx-uncached-old.service')).length, 1);
    await new Promise(resolve => setTimeout(resolve, 1100)); await second.tasks('c');
    assert.equal((await readFile(calls, 'utf8')).split('\n').filter(line => line.includes('cx-uncached-old.service')).length, 1);
  } finally { Date.now = realNow; codex.kill(); delete process.env.FORJA_SYSTEMCTL_BIN; await rm(dir, { recursive: true, force: true }); }
});
