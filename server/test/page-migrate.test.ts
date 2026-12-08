import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import { walkPageId } from '../src/page-provider.js';
import { PAGE_COPY_SHIM } from '../src/page-copy.mjs';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-page-migrate-${process.pid}`;
delete process.env.TMUX; delete process.env.TMUX_PANE;

type Walk = { html?: string; pageStatus?: number; answersStatus?: number; answers?: object; answerSequence?: object[]; answerGets?: number; deleteStatus?: number; deletes: number; gets: number; verifiedAtDelete?: boolean };
let dir: string, base: string, boardBase: string, config: Config, store: Store, board: BoardService;
let erp: ReturnType<typeof createServer>, http: ReturnType<typeof createHttp>;
let now = new Date('2026-10-21T12:00:00Z');
const walks = new Map<string, Walk>();
const key = 'test-erp-key-must-stay-private';
const question = (id: string, url: string) => ({ id, cardId: null, session: 'owner', text: `Decision: ${url}`, context: `Context ${url}`, recommendation: `See ${url}`, askedAt: now.toISOString(), via: 'board' as const });
const wait = async (check: () => boolean | Promise<boolean>) => {
  for (let attempt = 0; attempt < 100; attempt++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('migration timed out');
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-page-migrate-'));
  erp = createServer(async (req, res) => {
    const path = new URL(req.url || '/', 'http://localhost').pathname;
    const id = path.match(/\/w\/([\w-]+)$/)?.[1] || path.match(/\/walkthroughs\/([\w-]+)/)?.[1];
    const walk = id && walks.get(id);
    if (!walk) { res.writeHead(404); res.end(); return; }
    if (path.startsWith('/api/')) assert.equal(req.headers['x-agent-key'], key);
    if (req.method === 'DELETE') {
      walk.deletes++;
      const page = Object.values(store.walkPages).find(item => item.erpId === id);
      walk.verifiedAtDelete = !!page && Object.values(store.questions).some(item => item.pageId === page.id) && await board.page(page.id).then(() => true, () => false);
      res.writeHead(walk.deleteStatus || 204); res.end(); return;
    }
    if (path.endsWith('/answers')) { walk.answerGets = (walk.answerGets || 0) + 1; res.writeHead(walk.answersStatus || 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(walk.answerSequence?.shift() || walk.answers || {})); return; }
    walk.gets++; res.writeHead(walk.pageStatus || 200, { 'Content-Type': 'text/html' }); res.end(walk.html || '');
  });
  await new Promise<void>(resolve => erp.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(erp.address() as import('node:net').AddressInfo).port}`;
  await writeFile(join(dir, 'key.env'), `PAGE_API_KEY=${key}\nPAGE_API_URL=${base}\n`);
  await writeFile(join(dir, 'walks.json'), '{}');
  const hook = join(dir, 'message.sh');
  await writeFile(hook, `#!/bin/sh\nprintf '%s\\n' "$2" >> '${join(dir, 'requests.txt')}'\n`, { mode: 0o700 });
  config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }, { id: 'routines', name: 'Routines', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true }], routines: [{ id: 'daily', name: 'Daily', cadence: 'daily' }], agents: {}, hooks: { messageSession: hook }, pageCheck: { pattern: `^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/w/[^\\s/]+` }, pageProvider: { pattern: `^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/w/[^\\s/]+`, pathIdPattern: '^/w/([A-Za-z0-9_-]{1,64})/?$', apiPath: '/api/v1/agent/walkthroughs', keyFile: join(dir, 'key.env'), keyName: 'PAGE_API_KEY', apiUrl: base, registryFile: join(dir, 'walks.json') } };
  store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store, () => new Date(now));
  http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  boardBase = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http.close(() => resolve()));
  await new Promise<void>(resolve => erp.close(() => resolve()));
});

