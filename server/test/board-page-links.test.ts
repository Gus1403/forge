// A link to a page stored on the board (`/pages/<id>`, e.g. a migrated routine page) must open that page through its
// own handler, never through the card's file endpoint (docs/ref-api.md Iteration 6 §5). Bug seen 2026-10-22: the
// routine card's result `/pages/walk-…` opened `/api/cards/:id/file?path=…`, which answered {"error":"not found"}.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-page-links-${process.pid}`;
delete process.env.TMUX; delete process.env.TMUX_PANE;

const PAGE = 'walk-c3100091cdc0e97068df78489e0875b1';
const URL_ = `/pages/${PAGE}`;
let http: ReturnType<typeof createHttp>, base: string;
let linkHref: (cardId: string, url: string) => unknown;

before(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-page-links-'));
  const config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'routines', name: 'Rutinas', columns: ['Tú', 'Trabajando', 'Descanso'], groups: ['you', 'working', 'rest'], routines: true, default: true }], routines: [{ id: 'tratos', name: 'Tratos', cadence: 'daily' }], agents: {} } as unknown as Config;
  const store = new Store(join(dir, 'state.json')); await store.load();
  await mkdir(join(dir, 'pages'), { recursive: true });
  await writeFile(join(dir, 'pages', `${PAGE}.html`), '<!doctype html><title>Tratos</title><h1 id="walk">Tratos al día</h1>');
  store.walkPages[PAGE] = { id: PAGE, erpId: 'erp-id', savedAnswers: {}, copiedAt: '2026-10-22T13:03:18.750Z', deletedAt: '2026-10-22T13:03:19.557Z' };
  // the routine card as stored after the migration: its result and its history row reference the copied page
  (store.cards as Record<string, unknown>)['routine-tratos'] = {
    id: 'routine-tratos', kind: 'routine', title: 'Tratos al día', routine: 'tratos', resultUrl: URL_, links: [],
    history: [{ date: '2026-10-22', status: 'ok', summary: 'Tratos revisados', result: URL_ }],
  };
  await store.save();
  http = createHttp(new BoardService(config, store, () => new Date('2026-10-22T14:00:00Z')));
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
  // the web module runs in a browser: it resolves relative links against the board's own origin
  (globalThis as { window?: unknown }).window = { location: { origin: base } };
  // a path in a variable: tsx loads the web module at run time; the server's tsc project does not type-check web code
  const webApi = '../../web/src/api.ts';
  ({ linkHref } = await import(webApi));
});
after(async () => { await new Promise<void>(resolve => http.close(() => resolve())); });

test('a routine result /pages/walk-… opens the stored page through /pages/:id, not the card file endpoint', async () => {
  // every place that renders a card's resultUrl, history result, delivery result or link calls linkHref (web/src/links.ts)
  const link = linkHref('routine-tratos', URL_);
  const href = typeof link === 'string' ? link : (link as { href?: string } | null)?.href;
  const res = await fetch(`${base}${href}`);
  const body = await res.text();
  assert.deepEqual(link, { href: URL_, newTab: true }, `linkHref gave ${JSON.stringify(link)}, which answers ${res.status} ${body}`);
  assert.equal(res.status, 200, `${res.status} ${body}`);
  assert.match(res.headers.get('content-type') || '', /^text\/html/);
  assert.match(body, /<h1 id="walk">Tratos al día<\/h1>/);
});

test('an absolute filesystem path still goes through the card file endpoint', () => {
  assert.deepEqual(linkHref('prog-reporte', '/home/owner/informe.pdf'), { href: '/api/cards/prog-reporte/file?path=%2Fhome%2Fowner%2Finforme.pdf', newTab: true });
});
