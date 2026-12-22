import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { tmux, panes } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-it10-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string, home: string, script: string, log: string, config: Config, store: Store, board: BoardService;
const at = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
const identity = (id: string) => ({ sessionId: board.card(id)!.sessionId!, sessionCreated: board.card(id)!.sessionCreated! });
async function poll(check: () => Promise<boolean>, timeout = 6000) { const until = Date.now() + timeout; while (Date.now() < until) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('timed out'); }
async function launch(name: string, stubborn = false) {
  await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_LOG='${log}' FAKE_STUBBORN=${stubborn ? '1' : '0'} '${script}'`]);
  try { await poll(async () => { await board.refresh(); return !!board.card(name)?.sessionId; }); }
  catch { throw new Error(JSON.stringify({ name, pane: (await panes(config)).find(pane => pane.session === name), card: board.card(name), tombstone: store.tombstones[name] })); }
  return board.card(name)!;
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-it10-')); home = join(dir, 'account'); log = join(dir, 'fake.log'); script = join(dir, 'fakeagent');
  await mkdir(home); await writeFile(script, `#!/bin/sh\nprintf "START:%s\\n" "$*" >> '${log}'\nprintf "READY\\n"\nwhile IFS= read -r line; do printf "INPUT:%s\\n" "$line" >> '${log}'; if [ "$line" = /exit ] && [ "$FAKE_STUBBORN" != 1 ]; then exit 0; fi; done\n`); await chmod(script, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo', 'Por hacer', 'Archivadas'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }, { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }], agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: `'${script}'`, resume: `'${script}' --resume {id} --model {model}`, readyPattern: 'READY' } }, sessionCwd: dir });
  store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store); await board.refresh();
});
after(async () => { await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('Para ti includes questions and unseen delivery, while stopped sessions and notes rest in their columns', async () => {
  await store.set({ id: 'done', kind: 'session', updatedAt: at(30), workedAt: at(20), delivery: { reason: 'Ready', at: at(10) } });
  await store.set({ id: 'stopped', kind: 'session', updatedAt: at(20), workedAt: at(5) });
  await store.set({ id: 'note-one', kind: 'note', title: 'Follow up', board: 'programas', updatedAt: at(1), createdAt: at(1) });
  store.questions.q = { id: 'q', cardId: 'stopped', session: 'stopped', text: 'Decide?', askedAt: at(25), via: 'board', notifyError: 'silent migration' }; await store.save();
  await board.refresh();
  assert.deepEqual([board.card('done')?.why, board.card('done')?.column], ['finished', 0]);
  assert.deepEqual([board.card('stopped')?.why, board.card('stopped')?.column], ['question', 0]);
  assert.ok(!board.state.cards.some(card => card.id === 'note-one'));
  delete store.questions.q; await store.save(); await board.refresh();
  assert.equal(board.card('stopped')?.column, 2);
  assert.ok(!board.state.inbox.some(item => item.cardId === 'stopped' || item.cardId === 'note-one'));
});

test('manual order persists, next follows it, and leaving a column drops the manual position', async () => {
  for (const id of ['a', 'b', 'c']) await store.set({ id, kind: 'session', updatedAt: at(20), workedAt: at(20), delivery: { reason: id, at: at(10) } });
  await board.refresh();
  await board.order('c', 'a');
  assert.deepEqual(board.state.cards.filter(card => ['a', 'b', 'c'].includes(card.id)).map(card => card.id), ['c', 'a', 'b']);
  assert.deepEqual(board.next('c'), { cardId: 'a' });
  assert.deepEqual(board.next('b'), { cardId: null });
  const reloaded = new Store(store.path); await reloaded.load(); assert.deepEqual(reloaded.order['programas:0'].slice(-3), ['c', 'a', 'b']);
  await board.move('b', 'you', 'a');
  assert.ok(board.state.cards.findIndex(card => card.id === 'b') < board.state.cards.findIndex(card => card.id === 'a'));
  await board.move('c', 'rest');
  assert.equal(board.card('c')?.column, 2); assert.ok(!store.order['programas:0']?.includes('c'));
  assert.deepEqual(board.next('c'), { cardId: 'b' }, 'Siguiente keeps the served position after a card is seen');
  await assert.rejects(board.order('a', 'c'), /different column/);
});

test('old notes remain addressable but have no column or manual order', async () => {
  const saved = new Store(join(dir, 'activity-order.json')); await saved.load();
  const service = new BoardService(config, saved);
  for (const [id, created, updated] of [['older-active', 10, 1], ['newer-idle', 90, 40]] as const) {
    await saved.set({ id: `note-${id}`, kind: 'note', board: 'programas', title: id, createdAt: at(created), updatedAt: at(updated) });
  }
  await service.refresh();
  const notes = () => service.state.cards.filter(card => card.kind === 'note').map(card => card.id);
  assert.deepEqual(notes(), []);
  assert.equal(service.card('note-older-active')?.kind, 'note');
  await assert.rejects(service.order('note-newer-idle', 'note-older-active'), /different column/);
});

test('moves reject open questions, session work and starting a note by drag', async () => {
  store.questions.block = { id: 'block', cardId: 'a', session: 'a', text: 'Choose', askedAt: at(1), via: 'board', notifyError: 'silent migration' }; await store.save(); await board.refresh();
  await assert.rejects(board.move('a', 'rest'), /has open questions/);
  await assert.rejects(board.move('a', 'working'), /only the session/);
  await assert.rejects(board.move('a', 'todo'), /invalid column/);
  assert.equal((await board.move('a', 'archived')).column, 3);
  await store.set({ id: 'note-two', kind: 'note', board: 'programas', title: 'Do complete brief', work: 'First line\nSecond line', createdBy: 'owner', updatedAt: at(1), createdAt: at(1) }); await board.refresh();
  await assert.rejects(board.move('note-two', 'working'), /invalid move/);
  await store.set({ id: 'note-three', kind: 'note', board: 'programas', title: 'Archive me', updatedAt: at(1) }); await board.refresh();
  assert.ok((await board.move('note-three', 'archived')).closedAt);
});

test('Cerrar exits a cooperative CLI, kills a stubborn one, and Despertar uses the stored conversation id', async () => {
  const cooperative = await launch('cooperative');
  store.questions.close = { id: 'close', cardId: 'cooperative', session: 'cooperative', text: 'Still open?', askedAt: at(1), via: 'board', notifyError: 'silent migration' }; await store.save(); await board.refresh();
  await store.set({ ...store.cards.cooperative, resumeId: 'conversation-123', resumeHome: home, resumeCwd: dir }); await board.refresh();
  board.card('cooperative')!.turn = 'working';
  await assert.rejects(board.endCard('cooperative', false, identity('cooperative')), /working/);
  await board.endCard('cooperative', true, identity('cooperative'));
  assert.equal(board.card('cooperative')?.column, 3);
  assert.equal(store.questions.close.closeReason, 'closed');
  assert.ok(!(await panes(config)).some(pane => pane.session === 'cooperative'));
  assert.match(await readFile(log, 'utf8'), /INPUT:\/exit/);
  await board.reopenCard('cooperative');
  await poll(async () => (await readFile(log, 'utf8')).includes('--resume conversation-123'));
  await board.deleteCard('cooperative', true, identity('cooperative'));
  const stubborn = await launch('stubborn', true);
  const bin = join(dir, 'bin'); const kills = join(dir, 'kill-targets.txt');
  await mkdir(bin);
  await writeFile(join(bin, 'tmux'), `#!/bin/sh\ncase " $* " in *' kill-session '*) printf '%s\\n' "$*" >> '${kills}';; esac\nexec /usr/bin/tmux "$@"\n`, { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath}`;
  try { await board.endCard('stubborn', true, identity('stubborn')); }
  finally { process.env.PATH = originalPath; }
  assert.match(await readFile(kills, 'utf8'), new RegExp(`-t \\${stubborn.sessionId}\\b`), 'tmux kill targets the verified session ID');
  assert.equal(board.card('stubborn')?.column, 3);
  assert.ok(!(await panes(config)).some(pane => pane.session === 'stubborn'));
  assert.ok(cooperative.sessionId && stubborn.sessionId);
});

test('Borrar closes questions, persists a tombstone, and reserves the name against a new tmux identity', async () => {
  const first = await launch('delete-me');
  const firstPid = board.pane('delete-me')!.pid;
  store.questions.delete = { id: 'delete', cardId: 'delete-me', session: 'delete-me', text: 'Answer?', askedAt: at(1), via: 'board', notifyError: 'silent migration' }; await store.save(); await board.refresh();
  await board.deleteCard('delete-me', true, identity('delete-me')); await board.deleteCard('delete-me');
  assert.equal(board.card('delete-me'), undefined); assert.equal(store.questions.delete.closeReason, 'deleted'); assert.equal(store.tombstones['delete-me']?.sessionId, first.sessionId);
  await tmux(config, ['new-session', '-d', '-s', 'delete-me', '-c', dir, `exec '${script}'`]);
  await board.refresh();
  assert.notEqual((await panes(config)).find(pane => pane.session === 'delete-me')!.pid, firstPid);
  assert.equal(board.pane('delete-me'), undefined);
  assert.equal(board.card('delete-me'), undefined);
  assert.equal(store.tombstones['delete-me']?.sessionId, first.sessionId);
  assert.equal(board.availableName('delete-me'), 'delete-me-2');
  store.cards['delete-me'].deletedAt = at(31 * 24 * 60);
  await board.refresh();
  assert.ok(board.pane('delete-me'));
  assert.notEqual(board.pane('delete-me')?.pid, firstPid);
  assert.equal(store.tombstones['delete-me'], undefined);
});

test('paneless session without stored identity can be deleted or archived, but a live pane still requires identity', async () => {
  const saved = new Store(join(dir, 'legacy-paneless.json')); await saved.load();
  const service = new BoardService(config, saved);
  for (const id of ['legacy-delete', 'legacy-archive']) saved.cards[id] = { id, kind: 'session', board: 'programas', title: id, updatedAt: at(1) } as any;
  await saved.save(); await service.refresh();
  const http = createHttp(service); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
  const call = async (path: string, method: string, body: object) => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await call('/api/cards/legacy-delete', 'DELETE', {})).status, 204);
    assert.equal((await call('/api/cards/legacy-archive/move', 'POST', { to: 'archived' })).status, 200);
    const live = await launch('live-identity');
    assert.ok(live.sessionId);
    assert.equal((await call('/api/cards/live-identity', 'DELETE', {})).status, 409);
    assert.ok((await panes(config)).some(pane => pane.session === 'live-identity'));
  } finally { await new Promise<void>(resolve => http.close(() => resolve())); await board.deleteCard('live-identity', true, identity('live-identity')).catch(() => {}); }
});

test('Cerrar and Borrar refuse a customer and require force for measured work', async () => {
  const customer = await launch('customer-017');
  await assert.rejects(board.endCard(customer.id), /cannot archive/);
  await assert.rejects(board.deleteCard(customer.id, true), /cannot archive/);
  assert.ok((await panes(config)).some(pane => pane.session === customer.id));
  const working = await launch('busy-guard');
  await assert.rejects(board.endCard(working.id, false, identity(working.id)), /working/);
  await assert.rejects(board.deleteCard(working.id, false, identity(working.id)), /working/);
  assert.ok((await panes(config)).some(pane => pane.session === working.id));
  await board.deleteCard(working.id, true, identity(working.id));
});

test('HTTP order, move, end, delete and next expose the documented result and conflict', async () => {
  const saved = new Store(join(dir, 'http-state.json')); await saved.load();
  await saved.set({ id: 'http-end', kind: 'session', sessionId: '$end', sessionCreated: '123', updatedAt: at(20), workedAt: at(20) });
  await saved.set({ id: 'http-done', kind: 'session', sessionId: '$done', sessionCreated: '456', updatedAt: at(20), workedAt: at(20), delivery: { reason: 'Ready', at: at(10) } });
  const service = new BoardService(config, saved); await service.refresh();
  const http = createHttp(service); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
  const call = async (path: string, method = 'GET', body?: object) => {
    const response = await fetch(base + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  };
  try {
    assert.deepEqual((await call('/api/next')).data, { cardId: 'http-done' });
    assert.deepEqual((await call('/api/next?after=http-done')).data, { cardId: null });
    assert.equal((await call('/api/cards/http-done/order', 'POST', { before: null })).status, 200);
    const denied = await call('/api/cards/http-done/move', 'POST', { to: 'working' });
    assert.deepEqual(denied, { status: 409, data: { error: 'only the session decides it is working' } });
    const note = await service.note('No drag start');
    assert.deepEqual(await call(`/api/cards/${note.id}/move`, 'POST', { to: 'working' }), { status: 409, data: { error: 'invalid move' } });
    assert.equal((await call('/api/cards/http-done/move', 'POST', { to: 'rest' })).data.column, 2);
    assert.equal((await call('/api/cards/http-end/end', 'POST', {})).status, 409);
    assert.equal((await call('/api/cards/http-end/close', 'POST', {})).status, 409);
    assert.equal((await call('/api/cards/http-end/move', 'POST', { to: 'archived' })).status, 409);
    assert.equal((await call('/api/cards/http-done', 'DELETE')).status, 409);
    assert.equal((await call('/api/cards/http-done', 'DELETE', { sessionId: '$done', sessionCreated: 'wrong' })).status, 409);
    assert.equal((await call('/api/cards/http-end/end', 'POST', { sessionId: '$end', sessionCreated: '123' })).data.column, 3);
    assert.equal((await call('/api/cards/http-done', 'DELETE', { sessionId: '$done', sessionCreated: '456' })).status, 204);
    assert.equal((await call('/api/cards/http-done', 'DELETE')).status, 204);
  } finally { await new Promise<void>(resolve => http.close(() => resolve())); }
});
