import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { liveProtocolStatus, protocolRequest, waitProtocolStopped } from '../src/protocol/client.js';

async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) { if (await check()) return; await wait(30); }
  throw new Error('timed out');
}

// Opt in to real transient units on a Linux host with a user manager.
const modes = process.env.FORJA_TEST_SYSTEMD === '1' ? ['detached', 'systemd'] : ['detached'];
for (const mode of modes) test(`${mode} worker survives a server kill and restart during a turn`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'restart-'));
  const bin = join(root, 'bin'), home = join(root, 'agent'), id = 'restart';
  const store = new Store(join(root, 'state.json'));
  const config = join(root, 'config.json');
  const managed = mode === 'systemd';
  const prefix = `forja-test-${process.pid}-${id}`;
  await mkdir(join(home, 'native'), { recursive: true });
  await mkdir(bin);
  if (managed) {
    // Change only the unit prefix and hold the old unit in cleanup after the PID exits.
    await writeFile(join(bin, 'systemd-run'), `#!/bin/bash
set -eu
[[ $3 == --unit=forja-protocol-${id}* ]]
unit=\${3/forja-protocol-/forja-test-${process.pid}-}
shift 3
exec /usr/bin/systemd-run --user --quiet "$unit" --property="ExecStopPost=/bin/sleep 1" --setenv="HOME=$HOME" --setenv="TMPDIR=$TMPDIR" "$@"
`, { mode: 0o700 });
  } else {
    // A PATH without systemd-run exercises the real spawn error.
    await symlink(process.execPath, join(bin, 'node'));
    for (const name of ['tmux', 'ps']) await symlink('/usr/bin/' + name, join(bin, name));
  }
  await writeFile(config, JSON.stringify({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    agentSocket: join(root, 'agent.sock'), sessionCwd: root, naming: { enabled: false },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
    agents: { claude: { label: 'Fixture', process: 'fixture', protocolCommand: fileURLToPath(new URL('./fixtures/fake-claude-stream.mjs', import.meta.url)),
      models: ['fake'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'fixture' } },
  }));
  let base = '', errors = '';
  let running: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (running?.exitCode === null && !running.signalCode) {
      running.kill();
      await once(running, 'exit');
    }
    await rm(root, { recursive: true, force: true });
  });
  async function start() {
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
      env: { ...process.env, HOME: root, TMPDIR: root, PATH: managed ? bin + ':' + process.env.PATH : bin,
        FORJA_CONFIG: config, FORJA_STATE: store.path, FORJA_ALLOW_NO_AUTH: '1', FORJA_PROTOCOL_NO_SYSTEMD: '0',
        FORJA_TMUX_SOCKET: `forja-test-restart-${process.pid}`, TMUX: '', TMUX_PANE: '' },
    });
    let output = '';
    child.stderr.on('data', data => { errors += data; });
    child.stdout.on('data', data => { output += data; });
    running = child;
    await until(async () => {
      assert.equal(child.exitCode, null, errors);
      const address = output.match(/Forge listening on (127\.0\.0\.1:\d+)/);
      if (address) base = 'http://' + address[1];
      return !!address;
    });
    return child;
  }
  const api = async (path: string, value?: object) => {
    const response = await fetch(base + '/api/' + path, value && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
    assert.ok(response.ok, `${path}: ${response.status} ${errors}`);
    return response.json();
  };
  const server = await start();
  try {
    await api('sessions', { name: id, agent: 'claude', account: 'agent', model: 'fake', task: 'context', transport: 'protocol' });
    const status = () => liveProtocolStatus(store, id);
    const answered = async (text: string) => {
      const current = await status();
      return current.state === 'idle' && current.lastSaid === text;
    };
    await until(() => answered('Context kept.'));
    if (managed) {
      const cgroup = (pid: number) => readFile(`/proc/${pid}/cgroup`, 'utf8');
      const parent = await cgroup(server.pid!);
      const groups = new Set<string>();
      for (let i = 0; i <= 20; i++) {
        if (i) { await api('cards/restart/sleep', {}); await api('cards/restart/wake', {}); }
        const group = await cgroup((await status()).pid!);
        assert.notEqual(group, parent, `start ${i} in server cgroup: ${errors}`);
        assert.ok(group.includes('/' + prefix), group);
        groups.add(group);
      }
      assert.equal(groups.size, 21);
    }
    await api('cards/restart/send', { text: 'model gate' });
    const before = await status();
    assert.equal(before.state, 'busy');
    if (!managed && process.platform === 'linux') {
      const stat = await readFile(`/proc/${before.pid}/stat`, 'utf8');
      assert.deepEqual(stat.slice(stat.lastIndexOf(')') + 2).split(' ').slice(2, 4).map(Number), [before.pid, before.pid]);
    }
    server.kill('SIGKILL');
    await once(server, 'exit');
    await start();
    const after = await status();
    assert.deepEqual([after.worker, after.pid, after.nativeId, after.state], [before.worker, before.pid, before.nativeId, 'busy']);
    await writeFile(join(home, 'native', id + '-model-release'), '');
    await until(() => answered('Gate finished.'));
    const page = await api('cards/restart/conversation');
    assert.equal(page.events.filter((event: any) => event.k === 'user' && event.text === 'model gate').length, 1);
    assert.ok(page.events.some((event: any) => event.md === 'Gate finished.'));
    if (!managed) assert.equal(errors.split('\n').filter(line => /systemd-run.*ENOENT/.test(line)).length, 1, errors);
  } finally {
    await protocolRequest(store, id, { cmd: 'stop' }).catch(() => {});
    await waitProtocolStopped(store, id);
  }
});
