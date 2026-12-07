import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { handleAgentRequest, startAgentSocket } from '../src/agent-socket.js';
import { askFormat, askHint } from '../src/ask-format.js';
import { tmux } from '../src/tmux.js';
import type { Card, Question } from '../src/types.js';

// Iteration 13 (docs/ref-api.md, "Iteración 13"): Decisiones one per question, "Cerradas sin ti" with Reabrir, the ask
// format record and the daily staleness facts and verdicts (both log-only first).
delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-decisiones-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const exec = promisify(execFile);
const cli = join(process.cwd(), '../cli/forja');
const now = new Date('2026-11-11T12:00:00Z');
const ago = (hours: number) => new Date(now.getTime() - hours * 3600000).toISOString();
let dir: string;
const boards = [{ id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], default: true },
  { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }];
const configFor = (extra: Partial<Config> = {}) => validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards, agents: {}, sessionCwd: dir, ...extra } as Config);
async function fresh(name: string, extra: Partial<Config> = {}) {
  const store = new Store(join(dir, `${name}.json`)); await store.load();
  const board = new BoardService(configFor(extra), store, () => now);
  return { store, board };
}
const line = (q: Question) => [q.label ?? null, q.waits?.who, q.waits?.name, q.waits?.blocked, q.waits?.rank];
const COMPLETE = { label: 'Pruebas del parser', recommendation: 'Sí, porque el caso falla', context: 'Qué pasó: el parser falló con una lista nueva. Quién pidió: el equipo de pruebas. Qué nota el cliente: nada. Sí: corro la prueba hoy. No: queda la versión anterior.' };