test('a server whose config has no pageProvider never calls the external page (no copy, no answers read, no DELETE)', async () => {
  const id = 'no-erp-config'; const url = `${base}/w/${id}`;
  walks.set(id, { html: '<script>pageSync.load()</script>', answers: { p1: 'x' }, deletes: 0, gets: 0 });
  const bare = new Store(join(dir, 'no-erp-state.json')); await bare.load();
  bare.questions['q-no-erp'] = question('q-no-erp', url); await bare.save();
  const { pageProvider: _omit, ...withoutErp } = config;
  // A fake home points the legacy default at the fake external page, so an unexpected call would be seen here.
  const home = join(dir, 'fake-home'); await mkdir(join(home, 'Code/Project'), { recursive: true }); await mkdir(join(home, '.Project'), { recursive: true });
  await writeFile(join(home, 'Code/Project/.env'), `external page_AGENT_API_KEY=${key}\nexternal page_API_URL=${base}\n`); await writeFile(join(home, '.Project/walks.json'), '{}');
  const realHome = process.env.HOME; process.env.HOME = home;
  try {
    const isolated = new BoardService(withoutErp as Config, bare, () => new Date(now));
    await isolated.refresh(); await new Promise(resolve => setTimeout(resolve, 600)); await isolated.refresh();
  } finally { process.env.HOME = realHome; }
  const walk = walks.get(id)!;
  // only the public page's liveness check (a plain GET, as for any outside page) may run; nothing reads its answers or deletes it
  assert.deepEqual([walk.answerGets || 0, walk.deletes], [0, 0]);
  assert.equal(Object.keys(bare.walkPages).length, 0);
  walks.delete(id);
});

test('source copy imports answers, rewrites question/card/routine, serves with sandbox, then deletes once', async () => {
  const id = 'source-one'; const url = `${base}/w/${id}`;
  const source = join(dir, 'source.html'); await writeFile(source, '<h1>Source decision</h1>');
  await writeFile(join(dir, 'walks.json'), JSON.stringify({ [source]: { id } }));
  walks.set(id, { pageStatus: 404, answers: { pts: { a: 'Saved choice' } }, deletes: 0, gets: 0 });
  store.questions['q-source'] = question('q-source', url);
  store.cards['note-one'] = { id: 'note-one', kind: 'note', title: 'Note', updatedAt: now.toISOString(), links: [{ title: 'Decision', url, at: now.toISOString() }] };
  store.cards['routine-daily'] = { id: 'routine-daily', kind: 'routine', updatedAt: now.toISOString(), resultUrl: url, history: [{ date: '2026-10-21', status: 'ok', summary: '', result: url, startedAt: null, endedAt: now.toISOString() }] };
  await store.save(); await board.refresh();
  await wait(() => walks.get(id)!.deletes === 1 && walks.get(id)!.verifiedAtDelete !== undefined);
  const path = store.questions['q-source'].url!;
  assert.match(path, /^\/pages\/walk-/);
  assert.equal(store.questions['q-source'].storedPage, true);
  assert.deepEqual(store.questions['q-source'].savedAnswers, { pts: { a: 'Saved choice' } });
  assert.equal(store.cards['note-one'].links?.[0].url, path);
  assert.equal(store.cards['routine-daily'].resultUrl, path);
  assert.equal(store.cards['routine-daily'].history?.[0].result, path);
  assert.equal(walks.get(id)!.verifiedAtDelete, true);
  const page = await fetch(boardBase + path);
  assert.equal(page.status, 200);
  const served = await page.text();
  assert.ok(served.includes("window.location.replace('/#/pagina/q-source')"));
  assert.equal(served.replace(/<script>if\(window\.top===window\)[\s\S]*?<\/script>/, ''), `<h1>Source decision</h1>${PAGE_COPY_SHIM}`);
  assert.match(page.headers.get('content-security-policy') || '', /sandbox allow-scripts/);
  const saved = await fetch(`${boardBase}/api${path}/saved-answers`);
  assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { pts: { a: 'Saved choice' } });
  const byQuestion = await fetch(`${boardBase}/api/pages/q-source/saved-answers`);
  assert.equal(byQuestion.status, 200); assert.deepEqual(await byQuestion.json(), { pts: { a: 'Saved choice' } });
  assert.ok(!JSON.stringify(store).includes(key));
  assert.ok(!(await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(key));
  await board.refresh(); assert.equal(walks.get(id)!.deletes, 1);
});

