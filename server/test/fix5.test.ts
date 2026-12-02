import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { paneText, tmux } from '../src/tmux.js';

// A card offers a text box only when something receives the message (canMessage); a routine whose session sleeps is
// started by the message; a fresh page load reads the outside list again once it is 10 s old (one read at a time).
delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-fix5-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean> | boolean, timeout = 8000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await check()) return; await sleep(100); } throw new Error('condition timed out'); }

let dir: string, config: Config, script: string, account: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-fix5-'));
  account = join(dir, 'accounts', 'fakeagent-1'); await mkdir(account, { recursive: true });
  script = join(dir, 'fakeagent');
  await writeFile(script, '#!/bin/sh\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n'); await chmod(script, 0o755);
  config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }, { id: 'routines', name: 'Routines', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true }],
    routines: [{ id: 'plain', name: 'Program routine', cadence: 'daily' }, { id: 'bound', name: 'Session routine', cadence: 'daily', session: 'bound-agent', agent: 'fake', model: 'test-model' }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test-model'], homesGlob: join(dir, 'accounts', '*'), homeEnv: 'FAKE_HOME', launch: `${script} --model {model}` } },
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock'),
  });
});
after(async () => {
  await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function serve(board: BoardService) {
  const http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const api = async (path: string, method = 'GET', value?: unknown) => {
    const response = await fetch(url + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: value === undefined ? undefined : JSON.stringify(value) });
    return { status: response.status, data: await response.json() };
  };
  return { api, close: () => new Promise<void>(resolve => http.close(() => resolve())) };
}

test('canMessage says which cards receive a message; a sessionless routine refuses it, a sleeping routine session is started by it', async () => {
  await tmux(config, ['new-session', '-d', '-s', 'live-agent', '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  const store = new Store(join(dir, 'message-state.json')); await store.load();
  await store.set({ id: 'gone-agent', kind: 'session', updatedAt: new Date().toISOString(), agent: 'fake' });
  const board = new BoardService(config, store);
  await until(async () => { await board.refresh(); return board.card('live-agent')?.agent === 'fake'; });
  const http = await serve(board);
  try {
    const { data: state } = await http.api('/api/state');
    const flag = (id: string) => state.cards.find((card: { id: string }) => card.id === id)?.canMessage;
    assert.equal(flag('live-agent'), true);
    assert.equal(flag('routine-plain'), false);
    assert.equal(flag('routine-bound'), true, 'a routine with a session receives a message while its session sleeps');
    assert.equal(flag('gone-agent'), false);
    assert.equal(state.cards.find((card: { id: string }) => card.id === 'routine-bound').session, null);

    // a routine without a session: refused, and nothing is recorded as said to it
    const refused = await http.api('/api/cards/routine-plain/message', 'POST', { text: 'Hola' });
    assert.equal(refused.status, 404);
    assert.equal(typeof refused.data.error, 'string');
    assert.deepEqual(board.card('routine-plain')?.thread, []);
    assert.equal(board.card('routine-plain')?.awaitingReply, false);

    // a routine whose session sleeps: the message starts it (as `forge routine run` does) and is its first task
    const sent = await http.api('/api/cards/routine-bound/message', 'POST', { text: 'WAKE-AND-READ' });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    assert.equal(sent.data.session, 'bound-agent');
    assert.equal(sent.data.awaitingReply, true);
    assert.equal(sent.data.canMessage, true);
    await until(async () => (await paneText(config, board.pane('routine-bound')!.id)).includes('ECHO:[OWNER] WAKE-AND-READ'));
    assert.equal(board.card('bound-agent'), undefined, 'the session shows only as its routine card');

    // the running routine session takes the next message in its pane
    assert.equal((await http.api('/api/cards/routine-bound/message', 'POST', { text: 'SECOND' })).status, 200);
    await until(async () => (await paneText(config, board.pane('routine-bound')!.id)).includes('ECHO:[OWNER] SECOND'));
  } finally {
    await http.close();
    await tmux(config, ['kill-session', '-t', '=bound-agent:']).catch(() => {});
    await tmux(config, ['kill-session', '-t', '=live-agent:']).catch(() => {});
  }
});

test('a fresh page load reads the outside list again once it is 10 s old, one read at a time, and closes only what the source confirms', async () => {
  const list = join(dir, 'outside.json'); const runs = join(dir, 'outside-runs.log'); const answered = join(dir, 'outside-answered.txt');
  await writeFile(list, JSON.stringify([{ id: 'a1', session: 'someone', label: 'Someone', text: 'Answered on WhatsApp?', since: '2026-10-21T10:00:00Z' }, { id: 'a2', session: 'someone', label: 'Someone', text: 'Still open at the source?', since: '2026-10-21T10:01:00Z' }]));
  await writeFile(answered, 'a1\n'); await writeFile(runs, '');
  const listHook = join(dir, 'outside-list'); const answerHook = join(dir, 'outside-answer');
  // the list read is slow enough that several loads land while it runs
  await writeFile(listHook, `#!/bin/sh\necho run >> '${runs}'\nsleep 0.5\ncat '${list}'\n`); await chmod(listHook, 0o755);
  // the dry-run check says "already answered" only for the ids the source really answered
  await writeFile(answerHook, `#!/bin/sh\nif grep -qx "$1" '${answered}'; then echo "ask $1 was already answered" >&2; exit 1; fi\nexit 0\n`); await chmod(answerHook, 0o755);
  const outside: Config = { ...config, routines: [], hooks: { externalAsks: listHook, answerExternalAsk: answerHook } };
  let now = Date.parse('2026-10-21T12:00:00Z');
  const store = new Store(join(dir, 'outside-state.json')); await store.load();
  const board = new BoardService(outside, store, () => new Date(now));
  await board.refresh();
  const runCount = async () => (await readFile(runs, 'utf8')).split('\n').filter(Boolean).length;
  const open = (state: { inbox: { questions: { id: string }[] }[] }, id: string) => state.inbox.some(item => item.questions.some(q => q.id === id));
  assert.ok(open(board.state, 'x:a1') && open(board.state, 'x:a2'));
  assert.equal(await runCount(), 1);
  const http = await serve(board);
  try {
    // both leave the outside list; a1 was answered on WhatsApp, a2 left the list without being answered
    await writeFile(list, '[]');
    now += 5000;
    assert.ok(open((await http.api('/api/state')).data, 'x:a1'));
    await sleep(800);
    assert.equal(await runCount(), 1, 'a list read 5 s ago is fresh enough');
    now += 10000;
    await Promise.all(Array.from({ length: 6 }, () => http.api('/api/state')));
    await until(() => !open(board.state, 'x:a1'));
    assert.equal(await runCount(), 2, 'six loads at once start one list read');
    assert.equal(store.questions['x:a1'].closeReason, 'answered outside');
    assert.ok(open(board.state, 'x:a2'), 'a question the source does not confirm as answered stays');
    assert.ok(!open((await http.api('/api/state')).data, 'x:a1'), 'the next load no longer shows it');
    await sleep(800);
    assert.equal(await runCount(), 2, 'a load right after a read starts none');
  } finally { await http.close(); }
});
