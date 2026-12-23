// Manual only. Run from server/: node --import tsx test/manual-protocol-followup.mjs claude|codex
// Each run owns a new loopback Forge, private scratch state, and one real CLI worker.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { start } from '../src/main.ts';
import { protocolRequest, protocolStatus, waitProtocolStopped } from '../src/protocol/client.ts';

const kind = process.argv[2];
if (!['claude', 'codex'].includes(kind)) throw new Error('pass claude or codex');
const dir = await mkdtemp(join(tmpdir(), `forja-pf-${kind}-`));
await mkdir(dir, { recursive: true, mode: 0o700 });
const home = join(homedir(), kind === 'claude' ? '.claude' : '.codex');
const model = kind === 'claude' ? 'claude-opus-5-5' : 'gpt-6-sol';
const card = `followup-${kind}-${process.pid}`;
const config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true }, agentSocket: join(dir, 'agent.sock'), sessionCwd: dir,
  boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
  agents: { [kind]: { label: kind, process: kind, models: [model], homesGlob: home, homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: kind === 'claude' ? 'claude --dangerously-skip-permissions --model {model}' : 'codex --dangerously-bypass-approvals-and-sandbox -m {model}', resume: kind === 'claude' ? 'claude --resume {id} --dangerously-skip-permissions --model {model}' : 'codex resume {id} --dangerously-bypass-approvals-and-sandbox -m {model}' } } };
await writeFile(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o600 });
process.env.FORJA_CONFIG = join(dir, 'config.json'); process.env.FORJA_STATE = join(dir, 'state.json'); process.env.FORJA_ALLOW_NO_AUTH = '1'; process.env.FORJA_TMUX_SOCKET = `forja-followup-${kind}-${process.pid}`;
const { server, socket, board } = await start();
const url = `http://127.0.0.1:${server.address().port}`;
const api = async (path, method = 'GET', value) => { const response = await fetch(url + path, { method, headers: value ? { 'content-type': 'application/json' } : {}, body: value ? JSON.stringify(value) : undefined }); const raw = await response.text(); const result = raw ? JSON.parse(raw) : null; if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(result)}`); return result; };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, timeout = 120000) => { const end = Date.now() + timeout; while (Date.now() < end) { const value = await check(); if (value) return value; await pause(150); } throw new Error('smoke timeout'); };
const exists = async path => !!await stat(path).catch(() => null);
// Resolve the exact unit from the live PID before deletion removes the worker.
const workerUnit = async () => {
  const pid = (await protocolStatus(board.store, card))?.pid;
  if (!pid) return;
  const group = await readFile(`/proc/${pid}/cgroup`, 'utf8').catch(() => '');
  return group.match(new RegExp(`/(forja-protocol-${card}(?:-[a-f0-9]{8})?[.]service)$`, 'm'))?.[1];
};
let unit;
let deleted = false;
try {
  await api('/api/sessions', 'POST', { name: card, agent: kind, model, account: 'auto', task: 'Reply READY in one word. No tools.', transport: 'protocol' });
  await until(async () => (await protocolStatus(board.store, card))?.state === 'idle');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
  const upload = await api(`/api/cards/${card}/uploads`, 'POST', { name: 'one-pixel.png', size: png.length, composeOnly: true });
  const chunk = await fetch(`${url}/api/cards/${card}/uploads/${upload.uploadId}?offset=0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: png });
  if (!chunk.ok) throw new Error(`upload chunk: ${chunk.status}`);
  const finished = await api(`/api/cards/${card}/uploads/${upload.uploadId}/finish`, 'POST', {});
  await api(`/api/cards/${card}/send`, 'POST', { text: 'What does the attached tiny PNG show? Answer in one sentence.', uploadIds: [upload.uploadId] });
  const imageAnswer = await until(async () => { const state = await protocolStatus(board.store, card); return state?.state === 'idle' && state.lastSaid && state.lastSaid !== 'READY' ? state.lastSaid : null; });
  const prompt = kind === 'claude' ? 'Run `sleep 6; printf READY` using Bash with run_in_background=true. Reply once started; do not wait for the command.' : 'Use your collaboration tool to spawn a subagent to run `sleep 6; printf READY` in the background. Reply once spawned; do not wait for it.';
  await api(`/api/cards/${card}/send`, 'POST', { text: prompt });
  const task = await until(async () => (await api(`/api/cards/${card}/conversation/tasks`)).tasks.find(item => item.status === 'running' || item.status === 'done'), 120000);
  const taskDetail = await api(`/api/cards/${card}/conversation/tasks/${task.id}`);
  await board.refresh();
  const before = await protocolStatus(board.store, card);
  unit = await workerUnit();
  if (!unit) throw new Error('worker unit missing');
  const response = await fetch(`${url}/api/cards/${card}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: board.card(card)?.sessionId, force: true }) });
  if (response.status !== 204) throw new Error(`delete: ${response.status} ${await response.text()}`);
  deleted = true;
  await waitProtocolStopped(board.store, card);
  const pathGone = !(await exists(join(dir, 'protocol', card)));
  const unitState = await until(async () => {
    try { const state = execFileSync('systemctl', ['--user', 'show', unit, '--property=ActiveState', '--value'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); return state === 'inactive' ? state : null; }
    catch { return null; }
  }, 10000);
  const result = { agent: kind, scratch: dir, port: server.address().port, imagePath: finished.path, imageAnswer, task: { id: task.id, kind: task.kind, status: task.status, source: taskDetail.source, result: taskDetail.result || null }, pathGone, unitState, workerPid: before?.pid, workerStopped: before?.pid ? (() => { try { process.kill(before.pid, 0); return false; } catch { return true; } })() : null };
  await writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(result));
  if (!pathGone || result.workerStopped === false || unitState !== 'inactive') throw new Error('cleanup failed');
} finally {
  if (!deleted) unit ||= await workerUnit();
  if (!deleted) await protocolRequest(board.store, card, { cmd: 'stop' }).catch(() => {});
  if (!deleted && unit) try { execFileSync('systemctl', ['--user', 'stop', unit], { stdio: 'ignore' }); } catch { /* worker may not have a unit */ }
  await new Promise(resolve => server.close(resolve)); await new Promise(resolve => socket.close(resolve));
  console.log(JSON.stringify({ agent: kind, serverStopped: !server.listening, scratch: dir }));
}
