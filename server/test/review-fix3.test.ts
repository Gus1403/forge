import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';

const at = new Date('2026-10-21T12:00:00Z');
const config: Config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC', boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true }], agents: {} };
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
async function until(check: () => boolean) { for (let i = 0; i < 50; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('condition timed out'); }
async function service(suffix: string, hooks?: Config['hooks']) {
  const dir = await mkdtemp(join(tmpdir(), `forja-fix3-${suffix}-`));
  const store = new Store(join(dir, 'state.json')); await store.load();
  return { dir, store, board: new BoardService({ ...config, hooks }, store, () => at) };
}
const ask = (id: string) => ({ id, session: 'owner', label: 'Owner', text: `${id}?`, since: at.toISOString() });

test('outside list omissions require dry-run confirmation, rate limit checks, and reopen on reappearance', async () => {
  const { dir, store, board } = await service('outside');
  let current = at;
  (board as any).clock = () => current;
  const log = join(dir, 'checks.log'); const hook = join(dir, 'check.sh');
  await writeFile(hook, `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "$1" "$2" "$3" "$FORJA_HOOK_DRY_RUN" >> '${log}'\ncase "$1" in answered) echo "ask $1 was already answered" >&2; exit 1;; unknown) echo "unknown ask id $1" >&2; exit 1;; other) echo 'disk full' >&2; exit 1;; esac\necho "would close $1"\n`); await chmod(hook, 0o700);
  board.config.hooks = { answerExternalAsk: hook };
  const sync = () => (board as any).syncQuestions();
  (board as any).externalAsks = ['open', 'answered', 'unknown', 'other', 'overflow'].map(ask); (board as any).externalFetched = true; await sync();
  (board as any).externalAsks = []; (board as any).externalFetched = true; await sync();
  assert.equal(store.questions['x:open'].closedAt, undefined);
  assert.equal(store.questions['x:other'].closedAt, undefined);
  assert.equal(store.questions['x:overflow'].closedAt, undefined);
  assert.equal(store.questions['x:answered'].closeReason, 'answered outside');
  assert.equal(store.questions['x:unknown'].closeReason, 'answered outside');
  const first = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(first.length, 4); assert.ok(first.every(line => line.endsWith('|--close|check|1')));
  (board as any).externalFetched = true; await sync();
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 5);
  current = new Date(at.getTime() + 600000);
  (board as any).externalFetched = true; await sync();
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 8);
  (board as any).externalAsks = [ask('answered'), ask('unknown')]; (board as any).externalFetched = true; await sync();
  assert.equal(store.questions['x:answered'].closedAt, undefined);
  assert.equal(store.questions['x:answered'].closeReason, undefined);
  assert.equal(store.questions['x:unknown'].closedAt, undefined);
  store.dismissed.push('dismissed'); (board as any).externalAsks = [ask('dismissed')]; (board as any).externalFetched = true; await sync();
  assert.equal(store.questions['x:dismissed'], undefined);
});

test('outside list leaves an answer already in progress open', async () => {
  const { store, board } = await service('answering');
  store.questions['x:active'] = { id: 'x:active', cardId: null, session: 'owner', text: 'Active?', askedAt: at.toISOString(), via: 'whatsapp', externalId: 'active' };
  let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
  (board as any).deliverLine = async () => gate; (board as any).refresh = async () => board.state;
  const answering = board.answerQuestion('x:active', 'yes');
  (board as any).externalAsks = []; (board as any).externalFetched = true;
  await (board as any).syncQuestions();
  assert.equal(store.questions['x:active'].closedAt, undefined);
  release(); await answering; await until(() => store.questions['x:active'].closeReason === 'answered');
});

test('paneless preflight cannot delete or close a newly live same-name session', async () => {
  for (const action of ['delete', 'close'] as const) {
    const { board } = await service(`identity-${action}`);
    let stopped = false;
    (board as any).state.cards = [{ id: 'old', kind: 'session', board: 'work', session: null, workActive: false }];
    (board as any).refresh = async () => { (board as any).state.cards = [{ id: 'old', kind: 'session', board: 'work', session: 'old', sessionId: '$new', sessionCreated: 'new', workActive: false }]; return board.state; };
    (board as any).stopSession = async () => { stopped = true; };
    await assert.rejects(action === 'delete' ? board.deleteCard('old', false, undefined) : board.endCard('old', false, undefined), /stale session/);
    assert.equal(stopped, false);
  }
});

