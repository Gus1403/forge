// A local file a card links to or delivers (a routine's result, a report) opens from the board wherever it lives,
// keeps opening after the file is deleted (Forge keeps a copy), and never answers raw JSON to a person: a file that
// cannot be shown says why on the card and on a small page. Secret-shaped files are refused when they are linked.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-result-files-${process.pid}`;
delete process.env.TMUX; delete process.env.TMUX_PANE;

let http: ReturnType<typeof createHttp>, base: string, board: BoardService, store: Store, dir: string, roots: string, work: string;
let now = Date.parse('2026-11-03T14:00:00Z');
const tick = () => { now += 61000; };
const file = (card: string, path: string, headers: Record<string, string> = {}) => fetch(`${base}/api/cards/${card}/file?path=${encodeURIComponent(path)}`, { headers });
async function settled<T>(read: () => T | undefined, what: string) {
  for (let i = 0; i < 100; i++) { const value = read(); if (value !== undefined) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.fail(`never settled: ${what}`);
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-result-files-'));
  roots = join(dir, 'allowed'); work = join(dir, 'work', 'runs');
  await mkdir(roots, { recursive: true }); await mkdir(work, { recursive: true });
  const config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, fileRoots: [roots], linkHosts: [], boards: [{ id: 'routines', name: 'Routines', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true, default: true }], routines: [{ id: 'calls', name: 'Calls of the day', cadence: 'daily' }], agents: {} } as unknown as Config;
  store = new Store(join(dir, 'state', 'state.json')); await mkdir(join(dir, 'state')); await store.load();
  (store.cards as Record<string, unknown>)['prog-report'] = { id: 'prog-report', kind: 'session', board: 'routines', title: 'Report', links: [] };
  await store.save();
  board = new BoardService(config, store, () => new Date(now));
  http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
  await board.refresh();
});
after(async () => { await new Promise<void>(resolve => http.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });

test("a routine's result outside the file roots opens, and still opens after the file is deleted", async () => {
  const page = join(work, '2026-11-03', 'calls.html');
  await mkdir(join(work, '2026-11-03')); await writeFile(page, '<h1>15 leads to call</h1>');
  const card = await board.routine('done', 'calls', 'ok', 'Done: 15 leads', page);
  assert.equal(card.resultUrl, page);
  const live = await file('routine-calls', page);
  assert.equal(live.status, 200, await live.clone().text());
  assert.equal(await live.text(), '<h1>15 leads to call</h1>');
  assert.equal(live.headers.get('content-security-policy'), 'sandbox allow-scripts');
  await rm(page);
  const kept = await file('routine-calls', page);
  assert.equal(kept.status, 200);
  assert.equal(await kept.text(), '<h1>15 leads to call</h1>');
});

test('the live file wins while it exists: an updated report shows its new content', async () => {
  const report = join(work, 'weekly.md');
  await writeFile(report, '# Week 1');
  await board.addCardLink('prog-report', 'Weekly', report);
  await writeFile(report, '# Week 2');
  assert.equal(await (await file('prog-report', report)).text(), '# Week 2');
  await rm(report);
  assert.equal(await (await file('prog-report', report)).text(), '# Week 2', 'the copy follows the last version served');
});

test('a delivery result is kept too', async () => {
  const pdf = join(work, 'quote.pdf');
  await writeFile(pdf, '%PDF-1.4 sample');
  await board.deliver('prog-report', 'Quote ready', pdf);
  await rm(pdf);
  const res = await file('prog-report', pdf);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
});

test('secret-shaped files are refused when linked or delivered, with the reason', async () => {
  const env = join(work, '.env'); await writeFile(env, 'NAME=value');
  const key = join(work, 'id_ed25519'); await writeFile(key, 'key');
  const leaked = join(work, 'notes.md'); await writeFile(leaked, `# Notes\n${'-'.repeat(5)}BEGIN OPENSSH ${'PRIVATE'} KEY${'-'.repeat(5)}\nabc\n`);
  for (const path of [env, key, leaked]) {
    await assert.rejects(board.addCardLink('prog-report', 'Secret', path), /file refused: .* looks like a secret/);
    await assert.rejects(board.deliver('prog-report', 'Secret', path), /file refused: .* looks like a secret/);
  }
  assert.ok(!board.card('prog-report')!.links.some(link => [env, key, leaked].includes(link.url)));
});

test('old links are copied by the next pass; a file already gone shows why on the card', async () => {
  const old = join(work, 'old.txt'); await writeFile(old, 'old result');
  const gone = join(work, 'gone.html');
  const folder = join(work, 'a-folder'); await mkdir(folder);
  const binary = join(work, 'blob.bin'); await writeFile(binary, Buffer.from([0, 1, 2, 255]));
  const saved = store.cards['prog-report'];
  store.cards['prog-report'] = { ...saved, links: [...(saved.links || []), ...[old, gone, folder, binary].map(url => ({ title: 'x', url, at: new Date(now).toISOString() }))] };
  await store.save();
  tick(); await board.refresh();
  const problems = await settled(() => board.state.cards.find(card => card.id === 'prog-report')?.fileProblems?.[gone] ? board.state.cards.find(card => card.id === 'prog-report')!.fileProblems : undefined, 'file problems on the card');
  assert.deepEqual({ gone: problems[gone], folder: problems[folder], binary: problems[binary], old: problems[old] }, { gone: 'gone', folder: 'folder', binary: 'not viewable', old: undefined });
  await rm(old);
  assert.equal(await (await file('prog-report', old)).text(), 'old result');
  assert.equal(store.cards['prog-report'].fileProblems, undefined, 'the reason is shown, never stored');
});

test('a file that cannot be shown answers a person with a page, not JSON', async () => {
  const gone = join(work, 'gone.html');
  const html = await file('prog-report', gone, { accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-US' });
  assert.equal(html.status, 404);
  assert.match(html.headers.get('content-type') || '', /^text\/html/);
  assert.match(await html.text(), /This file no longer exists/);
  const es = await file('prog-report', gone, { accept: 'text/html', 'accept-language': 'es-MX,es;q=0.9' });
  assert.match(await es.text(), /Este archivo ya no existe/);
  const unlinked = await file('prog-report', join(work, 'never-linked.html'), { accept: 'text/html' });
  assert.equal(unlinked.status, 404);
  assert.match(await unlinked.text(), /This file is not on this card/);
  const api = await file('prog-report', join(work, 'never-linked.html'));
  assert.deepEqual(await api.json(), { error: 'not found' });
});

test('copies nothing links to any more are deleted', async () => {
  const temp = join(work, 'temp.txt'); await writeFile(temp, 'temp');
  await board.addCardLink('prog-report', 'Temp', temp);
  const copies = join(dir, 'state', 'files');
  const before = (await readdir(copies)).length;
  store.cards['prog-report'] = { ...store.cards['prog-report'], links: (store.cards['prog-report'].links || []).filter(link => link.url !== temp) };
  await store.save();
  tick(); await board.refresh();
  let left = before;
  for (let i = 0; i < 100 && left !== before - 1; i++) { await new Promise(resolve => setTimeout(resolve, 20)); left = (await readdir(copies)).length; }
  assert.equal(left, before - 1);
});