before(async () => { dir = await mkdtemp(join(tmpdir(), 'forja-decisiones-')); });
after(async () => { await tmux(configFor(), ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('A: each question carries its own label and who waits; customer, card and older undated questions keep this order', async () => {
  // customer-001's last message is unanswered since an hour ago: she waits (a customer waits only then)
  const status = join(dir, 'order-customers.json'), hook = join(dir, 'order-customer-status');
  await writeFile(status, JSON.stringify({ sessions: { 'customer-001': { name: 'customer-001', lastFrom: 'customer', lastAt: ago(1), lastText: 'Hola', waitingSince: ago(1) } } }));
  await writeFile(hook, `#!/bin/sh\ncat '${status}'\n`); await chmod(hook, 0o755);
  const { store, board } = await fresh('order', { hooks: { customerStatus: hook } });
  for (const id of ['prog-nuevo', 'prog-viejo', 'prog-encargo', 'prog-dueno']) await store.set({ id, kind: 'session', board: 'programas', title: id, work: `Trabajo de ${id} EN PRODUCCIÓN`, updatedAt: ago(200) });
  await store.set({ id: 'customer-001', kind: 'session', board: 'clientes', title: 'customer-001', updatedAt: ago(200) });
  await board.refresh();
  const viejo = await board.ask('prog-viejo', '¿Pregunta vieja?', undefined, undefined, undefined, 'Anuncios pausados', { askedAt: ago(24 * 40) });
  const nuevo = await board.ask('prog-nuevo', '¿Pregunta nueva?', 'Sí', 'Qué pasó: algo', undefined, 'Carrito de customer-044', { askedAt: ago(5) });
  const cliente = await board.ask('customer-001', '¿Le ofrezco el plan anual?', undefined, undefined, undefined, undefined, { askedAt: ago(1) });
  const encargo = await board.ask('prog-encargo', '¿Uso la plantilla nueva?', undefined, undefined, undefined, undefined, { askedAt: ago(2), for: 'prog-dueno' });
  await board.refresh();

  const q = (cardId: string) => board.card(cardId)!.questions[0];
  assert.deepEqual(line(q('prog-nuevo')), ['Carrito de customer-044', 'session', 'prog-nuevo', true, 2], 'the label is the question\'s own, not the card\'s work');
  assert.equal(q('prog-nuevo').recommendation, 'Sí');
  assert.deepEqual(line(q('customer-001')), [null, 'customer', 'customer-001', true, 0]);
  assert.deepEqual(line(q('prog-encargo')), [null, 'card', 'prog-dueno', true, 1], 'the card that gave the work waits');
  assert.equal(q('prog-viejo').waits?.since, viejo.askedAt);
  const decisions = board.state.inbox.filter(item => item.priority === 'decision').map(item => item.cardId);
  assert.deepEqual(decisions, ['customer-001', 'prog-encargo', 'prog-viejo', 'prog-nuevo'], 'a customer, a giver card, then stopped sessions oldest first');
  assert.deepEqual(board.next(null), { cardId: 'customer-001' }, 'Siguiente walks the same order');
  assert.ok(board.state.inbox.find(item => item.cardId === 'prog-encargo')!.questions[0].waits, 'the inbox item carries the same facts');
  assert.ok(nuevo.id && cliente.id && encargo.id);

  // a session still working on its question is not blocked and goes after the stopped ones
  const working = { ...board.card('prog-nuevo')!, turn: 'working' } as Card;
  const waits = (board as unknown as { questionWaits(card: Card, q: Question, cards: Card[]): Question['waits'] }).questionWaits(working, q('prog-nuevo'), board.state.cards);
  assert.deepEqual([waits?.who, waits?.blocked, waits?.rank], ['session', false, 3]);
});

test('B: "Cerradas sin ti" lists closes by a session, an outside agent or the check in 14 days, never the owner\'s; Reabrir returns it to its card', async () => {
  const { store, board } = await fresh('closed');
  await store.set({ id: 'prog-a', kind: 'session', board: 'programas', title: 'prog-a', updatedAt: ago(200) });
  await store.set({ id: 'prog-b', kind: 'session', board: 'programas', title: 'prog-b', updatedAt: ago(200) });
  await board.refresh();
  const bySession = await board.ask('prog-a', '¿Primera?', undefined, undefined, undefined, 'Primera', { askedAt: ago(30) });
  const byOutside = await board.ask('prog-a', '¿Segunda?', undefined, undefined, undefined, undefined, { askedAt: ago(29) });
  const byOwner = await board.ask('prog-b', '¿Tercera?', undefined, undefined, undefined, undefined, { askedAt: ago(28) });
  const answered = await board.ask('prog-b', '¿Cuarta?', undefined, undefined, undefined, undefined, { askedAt: ago(27) });
  await handleAgentRequest(board, { cmd: 'ask-close', session: 'prog-a', args: { questionId: bySession.id, reason: 'Ya se hizo (principio 1)' } });
  await handleAgentRequest(board, { cmd: 'ask-close', args: { questionId: byOutside.id, reason: 'principio 6: duplicada' } });
  await board.closeQuestion(byOwner.id, 'dismissed', 'owner');
  Object.assign(store.questions[answered.id], { closedAt: ago(3), closeReason: 'answered' });
  // closed before closedBy existed: a session's own words count; the board's own reasons do not; 15 days is too old
  store.questions.legacy = { id: 'legacy', cardId: 'prog-b', session: 'prog-b', text: '¿Vieja?', askedAt: ago(100), via: 'board', closedAt: ago(48), closeReason: 'owner 29-oct: sí' };
  store.questions.legacyOwner = { id: 'legacyOwner', cardId: 'prog-b', session: 'prog-b', text: '¿Otra?', askedAt: ago(100), via: 'board', closedAt: ago(48), closeReason: 'dismissed' };
  store.questions.tooOld = { id: 'tooOld', cardId: 'prog-b', session: 'prog-b', text: '¿Antigua?', askedAt: ago(400), via: 'board', closedAt: ago(24 * 15), closeReason: 'ya no aplica' };
  store.questions['x:ext'] = { id: 'x:ext', cardId: 'prog-b', session: 'prog-b', text: '¿De fuera?', askedAt: ago(10), via: 'whatsapp', externalId: 'ext', closedAt: ago(1), closeReason: 'resuelta', closedBy: 'session' };
  await store.save(); await board.refresh();

  const list = board.closedWithoutOwner();
  const sorted = <T extends unknown[]>(rows: T[]) => rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.deepEqual(sorted(list.map(item => [item.id, item.by, item.reopenable])), sorted([['x:ext', 'session', false], [bySession.id, 'session', true], [byOutside.id, 'outside', true], ['legacy', 'session', true]]));
  assert.deepEqual(list.slice(2).map(item => item.id), ['x:ext', 'legacy'], 'newest close first');
  const first = list.find(item => item.id === bySession.id)!;
  assert.deepEqual([first.title, first.name, first.cardId, first.reason], ['Primera', 'prog-a', 'prog-a', 'Ya se hizo (principio 1)']);
  assert.equal(store.questions[byOwner.id].closedBy, 'owner');

  await board.reopenQuestion(bySession.id);
  assert.equal(store.questions[bySession.id].closedAt, undefined);
  assert.ok(board.card('prog-a')!.questions.some(q => q.id === bySession.id), 'open again on the same card, for the same session');
  assert.ok(board.state.inbox.some(item => item.cardId === 'prog-a' && item.questions.some(q => q.id === bySession.id)));
  assert.ok(!board.closedWithoutOwner().some(item => item.id === bySession.id));
  await assert.rejects(board.reopenQuestion(byOwner.id), /cannot reopen/, 'what the owner closed is not his to reopen here');
  await assert.rejects(board.reopenQuestion(answered.id), /cannot reopen/);
  await assert.rejects(board.reopenQuestion('x:ext'), /cannot reopen/, 'an outside ask is closed in its own system');
  await assert.rejects(board.reopenQuestion('nope'), /question not found/);

  // the HTTP routes: the list, Reabrir (409 for what cannot), and service tokens cannot reopen
  const http = createHttp(board); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
    const got = await (await fetch(`${base}/api/questions/closed`)).json() as { items: { id: string }[] };
    assert.deepEqual(got.items.map(item => item.id), board.closedWithoutOwner().map(item => item.id));
    const post = (id: string) => fetch(`${base}/api/questions/${encodeURIComponent(id)}/reopen`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal((await post(byOwner.id)).status, 409);
    assert.equal((await post(byOutside.id)).status, 200);
    assert.equal(store.questions[byOutside.id].closedAt, undefined);
  } finally { await new Promise(resolve => http.close(resolve)); }
});

test('C: a plain question needs no heading warning and appears in Para ti in both modes', async () => {
  // the pure check
  assert.deepEqual(askFormat(COMPLETE).missing, []);
  assert.equal(askFormat(COMPLETE).visible, false);
  assert.deepEqual(askFormat({ ...COMPLETE, context: COMPLETE.context.replace('Qué nota el cliente: nada.', 'Qué nota el cliente: un botón nuevo en su panel.') }).missing, []);
  assert.deepEqual(askFormat({ ...COMPLETE, context: COMPLETE.context.replace('Qué nota el cliente: nada.', 'Qué nota el cliente: un botón nuevo.'), page: '/tmp/x.html' }).missing, []);
  assert.deepEqual(askFormat({ context: 'A plain context sentence.' }).missing, []);
  assert.deepEqual(askFormat({}).missing, []);
  assert.equal(askFormat({}).visible, null);
  assert.equal(askHint(askFormat(COMPLETE), 'q', false), null);
  assert.equal(askHint(askFormat({ label: 'x' }), 'q', false), null);

  for (const mode of ['log', 'on'] as const) {
    const { store, board } = await fresh(`format-${mode}`, mode === 'on' ? { askFormat: { mode } } : {});
    await store.set({ id: 'prog-a', kind: 'session', board: 'programas', title: 'prog-a', updatedAt: ago(200) });
    await board.refresh();
    const bare = await handleAgentRequest(board, { cmd: 'ask', args: { session: 'prog-a', text: '¿Algo?' } });
    assert.equal(bare.ok, true, 'never refuses');
    assert.equal(bare.hint, undefined);
    const full = await handleAgentRequest(board, { cmd: 'ask', args: { session: 'prog-a', text: '¿Todo?', ...COMPLETE } });
    assert.equal(full.hint, undefined);
    const silent = await handleAgentRequest(board, { cmd: 'ask', args: { session: 'prog-a', text: '¿Mudada?', silent: true } });
    assert.equal(silent.hint, undefined);
    await board.refresh();
    const inbox = board.state.inbox.flatMap(item => item.questions.map(q => q.id));
    assert.equal(inbox.includes(bare.questionId!), true, `${mode}: a plain question is in Para ti`);
    assert.ok(inbox.includes(full.questionId!));
    store.questions[bare.questionId!].formatMissing = ['whatHappened'];
    await board.refresh();
    assert.ok(board.state.inbox.some(item => item.questions.some(q => q.id === bare.questionId)), 'an older stored heading warning no longer hides the question');
    assert.ok(board.card('prog-a')!.questions.some(q => q.id === bare.questionId), 'the card still has it');
    const rows = (await readFile(join(dir, 'ask-format.jsonl'), 'utf8')).trim().split('\n').map(text => JSON.parse(text)).filter(row => row.mode === mode);
    const rowFor = (id: string) => rows.find(row => row.questionId === id);
    assert.deepEqual(rowFor(bare.questionId!).missing, []);
    assert.deepEqual(rowFor(full.questionId!).missing, []);
    assert.equal(rowFor(silent.questionId!), undefined, 'a silent move is not an ask to measure');
    assert.ok(!JSON.stringify(rows).includes('¿Algo?'), 'the log holds no question text');
  }
  assert.throws(() => configFor({ askFormat: { mode: 'block' as 'on' } }), /Invalid askFormat config/);
  assert.throws(() => configFor({ staleCheck: { mode: 'on', extra: 1 } as unknown as { mode: 'on' } }), /Invalid staleCheck config/);
});

test('D: open questions with staleness facts; a verdict is only "would close" in log mode and closes into Cerradas sin ti when on', async () => {
  for (const mode of ['log', 'on'] as const) {
    const { store, board } = await fresh(`stale-${mode}`, mode === 'on' ? { staleCheck: { mode } } : {});
    await store.set({ id: 'prog-hecho', kind: 'session', board: 'programas', title: 'prog-hecho', work: 'Arreglo EN PRODUCCIÓN (merge abc)', workedAt: ago(10), updatedAt: ago(10), delivery: { reason: 'Listo y en master', at: ago(8) } });
    await store.set({ id: 'prog-quieto', kind: 'session', board: 'programas', title: 'prog-quieto', work: 'Esperando', workedAt: ago(500), updatedAt: ago(500) });
    await board.refresh();
    const hecho = await board.ask('prog-hecho', '¿Publico el arreglo?', undefined, undefined, undefined, 'Publicar arreglo', { askedAt: ago(24 * 20) });
    const quieto = await board.ask('prog-quieto', '¿Sigo?', undefined, undefined, undefined, undefined, { askedAt: ago(48) });
    await board.refresh();
    const facts = (await handleAgentRequest(board, { cmd: 'questions' })).questions as ReturnType<BoardService['questionFacts']>;
    assert.deepEqual(facts.map(item => item.id), [hecho.id, quieto.id], 'oldest first');
    const [one, two] = facts;
    assert.deepEqual([one.label, one.ageDays, one.asker, one.alive, one.workedSinceAsked, one.saysShipped, one.deliveredSinceAsked?.reason], ['Publicar arreglo', 20, 'gone', false, true, true, 'Listo y en master']);
    assert.deepEqual([two.ageDays, two.workedSinceAsked, two.saysShipped, two.deliveredSinceAsked], [2, false, false, null]);

    const verdict = await handleAgentRequest(board, { cmd: 'close-stale', session: 'rutina-pendientes', args: { questionId: hecho.id, reason: 'principio 1: ya está en producción' } });
    assert.equal(verdict.action, mode === 'on' ? 'closed' : 'would close');
    assert.equal(!!store.questions[hecho.id].closedAt, mode === 'on');
    assert.equal(board.closedWithoutOwner().some(item => item.id === hecho.id && item.by === 'check'), mode === 'on');
    const log = (await readFile(join(dir, 'stale-check.jsonl'), 'utf8')).trim().split('\n').map(text => JSON.parse(text)).filter(row => row.questionId === hecho.id);
    assert.deepEqual(log.map(row => [row.action, row.by, row.reason]), [[verdict.action, 'rutina-pendientes', 'principio 1: ya está en producción']]);
    await assert.rejects(handleAgentRequest(board, { cmd: 'close-stale', args: { questionId: quieto.id } }), /reason required/);
    await assert.rejects(handleAgentRequest(board, { cmd: 'close-stale', args: { questionId: 'nope', reason: 'x' } }), /question not found/);
  }
});

test('CLI: forge ask prints only the id without a heading warning; forge questions lists and takes a verdict', async () => {
  const sock = join(dir, 'agent.sock');
  const store = new Store(join(dir, 'cli.json')); await store.load();
  const board = new BoardService(validate({ ...configFor(), agentSocket: sock } as Config), store, () => now);
  await store.set({ id: 'prog-a', kind: 'session', board: 'programas', title: 'prog-a', updatedAt: ago(200) });
  await board.refresh();
  const socket = await startAgentSocket(board);
  const env: NodeJS.ProcessEnv = { ...process.env, FORJA_AGENT_SOCKET: sock, FORJA_STRICT: '1' }; delete env.TMUX; delete env.TMUX_PANE;
  try {
    const asked = await exec(cli, ['ask', '--session', 'prog-a', '--label', 'Algo', '¿Algo?'], { env });
    const id = asked.stdout.trim();
    assert.match(id, /^[0-9a-f-]{36}$/, 'stdout is only the id, as scripts read it');
    assert.equal(asked.stderr, '');
    // a caller that reads both streams together and takes the last line (a pane, `2>&1 | tail -1`) still gets the id
    const both = await exec('sh', ['-c', `"$0" ask --session prog-a '¿Otra?' 2>&1 | tail -n 1`, cli], { env });
    assert.match(both.stdout.trim(), /^[0-9a-f-]{36}$/);
    const plain = await exec(cli, ['questions'], { env });
    assert.match(plain.stdout, new RegExp(`^${id}\\t0d\\tgone\\tquieta\\t-\\tAlgo$`, 'm'));
    const json = JSON.parse((await exec(cli, ['questions', '--json'], { env })).stdout);
    assert.ok(json.some((q: { id: string }) => q.id === id));
    const closed = await exec(cli, ['questions', '--close-stale', id, '--reason', 'principio 6: duplicada'], { env });
    assert.equal(closed.stdout.trim(), `would close\t${id}`);
    await assert.rejects(exec(cli, ['questions', '--close-stale', id], { env }), /needs --reason/);
  } finally { socket.close(); }
});

test('the forja alias and forge CLI give identical whoami and board output', async () => {
  const sock = join(dir, 'alias.sock');
  const store = new Store(join(dir, 'alias.json')); await store.load();
  const board = new BoardService(validate({ ...configFor(), agentSocket: sock } as Config), store, () => now);
  await store.set({ id: 'prog-alias', kind: 'session', board: 'programas', title: 'Alias visible', updatedAt: ago(2) });
  await board.refresh();
  const socket = await startAgentSocket(board);
  const env: NodeJS.ProcessEnv = { ...process.env, FORJA_AGENT_SOCKET: sock, FORJA_STRICT: '1' }; delete env.TMUX; delete env.TMUX_PANE;
  const forge = join(process.cwd(), '../cli/forge');
  try {
    const oldWho = await exec(cli, ['whoami', '--session', 'prog-alias'], { env });
    const newWho = await exec(forge, ['whoami', '--session', 'prog-alias'], { env });
    assert.equal(newWho.stdout, 'prog-alias\n');
    assert.deepEqual([oldWho.stdout, oldWho.stderr], [newWho.stdout, newWho.stderr]);
    const oldBoard = await exec(cli, ['board'], { env });
    const newBoard = await exec(forge, ['board'], { env });
    assert.match(newBoard.stdout, /Programas\t[^\n]*Alias visible\t/);
    assert.deepEqual([oldBoard.stdout, oldBoard.stderr], [newBoard.stdout, newBoard.stderr]);
  } finally { socket.close(); }
});

test('E: forge card line leaves one dated line on another card, saying who wrote it, and wakes, starts or moves nothing', async () => {
  const { store, board } = await fresh('lines');
  await store.set({ id: 'prog-tablero', kind: 'session', board: 'programas', title: 'prog-tablero', work: 'Tablero', updatedAt: ago(200), resumeId: 'abc', resumeHome: dir });
  await store.set({ id: 'prog-otro', kind: 'session', board: 'programas', title: 'prog-otro', updatedAt: ago(200) });
  await store.set({ id: 'note-x', kind: 'note', board: 'programas', title: 'Nota', updatedAt: ago(10), createdAt: ago(10) });
  await board.refresh();
  const before = board.card('prog-tablero')!;
  const asked = await handleAgentRequest(board, { cmd: 'card-line', session: 'prog-otro', args: { to: 'prog-tablero', text: 'Cambié Para ti (iteración 13): commit abc; deshacer: git revert abc' } });
  await handleAgentRequest(board, { cmd: 'card-line', args: { to: 'prog-tablero', text: 'Segunda línea', from: 'rutina-pendientes' } });
  await handleAgentRequest(board, { cmd: 'card-line', args: { to: 'prog-tablero', text: 'Tercera' } });
  assert.equal(asked.card?.id, 'prog-tablero');
  await board.refresh();
  const after = board.card('prog-tablero')!;
  assert.deepEqual(after.lines?.map(line => [line.by, line.text, line.at]), [['prog-otro', 'Cambié Para ti (iteración 13): commit abc; deshacer: git revert abc', now.toISOString()], ['rutina-pendientes', 'Segunda línea', now.toISOString()], ['fuera de tmux', 'Tercera', now.toISOString()]]);
  assert.deepEqual([after.column, after.turn, after.dot, after.why, after.awaitingReply, after.thread, after.closedAt, after.pending ?? []], [before.column, before.turn, before.dot, before.why, before.awaitingReply, before.thread, before.closedAt, before.pending ?? []], 'nothing else about the card changes');
  assert.ok(!board.state.inbox.some(item => item.cardId === 'prog-tablero'), 'not a Para ti item');
  assert.equal(board.state.cards.filter(card => card.kind === 'note').length, 0, 'no new note card');
  const reloaded = new Store(store.path); await reloaded.load(); assert.equal(reloaded.cards['prog-tablero'].lines?.length, 3, 'stored');
  for (let i = 0; i < 25; i++) await board.addCardLine('prog-tablero', `línea ${i}`, 'x');
  assert.equal(board.card('prog-tablero')!.lines!.length, 20, 'the last 20');
  await assert.rejects(handleAgentRequest(board, { cmd: 'card-line', args: { to: 'nadie', text: 'x' } }), /card not found/);
  await assert.rejects(handleAgentRequest(board, { cmd: 'card-line', args: { to: 'note-x', text: 'x' } }), /card not found/, 'a note is work to start, not a card to leave a line on');
  await assert.rejects(handleAgentRequest(board, { cmd: 'card-line', args: { to: 'prog-otro', text: 'dos\nlíneas' } }), /invalid line/);
  await assert.rejects(handleAgentRequest(board, { cmd: 'card-line', args: { to: 'prog-otro', text: ' ' } }), /invalid line/);
  await assert.rejects(handleAgentRequest(board, { cmd: 'card-line', args: { to: 'prog-otro', text: 'x'.repeat(501) } }), /invalid line/);
});

test('CLI: forge card line --to prints the card and the time; refuses without --to', async () => {
  const sock = join(dir, 'agent-line.sock');
  const store = new Store(join(dir, 'cli-line.json')); await store.load();
  const board = new BoardService(validate({ ...configFor(), agentSocket: sock } as Config), store, () => now);
  await store.set({ id: 'prog-tablero', kind: 'session', board: 'programas', title: 'prog-tablero', updatedAt: ago(200) });
  await board.refresh();
  const socket = await startAgentSocket(board);
  const env: NodeJS.ProcessEnv = { ...process.env, FORJA_AGENT_SOCKET: sock, FORJA_STRICT: '1' }; delete env.TMUX; delete env.TMUX_PANE;
  try {
    const out = await exec(cli, ['card', 'line', '--to', 'prog-tablero', '--from', 'example-host', 'Cambié', 'Para ti'], { env });
    assert.equal(out.stdout.trim(), `prog-tablero\t${now.toISOString()}`);
    assert.deepEqual(board.card('prog-tablero')!.lines?.map(line => [line.by, line.text]), [['example-host', 'Cambié Para ti']]);
    await assert.rejects(exec(cli, ['card', 'line', 'sin destino'], { env }), /needs --to/);
  } finally { socket.close(); }
});

test('review r1: a replacement close is the board\'s own; a page close is the session\'s; a staleness verdict never drops an answer', async () => {
  const { store, board } = await fresh('review1', { staleCheck: { mode: 'on' } });
  await store.set({ id: 'prog-a', kind: 'session', board: 'programas', title: 'prog-a', updatedAt: ago(200) });
  await store.set({ id: 'prog-b', kind: 'session', board: 'programas', title: 'prog-b', updatedAt: ago(200) });
  await board.refresh();
  const ayer = await board.ask('prog-a', '¿Pendientes de ayer?', undefined, undefined, undefined, 'Pendientes ayer', { askedAt: ago(24) });
  const hoy = await board.ask('prog-a', '¿Pendientes de hoy?', undefined, undefined, undefined, 'Pendientes hoy', { askedAt: ago(1) });
  const html = join(dir, 'otra.html'); await writeFile(html, '<h1>Otra</h1>');
  const otra = await board.ask('prog-b', '¿Otra tarjeta?', undefined, undefined, html, undefined, { askedAt: ago(1) });
  await assert.rejects(handleAgentRequest(board, { cmd: 'ask-close', session: 'prog-a', args: { questionId: ayer.id, reason: 'Reemplazada', replacedBy: otra.id } }), /invalid replaced-by/, 'only a newer open question of the same card replaces it');
  await assert.rejects(handleAgentRequest(board, { cmd: 'ask-close', session: 'prog-a', args: { questionId: ayer.id, reason: 'Reemplazada', replacedBy: ayer.id } }), /invalid replaced-by/);
  await handleAgentRequest(board, { cmd: 'ask-close', session: 'prog-a', args: { questionId: ayer.id, reason: 'Reemplazada por la de hoy', replacedBy: hoy.id } });
  assert.equal(store.questions[ayer.id].closedBy, 'system');
  assert.ok(!board.closedWithoutOwner().some(item => item.id === ayer.id), 'a replaced question is not one closed without him');
  await handleAgentRequest(board, { cmd: 'page-close', session: 'prog-b', args: { ref: otra.id, reason: 'ya no aplica' } });
  assert.equal(store.questions[otra.id].closedBy, 'session');
  // answered and still sending: the verdict is refused and the answer stays
  store.questions[hoy.id].pendingAnswer = { text: 'Sí', at: ago(0), via: 'board' }; await store.save();
  await assert.rejects(handleAgentRequest(board, { cmd: 'close-stale', args: { questionId: hoy.id, reason: 'vieja' } }), /already answered/);
  assert.equal(store.questions[hoy.id].pendingAnswer?.text, 'Sí');
  assert.equal(store.questions[hoy.id].closedAt, undefined);
});