test('late draft is refused while final answer saves and cannot overwrite the final snapshot', async () => {
  const { store, board } = await service('draft');
  store.questions.q = { id: 'q', cardId: null, session: 'owner', text: 'Choice?', askedAt: at.toISOString(), via: 'board', pageId: 'walk', storedPage: true };
  store.walkPages.walk = { id: 'walk', erpId: 'walk', savedAnswers: {}, copiedAt: at.toISOString(), deletedAt: at.toISOString() };
  const realSave = store.save.bind(store); let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve); let calls = 0;
  store.save = (() => ++calls === 1 ? gate.then(realSave) : realSave()) as typeof store.save;
  const lines: string[] = []; (board as any).deliverLine = async (_q: unknown, line: string) => { lines.push(line); };
  (board as any).refresh = async () => board.state;
  const final = board.answerPage('q', '{"choice":"final","_ts":2}');
  await assert.rejects(board.draftPage('q', '{"choice":"old","_ts":1}'), /already answered/);
  release(); await final; await until(() => store.questions.q.closeReason === 'answered');
  assert.equal(lines.length, 1); assert.match(lines[0], /final/);
  assert.deepEqual(store.questions.q.savedAnswers, { choice: 'final', _ts: 2 });
  assert.deepEqual(store.walkPages.walk.savedAnswers, { choice: 'final', _ts: 2 });
  assert.equal(store.questions.q.closeReason, 'answered');
  await assert.rejects(board.draftPage('q', '{}'), /already answered/);
});

test('sample legacy page exposes drafts and sample current page keeps its own submit', async () => {
  for (const [name, drafts] of [['sample-page-legacy.html', true], ['sample-page-current.html', false]] as const) {
    const { dir, store, board } = await service(name);
    const html = await readFile(fixture(name), 'utf8'); await mkdir(join(dir, 'pages'));
    await writeFile(join(dir, 'pages', 'walk.html'), html);
    store.walkPages.walk = { id: 'walk', erpId: 'walk', savedAnswers: {}, copiedAt: at.toISOString(), deletedAt: at.toISOString() };
    store.questions.q = { id: 'q', cardId: null, session: 'owner', text: 'Choice?', askedAt: at.toISOString(), via: 'board', pageId: 'walk', storedPage: true };
    const served = await board.servedPage('walk'); assert.equal(served.content.toString().includes('forja-page-draft'), drafts);
    const page = (board as any).publicQuestion(store.questions.q).page;
    assert.equal(page.drafts === true, drafts);
    assert.equal(store.walkPages.walk.nativeSubmit, !drafts);
    const reloaded = new Store(store.path); await reloaded.load();
    assert.equal(reloaded.walkPages.walk.nativeSubmit, !drafts);
  }
});

for (const next of ['draft', 'page answer', 'option answer']) test('overlapping question saves: ' + next, async () => {
  const { store, board } = await service('overlap');
  store.questions.q = { id: 'q', cardId: null, session: 'sample', text: 'Choice?', askedAt: at.toISOString(), via: 'board', storedPage: true, pageDrafts: true };
  board.refresh = async () => board.state;
  board['deliverPendingAnswer'] = async () => {};
  if (next === 'option answer') {
    await Promise.all([
      board.setQuestionOptions('q', { options: [{ label: 'First' }, { label: 'Second' }] }, 'session'),
      board.answerCardQuestion('q', { optionIds: ['o2'] }),
    ]);
    assert.equal(board['answerDelivery'](store.questions.q).answerText, 'Second');
  } else {
    await Promise.all([board.draftPage('q', 'one'), next === 'draft' ? board.draftPage('q', 'two') : board.answerPage('q', 'two')]);
    const q = JSON.parse(await readFile(store.path, 'utf8')).questions.q;
    assert.equal(q.savedAnswers, 'two');
    assert.equal(q.pendingAnswer?.text, next === 'draft' ? undefined : 'two');
  }
});

test('already answered hook closes immediately without recording a local answer', async () => {
  const { dir, store, board } = await service('outside');
  const hook = join(dir, 'answer.sh');
  await writeFile(hook, '#!/bin/sh\necho "ask $1 was already answered" >&2\nexit 1\n', { mode: 0o700 });
  board.config.hooks = { answerExternalAsk: hook };
  board.refresh = async () => board.state;
  board['externalAsks'] = [ask('other')];
  await board['syncQuestions']();
  const id = 'x:other';
  await board.answerCardQuestion(id, { text: 'Second' });
  await until(() => !board['answering'].has(id));
  await board['syncQuestions'](); // The cached list predates the hook refusal.
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.questions[id].closeReason, 'answered outside');
  assert.ok(disk.questions[id].closedAt);
  assert.equal(disk.questions[id].pendingAnswer, undefined);
  assert.equal(disk.questions[id].answerAttempt, undefined);
  assert.deepEqual(disk.answers, []);
});
