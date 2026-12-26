import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startAgentSocket } from '../src/agent-socket.js';
import { BoardService } from '../src/cards.js';
import { validate } from '../src/config.js';
import { protocolDir, protocolRequest, protocolStatus, waitProtocolStopped } from '../src/protocol/client.js';
import { journal } from '../src/protocol/tasks.js';
import { createSession } from '../src/sessions.js';
import { Store } from '../src/store.js';

const exec = promisify(execFile);
const agents = ['claude', 'codex'];
const cli = join(import.meta.dirname, '../../cli/forge');
const fixture = (kind: string) => join(import.meta.dirname, 'fixtures', kind === 'claude' ? 'fake-claude-stream.mjs' : 'fake-codex-appserver.mjs');
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_PROTOCOL_NO_SYSTEMD = '1';

for (const sender of agents) for (const receiver of agents) for (const mode of ['idle', 'busy', 'asleep', 'limit']) {
  test(`delivery ${sender} -> ${receiver} ${mode}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'msg-'));
    process.env.FORJA_TMUX_SOCKET = 'test-' + dir.split('/').pop();
    const config = validate({
      listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true }, naming: { enabled: false },
      agentSocket: join(dir, 'agent.sock'), sessionCwd: dir,
      boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
      agents: Object.fromEntries(agents.map(kind => [kind, { label: kind, process: 'fake' + kind, protocolCommand: fixture(kind),
        models: ['test'], homesGlob: join(dir, kind + '-*'), homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: 'false' }])),
    });
    const until = (check: () => Promise<boolean>) => t.waitFor(async () => assert.ok(await check()), { timeout: 5000 });
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    const board = new BoardService(config, store);
    const socket = await startAgentSocket(board);
    t.after(async () => {
      await new Promise<void>(resolve => socket.close(() => resolve()));
      for (const id of ['source', 'target']) {
        await protocolRequest(store, id, { cmd: 'stop' }).catch(() => {});
        await waitProtocolStopped(store, id);
      }
      await rm(dir, { recursive: true, force: true });
    });
    for (const [name, agent] of [['source', sender], ['target', receiver]]) {
      const account = agent + (name === 'source' ? '-1' : '-2');
      await mkdir(join(dir, account));
      await createSession(board, { name, agent, account, model: 'test', task: 'context', transport: 'protocol' });
      await until(async () => (await protocolStatus(store, name))?.state === 'idle');
    }
    await board.refresh();
    const launch = JSON.parse(await readFile(join(protocolDir(store, 'source'), 'launch.json'), 'utf8'));
    const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_SESSION: 'source', FORJA_SESSION_TOKEN: launch.token };
    const call = async (...args: string[]) => {
      const result = await exec(process.execPath, [cli, 'thread', ...args, '--json'], { env }).catch(error => {
        if (error.code !== 1 || !error.stdout || JSON.parse(error.stdout).state !== 'failed') throw error;
        return error;
      });
      return JSON.parse(result.stdout);
    };
    const key = 'sample-key';
    const send = () => call('send', 'target', 'approve sample', '--key', key);
    const receipt = () => call('status', 'target', '--key', key);
    const status = () => protocolStatus(store, 'target');
    const before = (await status())!;
    const approve = async () => {
      await until(async () => !!(await status())?.pending);
      await protocolRequest(store, 'target', { cmd: 'approve', requestId: (await status())!.pending!.requestId });
    };
    const free = join(dir, receiver + '-3');
    if (mode === 'busy') {
      await protocolRequest(store, 'target', { cmd: 'send', text: 'approve first' });
      await until(async () => !!(await status())?.pending);
    } else if (mode === 'asleep') {
      await board.sleepProtocol('target');
      await waitProtocolStopped(store, 'target');
      assert.equal(board.card('target')?.agentState, 'gone');
    } else if (mode === 'limit') {
      await mkdir(free);
      await writeFile(join(dir, receiver + '-2', 'limit-reached'), '');
      await protocolRequest(store, 'target', { cmd: 'send', text: 'probe' });
      await until(async () => (await status())?.limit?.agent === receiver && (await status())?.state === 'idle');
      const refused = await send();
      assert.equal(refused.state, 'failed');
      assert.equal(refused.reason, 'usage limit: no account available');
      assert.equal((await receipt()).reason, refused.reason);
      const chooser = join(dir, 'choose');
      await writeFile(chooser, `#!/bin/sh\necho '${free}'\n`, { mode: 0o755 });
      config.hooks = { pickAccount: chooser };
    }
    const [first, duplicate] = await Promise.all([send(), send()]);
    assert.equal(duplicate.key, first.key);
    const addressed = () => journal(store, 'target').then(rows => rows.filter(row => row.text === '[de source (source)] approve sample'));
    if (mode === 'busy') {
      assert.equal((await addressed()).filter(row => row.type === 'queued').length, 1);
      assert.equal((await receipt()).state, 'received');
      await approve();
    }
    await until(async () => (await addressed()).some(row => row.type === 'user'));
    assert.equal((await status())?.nativeId, before.nativeId);
    if (mode === 'limit') assert.equal(store.cards.target.resumeHome, free);
    if (mode === 'asleep' || mode === 'limit') assert.notEqual((await status())?.worker, before.worker);
    assert.equal(first.key, key);
    assert.equal((await receipt()).state, 'working');
    await approve();
    await until(async () => (await status())?.state === 'idle');
    assert.equal((await receipt()).state, 'done');
    assert.equal((await send()).state, 'done');
    assert.equal((await addressed()).filter(row => row.type === 'user').length, 1);
    await assert.rejects(call('send', 'target', 'changed', '--key', key), /key reused/);
    if (mode === 'idle') {
      const next = await call('send', 'target', 'sample failure');
      await until(async () => (await status())?.state === 'idle');
      const failed = await call('status', 'target', '--key', next.key);
      assert.equal(failed.state, 'failed');
      assert.equal(failed.reason, 'test rejection');
      assert.equal((await receipt()).state, 'done');
    }
  });
}
