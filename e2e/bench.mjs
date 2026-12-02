import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Store } from '../server/src/store.ts';
import { BoardService } from '../server/src/cards.ts';
import { createHttp } from '../server/src/http.ts';

const exec = promisify(execFile);
const dir = join(import.meta.dirname, '.tmp', `bench-${process.pid}`);
const socket = `forja-it2-${process.pid}`;
const env = { ...process.env, FORJA_TMUX_SOCKET: socket };
delete env.TMUX; delete env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = socket;
async function command(file, args) { return exec(file, args, { env, timeout: 30000 }); }
async function tmux(...args) { return command('tmux', ['-L', socket, ...args]); }
let http;
try {
  await mkdir(join(dir, 'bin'), { recursive: true });
  const actualTmux = (await command('which', ['tmux'])).stdout.trim();
  const count = join(dir, 'tmux-count');
  const wrapper = join(dir, 'bin', 'tmux');
  await writeFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${count}'\nexec '${actualTmux}' "$@"\n`);
  await chmod(wrapper, 0o755);
  env.PATH = `${join(dir, 'bin')}:${env.PATH}`;
  process.env.PATH = env.PATH;
  const agent = join(dir, 'bin', 'fakeagent');
  await writeFile(agent, '#!/bin/sh\nprintf "PROMPT:ready\\n"\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n');
  await chmod(agent, 0o755);
  const home = join(dir, 'accounts', 'fakeagent-1'); await mkdir(home, { recursive: true });
  const config = JSON.parse(await readFile(resolve(import.meta.dirname, '../config.example.json'), 'utf8'));
  config.listen = { host: '127.0.0.1', port: 4792 };
  config.auth = { mode: 'none' };
  config.routines = [];
  config.agents = { fake: { label: 'Fake', process: 'fakeagent', models: ['test-model'], homesGlob: join(dir, 'accounts', '*'), homeEnv: 'FAKE_HOME', launch: `${agent} --model {model}` } };
  for (let i = 0; i < 35; i++) await tmux('new-session', '-d', '-s', `prog-bench-${String(i).padStart(2, '0')}`, '-c', dir, `exec env FAKE_HOME='${home}' '${agent}' --model test-model`);
  const store = new Store(join(dir, 'state.json')); await store.load();
  const board = new BoardService(config, store);
  await board.refresh();
  assert.equal(board.state.cards.length, 35);
  await writeFile(count, '');
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const cpuBefore = process.cpuUsage(); const start = performance.now();
    await board.refresh();
    const wallMs = performance.now() - start;
    const cpu = process.cpuUsage(cpuBefore);
    const calls = (await readFile(count, 'utf8')).trim().split('\n').filter(Boolean);
    samples.push({ wallMs: +wallMs.toFixed(2), cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(2), tmux: calls.length, captures: calls.filter(line => line.includes('capture-pane')).length });
    await writeFile(count, '');
  }
  await Promise.all(Array.from({ length: 5 }, () => board.refresh()));
  const concurrentCalls = (await readFile(count, 'utf8')).trim().split('\n').filter(Boolean).length;
  assert.ok(concurrentCalls <= 2, 'concurrent refreshes must share one scan and one capture');
  await writeFile(count, '');
  http = createHttp(board); await new Promise(resolve => http.listen(4792, '127.0.0.1', resolve));
  const timings = [];
  for (let i = 0; i < 10; i++) {
    const start = performance.now(); const response = await fetch('http://127.0.0.1:4792/api/state');
    assert.equal(response.status, 200); assert.equal((await response.json()).cards.length, 35);
    timings.push(+(performance.now() - start).toFixed(2));
  }
  assert.ok(Math.max(...timings.slice(1)) < 50, `warm /api/state exceeded 50ms: ${timings}`);
  assert.ok(samples.every(item => item.tmux <= 2), `too many tmux processes: ${JSON.stringify(samples)}`);
  assert.ok(samples.every(item => item.captures <= 1), `too many captures: ${JSON.stringify(samples)}`);
  console.log(`35 sessions; poll passes wall/cpu/tmux/captures: ${JSON.stringify(samples)}`);
  console.log(`GET /api/state first/warm ms: ${timings[0]} / ${timings.slice(1).join(', ')}`);
  console.log(`tmux processes/pass: ${samples.map(s => s.tmux).join(', ')}; captures/pass: ${samples.map(s => s.captures).join(', ')}`);
  console.log(`5 concurrent refresh requests: ${concurrentCalls} tmux processes`);
} finally {
  if (http) await new Promise(resolve => http.close(resolve));
  await tmux('kill-server').catch(() => {});
  console.log(`Teardown: tmux -L ${socket} ls -> ${await tmux('ls').then(() => 'STILL RUNNING', () => 'no server running')}`);
  await rm(dir, { recursive: true, force: true });
}
