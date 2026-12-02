// Manual only: run with `node --import tsx test/manual-protocol-smoke.mjs claude|codex` from server/.
// Uses the installed CLI's subscription login, a loopback Forge instance and a private scratch state.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { start } from '../src/main.ts';
import { protocolRequest, protocolStatus } from '../src/protocol/client.ts';

const kind = process.argv[2];
if (!['claude', 'codex'].includes(kind)) throw new Error('pass claude or codex');
const dir = `/tmp/claude-1000/forge-build/protocol/smoke-${kind}`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const home = join(homedir(), kind === 'claude' ? '.claude' : '.codex');
const model = kind === 'claude' ? 'claude-opus-5-5' : 'gpt-6-sol';
const config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true }, agentSocket: join(dir, 'agent.sock'), sessionCwd: dir,
  boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
  agents: { [kind]: { label: kind, process: kind, models: [model], homesGlob: home, homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: kind === 'claude' ? 'claude --dangerously-skip-permissions --model {model}' : 'codex --dangerously-bypass-approvals-and-sandbox -m {model}', resume: kind === 'claude' ? 'claude --resume {id} --dangerously-skip-permissions --model {model}' : 'codex resume {id} --dangerously-bypass-approvals-and-sandbox -m {model}' } } };
await writeFile(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o600 });
process.env.FORJA_CONFIG = join(dir, 'config.json'); process.env.FORJA_STATE = join(dir, 'state.json'); process.env.FORJA_ALLOW_NO_AUTH = '1'; process.env.FORJA_TMUX_SOCKET = `forja-protocol-smoke-${kind}-${process.pid}`;
const { server, socket, board } = await start();
const url = `http://127.0.0.1:${server.address().port}`;
const card = `smoke-${kind}`;
const api = async (path, method = 'GET', value) => { const response = await fetch(url + path, { method, headers: value ? { 'content-type': 'application/json' } : {}, body: value ? JSON.stringify(value) : undefined }); const result = await response.json(); if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(result)}`); return result; };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, timeout = 120000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await check()) return; await pause(50); } throw new Error('smoke timeout'); };
let reader;
try {
  await api('/api/sessions', 'POST', { name: card, agent: kind, model, account: 'auto', task: 'Reply READY. No tools.', transport: 'protocol' });
  await until(async () => (await protocolStatus(board.store, card))?.state === 'idle');
  const stream = await fetch(url + `/api/events?conversation=${card}&only=conversation`);
  if (!stream.ok) throw new Error(`SSE: ${stream.status}`);
  reader = stream.body.getReader();
  const frames = []; let raw = '';
  void (async () => { try { for (;;) { const part = await reader.read(); if (part.done) return; raw += Buffer.from(part.value).toString(); while (raw.includes('\n\n')) { const end = raw.indexOf('\n\n'), frame = raw.slice(0, end); raw = raw.slice(end + 2); const type = /^event: (.+)$/m.exec(frame)?.[1], data = /^data: (.+)$/m.exec(frame)?.[1]; if (type && data) frames.push({ type, value: JSON.parse(data), at: performance.now() }); } } } catch { /* reader closed */ } })();
  const sentAt = performance.now();
  await api(`/api/cards/${card}/send`, 'POST', { text: 'Count from 1 to 20, one per line.' });
  await until(async () => (await protocolStatus(board.store, card))?.state === 'idle' && (await protocolStatus(board.store, card))?.lastSaid?.includes('20'));
  const firstEnd = performance.now();
  const deltas = frames.filter(frame => frame.type === 'conversation-delta' && frame.at >= sentAt && frame.at <= firstEnd);
  const gaps = deltas.slice(1).map((frame, index) => frame.at - deltas[index].at).sort((a, b) => a - b);
  const pick = p => gaps.length ? Math.round(gaps[Math.min(gaps.length - 1, Math.ceil(gaps.length * p) - 1)]) : null;
  const count = { frames: deltas.length, firstDeltaMs: deltas.length ? Math.round(deltas[0].at - sentAt) : null, medianGapMs: pick(.5), p95GapMs: pick(.95) };
  await api(`/api/cards/${card}/send`, 'POST', { text: 'What was the last number you counted? Reply with only that number. No tools.' });
  await until(async () => (await protocolStatus(board.store, card))?.state === 'idle' && (await protocolStatus(board.store, card))?.lastSaid?.trim() === '20');
  const context = (await protocolStatus(board.store, card)).lastSaid.trim();
  await api(`/api/cards/${card}/send`, 'POST', { text: 'Count from 1 to 10000, one per line. No tools.' });
  await until(async () => (await protocolStatus(board.store, card))?.state === 'busy');
  await pause(500);
  await api(`/api/cards/${card}/conversation/control`, 'POST', { op: 'interrupt' });
  await until(async () => (await protocolStatus(board.store, card))?.state === 'idle');
  const status = await protocolStatus(board.store, card);
  console.log(JSON.stringify({ agent: kind, ...count, context, interrupted: true, nativeId: status.nativeId, workerPid: status.pid }));
} finally {
  await reader?.cancel().catch(() => {});
  const status = await protocolStatus(board.store, card);
  if (status && !status.stopped) await protocolRequest(board.store, card, { cmd: 'stop' }).catch(() => {});
  await new Promise(resolve => server.close(resolve)); await new Promise(resolve => socket.close(resolve));
  console.log(JSON.stringify({ agent: kind, serverStopped: !server.listening, workerStopRequested: !!status }));
}
