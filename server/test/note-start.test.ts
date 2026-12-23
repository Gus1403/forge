import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createConnection } from 'node:net';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { tmux } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-note-start-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const exec = promisify(execFile);
let dir: string, config: Config, board: BoardService, socket: Awaited<ReturnType<typeof startAgentSocket>>, home: string, fake: string;
const cli = join(import.meta.dirname, '..', '..', 'cli', 'forja');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await sleep(100); }
  throw new Error('condition timed out');
}
function request(args: Record<string, unknown>, session = 'prog-source'): Promise<any> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(config.agentSocket!); let output = '';
    connection.on('connect', () => connection.write(JSON.stringify({ cmd: 'note-start', args, session }) + '\n'));
    connection.on('data', data => output += data.toString());
    connection.on('end', () => { try { resolve(JSON.parse(output)); } catch (error) { reject(error); } });
    connection.on('error', reject);
  });
}
async function pane(name: string) { return tmux(config, ['capture-pane', '-p', '-J', '-t', `=${name}:`]); }

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-note-start-'));
  home = join(dir, 'agent'); await mkdir(home);
  fake = join(dir, 'fakeagent');
  await writeFile(fake, '#!/bin/sh\nprintf "READY\\n"\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n');
  await chmod(fake, 0o755);
  config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true, namePrefix: 'prog-' }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: `${fake} --model {model}`, resume: `${fake} --model {model} --resume {id}`, readyPattern: 'READY' } },
    agentSocket: join(dir, 'agent.sock'), sessionCwd: dir,
  });
  await tmux(config, ['new-session', '-d', '-s', 'prog-source', '-c', dir, `exec env FAKE_HOME='${home}' '${fake}' --model test`]);
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store);
  await until(async () => { await board.refresh(); return board.card('prog-source')?.agent === 'fake'; });
  socket = await startAgentSocket(board);
});
after(async () => {
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('CLI starts a note as a new session, delivers its brief, and records the caller', async () => {
  const note = await board.note('Fix report', 'Check the export output.', 'work', 'prog-source');
  const { stdout } = await exec('node', [cli, 'note', 'start', note.id], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: 'prog-source' } });
  const card = JSON.parse(stdout);
  assert.equal(card.id, 'prog-fix-report');
  assert.equal(card.startedBy, 'prog-source');
  assert.equal(card.requestedBy, 'prog-source');
  assert.equal(board.card(note.id)?.givenTo, 'prog-fix-report'); assert.equal(board.card(card.id)?.pending?.at(-1)?.noteId, note.id);
  await until(async () => (await pane(card.id)).includes('Check the export output.'));
  assert.match(await pane(card.id), /Tarea: Fix report/);
  assert.equal(board.store.cards[card.id].startedBy, 'prog-source');
});

test('note add starts by default; --keep leaves an addressable unplaced note; --start remains accepted', async () => {
  const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: 'prog-source' };
  const immediate = JSON.parse((await exec('node', [cli, 'note', 'add', '--title', 'Immediate', '--work', 'Run now.'], { env })).stdout);
  assert.equal(immediate.id, 'prog-immediate'); assert.equal(immediate.pending?.[0]?.title, 'Immediate');
  const added = (await exec('node', [cli, 'note', 'add', '--title', 'Chain later', '--work', 'Started by id.', '--keep'], { env })).stdout.trim();
  const [id] = added.split('\t');
  assert.match(id, /^note-/); assert.equal(board.card(id)?.kind, 'note');
  assert.ok(!board.state.cards.some(card => card.id === id));
  assert.ok(!Object.values(board.store.cards).some(card => card.pending?.some(item => item.noteId === id)));
  const started = JSON.parse((await exec('node', [cli, 'note', 'start', id, '--name', 'chained'], { env })).stdout);
  assert.deepEqual(started.pending.map((item: { noteId: string }) => item.noteId), [id]);
  assert.equal(started.id, 'chained'); assert.equal(board.card(id)?.givenTo, 'chained');
  const once = JSON.parse((await exec('node', [cli, 'note', 'add', '--title', 'One step', '--work', 'Add and start.', '--start'], { env })).stdout);
  assert.equal(once.id, 'prog-one-step'); assert.equal(once.startedBy, 'prog-source');
  assert.ok(!board.state.cards.some(card => card.kind === 'note' && card.title === 'One step'));
  await until(async () => (await pane('prog-one-step')).includes('Add and start.'));
});