test('live GET is copied when no registry source exists, and restart is idempotent', async () => {
  const id = 'live-two'; const url = `${base}/w/${id}`;
  walks.set(id, { html: '<h1>Live decision</h1>', answers: { tbl: { b: 'Yes' } }, deletes: 0, gets: 0 });
  store.questions['q-live'] = question('q-live', url); await store.save(); await board.refresh();
  await wait(() => walks.get(id)!.deletes === 1 && walks.get(id)!.verifiedAtDelete !== undefined);
  assert.ok(walks.get(id)!.gets >= 1);
  assert.equal((await fetch(boardBase + store.questions['q-live'].url)).status, 200);
  const reloaded = new Store(store.path); await reloaded.load();
  const restarted = new BoardService(config, reloaded, () => new Date(now));
  await restarted.refresh();
  assert.equal(walks.get(id)!.deletes, 1);
  assert.deepEqual(reloaded.questions['q-live'].savedAnswers, { tbl: { b: 'Yes' } });
});

test('context-only questions and card-only links migrate on board passes', async () => {
  const contextId = 'context-only'; const contextUrl = `${base}/w/${contextId}`;
  walks.set(contextId, { html: '<script>window.pageSync?.load()</script>', answers: { pts: { text: '</script><img>' } }, deletes: 0, gets: 0 });
  store.questions['q-context'] = { id: 'q-context', cardId: null, session: 'owner', text: 'Which option?', context: contextUrl, askedAt: now.toISOString(), via: 'board' };
  await store.save(); await board.refresh(); await wait(() => walks.get(contextId)!.deletes === 1);
  assert.equal(store.questions['q-context'].storedPage, true);
  assert.match(store.questions['q-context'].context || '', /^\/pages\/walk-/);
  const imported = await (await fetch(boardBase + store.questions['q-context'].url)).text();
  assert.match(imported, /window\.pageSync=\{load:async/);
  assert.match(imported, /\\u003c\/script\\u003e/);
  assert.equal((await board.page(store.questions['q-context'].pageId!)).toString(), '<script>window.pageSync?.load()</script>');

  const cardId = 'card-only'; const cardUrl = `${base}/w/${cardId}`;
  walks.set(cardId, { html: '<h1>Card page</h1>', answers: {}, deletes: 0, gets: 0 });
  store.cards['note-one'].links = [{ title: 'Card page', url: cardUrl, at: now.toISOString() }];
  await store.save(); await board.refresh(); await wait(() => walks.get(cardId)!.deletes === 1);
  const path = store.cards['note-one'].links![0].url;
  assert.match(path, /^\/pages\/walk-/);
  assert.equal((await fetch(boardBase + path)).status, 200);
});

test('failed answer read blocks copy and DELETE; missing HTML asks once across restart', async () => {
  const blocked = 'answers-fail'; const source = join(dir, 'blocked.html'); await writeFile(source, '<h1>Do not delete</h1>');
  await writeFile(join(dir, 'walks.json'), JSON.stringify({ [source]: { id: blocked } }));
  walks.set(blocked, { answersStatus: 503, deletes: 0, gets: 0 });
  store.questions['q-blocked'] = question('q-blocked', `${base}/w/${blocked}`); await store.save(); await board.refresh();
  await wait(async () => (await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(`"id":"${blocked}"`));
  assert.equal(walks.get(blocked)!.deletes, 0);
  assert.equal(store.questions['q-blocked'].storedPage, undefined);
  const missing = 'no-source'; walks.set(missing, { pageStatus: 404, answersStatus: 404, deletes: 0, gets: 0 });
  store.questions['q-missing'] = question('q-missing', `${base}/w/${missing}`);
  store.questions['q-missing-2'] = question('q-missing-2', `${base}/w/${missing}`); await store.save(); await board.refresh();
  await wait(() => !!store.questions['q-missing'].pageUnrecoverable);
  assert.equal(store.questions['q-missing'].republishRequestedAt, undefined, 'an asleep session is not woken');
  assert.equal(store.questions['q-missing-2'].republishRequestedAt, undefined);
  assert.equal(store.questions['q-missing'].pageUnrecoverable, true);
  await board.refresh();
  assert.deepEqual(board.state.inbox.flatMap(item => item.questions).find(item => item.id === 'q-missing')?.page, { state: 'expired' });
  assert.equal(walks.get(missing)!.deletes, 0);
  const sent = (await readFile(join(dir, 'requests.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  assert.equal(sent, 0);
  const reloaded = new Store(store.path); await reloaded.load();
  const restarted = new BoardService(config, reloaded, () => new Date(now)); await restarted.refresh();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await readFile(join(dir, 'requests.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length, sent);
});

test('a walk the external page already deleted (answers 404) is copied from its source file; nothing is lost or deleted twice', async () => {
  const id = 'gone-with-source'; const source = join(dir, 'gone.html'); await writeFile(source, '<h1>Recovered from disk</h1>');
  await writeFile(join(dir, 'walks.json'), JSON.stringify({ [source]: { id } }));
  walks.set(id, { pageStatus: 403, answersStatus: 404, deleteStatus: 404, deletes: 0, gets: 0 });
  store.questions['q-gone'] = question('q-gone', `${base}/w/${id}`); await store.save(); await board.refresh();
  await wait(() => !!store.questions['q-gone'].storedPage);
  const path = `/pages/${store.questions['q-gone'].pageId}`;
  const served = await fetch(boardBase + path);
  assert.equal(served.status, 200);
  assert.match(await served.text(), /Recovered from disk/);
  assert.equal(store.questions['q-gone'].pageUnrecoverable, false);
  assert.equal(walks.get(id)!.deletes, 0);
});

test('a live page with missing answers is blocked, even when its HTML is readable', async () => {
  const id = 'live-answers-missing'; walks.set(id, { html: '<h1>Live</h1>', answersStatus: 404, deletes: 0, gets: 0 });
  store.questions['q-live-missing'] = question('q-live-missing', `${base}/w/${id}`); await store.save(); await board.refresh();
  await wait(async () => walks.get(id)!.deletes > 0 || (await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(`"action":"blocked","id":"${id}"`));
  assert.equal(walks.get(id)!.deletes, 0);
  assert.equal(store.questions['q-live-missing'].storedPage, undefined);
});

test('a readable orphan copy is adopted, then an answer on the copy uses the board answer path', async () => {
  const id = 'orphan-answer'; const html = '<html><script>pageSync.save({choice:"Sí"})</script></html>';
  walks.set(id, { html, answers: { choice: 'old' }, deletes: 0, gets: 0 });
  const pageId = walkPageId(id);
  await mkdir(join(dir, 'pages'), { recursive: true });
  await writeFile(join(dir, 'pages', `${pageId}.html`), '<html><h1>Partial</h1></html>');
  store.questions['q-orphan'] = question('q-orphan', `${base}/w/${id}`); await store.save(); await board.refresh();
  await wait(async () => walks.get(id)!.deletes === 1 || (await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(`"action":"failed","id":"${id}"`));
  assert.equal(walks.get(id)!.deletes, 1);
  assert.equal((await board.page(pageId)).toString(), html);
  assert.match((await board.servedPage(pageId)).content.toString(), /forja-page-draft/);
  await board.answerPage('q-orphan', '{"choice":"Sí"}');
  await wait(() => store.questions['q-orphan'].closeReason === 'answered');
  assert.equal(store.questions['q-orphan'].closeReason, 'answered');
  assert.deepEqual(store.questions['q-orphan'].savedAnswers, { choice: 'Sí' });
  assert.ok(store.answers.some(answer => answer.questionId === 'q-orphan'));
  assert.match(await readFile(join(dir, 'requests.txt'), 'utf8'), /\[OWNER] Sobre .*choice/);
});

test('a changed external page answer after merge blocks DELETE', async () => {
  const id = 'answers-race'; walks.set(id, { html: '<h1>Race</h1>', answerSequence: [{}, { choice: 'first' }, { choice: 'second' }], deletes: 0, gets: 0 });
  store.questions['q-race'] = question('q-race', `${base}/w/${id}`); await store.save(); await board.refresh();
  await wait(async () => walks.get(id)!.deletes > 0 || (await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(`"action":"blocked","id":"${id}"`));
  assert.equal(walks.get(id)!.deletes, 0);
  assert.deepEqual(store.questions['q-race'].savedAnswers, { choice: 'first' });
});

test('symlink source cannot escape registry path and never authorizes DELETE', async () => {
  const id = 'linked-source'; const outside = join(dir, 'outside.html'); const link = join(dir, 'linked.html');
  await writeFile(outside, '<h1>Private source</h1>'); await symlink(outside, link);
  await writeFile(join(dir, 'walks.json'), JSON.stringify({ [link]: { id } }));
  walks.set(id, { pageStatus: 404, deletes: 0, gets: 0 });
  store.questions['q-linked'] = question('q-linked', `${base}/w/${id}`); await store.save(); await board.refresh();
  await wait(async () => (await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(`"id":"${id}"`));
  assert.equal(walks.get(id)!.deletes, 0);
  assert.equal(store.questions['q-linked'].storedPage, undefined);
});

test('an expired card-only walk never asks an asleep session to republish history', async () => {
  const id = 'missing-card'; const url = `${base}/w/${id}`;
  walks.set(id, { pageStatus: 403, answersStatus: 404, deletes: 0, gets: 0 });
  store.cards['prog-card'] = { id: 'prog-card', kind: 'session', updatedAt: now.toISOString(), links: [{ title: 'Old page', url, at: now.toISOString() }] };
  await store.save(); await board.refresh();
  await wait(async () => (await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(`"id":"${id}"`));
  assert.equal(store.cards['prog-card'].republishRequestedWalks, undefined);
  const sent = (await readFile(join(dir, 'requests.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  const reloaded = new Store(store.path); await reloaded.load();
  const restarted = new BoardService(config, reloaded, () => new Date(now)); await restarted.refresh();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await readFile(join(dir, 'requests.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length, sent);
  assert.equal(walks.get(id)!.deletes, 0);

  const denied = 'denied-live'; walks.set(denied, { pageStatus: 403, answers: { pts: {} }, deletes: 0, gets: 0 });
  store.cards['prog-denied'] = { id: 'prog-denied', kind: 'session', updatedAt: now.toISOString(), links: [{ title: 'Denied', url: `${base}/w/${denied}`, at: now.toISOString() }] };
  await store.save(); await board.refresh();
  await wait(async () => (await readFile(join(dir, 'page-migrate.jsonl'), 'utf8')).includes(`"id":"${denied}"`));
  assert.equal(store.cards['prog-denied'].republishRequestedWalks, undefined);
  assert.equal(walks.get(denied)!.deletes, 0);
});

test('copy failure cannot delete; failed DELETE retries from the verified copy after restart', async () => {
  const blockedDir = join(dir, 'copy-fail'); await mkdir(blockedDir);
  await writeFile(join(blockedDir, 'pages'), 'not a directory');
  const blockedStore = new Store(join(blockedDir, 'state.json')); await blockedStore.load();
  const copyId = 'copy-fail'; walks.set(copyId, { html: '<h1>Copy</h1>', answers: {}, deletes: 0, gets: 0 });
  blockedStore.questions['q-copy'] = question('q-copy', `${base}/w/${copyId}`); await blockedStore.save();
  const blockedBoard = new BoardService(config, blockedStore, () => new Date(now)); await blockedBoard.refresh();
  await wait(async () => (await readFile(join(blockedDir, 'page-migrate.jsonl'), 'utf8').catch(() => '')).includes('"action":"failed"'));
  assert.equal(walks.get(copyId)!.deletes, 0);
  assert.equal(blockedStore.questions['q-copy'].storedPage, undefined);

  const id = 'delete-retry'; const url = `${base}/w/${id}`;
  walks.set(id, { html: '<h1>Retry</h1>', answers: { pts: { saved: true } }, deleteStatus: 503, deletes: 0, gets: 0 });
  store.questions['q-retry'] = question('q-retry', url); await store.save(); await board.refresh();
  await wait(() => walks.get(id)!.deletes === 1);
  assert.equal(store.questions['q-retry'].storedPage, true);
  assert.equal(walks.get(id)!.verifiedAtDelete, true);
  const fetched = walks.get(id)!.gets;
  walks.get(id)!.answers = { pts: { saved: true, newChoice: 'from external page' } };
  walks.get(id)!.deleteStatus = 204;
  const reloaded = new Store(store.path); await reloaded.load();
  const restarted = new BoardService(config, reloaded, () => new Date(now)); await restarted.refresh();
  await wait(() => walks.get(id)!.deletes === 2);
  assert.equal(walks.get(id)!.gets, fetched);
  assert.deepEqual(reloaded.questions['q-retry'].savedAnswers, { pts: { saved: true, newChoice: 'from external page' } });
  assert.ok(Object.values(reloaded.walkPages).some(page => page.erpId === id && page.deletedAt));
});

test('migrated walk autosave persists a draft without answering, then sends the full final answer', async () => {
  const id = 'draft-contract';
  walks.set(id, { html: '<html><body><script>pageSync.load()</script></body></html>', answers: {}, deletes: 0, gets: 0 });
  store.questions['q-draft-contract'] = question('q-draft-contract', `${base}/w/${id}`);
  await store.save(); await board.refresh(); await wait(() => walks.get(id)!.deletes === 1);
  const q = store.questions['q-draft-contract'];
  // the external copy is deleted first; the board shows the kept page once the migration has saved and refreshed
  await wait(() => board.state.inbox.flatMap(item => item.questions).find(item => item.id === q.id)?.page?.drafts === true);
  assert.equal(board.state.inbox.flatMap(item => item.questions).find(item => item.id === q.id)?.page?.drafts, true);
  const served = (await board.servedPage(q.pageId!)).content.toString();
  const bridge = served.match(/(<script>(?:let __forjaSaves=0;)?window\.pageSync=\{load:async[\s\S]*?<\/script>)/)?.[1];
  assert.ok(bridge);
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const documentListeners: Record<string, ((event: unknown) => void)[]> = {};
  const posted: string[] = [];
  const parent = { postMessage: (message: { type: string; text: string }) => {
    posted.push(message.type);
    if (message.type !== 'forja-page-draft') return;
    assert.equal(message.text, JSON.stringify({ p1: 'partial' }));
    queueMicrotask(() => (listeners.message || []).forEach(listener => listener({ source: parent, data: { type: 'forja-page-drafted', ok: true } })));
  } };
  const document = { hidden: false, addEventListener: (type: string, listener: (event: unknown) => void) => (documentListeners[type] ||= []).push(listener), dispatchEvent: (event: { type: string }) => (documentListeners[event.type] || []).forEach(listener => listener(event)) };
  const frame = { parent, document, Event, addEventListener: (type: string, listener: (event: unknown) => void) => (listeners[type] ||= []).push(listener), removeEventListener: (type: string, listener: (event: unknown) => void) => { const list = listeners[type] || []; const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1); }, setTimeout, clearTimeout } as any;
  frame.window = frame;
  runInNewContext(bridge.slice(8, -9), frame);
  (listeners.message || []).forEach(listener => listener({ source: parent, data: { type: 'forja-page-flush' } }));
  assert.deepEqual(posted, ['forja-page-flushed']);
  assert.equal(document.hidden, false);
  await frame.pageSync.save({ p1: 'partial' });
  assert.equal(posted.at(-1), 'forja-page-draft');
  const draft = await fetch(`${boardBase}/api/pages/${q.id}/draft`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: JSON.stringify({ p1: 'partial' }) }) });
  assert.equal(draft.status, 200);
  assert.equal(q.closedAt, undefined);
  assert.deepEqual(store.walkPages[q.pageId!].savedAnswers, { p1: 'partial' });
  assert.equal((await readFile(join(dir, 'requests.txt'), 'utf8').catch(() => '')).includes('partial'), false);
  const maxDraft = await fetch(`${boardBase}/api/pages/${q.id}/draft`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(65536) }) });
  assert.equal(maxDraft.status, 200);
  const tooLong = await fetch(`${boardBase}/api/pages/${q.id}/draft`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(65537) }) });
  assert.equal(tooLong.status, 400);
  const opaqueOrigin = await fetch(`${boardBase}/api/pages/${q.id}/draft`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'null' }, body: JSON.stringify({ text: '{}' }) });
  assert.equal(opaqueOrigin.status, 403);
  const long = JSON.stringify({ p1: 'x'.repeat(60000) });
  const answer = await fetch(`${boardBase}/api/pages/${q.id}/answers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: long }) });
  assert.equal(answer.status, 200);
  await wait(() => q.closeReason === 'answered');
  assert.equal(q.closeReason, 'answered');
  assert.ok((await readFile(join(dir, 'requests.txt'), 'utf8')).includes(long));
  const closedDraft = await fetch(`${boardBase}/api/pages/${q.id}/draft`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '{}' }) });
  assert.equal(closedDraft.status, 409);
});

test('real legacy walkStore flushes a pending draft immediately and reports whether it saved', async () => {
  const old = await readFile(join(import.meta.dirname, 'fixtures', 'sample-page-legacy.html'), 'utf8');
  const code = old.slice(old.indexOf('function walkStore(key)'), old.indexOf('function showTab(k)'));
  assert.ok(code.startsWith('function walkStore(key)'));
  const isolated = new Store(join(dir, 'flush-state.json')); await isolated.load();
  await mkdir(join(dir, 'pages'), { recursive: true });
  isolated.walkPages['flush-walk'] = { id: 'flush-walk', erpId: 'flush-walk', savedAnswers: {}, copiedAt: now.toISOString() };
  isolated.questions['flush-q'] = { ...question('flush-q', ''), pageId: 'flush-walk', storedPage: true };
  await writeFile(join(dir, 'pages', 'flush-walk.html'), old);
  const bridge = (await new BoardService(config, isolated, () => new Date(now)).servedPage('flush-walk')).content.toString().match(/(<script>(?:let __forjaSaves=0;)?window\.pageSync=[\s\S]*?<\/script>)/)?.[1];
  assert.ok(bridge);
  const listeners: Record<string, ((event: any) => void)[]> = {};
  const docListeners: Record<string, ((event: any) => void)[]> = {};
  const posted: { type: string; text?: string; saved?: boolean }[] = [];
  const parent = { postMessage: (message: { type: string; text?: string; saved?: boolean }) => { posted.push(message); if (message.type === 'forja-page-draft') queueMicrotask(() => (listeners.message || []).forEach(listener => listener({ source: parent, data: { type: 'forja-page-drafted', ok: true } }))); } };
  const document = { readyState: 'complete', hidden: false, addEventListener: (type: string, listener: (event: any) => void) => (docListeners[type] ||= []).push(listener), dispatchEvent: (event: { type: string }) => (docListeners[event.type] || []).forEach(listener => listener(event)) };
  const values = new Map<string, string>();
  const frame = { parent, document, Event, localStorage: { getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => values.set(key, value) }, Date, setTimeout: (callback: () => void, ms: number) => ms === 3000 ? 1 : setTimeout(callback, ms), clearTimeout, addEventListener: (type: string, listener: (event: any) => void) => (listeners[type] ||= []).push(listener), removeEventListener: (type: string, listener: (event: any) => void) => { const list = listeners[type] || []; const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1); } } as any;
  frame.window = frame;
  runInNewContext(bridge.slice(8, -9) + code + '\nwindow.store=walkStore("legacy");', frame);
  await frame.store.remote();
  frame.store.save({ choice: 'owner' });
  assert.equal(posted.length, 0);
  (listeners.message || []).forEach(listener => listener({ source: parent, data: { type: 'forja-page-flush' } }));
  assert.deepEqual(posted.map(item => item.type), ['forja-page-draft', 'forja-page-flushed']);
  assert.equal(posted[0].text && JSON.parse(posted[0].text).choice, 'owner');
  assert.equal(posted[1].saved, true);
  assert.equal(document.hidden, false);
  posted.length = 0;
  (listeners.message || []).forEach(listener => listener({ source: parent, data: { type: 'forja-page-flush' } }));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'forja-page-flushed');
  assert.equal(posted[0].saved, false);
});

test('saved answers with $& or $\' are served byte for byte (no replacement patterns)', async () => {
  const id = 'dollar-answers';
  walks.set(id, { html: '<html><body><script>pageSync.load()</script></body></html>', answers: { p1: "a $& b $' c $` d $$" }, deletes: 0, gets: 0 });
  store.questions['q-dollar'] = question('q-dollar', `${base}/w/${id}`);
  await store.save(); await board.refresh(); await wait(() => walks.get(id)!.deletes === 1);
  const served = (await board.servedPage(store.questions['q-dollar'].pageId!)).content.toString();
  // the bridge escapes < > & in the seeded state; everything else, $ patterns included, stays as saved
  assert.ok(served.includes(JSON.stringify("a $& b $' c $` d $$").replace('&', '\\u0026')), served.slice(0, 600));
  assert.equal((served.match(/<script>pageSync\.load\(\)<\/script>/g) || []).length, 1);
});

test('a DELETE retry preserves the newer owner answer with its timestamp', async () => {
  const id = 'owner-newer';
  walks.set(id, { html: '<script>pageSync.load()</script>', answers: { p1: 'A', _ts: 1 }, deleteStatus: 503, deletes: 0, gets: 0 });
  store.questions['q-owner-newer'] = question('q-owner-newer', `${base}/w/${id}`);
  await store.save(); await board.refresh(); await wait(() => walks.get(id)!.deletes === 1);
  const q = store.questions['q-owner-newer'];
  await board.draftPage(q.id, JSON.stringify({ p1: 'B', _ts: 5 }));
  walks.get(id)!.deleteStatus = 204;
  now = new Date(now.getTime() + 2 * 3600000); await board.refresh(); await wait(() => walks.get(id)!.deletes === 2);
  assert.deepEqual(store.walkPages[q.pageId!].savedAnswers, { p1: 'B', _ts: 5 });
  assert.deepEqual(q.savedAnswers, { p1: 'B', _ts: 5 });
});

test('a public external page copy removes its injected pageSync before serving the Forge draft bridge', async () => {
  const id = 'erp-injected';
  const injected = '<html><body><script>pageSync.load()</script><script>window.pageSync = { async save(obj){ await fetch("/w/erp-injected/answers",{method:"POST"}) }, async load(){ return {} } };</script></body></html>';
  walks.set(id, { html: injected, answers: {}, deletes: 0, gets: 0 });
  const isolated = new Store(join(dir, 'injected-state.json')); await isolated.load();
  const service = new BoardService(config, isolated, () => new Date(now));
  isolated.questions['q-erp-injected'] = question('q-erp-injected', `${base}/w/${id}`);
  await isolated.save(); await service.refresh(); await wait(() => walks.get(id)!.deletes === 1);
  const served = (await service.servedPage(isolated.questions['q-erp-injected'].pageId!)).content.toString();
  assert.ok(served.includes('forja-page-draft'));
  assert.equal(served.includes('/w/erp-injected/answers'), false);
  assert.equal((served.match(/window\.pageSync\s*=/g) || []).length, 1);
  assert.ok(served.indexOf('window.pageSync=') < served.indexOf('pageSync.load()'));
});

test('a migrated walk page gets the copy script before the draft bridge and its own scripts', async () => {
  const id = 'copy-walk';
  walks.set(id, { html: '<!doctype html><html><head><title>Walk</title></head><body><button id="copy">Copiar respuestas</button><script>pageSync.load()</script><script>document.getElementById("copy").onclick=()=>navigator.clipboard.writeText("x")</script></body></html>', answers: {}, deletes: 0, gets: 0 });
  const isolated = new Store(join(dir, 'copy-state.json')); await isolated.load();
  const service = new BoardService(config, isolated, () => new Date(now));
  isolated.questions['q-copy-walk'] = question('q-copy-walk', `${base}/w/${id}`);
  await isolated.save(); await service.refresh(); await wait(() => walks.get(id)!.deletes === 1);
  const served = (await service.servedPage(isolated.questions['q-copy-walk'].pageId!)).content.toString();
  assert.ok(served.startsWith('<!doctype html>'));
  assert.equal(served.split(PAGE_COPY_SHIM).length, 2);
  assert.ok(served.indexOf('window.location.replace') < served.indexOf(PAGE_COPY_SHIM));
  assert.ok(served.indexOf(PAGE_COPY_SHIM) < served.indexOf('window.pageSync='));
  assert.ok(served.indexOf('window.pageSync=') < served.indexOf('pageSync.load()'));
});

test('migration records native submit capability from both sample page versions', async () => {
  for (const [name, nativeSubmit] of [['sample-page-legacy.html', false], ['sample-page-current.html', true]] as const) {
    const id = `scaffold-${nativeSubmit ? 'current' : 'old'}`;
    walks.set(id, { html: await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'), answers: {}, deletes: 0, gets: 0 });
    store.questions[`q-${id}`] = question(`q-${id}`, `${base}/w/${id}`);
    await store.save(); await board.refresh(); await wait(async () => { await board.refresh(); return walks.get(id)!.deletes === 1; });
    const q = store.questions[`q-${id}`];
    assert.equal(store.walkPages[q.pageId!].nativeSubmit, nativeSubmit);
    assert.equal(board.state.inbox.flatMap(item => item.questions).find(item => item.id === q.id)?.page?.drafts === true, !nativeSubmit);
  }
});