test('derived names get a suffix and an explicit taken name fails plainly', async () => {
  const note = await board.note('Fix report', 'A second task');
  const started = await request({ noteId: note.id });
  assert.equal(started.ok, true); assert.equal(started.card.id, 'prog-fix-report-2');
  const another = await board.note('Third report', 'Still pending');
  const taken = await request({ noteId: another.id, name: 'prog-fix-report' });
  assert.deepEqual(taken, { ok: false, error: 'session exists' });
  assert.equal(board.card(another.id)?.kind, 'note');
  const { stdout } = await exec('node', [cli, 'note', 'start', another.id, '--name', 'Custom Worker'], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: 'prog-source' } });
  assert.equal(JSON.parse(stdout).id, 'custom-worker');
});

test('a live target receives the note and the archived note records who gave it', async () => {
  const note = await board.note('Review live work', 'Inspect the exact output.', 'work', 'prog-source');
  const { stdout } = await exec('node', [cli, 'note', 'start', note.id, '--to', 'prog-fix-report'], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: 'prog-source' } });
  const given = JSON.parse(stdout);
  assert.equal(given.givenTo, 'prog-fix-report');
  assert.equal(given.startedBy, 'prog-source'); assert.ok(given.closedAt);
  assert.equal(given.requestedBy, null); assert.equal(given.createdBy, 'prog-source');
  await until(async () => (await pane('prog-fix-report')).includes('Inspect the exact output.'));
  // a session gives it: the line says so, it is never written as the owner's words
  assert.ok((await pane('prog-fix-report')).includes('[NOTA de prog-source]')); assert.ok(!(await pane('prog-fix-report')).includes('[OWNER] Tarea: Review live work'));
  assert.equal(board.card('prog-fix-report')?.thread.at(-1)?.text, 'Tarea: Review live work');
  assert.equal(board.card('prog-fix-report')?.pending?.at(-1)?.noteId, note.id);
});

test('note close --to records an assignment without sending; card done closes a note and clears delivered pending', async () => {
  const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: 'prog-source' };
  const note = await board.note('Silent ownership', 'No pane delivery.', 'work', 'prog-source');
  const before = await pane('prog-fix-report');
  const closed = JSON.parse((await exec('node', [cli, 'note', 'close', note.id, '--to', 'prog-fix-report', '--reason', 'Already assigned'], { env })).stdout);
  assert.equal(closed.givenTo, 'prog-fix-report'); assert.equal(closed.closeReason, 'Already assigned');
  assert.equal(await pane('prog-fix-report'), before);
  assert.equal(board.card('prog-fix-report')?.pending?.at(-1)?.noteId, note.id);
  const another = await board.note('Close by done', 'No delivery', 'work', 'prog-source');
  await exec('node', [cli, 'card', 'done', '--card', another.id, '--reason', 'Handled'], { env });
  assert.equal(board.card(another.id)?.closeReason, 'Handled');
  assert.equal(board.card(another.id)?.delivery, null);
  await exec('node', [cli, 'card', 'done', '--card', 'prog-fix-report', '--reason', 'Finished pending'], { env: { ...env, TMUX: '' } });
  assert.deepEqual(board.card('prog-fix-report')?.pending, []);
});

test('a closed program session wakes and becomes ready before receiving the note', async () => {
  await tmux(config, ['new-session', '-d', '-s', 'prog-closed', '-c', dir, `exec env FAKE_HOME='${home}' '${fake}' --model test`]);
  await board.refresh();
  const original = board.card('prog-closed')!;
  await board.store.set({ ...original, resumeId: 'conversation-closed', resumeHome: home, resumeCwd: dir });
  await tmux(config, ['kill-session', '-t', '=prog-closed:']);
  await board.refresh();
  assert.equal(board.card('prog-closed')?.canWake, true);
  const note = await board.note('Resume owner', 'Continue this existing topic.');
  const given = await request({ noteId: note.id, to: 'prog-closed' });
  assert.equal(given.ok, true); assert.equal(given.card.givenTo, 'prog-closed');
  assert.equal(given.card.startedBy, 'prog-source');
  await until(async () => (await pane('prog-closed')).includes('Continue this existing topic.'));
  assert.equal(board.card('prog-closed')?.agentState === 'gone', false);
});

test('unknown note and target return the contract errors without consuming a note', async () => {
  assert.deepEqual(await request({ noteId: 'missing' }), { ok: false, error: 'not a note' });
  const note = await board.note('Unassigned', 'Keep this task.');
  assert.deepEqual(await request({ noteId: note.id, to: 'missing' }), { ok: false, error: 'card not found' });
  assert.equal(board.card(note.id)?.kind, 'note');
});

test('configured Claude uses Opus 5.6 for a new note session', async () => {
  const claude = join(dir, 'claudeagent');
  await writeFile(claude, `#!${process.execPath}\n` + await readFile(new URL('./fixtures/fake-claude.mjs', import.meta.url), 'utf8'));
  await chmod(claude, 0o755);
  config.agents.claude = { label: 'Claude', process: 'claudeagent', models: ['claude-sonnet-5-6', 'claude-opus-5-5', 'claude-opus-5-6'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: `env FAKE_START_MODEL={model} ${claude} --model {model}`, readyPattern: '❯' };
  const note = await board.note('Use chosen model', 'Run the approved work.');
  const started = await request({ noteId: note.id });
  assert.equal(started.ok, true);
  assert.equal(started.card.agent, 'claude'); assert.equal(started.card.model, 'claude-opus-5-6');
  assert.equal(started.card.startedBy, 'prog-source');
  await until(async () => (await pane(started.card.id)).includes('Run the approved work.'));
});

/** The card owes one note given by `by` (an hour ago) and has no earlier delivery. */
async function owes(id: string, by: string) {
  await board.store.set({ ...(board.store.cards[id] || { id, kind: 'session', updatedAt: new Date().toISOString() }), pending: [{ noteId: `n-${by}`, title: 'Encargo', at: new Date(Date.now() - 3600000).toISOString(), by }], delivery: null } as any);
  await board.refresh();
}

test('card done tells the session that asked, once per delivery, with the reason and the result', async () => {
  const note = await board.note('Finish widget', 'Ship it.', 'work', 'prog-source');
  const { stdout } = await exec('node', [cli, 'note', 'start', note.id], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: 'prog-source' } });
  const worker = JSON.parse(stdout).id as string;
  // The fake agent echoes each input line once, so ECHO: counts what it really received.
  const count = async (text: string) => (await pane('prog-source')).split('\n').filter(line => line.startsWith('ECHO:') && line.includes(text)).length;
  const done = (reason: string, result?: string) => exec('node', [cli, 'card', 'done', '--reason', reason, ...(result ? ['--result', result] : [])], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: worker } });
  await done('Widget in production', 'https://example.com/delivery');
  await until(async () => await count(`[FORGE] ${worker} terminó lo que pediste: Widget in production Resultado: https://example.com/delivery`) > 0);
  await done('Widget in production', 'https://example.com/delivery');
  await sleep(300);
  assert.equal(await count('terminó lo que pediste: Widget in production'), 1);
  await done('Widget fixed again');
  await until(async () => await count(`[FORGE] ${worker} terminó lo que pediste: Widget fixed again`) > 0);
});

test('card done sends nothing to the owner, an unknown name, itself or a requester with no route, and still delivers', async () => {
  const before = await pane('prog-source');
  for (const [from, label] of [['owner', 'owner'], ['Daily report', 'unknown'], ['prog-source', 'self'], ['prog-gone', 'gone']] as const) {
    if (label === 'gone') await board.store.set({ ...board.card('prog-source')!, id: 'prog-gone', session: 'prog-gone', board: 'work' } as any);
    await owes('prog-source', from);
    assert.equal((await board.deliver('prog-source', `Delivered ${label}`)).delivery?.reason, `Delivered ${label}`);
  }
  await sleep(300);
  assert.equal(await pane('prog-source'), before);
});

test('card done tells who gave the work it clears, not who first asked the program (requestedBy)', async () => {
  await board.store.set({ id: 'prog-worker', kind: 'session', board: 'work', session: 'prog-worker', title: 'Worker', requestedBy: 'prog-source', updatedAt: new Date().toISOString() } as any);
  await owes('prog-worker', 'prog-other-asker');
  const before = await pane('prog-source');
  const done = await board.deliver('prog-worker', 'Other work in production');
  assert.deepEqual(done.delivery?.for, ['prog-other-asker']);
  await sleep(300);
  assert.equal(await pane('prog-source'), before, 'the first requester is not told about later work');
});

test('card done never starts a stopped routine just to tell it', async () => {
  config.routines = [{ id: 'daily', name: 'Daily', cadence: 'daily', session: 'rutina-daily' } as any];
  try {
    await board.refresh();
    await owes('prog-source', 'rutina-daily');
    await board.deliver('prog-source', 'Delivered to a routine');
    await sleep(300);
    await assert.rejects(tmux(config, ['has-session', '-t', '=rutina-daily']));
  } finally { delete config.routines; }
});
