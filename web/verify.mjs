// Browser verification of Forge (iteración 15) and of everything it keeps from iterations 7–14: starts the mock API and
// a preview of the production build, then walks the thread list (folders, glyphs, order, children, archived, pinned,
// rename, ⋯, FLIP under the pointer, ↑/↓, the hover preview, ⌘K), the thread (its status sentence, the pinned question
// that the composer answers, folded turns, Conversación and Terminal, waking, the document panel), Para ti one decision
// at a time (S / N / →, Todas, Terminado, Antiguas, Cerradas sin ti), pages, notes given to a session,
// Configuración (Cuentas, Salud, Apariencia), uploads, hidden tabs and a 200-thread list, at desktop and phone size in
// light and dark. It writes PNGs to verify/ and fails on any console error, failed request (except the 4xx it provokes
// on purpose and asserts) or phone overflow. Run: npm run verify
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { byLang, EN, L, LANG, lit, tr } from './i18n-test.mjs';
import { lifecycleEvents, RELAYED_OWNER, STEPS_ANSWER, stepsTurn } from './sample/conversation.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(root, 'verify');
mkdirSync(out, { recursive: true });
// VERIFY_ONLY=perf,term … runs only those sections while iterating; a full run wipes old PNGs.
const ONLY = (process.env.VERIFY_ONLY || '').split(',').filter(Boolean);
const want = (name) => !ONLY.length || ONLY.includes(name);
if (!ONLY.length) for (const f of readdirSync(out)) if (f.endsWith('.png')) unlinkSync(path.join(out, f));

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const mockPort = await freePort();
const webPort = await freePort();
const MOCK = `http://127.0.0.1:${mockPort}`;
const WEB = `http://127.0.0.1:${webPort}`;

const children = [];
function start(cmd, args, env) {
  const child = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  child.log = () => log;
  children.push(child);
  return child;
}
async function waitFor(url, child) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      /* not up yet */
    }
    if (child.exitCode !== null) throw new Error(`process exited:\n${child.log()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout waiting for ${url}\n${child.log()}`);
}
const mockProc = start(process.execPath, ['sample/server.mjs'], { MOCK_PORT: String(mockPort), MOCK_QUIET: '1', MOCK_REPLY_MS: '800' });
const webProc = start(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--port', String(webPort), '--strictPort'], { MOCK_PORT: String(mockPort) });
await waitFor(`${MOCK}/api/state`, mockProc);
await waitFor(`${WEB}/`, webProc);

const mock = (pathname, body) => fetch(`${MOCK}${pathname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const apiState = async () => (await fetch(`${MOCK}/api/state`)).json();
/** How the client names the mock's models (format.ts modelName). */
const modelNameOf = (id) => ({ 'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-fable-5-1': 'Fable 5.1', 'gpt-6-sol': 'GPT-6 Sol', 'gpt-6-astra': 'GPT-6 Astra' })[id] ?? id;

/** Para ti → Todas with every folded group opened (a card's or a customer's questions in a row are one row). */
const openGroups = (page) => page.evaluate(() => { for (const g of document.querySelectorAll('.grp[aria-expanded="false"]')) g.click(); });
/** Terminado (what ended and he has not opened) starts folded, with no number; this opens it. */
const openFinished = async (page) => {
  const head = page.locator('.g-done .tg');
  await head.waitFor();
  if ((await head.getAttribute('aria-expanded')) === 'false') await head.click();
};
const problems = { console: [], requests: [], asserts: [] };
/** The composer's send (owner's GO 2026-11-12): Enter on a desk; on a touch screen Enter is a new line and the round
 * button sends. */
const submit = (page, box) => (page.touch ? box.locator('xpath=ancestor::div[contains(@class,"ccb")]').locator('.ccs').click() : box.press('Enter'));
const shots = [];
function check(cond, message) {
  if (!cond) problems.asserts.push(message);
}

const browser = await chromium.launch();

const VIEWS = {
  desk: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

async function session(view, { expect401 = false, expectOffline = false, initScript, ignoreConsole, liveDefault = false, context: extra } = {}) {
  const context = await browser.newContext({ ...VIEWS[view], locale: L.locale, ...extra });
  // the language under test (VERIFY_LANG; English by default, like the app): Spanish is this device's choice
  if (LANG === 'es') await context.addInitScript(() => { try { if (!localStorage.getItem('forge.lang.set')) { localStorage.setItem('forge.lang', 'es'); localStorage.setItem('forge.lang.set', '1'); } } catch { /* no storage */ } });
  // Texto en vivo is on in a new chat by default (owner GO 2026-11-30). These browsers start with it turned off, stored
  // exactly as the switch stores it, so the new-chat sections keep testing the terminal start; `liveDefault` keeps a
  // fresh browser's default (liveTextDefault). A section that turns it on keeps that choice.
  if (!liveDefault) await context.addInitScript(() => { try { if (localStorage.getItem('forja.newSession.liveText') === null) localStorage.setItem('forja.newSession.liveText', '0'); } catch { /* no storage */ } });
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  page.touch = view === 'phone';
  // which section opened this page (a failed request names it)
  const who = (new Error().stack?.split('\n')[2] ?? '').trim().split(' ')[1] ?? '?';
  // The app's startup reads (/api/me, /api/accounts, /api/automations, /api/hosts, /api/deleted) can take seconds on a loaded machine: a reload or a full navigation
  // while one is in flight cuts it (net::ERR_ABORTED; reproduced with a 3 s delay on them). A step that reloads or
  // leaves the document waits for them first, so it never cuts what the page is still reading.
  // Opening a thread also posts its /seen, which a reload would cut the same way.
  const startup = new Set();
  page.on('request', (r) => /\/api\/(?:(?:me|accounts|automations|hosts|deleted)|cards\/[^/]+\/seen)$/.test(r.url()) && startup.add(r));
  // A slow page can start a read after the step began to leave it, before the new document takes over: the step cuts
  // that one, so it is not a failure. Anything asked earlier still counts.
  let leaving = false;
  const late = new WeakSet();
  page.on('request', (r) => leaving && !r.isNavigationRequest() && late.add(r));
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) leaving = false; });
  const leave = async (go) => {
    // (what changed just before may still be bringing a read: a moment, and that one is waited for too)
    await settled();
    await new Promise((r) => setTimeout(r, 100));
    await settled();
    leaving = true;
    try { return await go(); } finally { leaving = false; }
  };
  const settle = (r) => startup.delete(r);
  page.on('requestfinished', settle);
  page.on('requestfailed', settle);
  const settled = async () => {
    for (let end = Date.now() + 15000; startup.size && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  };
  const reload = page.reload.bind(page);
  page.reload = (o) => leave(() => reload(o));
  const goto = page.goto.bind(page);
  page.goto = async (url, o) => {
    const here = new URL(page.url() === 'about:blank' ? 'about:blank' : page.url());
    const there = new URL(url, page.url() === 'about:blank' ? undefined : page.url());
    // (a goto to the very URL it is on reloads the document too)
    if (here.href !== 'about:blank' && (there.origin !== here.origin || there.pathname !== here.pathname || there.href === here.href)) return leave(() => goto(url, o));
    return goto(url, o);
  };
  let closing = false;
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (expect401 && /401/.test(msg.text())) return;
    if (expectOffline && /ERR_FAILED|ERR_CONNECTION/.test(msg.text())) return;
    if (ignoreConsole?.test(msg.text())) return;
    if (page.expectedStatus && msg.text().includes(`status of ${page.expectedStatus}`)) return;
    problems.console.push(`[${view}] ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.console.push(`[${view}] pageerror: ${err.message}`));
  page.on('requestfailed', async (req) => {
    if (closing || expectOffline) return;
    if (late.has(req) && req.failure()?.errorText === 'net::ERR_ABORTED') return;
    // Leaving a page aborts its open event stream; that is not a failure.
    if (/\/api\/events(\?conversation=[^&]+(&only=conversation)?(&task=[^&]+)?)?$/.test(req.url()) && req.failure()?.errorText === 'net::ERR_ABORTED') return;
    // Opening or closing a task's drawer reopens the conversation stream with `&task=`; the feed cancels the reads it
    // started under the previous stream (its newest page, status and tasks share that stream's AbortSignal).
    // The "/" menu's skills are read when a thread opens; leaving the page right away cuts that read.
    if (/\/api\/cards\/[^/]+\/conversation(\/status|\/tasks|\/skills)?(\?[^/]*)?$/.test(req.url()) && req.failure()?.errorText === 'net::ERR_ABORTED') return;
    // A stored page leaves the board the moment its own answer closes its question: its request is cut, not failed.
    if (req.failure()?.errorText === 'net::ERR_ABORTED' && /\/api\/pages\/[^/]+\/answers$/.test(req.url())) return;
    // The new-build check (src/fresh.ts, every 60 s) fetches "/"; leaving the page cuts it.
    if (req.failure()?.errorText === 'net::ERR_ABORTED' && !req.isNavigationRequest() && req.url() === `${WEB}/`) return;
    // Iteración 15: the Terminal counter's POST, cut when the test leaves the page right after switching tabs.
    if (req.failure()?.errorText === 'net::ERR_ABORTED' && /\/api\/metrics\/terminal-open$/.test(req.url())) return;
    // The microphone's readiness check (GET /api/health, once per page load) is cut when the test leaves the page.
    if (req.failure()?.errorText === 'net::ERR_ABORTED' && /\/api\/health$/.test(req.url())) return;
    // A cancelled upload cuts the chunks it was sending (docs/ref-api.md §6).
    if (req.failure()?.errorText === 'net::ERR_ABORTED' && page.cancelling && /\/api\/(?:cards\/[^/]+\/)?uploads\/[^/?]+\?offset=\d+$/.test(req.url())) return;
    // Chromium reports a 204 as aborted once the answer is in: there is no body to finish loading.
    if (req.failure()?.errorText === 'net::ERR_ABORTED' && (await req.response().catch(() => null))?.status() === 204) return;
    problems.requests.push(`[${view} ${who} at ${page.url()}] ${req.method()} ${req.url()} ${req.failure()?.errorText}`);
  });
  page.on('response', (res) => {
    if (res.status() < 400) return;
    if (expect401 && res.status() === 401) return;
    if (page.expectedStatus === res.status()) return;
    problems.requests.push(`[${view}] ${res.status()} ${res.request().method()} ${res.url()}`);
  });
  const shot = async (name, { withToast = false } = {}) => {
    await page.evaluate(() => document.fonts.ready);
    if (!withToast) await page.waitForSelector('.toast.show', { state: 'detached' });
    await page.waitForTimeout(250);
    const file = path.join(out, `${view}-${name}.png`);
    await page.screenshot({ path: file });
    shots.push(file);
  };
  const noOverflow = async (label) => {
    const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    check(o.sw <= o.iw, `[${view}] horizontal overflow at ${label}: scrollWidth ${o.sw} > innerWidth ${o.iw}`);
  };
  const close = async () => {
    closing = true;
    await context.close();
  };
  return { page, context, shot, noOverflow, close };
}

/** The open thread's menu: from its title on a desk (the chevron beside it), from the header's ⋯ on a phone. */
async function openThreadMenu(page) {
  await page.locator('.thead .cmenu').click();
}
/** Detalles, in the open menu: the technical facts. */
async function openDetails(page) {
  await page.locator('.cmpop [data-act="details"]').click();
  await page.locator('.cmpop .mfacts').waitFor();
}
/** Round 4: what the header no longer shows (files and links, a routine's history, pending work) is in the ⋯. */
async function fromThreadMenu(page, act) {
  await openThreadMenu(page);
  await page.locator(`.cmpop [data-act="${act}"]`).click();
}
const termUp = (page) => page.waitForFunction((t) => document.querySelector('.xterm-rows')?.textContent?.includes(t), '  servidor', { timeout: 8000 });
const log = async () => (await fetch(`${MOCK}/__mock/log`)).json();
async function until(fn, message, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) {
      check(false, message);
      return false;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
/** Forge: a question's stored page opens in the document panel from the thread's pinned question. */
async function pageInPanel(page, cardId, qid) {
  await page.goto(`${WEB}/#/card/${cardId}`);
  if (await page.locator('.dp').count()) {
    await page.keyboard.press('Escape');
    await page.waitForSelector('.dp', { state: 'detached' });
  }
  await page.waitForSelector('.qp');
  for (let i = 0; i < 6 && !(await page.locator(`.qp[data-q="${qid}"]`).count()); i++) await page.locator('.qp .lbl .linkb').click();
  await page.locator(`.qp[data-q="${qid}"] [data-page]`).click();
  await page.waitForSelector(`.dp .pg iframe[src="/pages/${qid}"]`);
}
/** Off a page (to the list) before its question changes: its frame would reload a page that no longer exists. */
async function toList(page) {
  await page.goto(`${WEB}/#/`);
  await page.waitForSelector('.side .row[data-id]');
}

// ---- Forge (iteración 15): the thread list, the thread, Para ti one by one, the document panel ----
// What the list shows for a card, from the server's facts (the web's own rules, web/src/format.ts statusOf/compareThreads).
const boardOfCard = (st, c) => st.boards.find((b) => b.id === c.board) ?? st.boards[0];
const archivedCard = (st, c) => boardOfCard(st, c).groups[c.column] === 'archived' || !!c.closedAt;
// (the 10 points, 9: the ring only in a turn, from `activity`; a clock while it only waits on its own job; a job that is
// gone is nothing to wait for)
const statusOfCard = (c) =>
  [...(c.questions ?? []), ...(c.waiting ?? [])].some((q) => !q.answerPending) && !c.closedAt ? 'ask'
  : c.closedAt ? (c.dot ? 'done' : c.asleep ? 'sleep' : 'rest')
  : (c.activity ? c.activity.state === 'turn' : c.turn === 'working') ? 'work'
  : c.activity?.state === 'background' && c.activity.job?.alive !== false ? 'wait'
  : c.dot ? 'done' : c.asleep ? 'sleep' : 'rest';
const RANK = { work: 0, done: 1, wait: 1.5, ask: 2, sleep: 3, rest: 3 };
const at = (iso) => (iso ? Date.parse(iso) || 0 : 0);
const turnAt = (c) => at(c.since ?? c.customer?.lastAt ?? c.activityAt);
const byThread = (a, b) => RANK[statusOfCard(a)] - RANK[statusOfCard(b)] || (statusOfCard(a) === 'work' ? at(a.workingSince ?? a.since) - at(b.workingSince ?? b.since) : turnAt(b) - turnAt(a)) || a.id.localeCompare(b.id);
/** Each folder's visible rows: Fijados, then one per board; active rows, then up to 12 in all (at least 5 resting). */
function expectedFolders(st) {
  // the 10 points, 8: automations are out of the folders (owner 2026-11-13: their threads are never rows of the list;
  // what needs him is the Automatizaciones screen's first group)
  const live = st.cards.filter((c) => c.kind !== 'note');
  const isAuto = (c) => c.kind === 'routine' || boardOfCard(st, c).routines;
  const pinned = (c) => c.pinned && !archivedCard(st, c);
  const folders = [
    { id: 'pin', all: true, cards: live.filter(pinned) },
    ...st.boards.filter((b) => !b.routines).map((b) => ({ id: b.id, cards: live.filter((c) => boardOfCard(st, c).id === b.id && !isAuto(c) && !pinned(c)) })),
  ].filter((f) => f.id !== 'pin' || f.cards.length);
  return folders.map((f) => {
    const sorted = f.cards.filter((c) => !archivedCard(st, c)).sort(byThread);
    const active = sorted.filter((c) => RANK[statusOfCard(c)] < 3);
    const rest = sorted.filter((c) => RANK[statusOfCard(c)] >= 3);
    const cap = f.all ? Infinity : Math.max(5, 12 - active.length);
    return { id: f.id, rows: [...active, ...rest.slice(0, cap)].map((c) => c.id), hidden: Math.max(0, rest.length - cap), archived: f.cards.filter((c) => archivedCard(st, c)).length };
  });
}
const listDom = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.side .fold')].map((f) => ({
      id: f.dataset.folder,
      label: f.querySelector('.sec .sl')?.textContent,
      rows: [...f.querySelectorAll(':scope > .row[data-id]')].map((r) => ({
        id: r.dataset.id,
        status: r.dataset.status,
        name: r.querySelector('a.t .tn')?.textContent ?? '',
        spin: !!r.querySelector('.g .fspin'),
        ask: !!r.querySelector('.g .fq'),
        dot: !!r.querySelector('.g .fdot'),
        moon: !!r.querySelector('.g .fmoon'),
        ago: r.querySelector('.ago')?.textContent ?? '',
        text: r.innerText.trim(),
        bg: getComputedStyle(r).backgroundColor,
      })),
      more: f.querySelector('.more:not([data-archived])')?.textContent ?? '',
      archived: f.querySelector('.more[data-archived]')?.textContent ?? '',
      counts: f.querySelector('.sec .n')?.innerText.replace(/\s+/g, ' ').trim() ?? '',
    })),
  );

async function forgeList(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme}]`;
  const desk = view === 'desk';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`${scheme}-${name}`, opts);
  const state = await apiState();

  // the column patch the web never sends: the server still refuses it
  const patch = await fetch(`${MOCK}/api/cards/prog-sync`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ column: 2 }) });
  check(patch.status === 400 && (await patch.json()).error === 'derived board', `${tag} PATCH column must answer 400 derived board, got ${patch.status}`);

  // ---- the list: Fijados, then one folder per board, each in the Forge order
  await page.goto(`${WEB}/${desk ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id]');
  const want = expectedFolders(state);
  const dom = await listDom(page);
  check(dom.map((f) => f.id).join('|') === want.map((f) => f.id).join('|'), `${tag} folders: ${dom.map((f) => f.id)} expected ${want.map((f) => f.id)}`);
  // the 10 points, 8: automations are their own screen; the section of their threads that need him is first
  check(dom.map((f) => f.label).join('|') === tr('Fijados|Programas|Clientes y leads'), `${tag} folder names: ${dom.map((f) => f.label)}`);
  const extra = await page.evaluate(() => ({ draggable: document.querySelectorAll('[draggable="true"]').length, selects: document.querySelectorAll('select').length, spinning: getComputedStyle(document.querySelector('.side .fspin') ?? document.body).animationName, heads: [...new Set([...document.querySelectorAll('.side .sec')].map((h) => getComputedStyle(h).color))] }));
  check(extra.draggable === 0 && extra.selects === 0, `${tag} nothing is dragged and nothing is a selector in the list (${extra.draggable} draggable, ${extra.selects} selects)`);
  check(extra.spinning === 'spin', `${tag} the spinner turns (${extra.spinning})`);
  check(extra.heads.length === 1, `${tag} folder headers share one color (${extra.heads})`);
  const rowsById = {};
  for (const f of dom) for (const r of f.rows) rowsById[r.id] = r;
  for (const w of want) {
    const got = dom.find((f) => f.id === w.id);
    check(got?.rows.map((r) => r.id).join() === w.rows.join(), `${tag} «${w.id}» order ${got?.rows.map((r) => r.id)} expected ${w.rows}`);
    if (w.hidden) check(got?.more === tr(`Mostrar ${w.hidden} más`), `${tag} «${w.id}» says Mostrar ${w.hidden} más: ${got?.more}`);
    if (w.archived) check(got?.archived === tr(`Archivados · ${w.archived}`), `${tag} «${w.id}» folds its archived ones: ${got?.archived}`);
    // the rows look alike: only the selected one has a background
    check(new Set(got?.rows.filter((r) => r.id !== null).map((r) => r.bg)).size <= 2, `${tag} «${w.id}» rows carry no status colours`);
  }
  for (const c of state.cards.filter((x) => rowsById[x.id])) {
    const r = rowsById[c.id];
    const st = statusOfCard(c);
    check(r.status === st, `${tag} ${c.id}: status ${r.status} expected ${st}`);
    check(r.spin === (st === 'work') && r.ask === (st === 'ask') && r.dot === (st === 'done') && r.moon === (st === 'sleep') && !!r.ago === (st === 'rest'), `${tag} ${c.id}: one glyph or its time: ${JSON.stringify(r)}`);
    // a row says two things: its name and its glyph or time (the 10 points, 5: and "Te necesita" when it needs him)
    check(r.text.replace(/\s*\?$/, '').replace(st === 'ask' ? new RegExp(`\\s*${lit('Te necesita')}$`) : /$^/, '').replace(/\s+/g, ' ') === `${r.name} ${r.ago}`.trim(), `${tag} ${c.id}: only the name and its glyph or time: ${JSON.stringify(r.text)}`);
  }
  // names: the owner's own, the customer, a routine's title, else the id made readable
  check(rowsById['prog-metrics']?.name === tr('Pruebas de octubre') && rowsById['prog-metrics'].spin, `${tag} a pinned thread with its own name: ${JSON.stringify(rowsById['prog-metrics'])}`);
  check(rowsById['prog-theme']?.name === 'Theme' && rowsById['prog-theme'].ask, `${tag} a question: the ? ring: ${JSON.stringify(rowsById['prog-theme'])}`);
  check(rowsById['prog-reporte']?.name === 'Reporte' && rowsById['prog-reporte'].dot, `${tag} finished unread: the blue dot`);
  check(rowsById['prog-sync']?.spin && !rowsById['prog-sync'].ago, `${tag} a working thread shows the spinner and no time`);
  check(rowsById['prog-batches']?.ago === tr('1 d') && rowsById['prog-queue']?.ago === tr('6 min'), `${tag} resting threads show their time: ${rowsById['prog-batches']?.ago} / ${rowsById['prog-queue']?.ago}`);
  check(rowsById['customer-026']?.name === 'Módulo Norte' && rowsById['customer-026'].dot, `${tag} a waiting customer has the dot`);
  check(rowsById['customer-027']?.moon && !rowsById['customer-011']?.moon && rowsById['customer-011']?.ago === tr('4 h'), `${tag} the moon only on the asleep one`);
  // Automatizaciones (2026-11-12): an automation's session card is its row in Automatizaciones (checked there), never a
  // thread row; a legacy routine (no automation) keeps its thread row
  check(rowsById['customer-015']?.ask && !rowsById['routine-changes'] && !rowsById['routine-releases'], `${tag} a page question rings; an automation's thread is never a row (owner 2026-11-13: it needs him from the Automatizaciones screen)`);
  check(!rowsById['routine-builds'], `${tag} a missed routine at rest is not a row`);
  check(dom.find((f) => f.id === 'pin')?.rows.map((r) => r.id).join() === 'prog-metrics,orchestrator' && !dom.find((f) => f.id === 'programas')?.rows.some((r) => r.id === 'prog-metrics'), `${tag} pinned threads live in Fijados only`);
  // the blue number is the sessions with an open question (what only finished keeps its dot and is not counted)
  for (const w of want) {
    const own = state.cards.filter((c) => !archivedCard(state, c) && c.kind !== 'note' && c.kind !== 'routine' && !boardOfCard(state, c).routines && (w.id === 'pin' ? c.pinned : !c.pinned && boardOfCard(state, c).id === w.id));
    const asks = own.filter((c) => (c.questions ?? []).some((q) => !q.answerPending)).length;
    const works = own.filter((c) => statusOfCard(c) === 'work').length;
    check(dom.find((f) => f.id === w.id)?.counts === [works || '', asks || ''].filter(Boolean).join(' '), `${tag} «${w.id}» counts ${works} working and ${asks} that ask: ${dom.find((f) => f.id === w.id)?.counts}`);
    const says = await page.locator(`.fold[data-folder="${w.id}"] .sec .ny`).getAttribute('title', { timeout: 500 }).catch(() => null);
    check(says === (asks ? L.forge.folderYours(asks) : null), `${tag} «${w.id}» its number says how many need him: ${says}`);
  }
  check(rowsById['prog-reporte']?.dot && dom.find((f) => f.id === 'programas')?.counts === '2 2', `${tag} Programas counts 2 working and 2 that ask, not the finished one: ${dom.find((f) => f.id === 'programas')?.counts}`);
  await noOverflow('list');
  // rows sit one step in from their folder's title (owner 2026-11-13): every folder, Fijados and Automatizaciones too;
  // the glyph column stays aligned on the right
  const indent = await page.evaluate(() => [...document.querySelectorAll('.side .fold')].flatMap((f) => {
    const head = f.querySelector('.sech > .sec .sl')?.getBoundingClientRect().left;
    return [...f.querySelectorAll(':scope .row[data-id] a.t .tn')].map((t) => ({ folder: f.dataset.folder, step: Math.round(t.getBoundingClientRect().left - (head ?? 0)) }));
  }));
  const shallow = indent.filter((x) => x.step < 10);
  check(indent.length > 10 && !shallow.length, `${tag} rows are indented under their folder (${indent.length} rows, min ${Math.min(...indent.map((x) => x.step))} px): ${JSON.stringify(shallow.slice(0, 3))}`);
  const glyphs = await page.evaluate(() => [...new Set([...document.querySelectorAll('.side .fold .row[data-id] > .g')].map((g) => Math.round(g.getBoundingClientRect().right)))]);
  check(glyphs.length === 1, `${tag} the glyph column stays aligned: ${glyphs}`);
  await shot('01-lista');
  // Mostrar N más, and the archived ones on request
  await page.locator('.fold[data-folder="programas"] .more:not([data-archived])').click();
  await until(async () => (await listDom(page)).find((f) => f.id === 'programas').rows.length === want.find((f) => f.id === 'programas').rows.length + want.find((f) => f.id === 'programas').hidden, `${tag} Mostrar más shows the rest`);
  // (the list may have scrolled it to where he just pressed: a press counts for what has been there for half a second)
  await page.locator('.fold[data-folder="programas"] .more[data-archived]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  await page.locator('.fold[data-folder="programas"] .more[data-archived]').click();
  await page.waitForSelector('.fold[data-folder="programas"] .row.arch[data-id="prog-almacenamiento"]');
  check((await page.locator('.fold[data-folder="programas"] .more[data-archived]').textContent()) === tr('Ocultar archivados'), `${tag} the archived toggle hides them again`);
  if (!desk) await page.locator('.fold[data-folder="programas"] .row.arch').first().scrollIntoViewIfNeeded();
  await shot('02-lista-archivados');
  // a folder folds, and stays folded after a reload
  await page.locator('.fold[data-folder="clientes"] .sec').click();
  await page.reload();
  await page.waitForSelector('.side .row[data-id]');
  check(!(await page.locator('.fold[data-folder="clientes"] .row').count()) && (await page.locator('.fold[data-folder="clientes"] .sec').getAttribute('aria-expanded')) === 'false', `${tag} a folded folder stays folded`);
  await page.locator('.fold[data-folder="clientes"] .sec').click();

  // ---- children: a thread's background work nested under it (folded, only the thread's ring), steps in the panel
  await until(async () => (await page.locator('.row[data-id="prog-metrics"] .tw.has').count()) === 1, `${tag} a thread with background work has a disclosure arrow`, 15000);
  // (owner 2026-11-13, like the Codex app: a folded thread shows only its ring, no progress cells)
  check(!(await page.locator('.side .cells').count()) && (await page.locator('.row[data-id="prog-metrics"] .g .fspin').count()) === 1, `${tag} folded: the ring only, no cells`);
  await page.locator('.row[data-id="prog-metrics"] .tw').click();
  const kids = await page.evaluate(() => [...document.querySelectorAll('.fold[data-folder="pin"] .kid .krow')].map((k) => ({ id: k.dataset.task, kind: k.dataset.kind, name: k.querySelector('.t')?.textContent, spin: !!k.querySelector('.fspin'), done: !!k.querySelector('.kdone') })));
  check(kids.map((k) => `${k.kind}:${k.name}:${k.spin ? 'run' : k.done ? 'done' : '?'}`).join('|') === tr('shell:npm test -- pruebas:done|agent:Revisar las cifras por canal:run|lane:compare-results:run'), `${tag} children with their own spinner or check: ${JSON.stringify(kids)}`);
  check(!(await page.locator('.side .cells').count()), `${tag} expanded, no cells either`);
  await page.locator('.kid .krow[data-task="v-a1"]').click();
  await page.waitForURL(/#\/card\/prog-metrics$/);
  await page.waitForSelector('.dp[data-doc="task"] .dslot .cdraw');
  await until(async () => (await page.locator(".dp .dslot").innerText().catch(() => "")).includes(tr("Revisa las cifras de octubre por canal")), `${tag} the child's prompt shows`, 8000);
  const doc = await page.evaluate(() => ({ title: `${document.querySelector('.dp .cdh .k')?.textContent} · ${document.querySelector('.dp .cdh .n')?.textContent}`, asked: document.querySelector('.dp .dslot')?.innerText.includes('Revisa las cifras de octubre por canal'), thread: document.querySelector('.thead h1')?.textContent }));
  check(doc.title === tr('Subagente · Revisar las cifras por canal') && doc.asked && doc.thread === tr('Pruebas de octubre'), `${tag} a child's steps open in the panel next to its thread, in the task drawer: ${JSON.stringify(doc)}`);
  await noOverflow('child panel');
  await shot('03-hijo-en-panel');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dp', { state: 'detached' });
  check(!(await page.locator('.shell.doc').count()), `${tag} Esc closes the panel`);

  // ---- a working thread (a Codex session whose rollout is not readable yet), seen, the spinner beside its name in the
  // header (round 4: the header is the name and its glyph, no sentence). Owner 2026-11-13: it has the conversation view
  // like any session (its composer ready, one line saying the conversation shows up there), the terminal a tap away
  await page.goto(`${WEB}/#/card/prog-sync`);
  await page.locator('.chatv .cempty').waitFor();
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-sync/seen' && e.method === 'POST'), `${tag} opening a thread posts /seen`);
  const head = await page.evaluate(() => ({ h1: document.querySelector('.thead h1')?.textContent, st: document.querySelector('.thead .st')?.textContent ?? null, spin: !!document.querySelector('.thead .hg .fspin'), tabs: document.querySelectorAll('.thead .tabs [role="tab"]').length, selects: document.querySelectorAll('.main select').length, etapa: document.body.innerText.includes('Etapa'), panel: !!document.querySelector('.dp') }));
  check(head.h1 === 'Sync' && head.st === null && head.spin && head.tabs === 2 && !head.selects && !head.etapa && !head.panel && (await page.locator('.chatv .ccb textarea').count()) === 1 && !(await page.locator('.tbot').count()), `${tag} a working Codex thread: ${JSON.stringify(head)}`);
  await noOverflow('working thread');
  await shot('04-hilo-trabajando');

  // ---- a finished thread loses its dot when opened, and rests
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await page.waitForSelector('.thead h1');
  await until(async () => { const c = (await apiState()).cards.find((x) => x.id === 'prog-reporte'); return c && !c.dot && c.turn === 'rest'; }, `${tag} seen clears the dot of a finished thread`);
  check((await log()).filter((e) => e.path === '/api/cards/prog-reporte/seen').length === 1, `${tag} opening a thread with a dot posts /seen once`);
  check((await page.locator('.thead [data-chip="result"]').textContent()) === tr('Resultado'), `${tag} its delivery is the header's one chip, Resultado`);

  // ---- the owner 2026-11-19: opening a closed thread that can wake wakes it at once: its last screen with
  // Despertando… while the server starts it (the request is held here so the state can be seen), then the live
  // terminal, with one wake request for the opening
  let releaseWake;
  const wakeHeld = new Promise((resolve) => (releaseWake = resolve));
  let wakesAsked = 0;
  await page.route('**/api/cards/prog-build/wake', async (route) => { wakesAsked++; await wakeHeld; await route.continue(); });
  await page.goto(`${WEB}/#/card/prog-build`);
  await page.waitForFunction(() => document.querySelector('.lastscreen')?.textContent?.includes('Terminé la primera mitad'));
  await page.waitForSelector('.wact .btn.p[aria-busy="true"]');
  const screen = await page.evaluate(() => { const el = document.querySelector('.lastscreen'); const st = getComputedStyle(el); return { tall: el.clientHeight >= 200, bottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 2, mono: /Mono|mono/.test(st.fontFamily), editable: el.isContentEditable, term: !!document.querySelector('.xterm'), button: document.querySelector('.wact .btn.p')?.textContent }; });
  check(screen.tall && screen.bottom && screen.mono && !screen.editable && !screen.term && screen.button === tr('Despertando…'), `${tag} opened asleep: its last screen, Despertando… at once: ${JSON.stringify(screen)}`);
  check(wakesAsked === 1, `${tag} opening it asks one wake (${wakesAsked})`);
  await noOverflow('closed thread waking');
  await shot('05-hilo-dormido-despertando');
  releaseWake();
  // back, a Codex session is a thread like any session (owner 2026-11-13): its conversation view, the terminal a tap away
  await page.locator('.chatv .ccb textarea').waitFor();
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(page);
  check(!(await page.locator('.wake').count()), `${tag} the live terminal replaces the last screen once the session is back, without a reload`);
  await page.evaluate(() => { try { localStorage.removeItem('forja.conv.tab.prog-build'); } catch { /* no storage */ } });
  await page.unroute('**/api/cards/prog-build/wake');
  check((await log()).filter((e) => e.path === '/api/cards/prog-build/wake').length === 1 && wakesAsked === 1, `${tag} one wake request`);

  // ---- an old question is still open: pinned as Pregunta antigua, never "En reposo". Opening it wakes it too; here
  // the wake is refused (409) so the thread stays as it is for the refusals below
  page.expectedStatus = 409;
  await page.route('**/api/cards/prog-login/wake', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'session running' }) }));
  await page.goto(`${WEB}/#/card/prog-login`);
  await page.waitForSelector('.qp[data-q="q9"]');
  const onlyOld = await page.evaluate(() => ({ label: document.querySelector('.qp .lbl')?.textContent, text: document.querySelector('.qp .qt')?.textContent, ring: !!document.querySelector('.thead .hg .fq') }));
  check(onlyOld.label === tr('Pregunta antigua') && onlyOld.text === tr('¿Conservo el estado de la sesión 30 días en el navegador?') && onlyOld.ring, `${tag} a thread with only an old question: ${JSON.stringify(onlyOld)}`);
  await shot('06-hilo-pregunta-antigua');
  await page.unroute('**/api/cards/prog-login/wake');
  page.expectedStatus = undefined;

  // ---- the wake of an opened thread refused or failed: its reason at once, in the Conversación line and under the last
  // screen, with Despertar; one request per opening (never a loop), and Despertar asks again (deliberate 4xx/5xx)
  // each opening a different way (a link, its row in the list, ⌘K): they all open the same thread view
  const openLogin = {
    link: () => page.goto(`${WEB}/#/card/prog-login`),
    list: async () => {
      if (view !== 'desk') await page.goto(`${WEB}/#/`);
      const row = page.locator('.side .row[data-id="prog-login"] a.t');
      await row.scrollIntoViewIfNeeded();
      await row.click();
    },
    palette: async () => {
      if (view !== 'desk') return page.goto(`${WEB}/#/card/prog-login`);
      await page.keyboard.press('Control+k');
      await page.waitForSelector('.pal input');
      await page.keyboard.type('Login');
      await page.waitForFunction(() => document.querySelector('.pal .pi.on')?.dataset.key === 'prog-login');
      await page.keyboard.press('Enter');
    },
  };
  for (const [status, error, text, how] of [[409, 'session running', tr('Ya está despierta; se abre en un momento.'), 'link'], [404, 'cannot wake', tr('Esta sesión no se puede despertar.'), 'list'], [502, 'agent did not start', tr('No arrancó. Intenta de nuevo.'), 'palette'], [409, 'no account home', tr('No hay una cuenta libre para despertarla.'), 'link']]) {
    await page.goto(`${WEB}/#/card/prog-reporte`);
    await page.waitForSelector('.thead h1');
    page.expectedStatus = status;
    let asked = 0;
    await page.route('**/api/cards/prog-login/wake', (route) => { asked++; return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error }) }); });
    await openLogin[how]();
    await page.waitForURL(/#\/card\/prog-login$/);
    await page.waitForSelector('.csleep .cwake');
    check((await page.locator('.csleep').textContent()) === text + tr('Despertar'), `${tag} wake ${error}: the reason in the Conversación line: ${await page.locator('.csleep').textContent()}`);
    await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
    await page.waitForSelector('.werr');
    check((await page.locator('.werr').textContent()) === text && (await page.locator('.wact .btn.p').textContent()) === tr('Despertar'), `${tag} wake ${error}: the reason under the last screen, and Despertar`);
    if (status === 409 && error === 'session running') await shot('07-despertar-409');
    if (status === 502) await shot('07-despertar-no-arranco');
    await page.waitForTimeout(1500);
    check(asked === 1, `${tag} wake ${error} (opened by ${how}): one request for the opening, no retry by itself (${asked})`);
    await page.locator('.wact .btn.p').click();
    await until(async () => asked === 2 && (await page.locator('.werr').count()) === 1, `${tag} wake ${error}: Despertar asks again`);
    await page.unroute('**/api/cards/prog-login/wake');
    page.expectedStatus = undefined;
    await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
  }

  // ---- Para ti: one decision at a time, in the server's order (by importance, 2026-12-01); Todas; S / N / →
  // (off the thread before the reset: its state frame would find the thread still open and post a /seen that the
  // reload below cuts; 2026-11-12)
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.thead', { state: 'detached' });
  await mock('/__mock/reset');
  // the reset's state frame is still on its way to this page (a hash change loads nothing, and '.ptv .dec' is there
  // before it too): a reload starts from the reset state, as every other check after a reset in this file does
  await page.reload();
  await page.waitForSelector('.ptv .dec');
  const st2 = await apiState();
  const fresh = st2.inbox.filter((i) => !i.old);
  const counts = await page.evaluate(() => ({ nav: document.querySelector('.nav [data-nav="inbox"] .cnt')?.textContent ?? document.querySelector('.tabbar .cnt')?.textContent ?? '0', title: document.title, sub: document.querySelector('.ptv .oh .st')?.textContent }));
  const expected = fresh.filter((i) => i.priority === 'decision').flatMap((i) => (i.questions.length ? i.questions : [{ id: null }])).map((q) => q.id);
  const finished = fresh.filter((i) => i.priority === 'notice' && !i.questions.length).map((i) => i.id);
  const customers = fresh.filter((i) => i.priority === 'customer').map((i) => i.id);
  // one count everywhere: the badge and the title are the decisions shown one by one ("1 de N"); a waiting customer is
  // shown and what finished is folded, neither is counted
  const total = expected.length;
  check(finished.length > 0 && customers.length > 0 && counts.nav === String(total) && counts.title === `(${total}) Forge`, `${tag} Para ti's badge and the tab title count the ${total} decisions only: ${JSON.stringify(counts)}`);
  check(counts.sub === L.forge.decisionsN(total), `${tag} the header says the same count: ${counts.sub}`);
  const first = await page.evaluate(() => ({ q: document.querySelector('.dec')?.dataset.q, prog: document.querySelector('.dec .prog span')?.textContent, from: document.querySelector('.dec .from')?.innerText.replace(/\s+/g, ' ').trim(), h2: document.querySelector('.dec h2')?.textContent, button: document.querySelector('.dec .btns [data-page]')?.textContent }));
  check(first.q === expected[0] && first.prog === tr(`1 de ${expected.length}`) && first.h2 === tr('Página para decidir: gama temas') && first.button === tr('Ver página') && first.from === `? Módulo Gamma ${tr('Clientes y leads')}`, `${tag} the first decision: ${JSON.stringify(first)}`);
  await noOverflow('Para ti');
  await shot('08-para-ti-una');
  // Todas: every decision in order; a click opens it one by one
  await page.locator('.ptv .tabs [role="tab"]', { hasText: tr('Todas') }).click();
  await openGroups(page);
  const all = await page.evaluate(() => [...document.querySelectorAll('.ptl .it[data-q]')].map((r) => r.dataset.q));
  check(all.join() === expected.filter(Boolean).join(), `${tag} Todas lists every decision in the order the server sent: ${all} expected ${expected}`);
  check(all.slice(0, 2).join() === 'q5,q3' && all.at(-1) === 'q21', `${tag} the customers' questions lead, a routine still working goes last: ${all}`);
  await noOverflow('Todas');
  await shot('09-para-ti-todas');
  await page.locator('.ptl .it[data-q="q1"]').click();
  await page.waitForSelector('.dec[data-q="q1"]');
  const q1 = await page.evaluate(() => { const d = document.querySelector('.dec'); return { label: d.querySelector('.ql')?.textContent, h2: d.querySelector('h2')?.textContent, waits: d.querySelector('.qw')?.textContent, rec: d.querySelector('.box.rec')?.textContent, ctx: d.querySelector('.box.ctx')?.textContent, yes: d.querySelectorAll('.btns .yn').length }; });
  check(q1.label === tr('Tema nuevo: cuándo publicar') && q1.h2 === tr('¿Publico el tema de colores nuevo hoy o espero al lunes?'), `${tag} a question with its label above its text: ${JSON.stringify(q1)}`);
  check(byLang(/^Espera tu respuesta desde hace \d+ min$/, /^Waiting for your reply since \d+m ago$/).test(q1.waits ?? ''), `${tag} who waits since when: ${q1.waits}`);
  check(q1.rec?.startsWith(`${L.forge.recommendation}Hoy`) && q1.ctx?.startsWith(`${L.forge.context}El tema nuevo cambia el contraste`) && q1.yes === 2, `${tag} the recommendation and the context, Sí and No: ${JSON.stringify(q1)}`);
  // S answers the decision shown and the next one shows
  const shown = await page.evaluate(() => document.querySelector('.dec .prog span')?.textContent);
  await page.locator('.ptv .oh h1').click();
  await page.keyboard.press(L.yesKey.toLowerCase());
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-theme/answer' && e.body.questionId === 'q1' && e.body.text === tr('Sí') && e.body.affirm === true), `${tag} S answers Sí through /api/cards/:id/answer`);
  await page.waitForSelector('.dec[data-q="q1"]', { state: 'detached' });
  check((await page.evaluate(() => document.querySelector('.dec .prog span')?.textContent)) === shown.replace(byLang(/ de (\d+)$/, / of (\d+)$/), (_, n) => byLang(` de ${n - 1}`, ` of ${n - 1}`)), `${tag} the next decision takes its place`);
  // → skips, ← goes back
  const before = await page.evaluate(() => document.querySelector('.dec')?.dataset.q);
  await page.keyboard.press('ArrowRight');
  await until(async () => (await page.evaluate(() => document.querySelector('.dec')?.dataset.q)) !== before, `${tag} → skips to the next decision`);
  await page.keyboard.press('ArrowLeft');
  await until(async () => (await page.evaluate(() => document.querySelector('.dec')?.dataset.q)) === before, `${tag} ← goes back`);
  // the other questions of the same session stay
  await page.locator('.ptv .tabs [role="tab"]', { hasText: tr('Todas') }).click();
  await openGroups(page);
  check((await page.locator('.ptl .it[data-id="c:prog-theme"]').count()) === 2, `${tag} the other questions of the session stay`);
  // "Cerradas sin ti" (iteration 13): folded, newest close first, why, and Reabrir back to the same card
  const closedHead = page.locator('.g-closed .tg');
  await closedHead.scrollIntoViewIfNeeded();
  check((await closedHead.textContent()) === tr('Cerradas sin ti (3)') && !(await page.locator('.g-closed .sr').count()), `${tag} Cerradas sin ti is folded with its count`);
  await closedHead.click();
  const closed = await page.evaluate(() => [...document.querySelectorAll('.g-closed .sr.cl')].map((r) => ({ q: r.dataset.q, who: r.querySelector('.qw')?.textContent, reason: r.querySelector('.clr')?.textContent, reopen: !!r.querySelector('button') })));
  check(closed.map((c) => c.q).join() === 'qc1,qc2,qc3', `${tag} newest close first: ${closed.map((c) => c.q)}`);
  check(closed[0].who === tr('prog-batches · La cerró su sesión') && closed[1].who?.endsWith(tr('La cerró la revisión diaria')) && closed[2].who?.endsWith(tr('La cerró otra sesión')), `${tag} who closed it: ${closed.map((c) => c.who)}`);
  check(closed[0].reason === `${L.closedWhy} el cambio ya estaba aprobado en la tarea` && closed[0].reopen && !closed[2].reopen, `${tag} why, and Reabrir only where it can: ${JSON.stringify(closed)}`);
  await page.locator('.g-closed .sr.cl[data-q="qc1"]').scrollIntoViewIfNeeded();
  await noOverflow('Cerradas sin ti');
  await shot('10-cerradas-sin-ti');
  await page.locator('.g-closed .sr.cl[data-q="qc1"] button', { hasText: tr('Reabrir') }).click();
  await until(async () => (await log()).some((e) => e.path === '/api/questions/qc1/reopen'), `${tag} Reabrir posts /api/questions/:id/reopen`);
  await page.locator('.ptl .it[data-q="qc1"]').waitFor();
  check((await page.locator('.ptl .it[data-q="qc1"]').getAttribute('data-id')) === 'c:prog-batches' && !(await page.locator('.g-closed .sr.cl[data-q="qc1"]').count()), `${tag} reopened, it is a decision of the same card again and leaves the closed list`);
  await until(async () => (await page.locator('.toast.show').textContent().catch(() => '')) === tr('Reabierta: vuelve a Decisiones.'), `${tag} Reabrir says where it went`);
  await page.waitForSelector('.toast.show', { state: 'detached' });
  // Antiguas: folded in Todas, no dot, each can be dropped
  const oldN = st2.inbox.filter((i) => i.old).length;
  await page.locator('.g-old .tg').click();
  const oldRows = await page.evaluate(() => [...document.querySelectorAll('.g-old li.old')].map((r) => ({ id: r.dataset.id, dot: !!r.querySelector('.fdot, .fq') })));
  check((await page.locator('.g-old .tg').textContent()) === L.oldGroup(oldN) && oldRows.length === oldN && oldRows.every((r) => !r.dot), `${tag} Antiguas: ${JSON.stringify(oldRows)}`);
  await page.locator('.g-old li.old[data-id="x:ext-2"] button', { hasText: tr('Ya no aplica') }).click();
  await until(async () => (await log()).some((e) => e.path === '/api/questions/x:ext-2/dismiss'), `${tag} Ya no aplica on an old outside ask posts /api/questions/x:<id>/dismiss`);
  await page.locator('.g-old').scrollIntoViewIfNeeded();
  await noOverflow('Antiguas');
  await shot('11-antiguas');
  // an outside question (no card) is answered with words in place
  await page.goto(`${WEB}/#/inbox/x:ext-1`);
  await page.waitForSelector('.dec[data-id="x:ext-1"]');
  check(!(await page.locator('.dec .from a').count()) && !(await page.locator('.dec a.b', { hasText: tr('Responder en el hilo') }).count()), `${tag} an outside question has no thread to answer in`);
  // (contract §5: the card's own answer box replaces the "Responder" toggle)
  await page.locator('.dec .qbox textarea').fill('Sí, ofrécelo una vez.');
  await page.locator('.dec .qsend').click();
  await until(async () => (await log()).some((e) => e.path === '/api/questions/x:ext-1/answer' && e.body.text === tr('Sí, ofrécelo una vez.')), `${tag} an outside question answered through /api/questions/:id/answer`);
  // Terminado: folded at the end, without a number or a dot; Visto clears a delivery without opening it
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.g-done .tg');
  check((await page.locator('.g-done').innerText()).trim() === L.forge.finished && !(await page.locator('.ntc[data-id="c:prog-reporte"]').count()), `${tag} Terminado starts folded, only its name: ${await page.locator('.g-done').innerText()}`);
  const waitingNow = await page.evaluate(() => [...document.querySelectorAll('.ntcs:not(.g-done) .ntc')].map((n) => n.dataset.id));
  check(sameSet(waitingNow, customers), `${tag} the waiting customers stay in view: ${waitingNow}`);
  await openFinished(page);
  await page.waitForSelector('.ntc[data-id="c:prog-reporte"]');
  const done = await page.evaluate(() => ({ ids: [...document.querySelectorAll('.g-done .ntc')].map((n) => n.dataset.id), loud: document.querySelectorAll('.g-done .fdot, .g-done .b.p').length }));
  check(sameSet(done.ids, finished) && done.loud === 0, `${tag} Terminado holds the deliveries and results, all quiet: ${JSON.stringify(done)}`);
  await page.locator('.g-done').scrollIntoViewIfNeeded();
  await noOverflow('Terminado');
  await shot('11b-terminado');
  await page.locator('.ntc[data-id="c:prog-reporte"] button', { hasText: tr('Visto') }).click();
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-reporte/seen'), `${tag} Visto posts /seen`);
  await page.waitForSelector('.ntc[data-id="c:prog-reporte"]', { state: 'detached' });
  check(page.url().endsWith('#/inbox'), `${tag} Visto does not open the thread`);
  // Responder en el hilo opens the thread
  await page.locator('.dec a.b', { hasText: tr('Responder en el hilo') }).click();
  await page.waitForURL(/#\/card\//);

  // ---- the thread: its open question pinned above the composer; the composer answers it
  // the reset's state frame first (a thread open when it lands sees news and posts /seen again, rightly), then the
  // thread; the reload below must not cut its request short: wait for its answer, not only for the mock to log it.
  // The reload starts from Para ti: "Responder en el hilo" may have opened this very thread, and a reload there would
  // post its /seen before the wait below is armed (2026-11-12: off the thread before the reset, so its frame finds no
  // thread open to post a /seen the reload would cut)
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.thead', { state: 'detached' });
  await mock('/__mock/reset');
  await page.reload();
  await page.waitForSelector('.side .row[data-id="prog-theme"]', { state: 'attached' });
  const seenAnswered = page.waitForResponse((r) => r.url().endsWith('/api/cards/prog-theme/seen') && r.request().method() === 'POST', { timeout: 15000 }).then(() => true, () => false);
  await page.goto(`${WEB}/#/card/prog-theme`);
  check((await seenAnswered) && (await log()).some((e) => e.path === '/api/cards/prog-theme/seen'), `${tag} the thread is seen`);
  await page.reload(); // what this page answered before the reset stays hidden in its memory
  await page.waitForSelector('.chatv .cc .qp');
  // contract §5: the card has its own answer box; the composer below always writes to the session
  const pin = await page.evaluate(() => ({ label: document.querySelector('.qp .lbl')?.innerText.replace(/\s+/g, ' ').trim(), text: document.querySelector('.qp .qt')?.textContent, yn: document.querySelectorAll('.qp .yn').length, or: document.querySelector('.qp .qbox textarea')?.getAttribute('placeholder'), ph: document.querySelector('.ccb textarea')?.getAttribute('placeholder') }));
  check(pin.label === `${L.forge.needsYou} · ${L.forge.ofN(1, 3)} ${L.next}` && pin.text === tr('¿Quito el tema experimental de la galería?') && pin.yn === 2 && pin.or === L.forge.card.writeOwn && !!pin.ph && pin.ph !== L.forge.answerPlaceholder && pin.ph.startsWith(L.chat.placeholder('').slice(0, -1)), `${tag} the pinned question: ${JSON.stringify(pin)}`);
  await noOverflow('pinned question');
  // the header is the name with its ? ring, whole (round 4; on a phone the tabs go on their own row under it)
  const hd = await page.locator('.thead h1').evaluate((el) => ({ text: el.textContent, cut: el.scrollWidth > el.clientWidth, ring: !!document.querySelector('.thead .hg .fq') }));
  check(hd.text === 'Theme' && !hd.cut && hd.ring, `${tag} the thread's name and its ring, not cut: ${JSON.stringify(hd)}`);
  await shot('12-hilo-pregunta');
  await page.locator('.qp .qbox textarea').fill('Quítalo, no se usa en las pruebas');
  await page.locator('.qp .qsend').click();
  await until(async () => (await log()).some((e) => e.path === '/api/questions/q1c/answer' && e.body.text === tr('Quítalo, no se usa en las pruebas')), `${tag} words in the card's box answer the pinned question`);
  check(!(await log()).some((e) => e.path === '/api/cards/prog-theme/send'), `${tag} an answer is not also typed into the pane`);
  // (held for its Undo window, then delivered)
  await page.waitForSelector('.qp[data-q="q1c"]', { state: 'detached', timeout: 12000 });
  check((await page.locator('.qp .lbl').innerText()).startsWith(tr('Necesita tu decisión · 1 de 2')), `${tag} the next question is pinned`);
  // writing without answering: the composer writes to the session (POST /send) and the question stays open and pinned
  // (contract §5: the composer has no answer mode any more; the card's own box answers)
  const held = await page.locator('.qp').getAttribute('data-q');
  check((await page.locator('.ccb textarea').getAttribute('placeholder')).startsWith(L.chat.placeholder('').slice(0, -1)) && (await page.locator('.qp .qbox').count()) === 1, `${tag} the composer writes to the session, the card keeps its own box`);
  await page.locator('.ccb textarea').fill('Antes dime quién lo pidió');
  await submit(page, page.locator('.ccb textarea'));
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-theme/send' && e.body.text === tr('Antes dime quién lo pidió')), `${tag} message mode posts /send`);
  check(!(await log()).some((e) => e.path === '/api/cards/prog-theme/answer' && e.body.text === tr('Antes dime quién lo pidió')), `${tag} a message answers no question`);
  const stillOpen = (await (await fetch(`${MOCK}/api/state`)).json()).cards.find((c) => c.id === 'prog-theme').questions.find((q) => q.id === held);
  check(!!stillOpen && !stillOpen.answerPending && (await page.locator(`.qp[data-q="${held}"]`).count()) === 1, `${tag} after a message the question is still open and pinned`);
  await shot('12b-hilo-escribirle-sin-contestar');
  check((await page.locator(`.qp[data-q="${held}"] .qbox textarea`).count()) === 1, `${tag} the card can still be answered after the message`);
  // Ya no aplica on the pinned one
  await page.locator('.qp button', { hasText: tr('Ya no aplica') }).click();
  await until(async () => (await log()).some((e) => e.path.endsWith('/dismiss') && /^q1b?$/.test(e.path.split('/')[3])), `${tag} Ya no aplica posts /dismiss`);

  // ---- a thread with no session to show (a routine whose session sleeps; the server starts it with the message): the
  // box under it writes to the session; a refusal from the server says why. (Owner 2026-11-13: a card with a live Claude
  // or Codex session never shows this box: it has the conversation view, checked on prog-sync above.)
  await mock('/__mock/scenario', { patch: { id: 'routine-builds', canMessage: true } });
  await page.goto(`${WEB}/#/card/routine-builds`);
  await page.waitForSelector('.tbot .say textarea');
  let drafted = 0;
  await page.route('**/api/cards/routine-builds/message', (route) => (drafted++ ? route.continue() : route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'draft in composer' }) })));
  page.expectedStatus = 409;
  await page.locator('.tbot .say textarea').fill('Primero esto');
  await page.locator('.tbot .say .sendb').click();
  await until(async () => (await page.locator('.toast.show').textContent().catch(() => '')) === tr('La terminal de esta sesión tiene texto escrito sin enviar. Envíalo o bórralo y vuelve a intentar.'), `${tag} a message refused for a terminal draft says so`);
  page.expectedStatus = undefined;
  await page.unroute('**/api/cards/routine-builds/message');
  await page.waitForSelector('.toast.show', { state: 'detached' });
  await page.locator('.tbot .say textarea').fill('¿Ya van los audios?');
  await page.locator('.tbot .say .sendb').click();
  await until(async () => (await log()).some((e) => e.path === '/api/cards/routine-builds/message' && e.body.text === tr('¿Ya van los audios?')), `${tag} a message goes through /api/cards/:id/message`);
  await page.waitForSelector('.tbot .think');
  await shot('13-pensando');
  await page.waitForSelector('.tbot .thr li.session');
  check((await page.locator('.tbot .thr li.session').last().textContent()).startsWith(`${L.why.replied}: `), `${tag} the session's reply shows as Te contestó`);

  // ---- a stored page: in the panel, sandboxed, and it answers its own question
  await page.goto(`${WEB}/#/card/routine-review`);
  await page.waitForSelector('.qp[data-q="q4"] [data-page]');
  await page.locator('.qp [data-page]').click();
  await page.waitForSelector('.dp[data-doc="page"] .pg iframe');
  const SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';
  const pg = await page.evaluate(() => { const f = document.querySelector('.dp .pg iframe'); const a = document.querySelector('.dp').getBoundingClientRect(); const b = f.getBoundingClientRect(); return { src: f.getAttribute('src'), sandbox: f.getAttribute('sandbox'), tab: document.querySelector('.dp .pgbar a.pgb')?.getAttribute('href'), fills: b.height > a.height * 0.7, title: document.querySelector('.dp .dh b')?.textContent, full: Math.abs(a.width - innerWidth) < 2 }; });
  check(pg.src === '/pages/q4' && pg.sandbox === SANDBOX && pg.tab === '/#/pagina/q4' && pg.fills && pg.title === tr('Página para decidir'), `${tag} the stored page in the panel: ${JSON.stringify(pg)}`);
  check(pg.full === !desk, `${tag} the panel takes the whole screen only on a phone (${pg.full})`);
  await noOverflow('page panel');
  await shot('14-pagina-en-panel');
  await page.frameLocator('.dp .pg iframe').locator('#send').click();
  await until(async () => (await log()).some((e) => e.path === '/api/pages/q4/answers' && e.body.text === tr('Sí a los seis')), `${tag} Forge relays the page's postMessage to /api/pages/:questionId/answers`);
  // the board route: the page on the whole screen, in the same sandboxed frame, still answerable
  await mock('/__mock/reset');
  await page.goto(`${WEB}/#/pagina/q4`);
  await page.waitForSelector('.pgscreen iframe');
  check((await page.locator('.pgscreen iframe').getAttribute('sandbox')) === SANDBOX && (await page.locator('.pgscreen iframe').getAttribute('src')) === '/pages/q4', `${tag} the page route frames /pages/q4 sandboxed`);
  const full = page.frameLocator('.pgscreen iframe');
  await full.locator('h1').waitFor();
  await noOverflow('page route');
  await shot('15-pagina-pantalla');
  await full.locator('#send').click();
  await until(async () => (await log()).some((e) => e.path === '/api/pages/q4/answers'), `${tag} the page route answers through Forge`);
  await full.locator('#ok').waitFor({ state: 'visible' });
  await page.waitForSelector('.pgscreen .pgbar .ok');
  check((await page.locator('.pgscreen .pgbar .ok').textContent()) === tr('Respuesta enviada'), `${tag} the page route says Respuesta enviada and keeps the page`);
  // a daily page routes cards to other sessions' open questions in its own answer
  await mock('/__mock/reset');
  await page.reload();
  await page.waitForSelector('.pgscreen iframe');
  await page.frameLocator('.pgscreen iframe').locator('h1').waitFor();
  const routedReply = await page.frames().find((f) => f.url().endsWith('/pages/q4')).evaluate(() => new Promise((resolve) => {
    addEventListener('message', (e) => e.source === parent && e.data?.type === 'forja-page-answered' && resolve(e.data));
    parent.postMessage({ type: 'forja-page-answer', text: 'Sí a Módulo Alfa', routes: [{ questionId: 'q21', text: 'Si, hoy' }, { questionId: 'q-none', text: 'x' }] }, '*');
  }));
  check(JSON.stringify(routedReply) === JSON.stringify({ type: 'forja-page-answered', ok: true, routed: [{ questionId: 'q21', ok: true }, { questionId: 'q-none', ok: false, reason: 'unknown' }] }), `${tag} the page hears which routed answers went through`);
  await until(async () => (await log()).some((e) => e.path === '/api/pages/q4/answers' && e.body.text === tr('Sí a Módulo Alfa') && e.body.routes?.length === 2), `${tag} Forge forwards the page's routes in the same POST`);
  await page.waitForSelector('.pgscreen .pgbar .ok');
  // an expired page: say so in the panel, and ask for it again only on that click
  await page.goto(`${WEB}/#/inbox/c:customer-015`);
  await page.waitForSelector('.dec[data-q="q5"] [data-page]');
  await page.locator('.dec [data-page]').click();
  await page.waitForSelector('.dp .pgx');
  check((await page.locator('.dp .pgx b').textContent()) === tr('Página expirada'), `${tag} an expired page says so`);
  await page.locator('.dp .pgx button').click();
  await until(async () => (await log()).some((e) => e.path === '/api/cards/customer-015/message' && byLang(/expiró/, /expired/).test(e.body.text)), `${tag} Pedirle que la vuelva a publicar sends a message`);
  await shot('16-pagina-expirada');

  // ---- a resting thread: no pinned question, no glyph beside its name; its row says how long it has rested
  await page.goto(`${WEB}/#/card/prog-queue`);
  await page.waitForSelector('.thead h1');
  const inv = await page.evaluate(() => ({ glyph: document.querySelector('.thead .hg')?.children.length ?? -1, ago: document.querySelector('.side .row[data-id="prog-queue"] .ago')?.textContent, pinned: !!document.querySelector('.qp') }));
  check(inv.glyph === 0 && byLang(/^\d+ min$/, /^\d+m$/).test(inv.ago ?? '') && !inv.pinned, `${tag} a resting thread: ${JSON.stringify(inv)}`);
  await s.close();
}

// ---- Forge: what the owner does to a thread (pin, rename, archive, reopen, delete), ⌘K, ↑/↓, the hover preview, the
// layout, Configuración and the Terminal counter ----
async function forgeActions(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} acciones]`;
  const desk = view === 'desk';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`${scheme}-${name}`, opts);
  const logged = async (pred) => (await log()).filter(pred);
  const cardOf = async (id) => (await apiState()).cards.find((c) => c.id === id);
  const toastIs = (text) => page.waitForFunction((t) => document.querySelector('.toast.show')?.textContent === t, text, { timeout: 4000 }).then(() => true, () => false);
  const rowSel = (id) => `.side .row[data-id="${id}"]`;
  const home = desk ? '#/inbox' : '#/';
  /** A row's ⋯ on a desk (hover shows it), else the thread's own ⋯. */
  const menuOf = async (id) => {
    if (desk) {
      // (a row the list is still placing can be redrawn under the pointer: once more, after it settles)
      await page.locator(rowSel(id)).scrollIntoViewIfNeeded().catch(async () => { await page.waitForTimeout(500); await page.locator(rowSel(id)).scrollIntoViewIfNeeded(); });
      await page.locator(rowSel(id)).hover();
      await page.locator(`${rowSel(id)} .cmenu`).click();
    } else {
      await page.goto(`${WEB}/#/card/${id}`);
      await page.waitForSelector(`.thead[data-id="${id}"]`);
      await openThreadMenu(page);
    }
    await page.waitForSelector('.cmpop');
  };
  const item = (text) => page.locator('.cmpop [role="menuitem"]', { hasText: text });
  // each item's own words (Copiar nombre técnico also shows the name it copies)
  const items = () => page.evaluate(() => [...document.querySelectorAll('.cmpop [role="menuitem"]')].map((b) => { const c = b.cloneNode(true); c.querySelector('.r')?.remove(); return c.textContent.trim(); }));

  // ---- the layout: the list, the thread and (only with a document) the panel; on the phone the list is home
  await page.goto(`${WEB}/${home}`);
  await page.waitForSelector('.side .row[data-id]');
  if (desk) {
    const lay = await page.evaluate(() => ({ side: Math.round(document.querySelector('.side').getBoundingClientRect().width), main: !!document.querySelector('.main'), panel: !!document.querySelector('.dp'), bar: !!document.querySelector('.tabbar') }));
    check(lay.side === 292 && lay.main && !lay.panel && !lay.bar, `${tag} the list beside the main area, no panel until a document opens: ${JSON.stringify(lay)}`);
    await page.setViewportSize({ width: 880, height: 800 });
    await noOverflow('narrow window');
    check(Math.round(await page.locator('.side').evaluate((el) => el.getBoundingClientRect().width)) === 292, `${tag} a narrow window keeps the list's width`);
    await shot('40-ventana-estrecha');
    await page.setViewportSize(VIEWS.desk.viewport);
  } else {
    const lay = await page.evaluate(() => ({ main: !!document.querySelector('.main'), bar: [...document.querySelectorAll('.tabbar a')].map((a) => a.innerText.replace(/\s+/g, ' ').trim()), acts: getComputedStyle(document.querySelector('.side .row') ?? document.body).display }));
    check(!lay.main && lay.bar.join('|').replace(/ \d+/, '') === tr('Sesiones|Para ti|Nueva|Cuenta'), `${tag} the phone's home is the list with its bar: ${JSON.stringify(lay)}`);
    check(!(await page.locator('.side .row .acts').count()), `${tag} touch rows have no hover buttons (the thread's ⋯ has them)`);
    await page.locator(`${rowSel('prog-theme')} a.t`).click();
    await page.waitForSelector('.thead .back');
    check(!(await page.locator('.side').isVisible()), `${tag} a thread takes the whole screen`);
    await noOverflow('phone thread');
    await shot('41-telefono-hilo');
    await page.locator('.thead .back').click();
    await page.waitForSelector(rowSel('prog-theme'));
  }

  // ---- Fijar / Quitar de fijados: the row moves to Fijados and back
  await page.goto(`${WEB}/${home}`);
  await page.waitForSelector(rowSel('prog-batches'));
  if (desk) {
    await page.locator(rowSel('prog-batches')).hover();
    await page.locator(`${rowSel('prog-batches')} [data-act="pin"]`).click();
  } else {
    await menuOf('prog-batches');
    await item(tr('Fijar arriba')).click();
    await page.goto(`${WEB}/${home}`);
  }
  await until(async () => (await logged((e) => e.method === 'PATCH' && e.path === '/api/cards/prog-batches' && e.body.pinned === true)).length === 1, `${tag} Fijar sends PATCH pinned`);
  await page.waitForSelector(`.fold[data-folder="pin"] ${rowSel('prog-batches').replace('.side ', '')}`);
  check(!(await page.locator(`.fold[data-folder="programas"] .row[data-id="prog-batches"]`).count()), `${tag} a pinned thread leaves its folder`);
  await menuOf('prog-batches');
  check((await items())[0] === tr('Quitar de fijados'), `${tag} the menu offers Quitar de fijados`);
  await item(tr('Quitar de fijados')).click();
  await until(async () => (await logged((e) => e.method === 'PATCH' && e.path === '/api/cards/prog-batches' && e.body.pinned === false)).length === 1, `${tag} Quitar de fijados sends PATCH pinned false`);

  // ---- Renombrar in place (double click on a desk, the menu anywhere); empty gives the readable name back
  await page.goto(`${WEB}/${home}`);
  await page.waitForSelector(rowSel('prog-batches'));
  if (desk) await page.locator(`${rowSel('prog-batches')} a.t`).dblclick();
  else {
    await menuOf('prog-batches');
    await item(tr('Renombrar')).click();
  }
  const box = page.locator('input.rename');
  await box.waitFor();
  check((await box.inputValue()) === 'Batches', `${tag} the name box starts with the current name`);
  await box.fill('Lotes de octubre');
  await box.press('Enter');
  await until(async () => (await logged((e) => e.method === 'PATCH' && e.path === '/api/cards/prog-batches' && e.body.name === tr('Lotes de octubre'))).length === 1, `${tag} Renombrar sends PATCH name`);
  await until(async () => (await cardOf('prog-batches'))?.name === tr('Lotes de octubre'), `${tag} the server keeps the name`);
  if (!desk) await page.goto(`${WEB}/${home}`);
  await page.waitForFunction(() => document.querySelector('.side .row[data-id="prog-batches"] a.t')?.textContent === 'Lotes de octubre');
  await shot('42-renombrada');
  await page.goto(`${WEB}/#/card/prog-batches`);
  check((await page.locator('.thead h1').textContent()) === tr('Lotes de octubre'), `${tag} the thread shows the new name`);
  await page.locator('.thead h1').dblclick();
  await page.locator('.thead input.rename').fill('');
  await page.locator('.thead input.rename').press('Enter');
  await until(async () => (await logged((e) => e.method === 'PATCH' && e.path === '/api/cards/prog-batches' && e.body.name === null)).length === 1, `${tag} an empty name clears it (PATCH name null)`);
  await page.waitForFunction(() => document.querySelector('.thead h1')?.textContent === 'Batches');

  // ---- the ⋯ menu by kind: a customer has no Archivar nor Borrar; a resting program session has them all
  await page.goto(`${WEB}/${home}`);
  await page.waitForSelector(rowSel('customer-011'));
  await menuOf('customer-011');
  // (round 4: the row's ⋯ has every action, so it also moves the row in its list and, on a conversation, offers the
  // switch to the other agent; owner 2026-11-13: at any time, also while it works)
  // (thread menu, 2026-12: one place up or down is dragging or Alt+↑/↓, no longer in the menu)
  const unread = tr('Marcar como no leída'), top = tr('Mover al principio'), details = L.forge.details;
  check((await items()).join('|') === [tr('Fijar arriba'), tr('Renombrar'), unread, top, tr('Cambiar a Codex…'), tr('Ver terminal'), tr('Copiar nombre técnico'), details].join('|'), `${tag} a customer's menu: ${await items()}`);
  await page.keyboard.press('Escape');
  if (!desk) await page.goto(`${WEB}/${home}`);
  // on a phone the thread's ⋯ is reached by opening it, and opening a sleeping thread wakes it (the owner 2026-11-19):
  // that wake is refused here (409) so this is still the menu of a resting session
  if (!desk) { page.expectedStatus = 409; await page.route('**/api/cards/prog-build/wake', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'session running' }) })); }
  await menuOf('prog-build');
  // (the approved work it owes and its files are in the row's ⋯ now, no longer header chips)
  check((await items()).join('|') === [tr('Fijar arriba'), tr('Renombrar'), unread, top, tr('Pendiente aprobado…'), tr('Despertar'), tr('Ver terminal'), tr('Copiar nombre técnico'), details, tr('Archivar'), tr('Borrar…')].join('|'), `${tag} a closed program session's menu: ${await items()}`);
  await noOverflow('menu');
  await shot('43-menu');
  await item(tr('Archivar')).click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-build/end' && !e.body.force)).length === 1, `${tag} Archivar posts /end`);
  check((await logged((e) => e.path === '/api/cards/prog-build/end')).every((e) => !!e.body.sessionId && !!e.body.sessionCreated), `${tag} Archivar carries the card identity`);
  await until(async () => !!(await cardOf('prog-build'))?.closedAt, `${tag} Archivar archives the thread`);
  check(!(await page.locator('.cdlg').count()) && (await toastIs(tr('Archivada · vuelve sola si le escribes'))), `${tag} a resting session archives without asking`);
  if (!desk) { await page.unroute('**/api/cards/prog-build/wake'); page.expectedStatus = undefined; }
  if (!desk) await page.goto(`${WEB}/${home}`);
  // a working one asks first, then goes with force
  await menuOf('prog-sync');
  await item(tr('Archivar')).click();
  await page.waitForSelector('.cdlg');
  check((await page.locator('.cdlg h2').textContent()) === tr('¿Archivar «Sync»?') && (await page.locator('.cdlg p').textContent()) === tr('Está trabajando. Si la archivas, se detiene ahora.'), `${tag} a working session asks before archiving`);
  await shot('44-archivar-trabajando');
  await page.locator('.cdlg .btn', { hasText: tr('Archivar') }).click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-sync/end' && e.body.force === true)).length === 1, `${tag} confirmed, /end goes with force`);
  if (!desk) await page.goto(`${WEB}/${home}`);
  // Borrar asks; Cancelar keeps it; Borrar removes it
  await menuOf('prog-queue');
  await item(tr('Borrar')).click();
  await page.waitForSelector('.cdlg');
  const dlg = await page.evaluate(() => ({ t: document.querySelector('.cdlg h2')?.textContent, b: document.querySelector('.cdlg p')?.textContent }));
  check(dlg.t === tr('¿Borrar «Queue»?') && dlg.b === L.confirmDeleteBody, `${tag} Borrar asks: ${JSON.stringify(dlg)}`);
  await noOverflow('delete dialog');
  await shot('45-borrar-confirmar');
  await page.locator('.cdlg .btn', { hasText: tr('Cancelar') }).click();
  check(!(await logged((e) => e.method === 'DELETE')).length, `${tag} Cancelar deletes nothing`);
  await page.locator('.cmpop').waitFor({ state: 'detached' }).catch(() => {});
  if (!desk) await page.goto(`${WEB}/${home}`);
  await menuOf('prog-queue');
  await item(tr('Borrar')).click();
  await page.locator('.cdlg .btn', { hasText: tr('Borrar') }).click();
  await until(async () => (await logged((e) => e.method === 'DELETE' && e.path === '/api/cards/prog-queue')).length === 1, `${tag} Borrar sends DELETE`);
  check((await logged((e) => e.method === 'DELETE' && e.path === '/api/cards/prog-queue')).every((e) => !!e.body.sessionId && !!e.body.sessionCreated && e.body.force === true), `${tag} Borrar carries identity, and force: its question said it stops the session`);
  if (!desk) await page.goto(`${WEB}/${home}`);
  await page.waitForSelector(rowSel('prog-queue'), { state: 'detached' });
  check(!(await cardOf('prog-queue')), `${tag} the thread is gone`);
  // Reabrir an archived thread
  await page.locator('.fold[data-folder="programas"] .more[data-archived]').click();
  await page.waitForSelector(rowSel('prog-almacenamiento'));
  check(!(await page.locator(`${rowSel('prog-sync')} .fspin`).count()), `${tag} an archived session no longer spins`);
  await menuOf('prog-almacenamiento');
  check((await items()).join('|') === [tr('Fijar arriba'), tr('Renombrar'), tr('Pendiente aprobado…'), tr('Copiar nombre técnico'), details, tr('Reabrir'), tr('Borrar…')].join('|'), `${tag} an archived session's menu (an archived row has no place to move to): ${await items()}`);
  await item(tr('Reabrir')).click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-almacenamiento/reopen')).length === 1, `${tag} Reabrir posts /reopen`);
  await until(async () => !(await cardOf('prog-almacenamiento'))?.closedAt, `${tag} Reabrir brings the thread back`);
  // the keyboard: Enter opens the ⋯ menu, the arrows move, Esc closes and gives the focus back
  if (desk) {
    await page.locator(rowSel('prog-reporte')).hover();
    await page.locator(`${rowSel('prog-reporte')} .cmenu`).focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.cmpop');
    check((await page.evaluate(() => document.activeElement?.textContent)) === tr('Fijar arriba'), `${tag} the menu takes the focus on its first item`);
    await page.keyboard.press('ArrowDown');
    check((await page.evaluate(() => document.activeElement?.textContent)) === tr('Renombrar'), `${tag} the arrows move through the menu`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.cmpop', { state: 'detached' });
    check((await page.evaluate(() => document.activeElement?.classList.contains('cmenu'))) === true, `${tag} Esc gives the focus back to ⋯`);
  }

  // ---- Borrar a working session: the same one question (it says it stops), and force
  await mock('/__mock/reset');
  await page.goto(`${WEB}/${home}`);
  // (he archived it a moment ago and the page still shows that; the reset is only in the sample data)
  await page.waitForSelector(`${rowSel('prog-sync')}:not(.arch):not(.left)`);
  await menuOf('prog-sync');
  await item(tr('Borrar')).click();
  await page.waitForSelector('.cdlg');
  const wdlg = await page.evaluate(() => ({ t: document.querySelector('.cdlg h2')?.textContent, b: document.querySelector('.cdlg p')?.textContent, a: document.querySelector('.cdlg .btn.danger')?.textContent }));
  check(wdlg.t === tr('¿Borrar «Sync»?') && wdlg.b === L.confirmDeleteBody && wdlg.a === tr('Borrar'), `${tag} Borrar of a working session asks the same question: ${JSON.stringify(wdlg)}`);
  await page.locator('.cdlg .btn', { hasText: tr('Cancelar') }).click();
  check(!(await logged((e) => e.method === 'DELETE')).length, `${tag} Cancelar on a working session deletes nothing`);
  if (!desk) await page.goto(`${WEB}/${home}`);
  await menuOf('prog-sync');
  await item(tr('Borrar')).click();
  await page.locator('.cdlg .btn', { hasText: tr('Borrar') }).click();
  await until(async () => (await logged((e) => e.method === 'DELETE' && e.path === '/api/cards/prog-sync')).length === 1, `${tag} confirmed working Borrar sends DELETE`);
  check((await logged((e) => e.method === 'DELETE' && e.path === '/api/cards/prog-sync')).every((e) => e.body.force === true && !!e.body.sessionId) && !(await page.locator('.cdlg').count()), `${tag} with force and no second question`);
  check(await toastIs(`${tr('Borrada.')}${L.forge.restore}`), `${tag} the working session is removed, and the toast offers Restaurar`);
  if (!desk) await page.goto(`${WEB}/${home}`);
  // Archivar the same way: the server says it works now, Forge asks the working question, then force
  let endRaced = 0;
  await page.route('**/api/cards/prog-reporte/end', async (route) => (!endRaced++ ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'working' }) }) : route.continue()));
  page.expectedStatus = 409;
  await page.waitForSelector('.toast.show', { state: 'detached', timeout: 9000 });
  if (!desk) await page.goto(`${WEB}/${home}`);
  await menuOf('prog-reporte');
  await item(tr('Archivar')).click();
  await until(async () => (await page.locator('.cdlg p').textContent().catch(() => '')) === tr('Está trabajando. Si la archivas, se detiene ahora.'), `${tag} Archivar on 409 working asks the working question instead of failing`);
  check((await page.locator('.cdlg h2').textContent()) === tr('¿Archivar «Reporte»?') && !(await page.locator('.toast.show').count()) && endRaced === 1, `${tag} 409 working on Archivar shows no error toast`);
  await page.locator('.cdlg .btn', { hasText: tr('Archivar') }).click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-reporte/end' && e.body.force === true)).length === 1, `${tag} after the working question Archivar goes with force`);
  page.expectedStatus = undefined;
  await page.unroute('**/api/cards/prog-reporte/end');
  // Archivar from the open thread's ⋯ (its row's on a desk) goes home
  await mock('/__mock/reset');
  await page.goto(`${WEB}/#/card/prog-batches`);
  await page.waitForSelector('.thead[data-id="prog-batches"]');
  if (desk) await menuOf('prog-batches');
  else await openThreadMenu(page);
  await item(tr('Archivar')).click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-batches/end')).length === 1, `${tag} Archivar in the thread posts /end`);
  await page.waitForFunction(() => !location.hash.startsWith('#/card/'));

  // ---- the list does not move under the pointer; once it leaves, a row that changed state slides to its place
  if (desk) {
    await mock('/__mock/reset');
    await page.goto(`${WEB}/#/inbox`);
    await page.reload(); // the reset state, and the archived ones folded again
    await page.waitForSelector(rowSel('prog-agenda'));
    const order = () => page.evaluate(() => [...document.querySelectorAll('.fold[data-folder="programas"] > .row[data-id]')].map((r) => r.dataset.id));
    const before = await order();
    // (the pointer comes from outside the list: the ⋯ above was a row's)
    await page.mouse.move(900, 450);
    await page.locator(rowSel('prog-build-notes')).hover();
    await page.waitForSelector('.side .list[data-hold="1"]');
    await mock('/__mock/scenario', { patch: { id: 'prog-agenda', turn: 'working', workingSince: new Date().toISOString(), since: new Date().toISOString(), agentState: 'busy' } });
    await until(async () => (await page.locator(`${rowSel('prog-agenda')} .fspin`).count()) === 1, `${tag} the row shows its new state at once`);
    const held = await order();
    check(held.join() === before.join(), `${tag} nothing reorders while the pointer is over the list: ${held} vs ${before}`);
    await page.mouse.move(900, 450);
    await until(async () => (await order()).indexOf('prog-agenda') < before.indexOf('prog-agenda'), `${tag} once the pointer leaves, the working row goes up`);
    const working = await order();
    check(working.indexOf('prog-agenda') === working.indexOf('prog-tablero') + 1, `${tag} working threads keep the order they started in (prog-agenda after the earlier ones): ${working}`);
    await shot('46-lista-reordenada');

    // ↑/↓ outside text fields walk the list; round 4: no hover preview (the row's native title names it)
    await page.goto(`${WEB}/#/card/prog-sync`);
    await page.waitForSelector('.thead h1');
    await page.locator('.thead .hg').click(); // (the title opens the thread's menu)
    const ids = await page.evaluate(() => [...document.querySelectorAll('.side .row[data-id]')].map((r) => r.dataset.id));
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction((id) => document.querySelector('.thead')?.dataset.id === id, ids[ids.indexOf('prog-sync') + 1]);
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(() => document.querySelector('.thead')?.dataset.id === 'prog-sync');
    await page.locator(rowSel('prog-reporte')).hover();
    await page.waitForTimeout(800);
    // owner 2026-12-07: the title names it and says why its mark is there (the same words as the mark's own title)
    const named = await page.evaluate((sel) => ({ title: document.querySelector(`${sel} a.t`)?.getAttribute('title'), why: document.querySelector(`${sel} > .g, ${sel} > .ago`)?.getAttribute('title') }), rowSel('prog-reporte'));
    check(!(await page.locator('.hc').count()) && named.title === ['Reporte', named.why].filter(Boolean).join(' · '), `${tag} no hover preview; the row's title names it and says why: ${JSON.stringify(named)}`);
    await page.mouse.move(900, 450);
  }

  // ---- ⌘K: sessions of every folder (archived too) and actions; arrows, Enter, Esc
  await page.goto(`${WEB}/${home}`);
  await page.waitForSelector('.side .row[data-id]');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal input');
  const acts = await page.evaluate(() => [...document.querySelectorAll('.pal .pi')].slice(0, 3).map((b) => b.querySelector('.pl')?.textContent));
  check(acts.join('|') === tr('Nueva sesión|Ir a Para ti|Configuración · Cuentas'), `${tag} ⌘K starts with the actions: ${acts}`);
  await page.keyboard.type('almac');
  await page.waitForFunction(() => document.querySelector('.pal .pi.on')?.dataset.key === 'prog-almacenamiento');
  check((await page.locator('.pal .pi.on small').textContent()) === tr('Programas · Archivada'), `${tag} an archived session is found too`);
  await noOverflow('palette');
  await shot('48-paleta');
  await page.keyboard.press('Enter');
  await page.waitForURL(/#\/card\/prog-almacenamiento$/);
  check(!(await page.locator('.pal').count()), `${tag} Enter opens it and closes ⌘K`);
  await page.keyboard.press('Control+k');
  await page.keyboard.type(byLang('config', 'settings'));
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.waitForURL(/#\/config\/cuentas$/);
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  check(!(await page.locator('.pal').count()), `${tag} Esc closes ⌘K`);

  // ---- Configuración: Cuentas from /api/accounts (read only), Salud from /api/health, Apariencia in this browser
  await page.goto(`${WEB}/#/config/cuentas`);
  await page.waitForSelector('.acc');
  const accs = await page.evaluate(() => ({
    heads: [...document.querySelectorAll('.prov h3')].map((h) => `${h.childNodes[0].textContent} ${h.querySelector('.pill')?.textContent}`),
    pills: [...document.querySelectorAll('.acc')].map((a) => `${a.querySelector('.top b')?.textContent}:${a.querySelector('.pill')?.textContent}`),
    emails: [...document.querySelectorAll('.acc .em')].map((e) => e.textContent),
    bars: document.querySelectorAll('.acc .use [role="meter"]').length,
    buttons: document.querySelectorAll('.cfgb button').length,
  }));
  check(accs.heads.join('|') === `Claude ${L.forge.config.usableOf(2, 4)}|Codex ${L.forge.config.usableOf(1, 2)}`, `${tag} accounts per provider: ${accs.heads}`);
  check(accs.pills.join('|') === ((p) => `Claude · cuenta 1:${p.active}|Claude · cuenta 2:${p.standby}|Claude · cuenta 3:${p.full}|Claude · cuenta 4:${p.nologin}|Codex · cuenta 1:${p.active}|Codex · cuenta 2:${p.full}`)(L.forge.config.pill), `${tag} the pills: ${accs.pills}`);
  check(accs.emails.every((e) => !e.includes('@') || e.includes('•••')) && accs.bars === 10 && accs.buttons === 0, `${tag} masked emails, one bar per window, no buttons that do nothing: ${JSON.stringify(accs)}`);
  await noOverflow('Cuentas');
  await shot('49-cuentas');
  // the Terminal counter: each switch to a thread's Terminal posts once
  const opens0 = (await logged((e) => e.path === '/api/metrics/terminal-open')).length;
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk');
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(page);
  await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await until(async () => (await logged((e) => e.path === '/api/metrics/terminal-open' && e.body.cardId === 'prog-tablero')).length === opens0 + 2, `${tag} two switches to Terminal post twice`);
  await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
  await page.goto(`${WEB}/#/config/salud`);
  await page.waitForSelector('[data-metric="terminal"]');
  const health = await page.evaluate(() => ({ mis: document.querySelector('[data-metric="mismatches"]')?.textContent, term: document.querySelector('[data-metric="terminal"]')?.textContent, stuck: document.querySelector('[data-metric="stuck"]')?.textContent }));
  const h = await (await fetch(`${MOCK}/api/health`)).json();
  check(health.mis === String(h.state.mismatches24h) && health.term === String(h.terminal.opens7d) && Number(health.term) >= 2 && health.stuck === String((await apiState()).stuck), `${tag} Salud shows the server's numbers: ${JSON.stringify(health)}`);
  await shot('50-salud');
  await page.goto(`${WEB}/#/config/apariencia`);
  await page.locator(tr('.seg[aria-label="Tema"] button'), { hasText: tr('Oscuro') }).click();
  check((await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark', `${tag} Oscuro sets the dark theme`);
  await page.reload();
  await page.waitForSelector('.cfgb');
  check((await page.evaluate(() => [document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor])).join() === 'dark,rgb(13, 15, 18)', `${tag} the theme survives a reload`);
  await page.locator(tr('.seg[aria-label="Densidad de la lista"] button'), { hasText: tr('Compacta') }).click();
  if (desk) check(Math.round(await page.locator('.side .row').first().evaluate((el) => el.getBoundingClientRect().height)) === 28, `${tag} Compacta tightens the list`);
  await shot('51-apariencia');
  await page.locator(tr('.seg[aria-label="Tema"] button'), { hasText: tr('Sistema') }).click();
  await page.locator(tr('.seg[aria-label="Densidad de la lista"] button'), { hasText: tr('Cómoda') }).click();
  check((await page.evaluate(() => document.documentElement.dataset.theme)) === undefined, `${tag} Sistema follows the system again`);
  await s.close();
}

/** A small picture to attach: a 96x72 PNG with a header bar and three cards, made here (no file on disk). */
function samplePng() {
  const w = 96, h = 72;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const card = y > 20 && y < 64 && [6, 36, 66].some((cx) => x >= cx && x < cx + 24);
      const [r, g, b] = y < 14 ? [37, 99, 235] : card ? [255, 255, 255] : [226, 232, 240];
      raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---- iteration 11: no Por hacer, a note is started when it is written, approved work on the card, Atorados in Para ti
async function iteration11(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} it11]`;
  const desk = view === 'desk';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`${scheme}-it11-${name}`, opts);
  const logged = async (pred) => (await log()).filter(pred);
  const st = await apiState();

  // §1: Programas renders only the columns the server sends (no `todo`), and a note is on no board
  const prog = st.boards.find((b) => b.id === 'programas');
  check(prog.columns.join('|') === 'Para ti|Trabajando|En reposo|Archivadas' && !prog.groups.includes('todo'), `${tag} the server sends Programas without Por hacer: ${prog.columns}`);
  check(!st.cards.some((c) => c.kind === 'note'), `${tag} notes are not in State.cards`);
  await page.goto(`${WEB}/#/b/programas`);
  await page.waitForSelector('.side .row[data-id]');
  const cols = await page.evaluate(() => ({ folders: [...document.querySelectorAll('.side .fold')].map((x) => x.getAttribute('aria-label')), rows: [...document.querySelectorAll('.side .row[data-id]')].map((r) => r.dataset.id), labels: [...document.querySelectorAll('[aria-label]')].map((x) => x.getAttribute('aria-label')), text: document.body.innerText }));
  // (the 10 points, 8: automations are their own screen; what of them needs him is a small section at the top)
  check(cols.folders.join('|') === tr('Fijados|Programas|Clientes y leads'), `${tag} the list shows the server's boards as folders (an old board link lands on it): ${cols.folders}`);
  check(!cols.rows.some((id) => id.startsWith('note-')) && !cols.labels.includes('Por hacer') && !/Por hacer/.test(cols.text), `${tag} no Por hacer and no notes anywhere`);
  await noOverflow('programas without Por hacer');
  await shot('01-programas');

  // §1: "Guardar como nota" (round 4: the "+" of the new session's composer) writes the note and opens the give
  // dialog at once
  const newNote = async (task) => {
    await page.goto(`${WEB}/#/new`);
    await page.waitForSelector('.newv .ccb textarea');
    await page.locator('.newv .ccb textarea').fill(task);
    const made = page.waitForResponse((r) => r.url().endsWith('/api/cards') && r.request().method() === 'POST', { timeout: 5000 });
    await page.locator('.newv .ccf .plus').click();
    await page.locator('.cpop [data-act="note"]').click();
    const note = await (await made).json();
    await page.waitForSelector('.givedlg .give .main:not(:disabled)');
    return note;
  };
  const noteGone = async (id) => (await fetch(`${MOCK}/api/cards/${id}/give-options`)).status === 404;
  const n1 = await newNote('Exportar resultados a CSV con los filtros puestos');
  const dlg = await page.evaluate(() => ({ role: document.querySelector('.givedlg')?.getAttribute('role'), h: document.querySelector('.givedlg h2')?.textContent, p: document.querySelector('.givedlg p')?.textContent, buttons: [...document.querySelectorAll('.givedlg .give > button, .givedlg .give .main')].map((b) => b.textContent), heights: [...document.querySelectorAll('.givedlg button')].map((b) => Math.round(b.getBoundingClientRect().height)) }));
  check(n1.kind === 'note' && n1.title === tr('Exportar resultados a CSV con los filtros puestos'), `${tag} Nueva nota posts the note with the task as its title: ${JSON.stringify({ kind: n1.kind, title: n1.title })}`);
  check(dlg.role === 'dialog' && dlg.h === tr('¿Quién la hace?') && dlg.p === n1.title && dlg.buttons.join('|') === tr('Dársela a…|Sesión nueva|Cancelar'), `${tag} the give dialog opens at once: ${JSON.stringify(dlg)}`);
  check(dlg.heights.every((h) => h >= 40), `${tag} the dialog's buttons are at least 40 px: ${dlg.heights}`);
  await noOverflow('give dialog');
  await shot('02-nueva-nota-dialogo');
  // Sesión nueva posts the start with the note (it becomes that session's pending work)
  await page.locator('.givedlg .give > button', { hasText: tr('Sesión nueva') }).click();
  await until(async () => (await logged((e) => e.path === '/api/sessions' && e.body.fromNote === n1.id)).length === 1, `${tag} Sesión nueva posts /api/sessions with fromNote`);
  const started = (await logged((e) => e.path === '/api/sessions' && e.body.fromNote === n1.id))[0]?.body.name;
  await page.waitForURL(new RegExp(`#/card/${started}$`)).catch(() => check(false, `${tag} Sesión nueva opens the new session's card (${page.url()})`));
  const startedCard = (await apiState()).cards.find((c) => c.id === started);
  check(startedCard?.turn === 'working' && startedCard?.pending?.map((p) => p.title).join() === n1.title, `${tag} the new session works and owes the note: ${JSON.stringify(startedCard?.pending)}`);
  check(!(await logged((e) => e.method === 'DELETE' && e.path === `/api/cards/${n1.id}`)).length, `${tag} a started note is not deleted by the page`);

  // Cancelar (and Escape) leave no note behind: the dialog deletes the note it just wrote
  const n2 = await newNote('Revisar el tema de colores');
  await page.locator('.givedlg .give > button', { hasText: tr('Cancelar') }).click();
  await until(async () => (await logged((e) => e.method === 'DELETE' && e.path === `/api/cards/${n2.id}`)).length === 1, `${tag} Cancelar deletes the note it wrote`);
  await page.waitForSelector('.givedlg', { state: 'detached' });
  check(await noteGone(n2.id), `${tag} after Cancelar the note no longer exists`);
  check(page.url().endsWith('#/new') && (await page.locator('.newv .ccb textarea').inputValue()) === tr('Revisar el tema de colores'), `${tag} Cancelar keeps what he wrote`);
  check(!(await logged((e) => e.path === '/api/sessions' && e.body.fromNote === n2.id)).length && !(await logged((e) => e.path === `/api/cards/${n2.id}/give`)).length, `${tag} Cancelar starts nothing`);
  if (desk) {
    const n3 = await newNote('Otra nota que no va');
    await page.keyboard.press('Escape');
    await until(async () => (await logged((e) => e.method === 'DELETE' && e.path === `/api/cards/${n3.id}`)).length === 1, `${tag} Escape deletes the note it wrote`);
    await page.waitForSelector('.givedlg', { state: 'detached' });
    check(page.url().endsWith('#/new') && (await noteGone(n3.id)), `${tag} Escape stays on the new session and leaves no note`);
  }

  // Dársela a: the owner picks the session that owns the topic
  const n4 = await newNote('Bajar el ritmo de envío los fines de semana');
  await page.locator('.givedlg .give .main').click();
  await page.waitForSelector('.givedlg .give .menu');
  await shot('03-darsela-a-lista');
  await page.locator('.givedlg .give .menu button', { hasText: tr('Ritmo de ejecución de lotes') }).click();
  await page.waitForFunction(() => document.querySelector('.givedlg .give .main b')?.textContent === 'Ritmo de ejecución de lotes');
  await page.locator('.givedlg .give .main').click();
  await until(async () => (await logged((e) => e.path === `/api/cards/${n4.id}/give` && e.body.cardId === 'prog-batches')).length === 1, `${tag} Dársela a posts /give to the chosen session`);
  await page.waitForURL(/#\/card\/prog-batches$/).catch(() => check(false, `${tag} Dársela a opens the session's card (${page.url()})`));
  check((await apiState()).cards.find((c) => c.id === 'prog-batches')?.pending?.some((p) => p.noteId === n4.id), `${tag} the session owes the note it was given`);

  // §2: the thread's "N pendientes" opens its pending work in the panel, newest first: title, who gave it, when.
  // Opening the closed thread wakes it (the owner 2026-11-19); that wake is made to fail here so it stays a gone
  // session that owes work, for Atorados below
  page.expectedStatus = 502;
  await page.route('**/api/cards/prog-build/wake', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'agent did not start' }) }));
  await page.goto(`${WEB}/#/card/prog-build`);
  // round 4: the approved work it owes is "Pendiente aprobado…" in its ⋯ (no header chip), with its count
  await openThreadMenu(page);
  const pendItem = await page.locator('.cmpop [data-act="pending"]').innerText();
  await page.locator('.cmpop [data-act="pending"]').click();
  await page.waitForSelector('.dp .sec.pend');
  const pend = await page.evaluate((item) => ({ chip: item.replace(/\s+/g, ' '), lab: document.querySelector('.dp .dh b')?.textContent, rows: [...document.querySelectorAll('.dp .sec.pend li')].map((li) => [li.querySelector('.t')?.textContent, li.querySelector('.s')?.textContent]) }), pendItem);
  check(new RegExp(`^${lit('Pendiente aprobado…')}\\s*2$`).test(pend.chip) && pend.lab === tr('Pendiente aprobado · 2') && JSON.stringify(pend.rows) === JSON.stringify([['Avisar a equipo de pruebas cuando queden', tr('De prog-reporte · hace 5 h')], ['Ejecutar las compilaciones de octubre que faltan', tr('De owner · hace 6 h')]]), `${tag} Pendiente aprobado: ${JSON.stringify(pend)}`);
  await noOverflow('pending on the card');
  await shot('04-pendiente-aprobado');
  // round 4: the lines other sessions left on a card are for agents: no chip and no panel for them in the thread
  if (!desk) await page.locator(tr('.dp .dh button[aria-label="Volver"]')).click(); // the phone's panel covers the thread
  check(!(await page.locator('.thead [data-chip]:not([data-chip="result"]):not([data-chip="page"])').count()), `${tag} no notes, links or pending chips in the header`);
  await page.goto(`${WEB}/#/card/prog-theme`);
  await page.waitForSelector('.thead h1');
  await openThreadMenu(page);
  check(!(await page.locator('.cmpop [data-act="pending"]').count()), `${tag} a thread that owes nothing has no Pendiente aprobado…`);
  await page.keyboard.press('Escape');
  check(!(await page.locator('.dp').count()), `${tag} going to another thread closed the panel`);
  await page.unroute('**/api/cards/prog-build/wake');
  page.expectedStatus = undefined;

  // §3: approved work that does not move is Forge's to solve: Para ti says nothing of it
  check((await apiState()).stuck === 2, `${tag} the server counts two that do not move`);
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.ptv .dec');
  check(!(await page.locator('.pt').innerText()).includes(tr('Ejecutar las compilaciones de octubre que faltan')) && !(await page.locator('.g-stuck, [data-act="nudge"]').count()), `${tag} no Atorados and no Avisarle in Para ti`);
  await shot('05-sin-atorados');
  await s.close();
}

// ---- iteration 9: the Conversación of a card (sample/conversation.mjs mirrors the server and the parity contract)
async function conversation(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} conversación]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  // a phone shot shows the conversation where the owner has it: the page scrolled so it fills the screen under the
  // header (a click on an element inside it scrolls the page too)
  // (Forge: the thread fills the screen by itself; only the composer bar's chips are scrolled back to their start)
  const align = () => page.evaluate(() => {
    const chips = document.querySelector('.csl');
    if (chips) chips.scrollLeft = 0;
  });
  // a finished turn folds everything intermediate behind its head (the 10 points, 2): open them all to reach the rows
  // inside (drawn as before)
  const openSteps = async () => {
    await page.evaluate(() => document.querySelectorAll('.cworkb[aria-expanded="false"]').forEach((b) => b.click()));
    await page.waitForFunction(() => !document.querySelector('.cworkb[aria-expanded="false"]'));
  };
  const shot = async (name, opts) => {
    if (view === 'phone' && !opts?.page) await align();
    await s.shot(`${scheme}-${name}`, opts);
  };
  const conv = (body) => mock('/__mock/conversation', { card: 'prog-tablero', ...body });
  const logged = async (pred) => (await log()).filter(pred);
  const scroller = page.locator('.cscroll');
  const toEnd = () => scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));

  // opening the thread: Conversación first, the newest page, the unread divider, the composer bar
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  const opened = await page.evaluate(() => ({
    tabs: [...document.querySelectorAll('.thead .tabs [role="tab"]')].map((b) => `${b.textContent}:${b.getAttribute('aria-selected')}`),
    divider: !!document.querySelector('.cdiv#unread'),
    xterm: !!document.querySelector('.xterm'),
    model: document.querySelector('[data-slot="model"]')?.textContent ?? '',
    ctx: document.querySelector('[data-slot="context"]')?.textContent ?? '',
    usage: document.querySelector('[data-slot="usage"]')?.textContent ?? '',
    mode: document.querySelector('[data-slot="permission-mode"]')?.textContent ?? '',
    tasks: document.querySelector('[data-slot="tasks"]')?.textContent ?? '',
    work: document.querySelector('.cbk.k-work[data-running="1"] .cwork')?.textContent ?? '',
    stop: !!document.querySelector('.cstop'),
    users: document.querySelectorAll('.cbk.k-user').length,
  }));
  check(opened.tabs.join('|') === `${L.chat.tabChat}:true|${L.chat.tabTerminal}:false` && !opened.xterm, `${tag} opens on Conversación, no terminal mounted: ${JSON.stringify(opened.tabs)}`);
  check(opened.divider, `${tag} Hasta aquí leíste after the owner's last message`);
  // the composer (GO 2026-11-12): the model pill (name and effort) and the permissions shield show while it works too
  // (their menus say a change waits; checked below), the context only as a warning (42% is not one), and the 5 h / 7 d
  // usage lives in Configuración → Cuentas
  check(opened.model === `Opus 5.5 ${L.chat.effort.high}` && opened.mode === tr('Aprobar ediciones') && opened.ctx === '' && opened.usage === '' && opened.tasks === tr('4 en segundo plano'), `${tag} composer bar while working: ${JSON.stringify(opened)}`);
  // the turn that runs: "Trabajando · N s" in the conversation, and the empty box's round button is Detener
  check(opened.stop && byLang(/^Trabajando · \d+( min \d+)? s$/, /^Working · (\d+m )?\d+s$/).test(opened.work), `${tag} working with its elapsed time and Detener: ${opened.work}`);
  check(opened.users <= 21, `${tag} the first page is the newest 20 turns (${opened.users} user blocks)`);
  check(!(await page.locator('.tbot .say').count()) && (await page.locator('textarea').count()) === 1, `${tag} one text box: no "Escribirle a…" next to the Conversación`);

  await noOverflow('conversation');
  await shot('20-conversacion');

  // typing anywhere on the page goes to the composer, like Slack (desktop opens with the focus there; a phone does not,
  // it would pop the keyboard); text fields, menus, dialogs and the terminal keep their own keys
  const cbox = page.locator('.ccb textarea');
  const focused = () => cbox.evaluate((el) => document.activeElement === el);
  const blur = () => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  if (view === 'phone') {
    check(!(await focused()), `${tag} a phone does not put the focus in the composer on open`);
    // on a touch screen Enter is a new line; the round button sends
    await cbox.fill('primera línea');
    await cbox.press('End');
    await cbox.press('Enter');
    check((await cbox.inputValue()) === tr('primera línea\n') && !(await log()).some((e) => e.path === '/api/cards/prog-tablero/send' && e.body.text?.startsWith(tr('primera línea'))), `${tag} Enter on a phone is a new line, nothing sent`);
    await cbox.fill('');
  } else {
    check(await focused(), `${tag} opening the card on Conversación puts the focus in the composer`);
    await blur();
    await page.keyboard.type('hola á');
    check((await cbox.inputValue()) === tr('hola á') && (await focused()), `${tag} typed on the page body lands in the composer, first key and accent included: «${await cbox.inputValue()}»`);
    // with the caret elsewhere, the key goes at the end; a Shift letter is text too
    await cbox.evaluate((el) => el.setSelectionRange(0, 0));
    await blur();
    await page.keyboard.type('Bien');
    check((await cbox.inputValue()) === tr('hola áBien'), `${tag} what is typed goes at the end: «${await cbox.inputValue()}»`);
    // focus on a button (a row just opened) is not a text field: typing still goes to the composer
    // (a step's row of the turn that runs: every step is its own row now, the steps contract)
    await page.locator('.ccol .cbk.k-act .caib').last().focus();
    await page.keyboard.type('!');
    check((await cbox.inputValue()) === tr('hola áBien!'), `${tag} typing with a button focused lands in the composer: «${await cbox.inputValue()}»`);
    // shortcuts are not text: Ctrl/Cmd combos, Tab, arrows and Escape leave the focus where it was
    await cbox.fill('');
    await blur();
    // (Forge: ↑/↓ outside a text field walk the list, so ← stands for the navigation keys here)
    for (const k of ['Control+a', 'Meta+a', 'Tab', 'ArrowLeft', 'Shift']) await page.keyboard.press(k);
    check((await cbox.inputValue()) === '' && !(await focused()), `${tag} shortcuts and navigation keys do not go to the composer`);
    // Esc with a draft leaves the composer and keeps the text, the thread stays open (Esc closes only menus and the
    // document panel); the draft is there again when the thread opens again (kept in memory and in sessionStorage)
    await blur();
    await page.keyboard.type('borrador sin enviar');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    check((await page.locator('.chatv').count()) === 1 && (await cbox.inputValue()) === tr('borrador sin enviar') && !(await focused()), `${tag} Esc with a draft keeps the thread open and the text, out of the composer`);
    await page.keyboard.press('Escape');
    check((await page.locator('.chatv').count()) === 1, `${tag} a second Esc leaves the thread open`);
    // away to a card with no conversation view (a closed session), so the view really unmounts
    await page.evaluate(() => (location.hash = '#/card/prog-build'));
    await page.locator('.chatv').waitFor({ state: 'detached' });
    await page.evaluate(() => (location.hash = '#/card/prog-tablero'));
    await page.waitForSelector('.chatv .cbk.k-text');
    check((await cbox.inputValue()) === tr('borrador sin enviar'), `${tag} reopening the card restores its draft: «${await cbox.inputValue()}»`);
    check((await focused()) && (await page.evaluate(() => sessionStorage.getItem('forja.draft.prog-tablero'))) === tr('borrador sin enviar'), `${tag} the reopened card has the focus and the draft is in sessionStorage`);
    await cbox.fill('');
    check((await page.evaluate(() => sessionStorage.getItem('forja.draft.prog-tablero'))) === null, `${tag} an emptied composer leaves no draft`);
    // "/" from anywhere opens the composer's command menu
    await blur();
    await page.keyboard.press('/');
    await page.waitForSelector('.cslash li');
    check((await cbox.inputValue()) === '/' && (await focused()), `${tag} "/" on the page opens the composer with the "/" menu`);
    await page.keyboard.press('Escape');
    await cbox.fill('');
    // a paste on the page goes to the composer: Cmd/Ctrl+V moves the focus there; a paste that lands on the page
    // (the Edit menu) brings its text, and an image through the composer's own naming
    await blur();
    await page.keyboard.press('Control+v');
    check(await focused(), `${tag} Ctrl+V on the page moves the focus to the composer before the paste`);
    await blur();
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'texto pegado');
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForFunction(() => document.querySelector('.ccb textarea')?.value === 'texto pegado');
    // the focus follows on the next frame
    check(await page.waitForFunction(() => document.activeElement === document.querySelector('.ccb textarea'), null, { timeout: 2000 }).then(() => true, () => false), `${tag} a pasted text lands in the composer with the focus`);
    await blur();
    await page.evaluate((b64) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' }));
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, samplePng().toString('base64'));
    await page.waitForSelector('.ccth .th[title^="pegado-"]');
    check((await cbox.inputValue()) === 'texto pegado', `${tag} a pasted image is attached, the text untouched`);
    await page.locator('.ccth .th[title^="pegado-"] button').click();
    await cbox.fill('');
    // a text field keeps its keys (the thread's name, opened with a double click and cancelled)
    await page.locator('.thead h1').dblclick();
    const edit = page.locator('.thead input.rename');
    await edit.waitFor();
    await page.keyboard.type(' xyz');
    check((await edit.inputValue()).endsWith(' xyz') && (await cbox.inputValue()) === '', `${tag} typing in a text field stays there`);
    await page.keyboard.press('Escape');
    await edit.waitFor({ state: 'detached' });
    // a menu (the model picker, offered while the session does not work) and a dialog (the tasks panel, a task's
    // drawer) keep theirs
    await conv({ status: { working: null, screen: { kind: 'composer' } } });
    await page.locator('[data-slot="model"]').click();
    await page.waitForSelector('.cpop');
    await page.keyboard.type('qs');
    check((await cbox.inputValue()) === '' && (await page.locator('.cpop').count()) === 1, `${tag} typing in the model picker does not go to the composer`);
    await page.keyboard.press('Escape');
    await page.locator('.cpop').waitFor({ state: 'detached' });
    await conv({ status: { working: { verb: 'Cogitating', elapsedMs: 41000, tokens: 1200 }, screen: { kind: 'running' } } });
    await page.locator('.cstop').waitFor();
    await page.locator('[data-slot="tasks"]').click();
    await page.locator('.cbg button[data-task="b1"]').focus();
    await page.keyboard.type('qs');
    check((await cbox.inputValue()) === '', `${tag} typing in the tasks panel does not go to the composer`);
    await page.locator('.cbg button[data-task="b1"]').click();
    await page.locator('.cdraw .cdh .cmc:not(.back)').focus();
    await page.keyboard.type('qs');
    check((await cbox.inputValue()) === '' && (await page.locator('.cdraw').count()) === 1, `${tag} typing in a task's drawer does not go to the composer`);
    await page.locator('.cdraw .cdh .cmc:not(.back)').click();
    await page.locator('.cdraw').waitFor({ state: 'detached' });
  }

  // its finished turns fold everything intermediate behind one head each, "Trabajó … ›" (the 10 points, 2), that opens
  // to the same rows, in order
  const folds = await page.locator('.cbk.k-work[data-running="0"] .cworkb[aria-expanded="false"]').allTextContents();
  const unfolded = folds.filter((t) => !byLang(/^Trabajó( [\d a-z]+)?$/, /^Worked( for [\d a-z]+)?$/).test(t));
  check(folds.length > 0 && !unfolded.length, `${tag} finished turns are folded (${folds.length}): ${unfolded}`);
  await page.locator('.cworkb[aria-expanded="false"]').first().click();
  check((await page.locator('.ccol > .cbk.mid').count()) > 0, `${tag} a folded turn opens to its steps`);
  await page.locator('.cworkb[aria-expanded="true"]').first().click();

  // older pages while scrolling up, without jumping
  for (let i = 0; i < 30 && !(await page.locator('.cbk.k-user', { hasText: 'Turno 1:' }).count()); i++) {
    await scroller.evaluate((el) => (el.scrollTop = 0));
    await page.waitForTimeout(150);
  }
  check((await page.locator('.cbk.k-user', { hasText: 'Turno 1:' }).count()) === 1, `${tag} scrolling up reaches the first turn through older pages`);
  check(!(await page.locator('.cmore').count()), `${tag} nothing more to load at the start`);
  await toEnd();

  // a tool row opens to its full command and output (expand), inside its folded turn (each step is its own row, the
  // steps contract: no "Corrió 2 comandos" group to open first)
  await openSteps();
  const stepRow = page.locator('.cai[data-kind="bash"]', { hasText: tr('Medir cuánto tarda en abrir') }).last();
  await stepRow.locator('.caib').click();
  await stepRow.locator('.caio pre.out', { hasText: 'salida completa' }).waitFor();
  check((await stepRow.locator('.caio pre.cmd').textContent()).includes('npx vitest run'), `${tag} the full command comes from expand`);
  await stepRow.locator('.caio').scrollIntoViewIfNeeded();
  await shot('21-comando-completo');
  // an edit with its diff, a table and code
  await page.locator('.ce .cah', { hasText: tr('Editó store.ts') }).click();
  await page.locator('.ce .df tr.a').first().waitFor();
  await page.locator('.ce.open').scrollIntoViewIfNeeded();
  await shot('22-diferencia');
  await page.locator('.md .tblw').last().scrollIntoViewIfNeeded();
  await shot('23-tabla-y-codigo');
  await noOverflow('diff and table');

  // background work (the 10 points, 6): the pill opens En segundo plano in the side panel (a full-screen sheet on a
  // phone): "En curso · N" (the pill's number) then "Terminados · N", each row with its mark, name, kind and state, and
  // its time; a row opens its live output or steps in the same panel, with a back arrow to the list
  await page.locator('[data-slot="tasks"]').click();
  await page.waitForSelector('.dp .cbg li');
  const rowsOf = (section) => page.locator(`.cbg h3[data-section="${section}"] + ul li button`).evaluateAll((bs) => bs.map((b) => `${b.dataset.kind}|${b.querySelector('.n')?.textContent}|${b.querySelector('.cts')?.className.split(' ')[1]}`));
  const listed = await rowsOf('running');
  check(listed.length === 4 && listed.every((x) => x.endsWith('|running')), `${tag} En curso lists what runs now: ${listed.join(' / ')}`);
  for (const want of ['shell|npm test en segundo plano|running', 'monitor|Esperar a que terminen las pruebas|running', 'agent|Revisar el diseño de la conversación|running', 'lane|revisar-pruebas|running'])
    check(listed.includes(want), `${tag} the panel shows ${want}`);
  const heads = await page.locator('.cbg h3').allTextContents();
  check((await page.locator('[data-slot="tasks"]').textContent()) === tr('4 en segundo plano') && heads.join('|') === tr('En curso · 4|Terminados · 4') && (await page.locator('[data-slot="tasks"]').getAttribute('aria-expanded')) === 'true', `${tag} the pill counts what runs and opens the panel: ${heads.join('|')}`);
  check((await page.locator('.cbg button[data-task="a1"] .k').textContent()) === tr('Subagente · Trabajando'), `${tag} a running row says Trabajando`);
  check(!(await page.locator('.cbg').getByText(/Sin dato|Background shell/).count()), `${tag} no row without information`);
  await shot('24-tareas');
  const all = await rowsOf('done');
  for (const want of ['agent|Revisar el tablero en el teléfono|done', 'lane|revisar-deploy|failed', 'shell|vite build|done', 'shell|git fetch origin|ended'])
    check(all.includes(want), `${tag} Terminados lists ${want}`);
  // a finished task says when it ended ("hace N min", never a growing time); one whose end the server could not
  // establish says only its state
  check(byLang(/^hace \d+ min$/, /^\d+m ago$/).test(await page.locator('.cbg button[data-task="b0"] .cts').textContent()), `${tag} a finished row says when it ended: ${await page.locator('.cbg button[data-task="b0"] .cts').textContent()}`);
  check((await page.locator('.cbg button[data-task="b2"] .k').textContent()) === tr('Comando · Terminó') && (await page.locator('.cbg button[data-task="b2"] .cts').textContent()) === '', `${tag} a finish with unknown time says only Terminó`);
  // a finished command is shown as finished: its state, when it ended, how long it ran; only its last run's output
  await page.locator('.cbg button[data-task="b0"]').click();
  await page.locator('.cdraw pre.out.tail').waitFor();
  const fin = await page.evaluate(() => ({ state: document.querySelector('.cdraw .cdh .cts')?.textContent, name: document.querySelector('.cdraw .cdh .n')?.textContent, note: document.querySelector('.cdraw .cdb .cenone')?.textContent ?? null, out: document.querySelector('.cdraw pre.out.tail')?.textContent ?? '', back: !!document.querySelector('.cdraw [data-act="back-to-background"]') }));
  check(byLang(/^Terminó · hace \d+ min · duró 12 s$/, /^Done · \d+m ago · took 12s$/).test(fin.state ?? '') && fin.name === 'vite build' && fin.note === tr('Solo la última ejecución · 1 anterior') && fin.out.includes('[exited with code 1]') && fin.back, `${tag} a finished command, with a back arrow to the list: ${JSON.stringify({ ...fin, out: fin.out.slice(-80) })}`);
  await shot('25b-comando-terminado');
  await page.locator('.cdraw [data-act="back-to-background"]').click();
  await page.waitForSelector('.cbg li');
  await page.locator('.cbg button[data-task="b1"]').click();
  await page.locator('.cdraw pre.out.tail').waitFor();
  const lines0 = (await page.locator('.cdraw pre.out.tail').textContent()).split('\n').length;
  await page.waitForTimeout(1800);
  const lines1 = (await page.locator('.cdraw pre.out.tail').textContent()).split('\n').length;
  check(lines1 > lines0, `${tag} the shell's output grows live (${lines0} → ${lines1} lines)`);
  await shot('25-salida-en-vivo');
  await page.locator('.cdraw .cdh .cmc:not(.back)').click();

  // a running subagent: what it was asked, its newest steps drawn like the conversation, new steps live, older on scroll up
  await page.locator('[data-slot="tasks"]').click();
  await page.locator('.cbg button[data-task="a1"]').click();
  const drawer = page.locator('.cdraw.child');
  await drawer.locator('.chask .chq', { hasText: tr('Revisa el diseño de la Conversación') }).waitFor();
  check((await drawer.locator('.chq.clamp').count()) === 1 && (await drawer.locator('.chmore', { hasText: tr('Ver todo') }).count()) === 1, `${tag} the subagent's prompt is shown in three lines with Ver todo`);
  check(!(await drawer.locator('.cbk.k-user').count()), `${tag} the prompt is not repeated as a step`);
  await drawer.locator('.caib', { hasText: '(2)' }).first().waitFor({ timeout: 8000 });
  const liveIds = await drawer.locator('.cbk[data-id]').evaluateAll((ns) => ns.map((n) => n.dataset.id));
  check(new Set(liveIds).size === liveIds.length, `${tag} every step once (dedupe by id)`);
  check(await drawer.locator('.cdb').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 60), `${tag} the drawer follows new steps at the end`);
  await shot('26a-subagente-en-vivo');
  // a tool row opens to its own command and output (from the step itself; the expand route is the main transcript's)
  await drawer.locator('.caib', { hasText: 'Captura 69 a 390 px' }).click();
  await drawer.locator('.caio pre.out', { hasText: 'verify/phone-light-69.png' }).waitFor();
  await drawer.locator('.caib', { hasText: 'Captura 69 a 390 px' }).click();
  // reading further up: a step that arrives shows "N pasos nuevos", which jumps to it
  await drawer.locator('.cdb').evaluate((el) => (el.scrollTop = el.scrollHeight - el.clientHeight - 700));
  await drawer.locator('.cnb', { hasText: byLang(/pasos? nuevos?/, /new steps?/) }).waitFor({ timeout: 8000 });
  await shot('26b-subagente-pasos-nuevos');
  await drawer.locator('.cnb', { hasText: byLang(/pasos? nuevos?/, /new steps?/) }).click();
  await drawer.locator('.cnb', { hasText: byLang(/pasos? nuevos?/, /new steps?/) }).waitFor({ state: 'detached' });
  // older steps while scrolling up, back to its first one; then the whole prompt
  for (let i = 0; i < 30 && !(await drawer.locator('.caib', { hasText: 'Captura 1 a 390 px' }).count()); i++) {
    await drawer.locator('.cdb').evaluate((el) => (el.scrollTop = 0));
    await page.waitForTimeout(150);
  }
  check((await drawer.locator('.caib', { hasText: 'Captura 1 a 390 px' }).count()) === 1, `${tag} scrolling up reaches the subagent's first step through older pages`);
  check(!(await drawer.locator('.cmore').count()), `${tag} nothing more to load at the subagent's start`);
  const allIds = await drawer.locator('.cbk[data-id]').evaluateAll((ns) => ns.map((n) => n.dataset.id));
  check(new Set(allIds).size === allIds.length, `${tag} older and live steps never repeat`);
  await drawer.locator('.chmore').click();
  check((await drawer.locator('.chq.clamp').count()) === 0 && (await drawer.locator('.chq').textContent()).includes(tr('resumen de una pantalla')), `${tag} Ver todo opens the whole prompt`);
  await drawer.locator('.cdb').evaluate((el) => (el.scrollTop = 0));
  await shot('26c-subagente-se-le-pidio');
  await noOverflow('subagent drawer');
  await drawer.locator('.cdh .cmc:not(.back)').click();

  // a finished subagent from its line in the conversation (one line per group, the 10 points, 6): its steps and its
  // result at the end
  await openSteps();
  await page.locator('.cag', { hasText: `Revisar el tablero en el teléfono ${L.chat.agentsDoneOne}` }).click();
  await drawer.locator('.cres', { hasText: '0.6 s' }).waitFor();
  check((await drawer.locator('.cdh .cts').textContent()).startsWith(tr('Terminó')), `${tag} a finished subagent says Terminó`);
  check(!(await drawer.locator('.cbk.k-text', { hasText: tr('abre en 0.6 s') }).count()), `${tag} the result is not repeated as a step`);
  check((await drawer.locator('.caib', { hasText: tr('Medir el tablero a 390 px') }).count()) === 1, `${tag} the finished subagent's steps`);
  await shot('26d-subagente-resultado');
  await drawer.locator('.cdh .cmc:not(.back)').click();

  // a running Codex agent from the command that launched it: its prompt, rollout steps (a command, an edit) and live steps
  // (the turn that runs shows each step as its own row, in order: the steps contract)
  await page.locator('.ccol .cbk.k-act .caib', { hasText: tr('Lanzar un agente Codex para las pruebas') }).last().click();
  await page.locator('.cprog[data-task="cx-revisar-pruebas-7f3a"]').click();
  await drawer.locator('.chq', { hasText: tr('Corre las pruebas del servidor') }).waitFor();
  check((await drawer.locator('.cdh .k').textContent()) === tr('Agente Codex') && (await drawer.locator('.cdh .n').textContent()) === 'revisar-pruebas', `${tag} the Codex agent's drawer names it`);
  await drawer.locator('.ce .cah', { hasText: tr('Editó conversation-parity.ts') }).click();
  await drawer.locator('.ce .df tr.a').first().waitFor();
  await drawer.locator('.caib', { hasText: 'npm test -- parity (1)' }).waitFor({ timeout: 8000 });
  await shot('26e-codex-en-vivo');
  await drawer.locator('.cdh .cmc:not(.back)').click();

  // a failed Codex agent with no rollout: its error (under Terminados)
  await page.locator('[data-slot="tasks"]').click();
  await page.locator('.cbg button[data-task="cx-revisar-deploy-91b2"]').click();
  await drawer.locator('.cerr', { hasText: 'terminó con error' /* the server's own text for a failed lane (data) */ }).waitFor();
  check((await drawer.locator('.cdh .cts').textContent()).startsWith(tr('Falló')), `${tag} a failed Codex agent says Falló`);
  await shot('26f-codex-fallo');
  await drawer.locator('.cdh .cmc:not(.back)').click();

  // the same drawer from the tool row that started a shell (one of the running turn's steps)
  await page.locator('.ccol .cbk.k-act .caib', { hasText: tr('npm test en segundo plano') }).last().click();
  await page.locator('.cprog[data-task="b1"]').click();
  await page.locator('.cdraw pre.out.tail').waitFor();
  await page.locator('.cdraw .cdh .cmc:not(.back)').click();

  // owner 2026-11-13: a model or an effort changes while a turn runs too: the menu offers them, the server applies the
  // change from the next turn and the toast says so quietly (never an error)
  await page.locator('[data-slot="model"]').click();
  await page.locator('.cpop > button[role="menuitemradio"]').first().waitFor();
  const busyMenu = await page.evaluate(() => ({ note: document.querySelector('.cpop .cpnote[data-note="busy"]')?.textContent ?? null, open: [...document.querySelectorAll('.cpop > button[role="menuitemradio"]')].filter((b) => !b.disabled).map((b) => b.textContent), slider: document.querySelector('.cpop .ctrack')?.getAttribute('aria-disabled') }));
  check(busyMenu.note === null && busyMenu.open.join() === 'Opus 5.5,Sonnet 5.5,Fable 5.1' && busyMenu.slider !== 'true', `${tag} while it works the model menu still offers every model and the effort: ${JSON.stringify(busyMenu)}`);
  await page.locator('.cpop > button[role="menuitemradio"]', { hasText: 'Fable 5.1' }).click();
  await until(async () => (await page.locator('.toast.show').textContent().catch(() => '')) === tr('Se aplica en su siguiente turno'), `${tag} a change while it works applies from its next turn: ${await page.locator('.toast.show').textContent().catch(() => '')}`);
  check((await logged((e) => e.body?.op === 'model' && e.body.value === 'claude-fable-5-1')).length === 1, `${tag} the change went through the control route`);
  await conv({ status: { model: { configured: 'claude-opus-5-5', actual: 'claude-opus-5-5' } } });
  await page.waitForSelector('.toast.show', { state: 'detached' });
  // the fleet's idle session as the real server reads it (bypass footer): no prompt card, no Detener, its mode
  await conv({ status: { working: null, permissionMode: 'bypassPermissions', screen: { kind: 'composer' } } });
  await page.locator('.cstop').waitFor({ state: 'detached' });
  await page.locator('[data-slot="permission-mode"]', { hasText: tr('Acceso total') }).waitFor();
  check(!(await page.locator('.cp.live').count()) && !(await page.locator('.cthink').count()) && !(await page.locator('.cblock').count()), `${tag} an idle bypass session shows no permission card, no working line and an open composer`);
  await conv({ status: { permissionMode: 'acceptEdits' } });
  // model and effort, permission mode: through the guarded control route, on the input box
  await page.locator('[data-slot="model"]').click();
  await page.waitForSelector('.cpop');
  await shot('27-modelo-y-esfuerzo');
  const choices = await page.evaluate(() => ({ models: [...document.querySelectorAll('.cpop > button')].map((b) => b.textContent), stops: document.querySelectorAll('.cpop .ctrack i').length, effort: document.querySelector('.cpop .ctrack')?.getAttribute('aria-valuetext'), label: document.querySelector('.cpop .ceft b')?.textContent }));
  check(choices.models.join() === 'Opus 5.5,Sonnet 5.5,Fable 5.1' && choices.stops === 5 && choices.effort === tr('Alto') && choices.label === tr('Alto'), `${tag} the fleet's models and Esfuerzo as a five-stop slider on the session's level: ${JSON.stringify(choices)}`);
  // the menu takes the arrow keys: the checked model has the focus, Down moves to the next one
  const focusA = await page.evaluate(() => document.activeElement?.textContent ?? '');
  await page.keyboard.press('ArrowDown');
  const focusB = await page.evaluate(() => document.activeElement?.textContent ?? '');
  check(focusA === 'Opus 5.5' && focusB === 'Sonnet 5.5', `${tag} arrow keys move through the menu: ${focusA} → ${focusB}`);
  await page.locator('.cpop button', { hasText: 'Sonnet 5.5' }).click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-tablero/conversation/control' && e.body.op === 'model' && e.body.value === 'claude-sonnet-5-5')).length === 1, `${tag} the model goes through control (owner 2026-11-13: at any time, so with no screen guard)`);
  // the status line now says Sonnet; the transcript's last response was still Opus: the chip and the check follow the
  // model the next turn uses, and the last response's model is only a hint
  await until(async () => (await page.locator('[data-slot="model"] .v').textContent()) === 'Sonnet 5.5', `${tag} the chip shows the model just picked, not the last response's: ${await page.locator('[data-slot="model"] .v').textContent()}`);
  // The header names no model; Técnico and the composer both follow the current conversation status.
  check(!(await page.locator('.thead .st, .thead .ag').count()), `${tag} the header names no agent or model`);
  await openThreadMenu(page);
  check(!(await page.locator('.cmpop .mfacts').count()), `${tag} the technical facts wait behind Detalles`);
  await openDetails(page);
  await until(async () => (await page.locator('.cmpop .mfacts').innerText()).includes('Claude Code · Sonnet 5.5'), `${tag} Técnico shows the next model before another turn`);
  const runsOn = await page.locator('.cmpop .mfacts').innerText();
  check(runsOn.includes('Claude Code · Sonnet 5.5'), `${tag} the thread's ⋯ names its current agent and model: ${runsOn}`);
  await page.keyboard.press('Escape');
  await shot('27a-barra-modelo');
  await page.locator('[data-slot="model"]').click();
  await page.waitForSelector('.cpop');
  const picked = await page.evaluate(() => ({ checked: [...document.querySelectorAll('.cpop > button[aria-checked="true"]')].map((b) => b.textContent), note: document.querySelector('.cpop .cpnote')?.textContent ?? null, title: document.querySelector('[data-slot="model"]')?.getAttribute('title') }));
  check(picked.checked.join() === 'Sonnet 5.5' && picked.note === tr('La última respuesta usó Opus 5.5') && picked.title === `${L.chat.changeModel}. ${L.chat.modelLastUsed('Opus 5.5')}`, `${tag} the picker checks the picked model and says which model the last response used: ${JSON.stringify(picked)}`);
  await shot('27b-modelo-elegido');
  // Esfuerzo: one stop to the left with the arrow key (Alto → Medio), applied when the key is released
  await page.locator('.cpop .ctrack').focus();
  await page.keyboard.press('ArrowLeft');
  await until(async () => (await logged((e) => e.body?.op === 'effort' && e.body.value === 'medium')).length === 1, `${tag} the slider sends one effort change on release`);
  await page.keyboard.press('Escape');
  await page.locator('[data-slot="model"]', { hasText: tr('Medio') }).waitFor();
  // a response on the new model (the status line names it by its label): no hint any more
  await conv({ status: { model: { configured: 'Sonnet 5.5', actual: 'claude-sonnet-5-5' } } });
  await until(async () => (await page.locator('[data-slot="model"]').getAttribute('title')) === tr('Cambiar modelo y esfuerzo'), `${tag} once a response used the picked model the hint goes`);
  await page.locator('[data-slot="permission-mode"]').click();
  await page.waitForSelector('.cpop');
  const perms = await page.evaluate(() => [...document.querySelectorAll('.cpop button[data-mode]')].map((b) => `${b.dataset.mode}:${b.querySelector('b')?.textContent}:${b.getAttribute('aria-checked')}`));
  check(perms.join() === ((x) => `default:${x.default}:false,acceptEdits:${x.acceptEdits}:true,auto:${x.auto}:false,plan:${x.plan}:false`)(L.chat.modes), `${tag} the modes in his words, Acceso total only for a session that started in it: ${perms}`);
  await shot('28-permisos');
  await page.locator('.cpop button[data-mode="plan"]').click();
  await page.locator('[data-slot="permission-mode"]', { hasText: tr('Solo planear') }).waitFor();
  // Detener, while a turn runs
  await conv({ status: { working: { verb: 'Thinking', elapsedMs: 1000, tokens: 5 }, screen: { kind: 'running' } } });
  await page.locator('.cstop').click();
  await page.locator('.cai', { hasText: 'Interrumpido' }).first().waitFor();
  await page.locator('.cstop').waitFor({ state: 'detached' });
  check((await logged((e) => e.body?.op === 'interrupt')).length === 1, `${tag} Detener sends interrupt`);

  // the "/" menu
  const box = page.locator('.ccb textarea');
  await box.fill('/co');
  await page.waitForSelector('.cslash li');
  const slash = await page.locator('.cslash [data-kind="cmd"] .c').allTextContents();
  check(slash.slice(0, 3).join() === '/compact,/context,/config', `${tag} slash menu filters by what is typed: ${slash}`);
  await shot('29-comandos');
  await box.press('Escape');
  await box.fill('');
  // /model and /effort from the "/" menu open the strip's picker (control route, this session only); typed with a
  // value they go through control too; nothing like "/model x" ever reaches /send
  await box.fill('/mo');
  await page.waitForSelector('.cslash li');
  await box.press('Enter');
  await page.waitForSelector('.cpop');
  check((await box.inputValue()) === '' && (await page.locator('.cpop button', { hasText: 'Sonnet 5.5' }).count()) === 1, `${tag} the "/" menu's /model opens the model picker`);
  await page.keyboard.press('Escape');
  await page.locator('.cpop').waitFor({ state: 'detached' });
  await box.fill('/effort high');
  await submit(page, box);
  await until(async () => (await logged((e) => e.body?.op === 'effort' && e.body.value === 'high')).length === 1, `${tag} "/effort high" goes through the control route`);
  check(!(await logged((e) => e.path === '/api/cards/prog-tablero/send' && /^\s*\/(model|effort)\s/.test(e.body?.text || ''))).length, `${tag} no /model or /effort with a value is ever sent`);
  // a send the server refuses (the pane shows a screen that takes no text, 409 on purpose): the text and the file come back
  page.expectedStatus = 409;
  await conv({ status: { screen: { kind: 'unknown' } } });
  await page.locator('.ccf input[type="file"]').setInputFiles([{ name: 'vuelve.png', mimeType: 'image/png', buffer: samplePng() }]);
  await box.fill('Este mensaje no se pierde');
  await page.waitForSelector('.ccth .th img');
  await submit(page, box);
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-tablero/send' && e.body.text === 'Este mensaje no se pierde')).length === 1, `${tag} the refused send was tried`);
  await page.waitForFunction(() => document.querySelector('.ccb textarea')?.value === 'Este mensaje no se pierde');
  check((await page.locator('.ccth .th[title="vuelve.png"]').count()) === 1 && !(await page.locator('.cbk.pend').count()), `${tag} a refused send gives back its text and its file`);
  await page.locator('.ccth .th[title="vuelve.png"] button').click();
  await box.fill('');
  await conv({ status: { screen: { kind: 'composer' } } });
  page.expectedStatus = undefined;
  const refusedAt = (await log()).length;

  // files and text in one turn: paths typed in order, then the text and Enter; the reply typed live, then formatted
  await page.locator('.ccf input[type="file"]').setInputFiles([
    { name: 'captura.png', mimeType: 'image/png', buffer: samplePng() },
    { name: 'informe.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n') },
  ]);
  await box.fill('Revisa estas dos y dime qué ves.');
  await page.waitForSelector('.ccth .th img');
  await shot('30-adjuntos');
  const sentAt = Date.now();
  await submit(page, box);
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-tablero/send' && e.body.text === tr('Revisa estas dos y dime qué ves.'))).length === 1, `${tag} the text goes through /send`);
  const finished = (e) => e.filename && e.path.startsWith('/api/cards/prog-tablero/uploads/') && e.path.endsWith('/finish');
  const order = (await log()).slice(refusedAt).filter((e) => finished(e) || e.path === '/api/cards/prog-tablero/send').map((e) => e.filename || 'send');
  check(order.join() === 'captura.png,informe.pdf,send', `${tag} files first, in order, then the text: ${order}`);
  const composed = (await logged((e) => e.path === '/api/cards/prog-tablero/send')).at(-1)?.body;
  const uploads = await logged(finished);
  check(uploads.every((e) => e.composeOnly) && composed?.uploadIds?.length === 2 && composed.requireComposer === true, `${tag} uploads type nothing; their ids go with the text in one guarded send: ${JSON.stringify(composed)}`);
  // (the owner's report 2026-11-13: what the terminal is writing is one line in the turn's foot, never a block that
  // comes and goes)
  await page.locator('.cbk.k-foot .lbl').waitFor({ timeout: 4000 });
  await page.locator('.cbk.k-text', { hasText: tr('Recibido: «Revisa estas dos') }).waitFor();
  check(!(await page.locator('.cbk.k-foot .lbl').count()) && !(await page.locator('.cbk.pend').count()), `${tag} the formatted reply is the message; the foot's live line and the pending bubble are gone`);
  check((await box.inputValue()) === '' && (await page.evaluate(() => sessionStorage.getItem('forja.draft.prog-tablero'))) === null, `${tag} a sent message clears the draft`);
  check(Date.now() - sentAt < 6000, `${tag} reply round trip`);
  await shot('32-respuesta');
  // the pane's in-progress text, held still for the picture
  await conv({ status: { working: { verb: 'Writing', elapsedMs: 6000, tokens: 300 }, screen: { kind: 'running' } }, live: 'Las dos capturas muestran el tablero a 390 px:\n\n1. La primera tiene la barra de pestañas completa.\n2. En la segunda' });
  await page.locator('.cbk.k-foot .lbl', { hasText: tr('2. En la segunda') }).waitFor();
  await toEnd();
  await shot('31-escribiendo');
  await conv({ live: null, status: { working: null, screen: { kind: 'composer' } } });
  await page.locator('.cbk.k-foot .lbl').waitFor({ state: 'detached' });
  // a line appended to the transcript shows in under a second
  const t0 = Date.now();
  await conv({ append: [{ k: 'text', md: 'Línea nueva del transcript LATENCIA-OK' }] });
  await page.locator('.cbk.k-text', { hasText: 'LATENCIA-OK' }).waitFor({ timeout: 3000 });
  const latency = Date.now() - t0;
  check(latency < 1000, `${tag} new content in < 1 s (${latency} ms)`);
  check((await page.locator('.cbk.k-text', { hasText: 'LATENCIA-OK' }).count()) === 1, `${tag} shown once`);

  // typed while it works: delivered at once (the CLI queues it and reads it at its next step), once; (the 10 points, 3)
  // it shows at once as his bubble inside the running turn, marked "la lee en su siguiente paso", until the transcript
  // has it; the box has no queue row; "Enviar ya" (on the newest) only interrupts (nothing is sent again) and there is no
  // way to take a delivered message back
  await conv({ status: { working: { verb: 'Thinking', elapsedMs: 3000, tokens: 10 }, screen: { kind: 'running' } } });
  await page.locator('.cstop').waitFor();
  const sentNow = (text) => logged((e) => e.path === '/api/cards/prog-tablero/send' && e.body.text === text);
  const waiting = (text) => page.locator('.ccol > .cbk.pend[data-state="queued"]', { hasText: text });
  await box.fill('Y luego revisa el modo oscuro.');
  await submit(page, box);
  await until(async () => (await sentNow('Y luego revisa el modo oscuro.')).length === 1, `${tag} typed while it works goes to the session at once`);
  await waiting('Y luego revisa el modo oscuro.').waitFor();
  // (the bubble is the one place that says it: the bar's CLI queue count stays out while it shows)
  await page.waitForTimeout(600);
  check(!(await page.locator('[data-slot="queued"]').count()), `${tag} no second queue count in the bar while the bubble shows it`);
  const mark = await waiting('Y luego revisa el modo oscuro.').evaluate((b) => ({ mark: b.querySelector('.cus')?.firstChild?.textContent, now: !!b.querySelector('[data-act="send-now"]'), atEnd: !b.nextElementSibling }));
  check(mark.mark === tr('la lee en su siguiente paso') && mark.now && mark.atEnd && !(await page.locator('.cqd').count()) && (await box.inputValue()) === '', `${tag} the queued message is his bubble in the running turn, marked, at the end of the running turn (its status line sits under the head); no row in the box: ${JSON.stringify(mark)}`);
  await shot('33-en-cola');
  await box.fill('Y que los botones se lean bien.');
  await submit(page, box);
  await until(async () => (await sentNow('Y que los botones se lean bien.')).length === 1, `${tag} a second message goes at once too`);
  await waiting('Y que los botones se lean bien.').waitFor();
  check((await page.locator('.ccol > .cbk.pend[data-state="queued"]').count()) === 2 && (await page.locator('.ccol [data-act="send-now"]').count()) === 1 && (await waiting('Y que los botones se lean bien.').locator('[data-act="send-now"]').count()) === 1, `${tag} two waiting bubbles, Enviar ya on the newest`);
  const interrupts = (await logged((e) => e.body?.op === 'interrupt')).length;
  await page.locator('.ccol [data-act="send-now"]').click();
  await until(async () => (await logged((e) => e.body?.op === 'interrupt')).length === interrupts + 1, `${tag} Enviar ya interrupts the turn`);
  // the session reads them: each becomes his bubble from the transcript (no mark); neither was sent a second time
  await page.locator('.cbk.k-user:not(.pend)', { hasText: tr('Y luego revisa el modo oscuro.') }).waitFor({ timeout: 8000 });
  await page.locator('.cbk.k-user:not(.pend)', { hasText: tr('Y que los botones se lean bien.') }).waitFor({ timeout: 8000 });
  await page.locator('.ccol > .cbk.pend[data-state="queued"]').first().waitFor({ state: 'detached' });
  check((await sentNow('Y luego revisa el modo oscuro.')).length === 1 && (await sentNow('Y que los botones se lean bien.')).length === 1, `${tag} each queued message was delivered exactly once`);
  await page.locator('.cbk.k-text', { hasText: tr('Recibido: «Y que los botones se lean bien.') }).waitFor({ timeout: 8000 });
  await page.locator('.cstop').waitFor({ state: 'detached' });

  // a question the screen shows, on a server with the guarded answer op: the choice goes through control
  await conv({ menuOps: true, status: { working: null, queuedCount: 0, screen: { kind: 'question' } }, append: [{ k: 'question', questions: [{ q: '¿Lo subo ya?', header: 'Subir', multi: false, options: [{ label: 'Sí, ya', description: '' }, { label: 'Después', description: '' }] }] }] });
  const viaOp = page.locator('.cq.live .cqb', { hasText: tr('Después') });
  await viaOp.waitFor();
  // a dialog on screen: the composer waits (Enter would pick an option) and says where to answer
  await page.locator('.cblock', { hasText: L.chat.blockedQuestion }).waitFor();
  check(await box.isDisabled() && (await page.locator('.cblock button', { hasText: tr('Ver terminal') }).count()) === 1, `${tag} the composer is closed while a question is on screen`);
  await page.waitForFunction(() => !document.querySelector('.cq.live .cqb')?.hasAttribute('disabled'));
  await viaOp.click();
  await until(async () => (await logged((e) => e.body?.op === 'answer' && e.body.value === '1' && e.body.expectedScreenNonce)).length === 1, `${tag} the answer op carries the option and the screen nonce`);
  await page.locator('.cq .cqb.on', { hasText: tr('Después') }).waitFor();
  // the same on a server without it (it refuses like a blocked screen, 409 on purpose): the checked menu keys
  page.expectedStatus = 409;
  await conv({ menuOps: false, status: { working: null, screen: { kind: 'question' } }, append: [{ k: 'question', questions: [{ q: '¿Publico hoy?', header: 'Publicar', multi: false, options: [{ label: 'Hoy', description: 'Ya está revisado.' }, { label: 'El lunes', description: 'Con más pruebas.' }] }] }] });
  const opt = page.locator('.cq.live .cqb', { hasText: 'El lunes' });
  await opt.waitFor();
  await page.waitForFunction(() => !document.querySelector('.cq.live .cqb')?.hasAttribute('disabled'));
  await shot('34-pregunta');
  await opt.click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-tablero/key')).map((e) => e.body.key).slice(-2).join() === 'Down,Enter', `${tag} the second option is Down, Enter`);
  await page.locator('.cq .cqb.on', { hasText: 'El lunes' }).waitFor();

  // a tool permission on screen: Sí / No / Ver terminal
  await conv({ append: [{ k: 'tool', kind: 'bash', name: 'Bash', label: 'Enviar la rama a la cola de integración', status: 'running' }], status: { screen: { kind: 'permission' } } });
  await page.locator('.cp.live[data-kind="permission"] .cpl', { hasText: tr('Enviar la rama') }).waitFor();
  check((await page.locator('.csr-only[aria-live="assertive"]').textContent()) === tr('¿Lo dejo correr?') && await box.isDisabled(), `${tag} the permission prompt is read out and the composer waits`);
  await shot('35-permiso');
  await page.locator('.cp.live .btn.p').click();
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-tablero/key')).at(-1)?.body.key === 'Enter', `${tag} Sí is Enter on the confirmed prompt`);
  await page.locator('.cp.live').waitFor({ state: 'detached' });
  page.expectedStatus = undefined;
  // any other menu stays in the terminal
  await conv({ status: { screen: { kind: 'planApproval' } } });
  await page.locator('.cp.live[data-kind="planApproval"]').waitFor();
  check(!(await page.locator('.cp.live .btn.p').count()), `${tag} a plan approval has only Ver terminal`);
  await conv({ status: { screen: { kind: 'composer' } } });
  await page.locator('.cblock').waitFor({ state: 'detached' });
  await noOverflow('prompts');

  // /clear or /resume on the pane: the stream says reset, the web drops what it shows and reads the newest page
  await conv({ switchTo: [{ k: 'user', text: 'Empieza de nuevo' }, { k: 'text', md: 'Otra conversación RESET-OK' }] });
  await page.locator('.cbk.k-text', { hasText: 'RESET-OK' }).waitFor();
  await until(async () => !(await page.locator('.cbk.k-text', { hasText: 'LATENCIA-OK' }).count()), `${tag} after a reset the old blocks are gone`);
  check((await page.locator('.cbk.k-text', { hasText: 'RESET-OK' }).count()) === 1, `${tag} the new transcript's blocks once`);

  // the terminal one tap away, and back
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(page);
  await shot('36-terminal');
  // the Terminal tab keeps its keyboard: nothing typed there goes to the hidden composer
  if (view === 'desk') {
    const before = await cbox.inputValue();
    await blur();
    await page.keyboard.type('ls');
    await page.locator('.xterm').click();
    await page.keyboard.type('pwd');
    check((await cbox.inputValue()) === before && !(await focused()), `${tag} typing while the Terminal tab is active does not go to the composer`);
  }
  await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
  await page.locator('.chatv .cbk').first().waitFor();
  if (view === 'desk') check(await focused(), `${tag} back on Conversación the composer has the focus`);

  // no Conversación switch among the technical facts (the thread's ⋯): every Claude session card has the view
  await openThreadMenu(page);
  await openDetails(page);
  check(!(await page.locator('[role="switch"]').count()) && !new RegExp(lit('Conversación')).test(await page.locator('.cmpop .mfacts').innerText()), `${tag} the technical facts have no Conversación switch`);
  await shot('37-tecnico-sin-interruptor', { page: true });
  await noOverflow('technical');
  await page.keyboard.press('Escape');
  await s.close();
}

// ---- a migrated walk page: its autosave is a draft (the question stays), the board's own button sends the answer ----
async function walkDrafts(view) {
  await mock('/__mock/reset');
  const tag = `[${view} drafts]`;
  const desk = view === 'desk';
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const logged = async (pred) => (await log()).filter(pred);
  const toastIs = (text) => page.waitForFunction((t) => document.querySelector('.toast.show')?.textContent === t, text, { timeout: 4000 }).then(() => true, () => false);
  const DRAFT_Q = { id: 'q6', text: 'Cambio de temas', askedAt: new Date(Date.now() - 600000).toISOString(), via: 'board', page: { url: '/pages/q6', state: 'tablero', drafts: true } };
  const drafts = () => logged((e) => e.method === 'POST' && e.path === '/api/pages/q6/draft');
  const answers = () => logged((e) => e.method === 'POST' && e.path === '/api/pages/q6/answers');
  const inFrame = () => page.frames().find((f) => f.url().endsWith('/pages/q6'));
  const replies = async () => (await inFrame()?.evaluate(() => window.__drafted))?.length ?? 0;

  // a native page keeps its own Enviar respuestas: no board button
  await pageInPanel(page, 'routine-review', 'q4');
  check(!(await page.locator('.pgsend').count()), `${tag} a native page has no Forge button`);
  // off the page before its question changes (its frame would reload a page that no longer exists)
  await toList(page);
  await mock('/__mock/scenario', { patch: { id: 'routine-review', questions: [DRAFT_Q] } });
  await pageInPanel(page, 'routine-review', 'q6');
  const send = page.locator('.pg .pgsend .btn');
  check((await send.textContent()) === tr('Enviar respuestas'), `${tag} a drafts page gets Forge's Enviar respuestas`);
  const frame = page.frameLocator('.pg iframe');
  await frame.locator('h1').waitFor();
  // nothing saved yet: says so, sends nothing
  await send.click();
  check(await toastIs(tr('La respuesta está vacía.')), `${tag} nothing saved yet: La respuesta está vacía`);
  check(!(await answers()).length, `${tag} an empty page sends no answer`);
  await page.waitForSelector('.toast.show', { state: 'detached' });
  // the autosave is a draft: POST /draft, the question stays, nothing is said
  await frame.locator('input[value="Sí"]' /* the page's own option (data) */).check();
  await frame.locator('#p2').fill('Solo para pruebas nuevas.');
  await until(async () => (await drafts()).some((e) => e.body.text === JSON.stringify({ p1: 'Sí', p2: 'Solo para pruebas nuevas.' })), `${tag} the autosave posts /api/pages/q6/draft`);
  await until(async () => (await inFrame()?.evaluate(() => window.__drafted.at(-1)?.ok)) === true, `${tag} the page hears drafted ok`);
  await page.waitForTimeout(300);
  check((await page.locator('.qp[data-q="q6"]').count()) === 1 && (await page.locator('.pg iframe').count()) === 1, `${tag} a draft does not hide the question`);
  check(!(await answers()).length && !(await page.locator('.toast.show').count()), `${tag} a draft sends no answer and no toast`);
  // drafts that overlap: one in flight, the newest waits, every message hears back once
  const before = { posts: (await drafts()).length, replies: await replies() };
  await inFrame().evaluate(() => { for (const n of [1, 2, 3]) parent.postMessage({ type: 'forja-page-draft', text: JSON.stringify({ p1: 'Sí', p2: `v${n}` }) }, '*'); });
  await until(async () => (await replies()) === before.replies + 3, `${tag} three overlapping drafts hear back three times`);
  const posted = (await drafts()).slice(before.posts).map((e) => JSON.parse(e.body.text).p2);
  check(posted.join() === 'v1,v3', `${tag} overlapping drafts: the first in flight, then only the newest (${posted})`);
  // a long draft (over the old 4000) is kept
  const long = JSON.stringify({ p1: 'Sí', p2: 'x'.repeat(5000) });
  await inFrame().evaluate((text) => parent.postMessage({ type: 'forja-page-draft', text }, '*'), long);
  await until(async () => (await drafts()).some((e) => e.body.text === long), `${tag} a 5000-character draft is posted`);
  await until(async () => (await inFrame()?.evaluate(() => window.__drafted.at(-1)?.ok)) === true, `${tag} the long draft is accepted`);
  await frame.locator('#p2').fill('Solo para pruebas nuevas.');
  await until(async () => (await drafts()).at(-1)?.body.text === JSON.stringify({ p1: 'Sí', p2: 'Solo para pruebas nuevas.' }), `${tag} the last edit is the last draft`);
  await until(async () => (await inFrame()?.evaluate(() => window.__drafted.at(-1)?.ok)) === true, `${tag} the last draft is saved`);
  await noOverflow('drafts page');
  await shot('60-pagina-borrador');
  // Enviar respuestas: the saved answers go as the answer (after a draft still on its way), the question leaves
  await mock('/__mock/scenario', { draftDelayMs: 800 });
  const last = JSON.stringify({ p1: 'Sí', p2: 'Solo para pruebas nuevas, desde la siguiente versión.' });
  await frame.locator('#p2').fill('Solo para pruebas nuevas, desde la siguiente versión.');
  // the draft reached the server, which takes 800 ms to keep it: the button waits for it
  await until(async () => (await drafts()).at(-1)?.body.text === last, `${tag} the last edit is on its way`);
  await send.click();
  await until(async () => (await answers()).some((e) => e.body.text === last), `${tag} Enviar respuestas posts the saved draft to /answers, the one still in flight included: ${JSON.stringify((await answers()).map((e) => e.body.text))}`);
  check((await answers()).length === 1, `${tag} one answer`);
  await mock('/__mock/scenario', { draftDelayMs: 0 });
  check(await toastIs(tr('Respuesta enviada')), `${tag} sent says Respuesta enviada`);
  await page.waitForSelector('.qp[data-q="q6"]', { state: 'detached' });

  // the page on its own tab: the same button, and after it the page stays saying so
  await toList(page);
  await mock('/__mock/reset');
  await mock('/__mock/scenario', { patch: { id: 'routine-review', questions: [DRAFT_Q] } });
  await page.goto(`${WEB}/#/pagina/q6`);
  await page.waitForSelector('.pgscreen iframe[src="/pages/q6"]');
  const full = page.frameLocator('.pgscreen iframe');
  await full.locator('h1').waitFor();
  await full.locator('input[value="No"]').check();
  await until(async () => (await drafts()).some((e) => e.body.text === JSON.stringify({ p1: 'No', p2: '' })), `${tag} the page route keeps drafts too`);
  await until(async () => (await inFrame()?.evaluate(() => window.__drafted.at(-1)?.ok)) === true, `${tag} the page route's draft is saved`);
  check(!(await page.locator('.pgscreen .pgbar .ok').count()), `${tag} a draft is not shown as sent`);
  await noOverflow('drafts page route');
  await shot('61-pagina-borrador-pantalla');
  // a change that cannot be saved is never sent as the older answer: the board says so and keeps the question
  await inFrame().evaluate(() => { window.__debounce = 3000; });
  await mock('/__mock/scenario', { draftFail: true });
  page.expectedStatus = 503;
  await full.locator('input[value="Sí"]' /* the page's own option (data) */).check();
  await page.locator('.pgscreen .pgsend .btn').click();
  await until(async () => await toastIs(tr('Tu último cambio no se guardó. Intenta de nuevo.')), `${tag} a change that failed to save is not sent`);
  check(!(await answers()).length && (await page.locator('.pgscreen iframe').count()) === 1, `${tag} nothing is answered and the page stays`);
  await mock('/__mock/scenario', { draftFail: false });
  page.expectedStatus = undefined;
  await page.waitForSelector('.toast.show', { state: 'detached' });
  await full.locator('input[value="No"]').check();
  // an edit the page has not autosaved yet (old ERP pages wait ~3 s): the board has the page save it now and sends it
  await full.locator('input[value="Sí"]' /* the page's own option (data) */).check();
  await full.locator('input[value="Sí"]' /* the page's own option (data) */).check();
  await page.locator('.pgscreen .pgsend .btn').click();
  await until(async () => (await answers()).length > 0, `${tag} the page route sends`, 10000);
  check((await answers()).map((e) => e.body.text).join() === JSON.stringify({ p1: 'Sí', p2: '' }), `${tag} Enviar right after an edit sends that edit, not the older draft: ${JSON.stringify((await answers()).map((e) => e.body.text))}`);
  await page.waitForSelector('.pgscreen .pgbar .ok');
  check(!(await page.locator('.pgscreen .pgsend').count()), `${tag} after sending the button goes and Respuesta enviada stays`);
  await s.close();
}

// ---- pages on the tablero: a link to a board page is a board route, never the card's file endpoint. A migrated card or
// routine page `/pages/walk-…` opens as a page in a new tab; `/#/pagina/<questionId>` opens the page screen here ----
async function boardPages(view) {
  await mock('/__mock/reset');
  const tag = `[${view} board pages]`;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, context, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const seen = [];
  context.on('request', (r) => seen.push(r.url()));
  const viaFile = () => seen.filter((u) => u.includes('/file?path='));
  const PUBLIC = 'https://tablero.example.com';
  // a real migrated routine page id (routine-changes, 2026-10-22: it opened the file endpoint's {"error":"not found"})
  const ROUTINE_PAGE = '/pages/walk-c3100091cdc0e97068df78489e0875b1';
  const PUB_Q = { id: 'q6', text: 'Cambio de temas', askedAt: new Date(Date.now() - 600000).toISOString(), via: 'board', page: { url: '/pages/q6', state: 'tablero', drafts: true } };
  const today = new Date().toISOString().slice(0, 10);
  await mock('/__mock/scenario', { publicUrl: PUBLIC });
  await mock('/__mock/scenario', { patch: { id: 'routine-changes', resultUrl: ROUTINE_PAGE, history: [] } });
  await mock('/__mock/scenario', { patch: { id: 'routine-checks', resultUrl: ROUTINE_PAGE, history: [{ date: today, status: 'ok', summary: 'Sin errores nuevos', result: ROUTINE_PAGE }] } });
  await mock('/__mock/scenario', {
    patch: {
      id: 'prog-reporte',
      delivery: { reason: 'Cambio lista', result: '/pages/walk-def', at: new Date(Date.now() - 7200000).toISOString() },
      links: [
        { title: 'Cambio', url: '/pages/walk-def', at: new Date(Date.now() - 7200000).toISOString() },
        { title: 'Decisión de temas', url: '/#/pagina/q6', at: new Date(Date.now() - 7100000).toISOString() },
        { title: 'Decisión (enlace completo)', url: `${WEB}/#/pagina/q6`, at: new Date(Date.now() - 7000000).toISOString() },
        { title: 'Decisión (enlace público)', url: `${PUBLIC}/#/pagina/q6`, at: new Date(Date.now() - 6900000).toISOString() },
        { title: 'Cambio (enlace público)', url: `${PUBLIC}/pages/walk-def`, at: new Date(Date.now() - 6800000).toISOString() },
        { title: 'Informe', url: '/home/owner/informe.pdf', at: new Date(Date.now() - 6700000).toISOString() },
      ],
    },
  });
  await mock('/__mock/scenario', { patch: { id: 'prog-batches', questions: [PUB_Q] } });
  // a new tab: the page itself (its request observed), never the file endpoint
  const opensPage = async (locator, want, label, tabShot) => {
    check((await locator.getAttribute('href')) === want && (await locator.getAttribute('target')) === '_blank', `${label}: href ${await locator.getAttribute('href')} target ${await locator.getAttribute('target')}`);
    const [tab] = await Promise.all([context.waitForEvent('page', { timeout: 5000 }), locator.click()]);
    await tab.waitForLoadState('domcontentloaded');
    check(tab.url() === `${WEB}${want}` && (await tab.locator('#walk').textContent()) === tr(`Página migrada ${want.slice(7)}`), `${label}: the new tab shows ${want} (${tab.url()})`);
    if (tabShot) {
      const file = path.join(out, `${view}-light-${tabShot}.png`);
      await tab.screenshot({ path: file });
      shots.push(file);
    }
    await tab.close();
    check(seen.some((u) => u === `${WEB}${want}`) && !viaFile().length, `${label}: GET ${want} observed, nothing through /api/cards/…/file (${viaFile()})`);
  };

  // a routine's result: the thread's Ver resultado chip, and Ver resultado de hoy in its Historial (the panel)
  await page.goto(`${WEB}/#/card/routine-changes`);
  await page.waitForSelector('.thead [data-chip="result"]');
  await opensPage(page.locator('.thead [data-chip="result"]'), ROUTINE_PAGE, `${tag} the thread's Ver resultado`);
  await fromThreadMenu(page, 'history');
  await page.waitForSelector('.dp .hist a.result');
  await opensPage(page.locator('.dp .hist a.result'), ROUTINE_PAGE, `${tag} routine Historial Ver resultado de hoy`, '70b-rutina-pagina-abierta');
  // a routine without a session: its result button and its history row
  await page.goto(`${WEB}/#/card/routine-checks`);
  await page.waitForSelector('.note.routine a.result');
  await opensPage(page.locator('.note.routine a.result'), ROUTINE_PAGE, `${tag} routine result button`);
  await fromThreadMenu(page, 'history');
  await page.waitForSelector('.dp .hist li a');
  await opensPage(page.locator('.dp .hist li a').first(), ROUTINE_PAGE, `${tag} routine history row`);
  await shot('70-rutina-pagina');

  // a session thread: its delivery (Abrir entrega) and its links (the panel)
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await page.waitForSelector('.thead [data-chip="result"]');
  await opensPage(page.locator('.thead [data-chip="result"]'), '/pages/walk-def', `${tag} the thread's Abrir entrega`);
  await fromThreadMenu(page, 'links');
  await page.waitForSelector('.dp .sec.links li');
  const links = await page.locator('.dp .sec.links li a').evaluateAll((l) => l.map((a) => ({ t: a.querySelector('.t')?.textContent, href: a.getAttribute('href'), target: a.getAttribute('target'), s: a.querySelector('.s')?.textContent })));
  const byTitle = Object.fromEntries(links.map((l) => [l.t, l]));
  check(byTitle['Decisión de temas']?.href === '#/pagina/q6' && byTitle['Decisión de temas'].target === null, `${tag} /#/pagina/q6 is the page screen in this tab: ${JSON.stringify(byTitle['Decisión de temas'])}`);
  check(byTitle['Decisión (enlace completo)']?.href === '#/pagina/q6' && byTitle['Decisión (enlace completo)'].target === null, `${tag} the board's own absolute /#/pagina link is the page screen: ${JSON.stringify(byTitle['Decisión (enlace completo)'])}`);
  check(byTitle['Decisión (enlace público)']?.href === '#/pagina/q6' && byTitle['Decisión (enlace público)'].target === null, `${tag} the public board address /#/pagina link is the page screen: ${JSON.stringify(byTitle['Decisión (enlace público)'])}`);
  check(byTitle['Cambio (enlace público)']?.href === '/pages/walk-def' && byTitle['Cambio (enlace público)'].target === '_blank', `${tag} the public board address /pages link opens here as a page: ${JSON.stringify(byTitle['Cambio (enlace público)'])}`);
  check(byTitle['Informe']?.href === '/api/cards/prog-reporte/file?path=%2Fhome%2Fowner%2Finforme.pdf', `${tag} a file path still goes through the file endpoint: ${byTitle['Informe']?.href}`);
  check(new RegExp(`^${lit('Página')}`).test(byTitle['Cambio']?.s ?? ''), `${tag} a board page reads as Página: ${byTitle['Cambio']?.s}`);
  await page.locator('.dp .sec.links li a', { hasText: 'Cambio' }).first().scrollIntoViewIfNeeded();
  await noOverflow('board page links');
  await shot('71-enlaces-pagina');
  await opensPage(page.locator('.dp .sec.links li a').filter({ hasText: /^Cambio/ }).filter({ hasNotText: 'público' }), '/pages/walk-def', `${tag} card link /pages/walk-def`);

  // /#/pagina/q6: the board's page screen in this tab, a `page publish` page (stored pageSync, page.drafts) with Enviar respuestas
  const tabsBefore = context.pages().length;
  await page.locator('.dp .sec.links li a', { hasText: tr('Decisión de temas') }).click();
  await page.waitForSelector('.pgscreen iframe[src="/pages/q6"]');
  check(new URL(page.url()).hash === '#/pagina/q6' && context.pages().length === tabsBefore, `${tag} the link opened the page screen in the same tab (${page.url()})`);
  const send = page.locator('.pgscreen .pgsend .btn');
  check((await send.textContent()) === tr('Enviar respuestas'), `${tag} the published drafts page shows the board's Enviar respuestas`);
  const full = page.frameLocator('.pgscreen iframe');
  await full.locator('h1').waitFor();
  await noOverflow('published page screen');
  await shot('72-pagina-publicada');

  // the chat: the same links (a board route in this tab, a migrated page in a new tab)
  await mock('/__mock/conversation', { card: 'prog-tablero', append: [{ k: 'text', md: 'Te dejé [la decisión](/#/pagina/q6), [el cambio](/pages/walk-def) y [la vista pública](https://tablero.example.com/#/pagina/q6).' }] });
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv a[href="/pages/walk-def"]');
  const chat = await page.locator('.chatv .cbk.k-text a').evaluateAll((l) => l.map((a) => `${a.textContent}|${a.getAttribute('href')}|${a.getAttribute('target')}`));
  check(chat.includes(tr('la decisión|#/pagina/q6|null')) && chat.includes(tr('el cambio|/pages/walk-def|_blank')) && chat.includes(tr('la vista pública|#/pagina/q6|null')), `${tag} chat links are board routes: ${JSON.stringify(chat)}`);
  await opensPage(page.locator('.chatv a[href="/pages/walk-def"]').last(), '/pages/walk-def', `${tag} chat /pages link`);
  await page.locator('.chatv a', { hasText: tr('la decisión') }).last().click();
  await page.waitForSelector('.pgscreen iframe[src="/pages/q6"]');
  check(new URL(page.url()).hash === '#/pagina/q6', `${tag} a chat /#/pagina link opens the page screen here`);

  // Answer it, then open the old link again: the stored page stays readable in its closed state.
  const answers = async () => (await log()).filter((e) => e.method === 'POST' && e.path === '/api/pages/q6/answers');
  await page.frameLocator('.pgscreen iframe').locator('input[value="Sí"]' /* the page's own option (data) */).check();
  await until(async () => (await log()).some((e) => e.path === '/api/pages/q6/draft' && JSON.parse(e.body.text).p1 === 'Sí'), `${tag} the published page autosaves its draft`);
  await page.locator('.pgscreen .pgsend .btn').click();
  await until(async () => (await answers()).length === 1, `${tag} Enviar respuestas answers the published page`);
  await page.waitForSelector('.pgscreen .pgbar .ok');
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.ptv');
  const pagesBefore = seen.filter((u) => u.endsWith('/pages/q6')).length;
  await page.goto(`${WEB}/#/pagina/q6`);
  await page.reload();
  await page.waitForSelector('.pgscreen iframe[src="/pages/q6"]');
  check((await page.locator('.pgscreen .pgbar .ok').textContent())?.includes(tr('Contestada')), `${tag} an answered page from an old link shows Contestada`);
  check(!(await page.locator('.pgsend').count()), `${tag} an answered page offers no Enviar respuestas`);
  check((await page.frameLocator('.pgscreen iframe').locator('h1').textContent())?.includes(tr('Cambio de temas')), `${tag} the stored page is readable after its answer`);
  check(await page.frameLocator('.pgscreen iframe').locator('input').first().isDisabled(), `${tag} the stored page's form is read-only after its answer`);
  check(seen.filter((u) => u.endsWith('/pages/q6')).length > pagesBefore, `${tag} the old link requests its stored page`);
  await shot('73-pagina-ya-contestada');
  check(!viaFile().length, `${tag} nothing went through /api/cards/…/file: ${viaFile()}`);
  await s.close();
}

// ---- a result stays in view while the session also asks (owner's GO 2026-10-22: routine-checks's report was hidden
// behind its open question): "Ver resultado" (routine) and "Abrir entrega" (session) beside the questions, in Para ti and
// in the open card; a routine result and history row that are a board page `/pages/walk-x` open the page, never the
// card's file endpoint ----
async function resultsWithQuestions(view) {
  await mock('/__mock/reset');
  const tag = `[${view} results with questions]`;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, context, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const seen = [];
  context.on('request', (r) => seen.push(r.url()));
  const viaFile = () => seen.filter((u) => u.includes('/file?path='));
  const PAGE = '/pages/walk-x';
  const REPORT = 'https://reports.example.test/semana-41';
  const today = new Date().toISOString().slice(0, 10);
  const ask = (id, text) => ({ id, text, askedAt: new Date(Date.now() - 300000).toISOString(), via: 'board', recommendation: 'Sí.' });
  await mock('/__mock/scenario', { patch: { id: 'routine-changes', resultUrl: PAGE, history: [{ date: today, status: 'needs', summary: 'Dos cambios sin revisor', result: PAGE }], questions: [ask('qr1', '¿Asigno los dos cambios sin revisor a Ada Demo?')] } });
  await mock('/__mock/scenario', { patch: { id: 'prog-reporte', questions: [ask('qr2', '¿Comparto el reporte también con el equipo de pruebas?')] } });
  const minHeight = view === 'phone' ? 40 : 32;
  // the result control: its words, its target, a hit target, and the question still beside it (Para ti's decision, or
  // the thread's pinned question with the result chip in its header)
  const control = async (where, words, want, label) => {
    const a = page.locator(where === 'para ti' ? '.dec a[data-result]' : '.thead [data-chip="result"]');
    await a.waitFor({ timeout: 5000 }).catch(() => {});
    check((await a.count()) === 1, `${label}: one result control beside the question (${await a.count()})`);
    if (!(await a.count())) return a;
    const box = await a.boundingBox();
    check((await a.textContent())?.trim() === words && (await a.getAttribute('href')) === want && (await a.getAttribute('target')) === '_blank', `${label}: "${await a.textContent()}" ${await a.getAttribute('href')} ${await a.getAttribute('target')}`);
    check(!!box && box.height >= minHeight, `${label}: hit target ${box?.height} px`);
    check((await page.locator(where === 'para ti' ? '.dec[data-q]' : '.qp[data-q]').count()) >= 1, `${label}: the open question is still shown`);
    return a;
  };
  const opensPage = async (locator, label) => {
    const [tab] = await Promise.all([context.waitForEvent('page', { timeout: 5000 }), locator.click()]);
    await tab.waitForLoadState('domcontentloaded');
    check(tab.url() === `${WEB}${PAGE}` && (await tab.locator('#walk').textContent()) === tr(`Página migrada ${PAGE.slice(7)}`), `${label}: the new tab shows ${PAGE} (${tab.url()})`);
    await tab.close();
    check(!viaFile().length, `${label}: nothing through /api/cards/…/file (${viaFile()})`);
  };

  // Para ti: the routine with its question and its result, then the session with its question and its delivery
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:routine-changes')}`);
  await page.waitForSelector('.dec[data-q="qr1"]');
  const inboxResult = await control('para ti', tr('Ver resultado'), PAGE, `${tag} Para ti routine`);
  await noOverflow('Para ti result with a question');
  await shot('74-para-ti-resultado-y-pregunta');
  if (await inboxResult.count()) await opensPage(inboxResult, `${tag} Para ti Ver resultado`);
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:prog-reporte')}`);
  await page.waitForSelector('.dec[data-q="qr2"]');
  await control('para ti', tr('Abrir entrega'), REPORT, `${tag} Para ti session delivery`);
  await shot('75-para-ti-entrega-y-pregunta');

  // the thread: its header keeps the result next to the pinned question, the history row opens the same page
  await page.goto(`${WEB}/#/card/routine-changes`);
  await page.waitForSelector('.qp[data-q="qr1"]');
  // (round 4: the thread's one chip says Resultado for a routine and a session alike)
  const cardResult = await control('thread', tr('Resultado'), PAGE, `${tag} thread routine`);
  await noOverflow('thread result with a question');
  await shot('76-hilo-resultado-y-pregunta');
  if (await cardResult.count()) await opensPage(cardResult, `${tag} thread Ver resultado`);
  await fromThreadMenu(page, 'history');
  const row = page.locator('.dp .hist li a').first();
  await row.waitFor({ timeout: 5000 }).catch(() => {});
  check((await row.getAttribute('href')) === PAGE && (await row.getAttribute('target')) === '_blank', `${tag} history row: ${await row.getAttribute('href')}`);
  await opensPage(row, `${tag} history row`);
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await page.waitForSelector('.qp[data-q="qr2"]');
  await control('thread', tr('Resultado'), REPORT, `${tag} thread session delivery`);
  check((await page.locator('.thead [data-chip="result"]').count()) === 1, `${tag} the delivery shows once`);
  await shot('77-hilo-entrega-y-pregunta');
  check(!viaFile().length, `${tag} nothing went through /api/cards/…/file: ${viaFile()}`);
  await s.close();
}

// ---- "Copiar respuestas" inside a stored page: the page's own navigator.clipboard.writeText reaches the clipboard (the
// frame may write it), and when the browser refuses the frame both ways the board copies it (forja-page-copy)
async function pageCopy(view) {
  await mock('/__mock/reset');
  const tag = `[${view} page copy]`;
  const desk = view === 'desk';
  // the browser's own report when it refuses the frame's clipboard: expected only in the refused case below
  const refusedRe = /Permissions policy violation: The Clipboard API has been blocked/;
  const s = await session(view, { context: { permissions: ['clipboard-read', 'clipboard-write'] }, ignoreConsole: refusedRe });
  const { page } = s;
  const refused = [];
  page.on('console', (msg) => refusedRe.test(msg.text()) && refused.push(msg.text()));
  await pageInPanel(page, 'routine-review', 'q4');
  check((await page.locator('.pg iframe').getAttribute('allow')) === 'clipboard-write *', `${tag} the page frame may write the clipboard`);
  const frame = page.frameLocator('.pg iframe');
  const pageFrame = () => page.frames().find((f) => f.url().endsWith('/pages/q4'));
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const toast = () => frame.locator('#toast').textContent();
  const expected = '1. Módulo Alfa: Sí\n2. Módulo Norte: Sí\nGO: sí';
  await frame.locator('#copy').waitFor();
  await page.evaluate(() => navigator.clipboard.writeText('antes'));
  await frame.locator('#copy').click();
  await until(async () => (await toast()) !== '', `${tag} the page answers its copy`);
  check((await toast()) === 'Respuestas copiadas', `${tag} the page says Respuestas copiadas: ${await toast()}`);
  check((await clipboard()) === expected, `${tag} the board's clipboard has the page's text: ${JSON.stringify(await clipboard())}`);
  check(!refused.length, `${tag} the browser lets the page write the clipboard itself: ${refused}`);
  await frame.locator('#copy').scrollIntoViewIfNeeded();
  await s.shot('copiar-respuestas');
  // a browser that refuses the frame's clipboard and its execCommand: the board copies it
  await page.evaluate(() => { window.__relayed = 0; addEventListener('message', (e) => e.data?.type === 'forja-page-copy' && window.__relayed++); });
  await pageFrame().evaluate(() => { window.__old = true; });
  await page.evaluate(() => { const f = document.querySelector('.pg iframe'); f.removeAttribute('allow'); f.src = f.getAttribute('src'); });
  await until(async () => (await pageFrame()?.evaluate(() => !window.__old && !!document.getElementById('copy')).catch(() => false)) === true, `${tag} the frame reloads without the clipboard permission`);
  await pageFrame().evaluate(() => { document.execCommand = () => false; });
  await page.evaluate(() => navigator.clipboard.writeText('antes'));
  await frame.locator('#copy').click();
  await until(async () => (await toast()) !== '', `${tag} the refused page still answers its copy`);
  check(refused.length === 1, `${tag} without the permission the browser refuses the page's own call: ${refused.length}`);
  check((await page.evaluate(() => window.__relayed)) === 1, `${tag} the refused copy goes to the board once`);
  check((await toast()) === 'Respuestas copiadas', `${tag} the board's copy reaches the page: ${await toast()}`);
  check((await clipboard()) === expected, `${tag} the board copied the refused page's text: ${JSON.stringify(await clipboard())}`);
  // too long a text is refused, with the request's id
  const big = await pageFrame().evaluate(() => new Promise((resolve) => { addEventListener('message', (e) => e.source === parent && e.data?.type === 'forja-page-copied' && resolve(e.data)); parent.postMessage({ type: 'forja-page-copy', text: 'x'.repeat(200001), id: 'big' }, '*'); }));
  check(big.ok === false && big.id === 'big', `${tag} a text over 200000 characters is refused: ${JSON.stringify(big)}`);
  await s.close();
}

// ---- a stored page attaches files to its answer (docs/ref-api.md §4, Attachments): the board uploads them in order on
// the question's own routes, tells the page how far it got, and sends their ids with the answer; a bad list sends nothing
async function pageAttach(view) {
  await mock('/__mock/reset');
  const tag = `[${view} page attach]`;
  const s = await session(view);
  const { page } = s;
  await page.goto(`${WEB}/#/pagina/q4`);
  await page.waitForSelector('.pgscreen iframe');
  await page.frameLocator('.pgscreen iframe').locator('h1').waitFor();
  const pageFrame = () => page.frames().find((f) => f.url().endsWith('/pages/q4'));
  const MiB = 1024 * 1024;
  // a 6 MB screenshot (two chunks) with its decision's label, then a small blob with none
  const result = await pageFrame().evaluate((MiB) => new Promise((resolve) => {
    const progress = [];
    addEventListener('message', (e) => {
      if (e.source !== parent) return;
      if (e.data?.type === 'forja-page-progress') progress.push({ ...e.data, at: performance.now() });
      if (e.data?.type === 'forja-page-answered') resolve({ reply: e.data, progress });
    });
    const shot = new Uint8Array(6 * MiB);
    for (let i = 0; i < shot.length; i++) shot[i] = i % 251;
    const files = [{ file: new File([shot], 'captura.png', { type: 'image/png' }), label: 'Módulo Alfa: Sí' }, { file: new Blob(['notas de la revisión']) }];
    parent.postMessage({ type: 'forja-page-answer', text: 'Sí a Módulo Alfa', files }, '*');
  }), MiB);
  const total = 6 * MiB + Buffer.byteLength('notas de la revisión');
  check(JSON.stringify(result.reply) === JSON.stringify({ type: 'forja-page-answered', ok: true }), `${tag} the page hears its answer with files went through: ${JSON.stringify(result.reply)}`);
  const sent = result.progress.map((x) => x.sent);
  check(result.progress.length >= 2 && result.progress.every((x) => x.type === 'forja-page-progress' && x.total === total), `${tag} the page hears the bytes going up across all its files: ${JSON.stringify(result.progress.map(({ sent, total }) => [sent, total]))}`);
  check(sent.every((x, i) => i === 0 || x >= sent[i - 1]) && sent.at(-1) === total, `${tag} the progress only grows and ends at the total: ${JSON.stringify(sent)}`);
  // at most five a second (a little slack for message delivery)
  const gaps = result.progress.slice(1).map((x, i) => x.at - result.progress[i].at);
  check(gaps.every((g) => g >= 150), `${tag} the progress comes at most five times a second: ${JSON.stringify(gaps.map(Math.round))}`);
  const entries = await log();
  const starts = entries.filter((e) => e.method === 'POST' && e.path === '/api/pages/q4/uploads');
  check(JSON.stringify(starts.map((e) => e.body)) === JSON.stringify([{ name: 'captura.png', size: 6 * MiB }, { name: 'archivo', size: Buffer.byteLength('notas de la revisión') }]), `${tag} each file starts on the question's own route, a blob as "archivo": ${JSON.stringify(starts.map((e) => e.body))}`);
  // the finish as the mock saw it (name, bytes, hash), after the request itself
  const finishes = entries.filter((e) => e.filename && e.method === 'POST' && /^\/api\/pages\/q4\/uploads\/[^/]+\/finish$/.test(e.path));
  const ids = finishes.map((e) => e.path.split('/')[5]);
  const chunks = entries.filter((e) => e.method === 'PUT' && e.path.startsWith('/api/pages/q4/uploads/'));
  check(chunks.length === 3 && sameSet(chunks.map((e) => e.offset), [0, 4 * MiB, 0]), `${tag} the chunks go to the page's upload routes: ${JSON.stringify(chunks.map((e) => [e.path, e.offset, e.bytes]))}`);
  check(finishes.length === 2 && finishes[0].filename === 'captura.png' && finishes[0].bytes === 6 * MiB && finishes[1].filename === 'archivo', `${tag} both files finish whole: ${JSON.stringify(finishes)}`);
  const answer = entries.find((e) => e.path === '/api/pages/q4/answers');
  check(JSON.stringify(answer?.body) === JSON.stringify({ text: 'Sí a Módulo Alfa', uploads: [{ uploadId: ids[0], label: 'Módulo Alfa: Sí' }, { uploadId: ids[1] }] }), `${tag} the answer carries the uploads in order with their labels: ${JSON.stringify(answer?.body)}`);
  const second = entries.findIndex((e) => e.method === 'POST' && e.path === '/api/pages/q4/uploads' && e.body.name === 'archivo');
  check(entries.indexOf(finishes[0]) < second && entries.indexOf(finishes[1]) < entries.indexOf(answer), `${tag} one file after the other, then the answer`);
  check(answer?.delivered === tr(`Sí a Módulo Alfa\n\nAdjuntos:\n- Módulo Alfa: Sí: /srv/forja/state/uploads/20261028/${ids[0]}-captura.png\n- /srv/forja/state/uploads/20261028/${ids[1]}-archivo`), `${tag} the session gets the text and the files' paths: ${JSON.stringify(answer?.delivered)}`);
  await page.waitForSelector('.pgscreen .pgbar .ok');
  await s.noOverflow('page with attachments');
  await s.shot('pagina-adjuntos');

  await s.close();

  // a bad list (21 files, or something that is not a file): refused at once, nothing is uploaded or answered (a fresh
  // board: the one above remembers that it answered q4)
  await mock('/__mock/reset');
  const s2 = await session(view);
  const fresh = s2.page;
  await fresh.goto(`${WEB}/#/pagina/q4`);
  await fresh.waitForSelector('.pgscreen iframe');
  await fresh.frameLocator('.pgscreen iframe').locator('h1').waitFor();
  const bad = await fresh.frames().find((f) => f.url().endsWith('/pages/q4')).evaluate(() => Promise.all([
    Array.from({ length: 21 }, () => ({ file: new Blob(['x']) })),
    [{ file: 'captura.png' }],
    [{ file: new Blob(['x']), label: 'x'.repeat(121) }],
  ].map((files, i) => new Promise((resolve) => setTimeout(() => {
    const heard = (e) => {
      if (e.source !== parent || e.data?.type !== 'forja-page-answered') return;
      removeEventListener('message', heard);
      resolve(e.data);
    };
    addEventListener('message', heard);
    parent.postMessage({ type: 'forja-page-answer', text: 'Sí a Módulo Alfa', files }, '*');
  }, i * 300)))));
  check(bad[0]?.ok === false && bad[0].error === tr('Son demasiados adjuntos: el máximo es 20.'), `${tag} 21 files are refused: ${JSON.stringify(bad[0])}`);
  check(bad[1]?.ok === false && byLang(/^Un adjunto no es válido/, /^An attachment is invalid/).test(bad[1].error), `${tag} something that is not a file is refused: ${JSON.stringify(bad[1])}`);
  check(bad[2]?.ok === false && byLang(/^Un adjunto no es válido/, /^An attachment is invalid/).test(bad[2].error), `${tag} a label over 120 characters is refused: ${JSON.stringify(bad[2])}`);
  await fresh.waitForTimeout(300);
  check(!(await log()).some((e) => e.path.startsWith('/api/pages/q4/')), `${tag} a bad list uploads and answers nothing`);
  check(!(await fresh.locator('.pgscreen .pgbar .ok').count()) && (await apiState()).cards.some((c) => c.questions?.some((q) => q.id === 'q4')), `${tag} the question stays open after a refused list`);
  await s2.close();
}

// ---- Card.waiting (docs/ref-api.md): a customer card that asked a program for work shows that program's open question,
// with its page inside the panel, under "Para esta tarea te pregunta <program>"; the answer goes to the program's card
/**
 * Increment 5: one thread on Claude or Codex. The composer's model menu (its agent's models, then "Cambiar a <other>"
 * with that agent's models), the confirm, "Cambiando a …" while it runs, refusals in plain words, the usage wall's
 * "Continuar con …", the ⋯ entry, the boundary in the history from its facts, the agent and model in the header and the
 * row's preview. Also: a long name truncates with an ellipsis in the list at every width.
 */
async function harnessSwitch(view) {
  await mock('/__mock/reset');
  const tag = `[${view} cambio de agente]`;
  const desk = view === 'desk';
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const posted = async () => (await log()).filter((e) => e.method === 'POST' && /\/harness$/.test(e.path));
  // (a boundary from before midnight reads "ayer 23:36": chatTime's own format)
  const clock = byLang(/^(ayer )?\d\d:\d\d$/, /^(yesterday )?\d{1,2}:\d\d [AP]M$/);

  // ---- the usage wall: one calm line, the time it comes back, and "Continuar con Codex"
  await page.goto(`${WEB}/#/card/prog-limite`);
  await page.waitForSelector('.lim');
  const wall = await page.evaluate(() => ({ text: document.querySelector('.lim p')?.textContent, button: document.querySelector('.lim [data-continue]')?.textContent, agent: document.querySelector('[data-slot="model"] .v')?.textContent }));
  check(byLang(/^Claude Code llegó a su límite de uso · vuelve (a las|mañana a las) \d\d:\d\d$/, /^Claude Code hit its usage limit · back (at|tomorrow at) \d{1,2}:\d\d [AP]M$/).test(wall.text ?? '') && wall.button === tr('Continuar con Codex') && wall.agent === 'Opus 5.5', `${tag} the usage wall: ${JSON.stringify(wall)}`);
  check(!(await posted()).length, `${tag} nothing switches by itself`);
  await noOverflow('usage wall');
  await shot('90-limite-continuar');

  // ---- the composer's model menu: Claude's models (as before), then Cambiar a Codex with Codex's models
  await page.locator('[data-slot="model"]').click();
  await page.waitForSelector('.cpop');
  // (GO 2026-11-12: Esfuerzo is the slider under the models, not a heading; the first model of the other agent says it
  // keeps the conversation)
  const menu = await page.evaluate(() => ({ heads: [...document.querySelectorAll('.cpop .cph2')].map((h) => h.textContent), own: [...document.querySelectorAll('.cpop > button')].map((b) => b.textContent), slider: document.querySelectorAll('.cpop .ctrack[role="slider"]').length, other: [...document.querySelectorAll('.cpop .csw button')].map((b) => `${b.dataset.switch}:${b.querySelector('span')?.textContent}:${b.querySelector('small')?.textContent ?? ''}:${b.disabled}`) }));
  check(menu.heads.join('|') === tr('Claude Code|Cambiar este hilo a Codex') && menu.slider === 1 && menu.own.join() === 'Opus 5.5,Sonnet 5.5,Fable 5.1' && menu.other.join() === `codex:gpt-6-sol:GPT-6 Sol:${L.forge.harness.sameThread}:false,codex:gpt-6-astra:GPT-6 Astra::false`, `${tag} one menu, the other agent after its own: ${JSON.stringify(menu)}`);
  await noOverflow('switch menu');
  await shot('91-cambiar-a-codex');
  // choosing asks once; Cancelar changes nothing
  await page.locator('.cpop [data-switch="codex:gpt-6-astra"]').click();
  await page.waitForSelector('.cdlg');
  const dlg = await page.evaluate(() => ({ t: document.querySelector('.cdlg h2')?.textContent, b: document.querySelector('.cdlg p')?.textContent, ok: document.querySelector('.cdlg .btn.p')?.textContent }));
  check(dlg.t === tr('Cambiar este hilo a Codex · GPT-6 Astra') && dlg.b === tr('Sigue la misma conversación.') && dlg.ok === tr('Cambiar'), `${tag} the confirm: ${JSON.stringify(dlg)}`);
  await page.locator('.cdlg .btn', { hasText: tr('Cancelar') }).click();
  await page.waitForSelector('.cdlg', { state: 'detached' });
  check(!(await posted()).length && (await apiState()).cards.find((c) => c.id === 'prog-limite').agent === 'claude' && (await page.locator('[data-slot="model"] .v').textContent()) === 'Opus 5.5', `${tag} Cancelar changes nothing`);

  // ---- "Continuar con Codex": the same switch with Codex's first model; while it runs the thread says so and waits
  let release;
  const held = new Promise((r) => (release = r));
  await page.route('**/api/cards/prog-limite/harness', async (route) => {
    await held;
    await route.continue();
  });
  await page.locator('.lim [data-continue]').click();
  await page.waitForSelector('.cdlg');
  check((await page.locator('.cdlg h2').textContent()) === tr('Cambiar este hilo a Codex · GPT-6 Sol'), `${tag} Continuar con Codex asks for its first model`);
  await page.locator('.cdlg .btn.p').click();
  await page.waitForFunction((t) => document.querySelector('.thead .sw')?.textContent === t, tr('Cambiando a Codex…'));
  // owner 2026-11-13: the composer stays usable while it switches (what he writes goes to the new agent once)
  check(!(await page.locator('.ccb textarea').isDisabled()) && (await page.locator('.thead .hg .fspin').count()) === 1, `${tag} while it switches the composer stays usable and the header says Cambiando a Codex…`);
  await shot('92-cambiando');
  release();
  await page.waitForFunction(() => document.querySelector('[data-slot="model"] .v')?.textContent === 'GPT-6 Sol');
  await page.unroute('**/api/cards/prog-limite/harness');
  const sent = await posted();
  check(sent.length === 1 && sent[0].body.agent === 'codex' && sent[0].body.model === 'gpt-6-sol', `${tag} one POST /harness with Codex's first model: ${JSON.stringify(sent.map((e) => e.body))}`);
  await page.locator('.cbk.k-switch').last().waitFor();
  const line = await page.locator('.cbk.k-switch').last().textContent();
  const parts = line.split(' · ');
  check(parts.length === 3 && parts[0] === tr('Cambió de Claude Code a Codex') && parts[1] === 'GPT-6 Sol' && clock.test(parts[2]), `${tag} the boundary in the history, from its facts: ${line}`);
  // owner 2026-11-13: a switch under way is the server's operation state: it survives a reload, with where it is
  await mock('/__mock/scenario', { patch: { id: 'prog-limite', switching: { to: 'claude', model: 'claude-opus-5-5', phase: 'stopping', startedAt: new Date().toISOString() } } });
  await page.reload();
  await page.waitForFunction((t) => document.querySelector('.thead .sw')?.textContent === t, `${tr('Cambiando a Claude Code…')} · ${tr('deteniendo su turno')}`);
  check(!(await page.locator('.ccb textarea').isDisabled()), `${tag} a switch under way survives a reload, the composer stays usable`);
  await mock('/__mock/scenario', { patch: { id: 'prog-limite', switching: null } });
  await page.locator('.thead .sw').waitFor({ state: 'detached' });
  check(!(await page.locator('.lim').count()) && (await page.locator('[data-slot="model"]').textContent()).startsWith('GPT-6 Sol') && !(await page.locator('[data-slot="permission-mode"]').count()) && !(await page.locator('.ccb textarea').isDisabled()), `${tag} after the switch: no wall, Codex's model, no Claude controls, the composer back`);

  // ---- a refusal says why in plain words and leaves everything as it was; an unknown one is the plain failure
  // (owner 2026-11-13: a switch is never refused in the UI; an older server that still refuses one for the session's
  // state says so plainly; a conflict that is not about the state is the plain failure)
  // (a 502 names the step that failed and where the thread stays: the server rolled it back)
  for (const [status, error, text] of [[409, 'draft in composer', L.serverNotYet], [409, 'switch in progress', L.forge.harness.failed], [502, 'agent did not start', L.forge.harness.failedStep('agent did not start', 'Codex')]]) {
    await page.goto(`${WEB}/#/card/prog-mixto`);
    await page.waitForSelector('.cbk.k-switch');
    await page.waitForSelector('.toast.show', { state: 'detached' });
    page.expectedStatus = status;
    await page.route('**/api/cards/prog-mixto/harness', (route) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error }) }));
    await page.locator('[data-slot="model"]').click();
    await page.locator('.cpop [data-switch="claude:claude-opus-5-5"]').click();
    // (the two refusals say the same words: wait for this one's answer, not the last one's toast)
    const answered = page.waitForResponse('**/api/cards/prog-mixto/harness');
    await page.locator('.cdlg .btn.p').click();
    await answered;
    await page.waitForFunction((want) => document.querySelector('.toast.show')?.textContent === want, text);
    const left = { agent: (await apiState()).cards.find((c) => c.id === 'prog-mixto').agent, model: await page.locator('[data-slot="model"] .v').textContent(), sw: await page.locator('.thead .sw').count() ? await page.locator('.thead .sw').first().textContent() : 0, off: await page.locator('.ccb textarea').isDisabled() };
    check(left.agent === 'codex' && left.model === 'GPT-6 Sol' && !left.sw && !left.off, `${tag} a ${status} "${error}" leaves the thread as it was: ${JSON.stringify(left)}`);
    await page.unroute('**/api/cards/prog-mixto/harness');
    page.expectedStatus = undefined;
  }

  // ---- the history: the boundary between the Claude part and the Codex part, drawn from its facts, in order
  await page.goto(`${WEB}/#/card/prog-mixto`);
  await page.waitForSelector('.cbk.k-switch');
  const order = await page.evaluate(() => [...document.querySelectorAll('.chatv .cbk[data-id]')].map((b) => (b.classList.contains('k-switch') ? `|${b.textContent}|` : b.textContent.trim())).join(' / '));
  check(byLang(/^Revisa el contrato del hilo\. \/ El contrato ya está definido\. \/ \|Cambió de Claude Code a Codex · GPT-6 Sol · (?:ayer )?\d\d:\d\d\| \/ Continúa con las pruebas\./, /^Revisa el contrato del hilo\. \/ El contrato ya está definido\. \/ \|Switched from Claude Code to Codex · GPT-6 Sol · (?:yesterday )?\d{1,2}:\d\d [AP]M\| \/ Continúa con las pruebas\./).test(order) && !order.includes('claude → codex'), `${tag} the older segment above the boundary, the newer below: ${order}`);
  await noOverflow('history with a switch');
  await shot('93-historial-con-cambio');

  // ---- the thread's ⋯: "Cambiar a Claude Code…" opens the same menu; on a working thread it is off, with why
  await openThreadMenu(page);
  const entry = page.locator('.cmpop [data-act="switch"]');
  check((await entry.innerText()).startsWith(tr('Cambiar a Claude Code…')) && !(await entry.isDisabled()), `${tag} the ⋯ entry: ${await entry.innerText()}`);
  await entry.click();
  await page.waitForSelector('.cpop .csw');
  check((await page.locator('.cpop .cph2').last().textContent()) === tr('Cambiar este hilo a Claude Code'), `${tag} the ⋯ entry opens the composer's menu`);
  await page.keyboard.press('Escape');
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv');
  await openThreadMenu(page);
  // owner 2026-11-13: a working thread switches too; the confirm says what stops and what continues (the preflight)
  const off = page.locator('.cmpop [data-act="switch"]');
  check(!(await off.isDisabled()) && !(await off.locator('small').count()), `${tag} a working thread can switch: ${await off.innerText()}`);
  await off.click();
  await page.locator('.cpop .csw button').first().click();
  await page.waitForSelector('.cdlg');
  const confirmBody = await page.locator('.cdlg p').textContent();
  const pre = await (await fetch(`${MOCK}/api/cards/prog-tablero/switch/preflight?to=codex&model=gpt-6-sol`)).json();
  const ends = pre.jobs.filter((j) => !j.survives).map((j) => j.label);
  check(pre.interrupts && confirmBody === [L.forge.harness.interrupts('Codex'), ends.length ? L.forge.harness.ends(ends.join(', ')) : ''].filter(Boolean).join(' '), `${tag} the confirm says what stops and what continues: ${confirmBody}`);
  await page.locator('.cdlg button', { hasText: tr('Cancelar') }).click();

  // ---- round 4: no row preview any more; the thread's menu names the agent and model under Detalles
  if (desk) {
    await page.goto(`${WEB}/#/card/prog-compare`);
    await openThreadMenu(page);
    await openDetails(page);
    await until(async () => (await page.locator('.cmpop .mfacts').innerText()).includes('Codex · GPT-6 Sol'), `${tag} the row's ⋯ names the current agent and model`);
    await page.keyboard.press('Escape');
  }

  // ---- a long name truncates with an ellipsis in the list, at every width
  const longName = tr('Project vuelve sola a platicas personales con los revisores de siempre y les recuerda lo que quedó pendiente de la semana pasada');
  await mock('/__mock/scenario', { patch: { id: 'prog-export', name: longName } });
  for (const width of desk ? [1500, 900] : [320, 390, 700]) {
    await page.setViewportSize({ width, height: desk ? 900 : 844 });
    await page.goto(`${WEB}/#/`);
    // The new name arrives over the event stream: measure only once the row shows it.
    await page.locator('.side .row[data-id="prog-export"] .tn').filter({ hasText: longName }).waitFor();
    const n = await page.locator('.side .row[data-id="prog-export"] .tn').evaluate((el) => {
      const cs = getComputedStyle(el);
      const row = el.closest('.row').getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return { ellipsis: cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap' && cs.overflow === 'hidden', cut: el.scrollWidth > el.clientWidth, inside: r.right <= row.right && row.right <= innerWidth, only: el.children.length === 0 };
    });
    check(n.ellipsis && n.cut && n.inside && n.only, `${tag} at ${width} px the long name ends in an ellipsis inside its row: ${JSON.stringify(n)}`);
  }
  await shot('94-nombre-largo');
  await s.close();
}

/**
 * Round 4 (the owner using it live): order threads by dragging (Fijados in his order, a folder's Prioridad / Manual,
 * pointer and touch, Esc, Alt+↑/↓, "Mover …" in ⋯, Apariencia's Orden), a thread opens at its end unless he left it
 * read above, a denser list, the header is only the name, no hover preview, other tmux sessions in Salud, pasted text
 * folded in the message, and a send when the terminal's box already has text.
 */
async function roundFour(view) {
  await mock('/__mock/reset');
  const tag = `[${view} ronda 4]`;
  const desk = view === 'desk';
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const posted = async (re) => (await log()).filter((e) => e.method === 'POST' && re.test(e.path));
  const folderIds = (f) => page.evaluate((f) => [...document.querySelectorAll(`.fold[data-folder="${f}"] > .row[data-id]:not(.arch)`)].map((r) => r.dataset.id), f);
  const lists = async () => (await apiState()).lists;
  // a drag from one row to the top edge of another, with a mouse (a desk) or a long press (a phone)
  const drag = async (from, to, { hold = true, release = true } = {}) => {
    // (after the rows' slide to a new place has finished: a row mid-animation is not where it will be)
    await page.waitForTimeout(400);
    // (both rows on screen, away from the list's edges, where a drag scrolls the list: their midpoint centered)
    await page.evaluate(([from, to]) => {
      const list = document.querySelector('.side .list');
      const f = document.querySelector(`.side .row[data-id="${from}"]`).getBoundingClientRect();
      const t = document.querySelector(`.side .row[data-id="${to}"]`).getBoundingClientRect();
      const l = list.getBoundingClientRect();
      list.scrollTop += (f.top + t.top) / 2 - (l.top + l.bottom) / 2;
    }, [from, to]);
    const a = await page.locator(`.side .row[data-id="${from}"]`).boundingBox();
    const b = await page.locator(`.side .row[data-id="${to}"]`).boundingBox();
    const x = a.x + 70;
    if (desk) {
      await page.mouse.move(x, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, a.y + a.height / 2 - 8, { steps: 3 });
      await page.mouse.move(x, b.y + 4, { steps: 14 });
      await page.waitForTimeout(120);
      if (release) await page.mouse.up();
      return;
    }
    // touch: the pointer goes down and stays; only after the long press does it move
    await page.locator(`.side .row[data-id="${from}"]`).dispatchEvent('pointerdown', { pointerType: 'touch', button: 0, clientX: x, clientY: a.y + a.height / 2, isPrimary: true, pointerId: 7, bubbles: true });
    if (hold) await page.waitForTimeout(520);
    for (let i = 1; i <= 10; i++) await page.evaluate(([x, y]) => window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', clientX: x, clientY: y, pointerId: 7, bubbles: true })), [x, a.y + a.height / 2 + ((b.y + 4 - a.y - a.height / 2) * i) / 10]);
    await page.waitForTimeout(120);
    if (release) await page.evaluate(([x, y]) => window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', clientX: x, clientY: y, pointerId: 7, bubbles: true })), [x, b.y + 4]);
  };

  // ---- the list: denser rows (28 px on a desk, at least 40 on a touch screen), no hover preview, a native title
  await page.goto(`${WEB}/${desk ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id="prog-agenda"]');
  const row = await page.locator('.side .row[data-id="prog-agenda"]').evaluate((r) => ({ h: Math.round(r.getBoundingClientRect().height), font: getComputedStyle(r).fontSize, title: r.querySelector('a.t')?.getAttribute('title') }));
  check(row.h === (desk ? 28 : 44) && row.font === (desk ? '13px' : '15.5px') && row.title === 'Agenda', `${tag} a row: ${JSON.stringify(row)}`);
  check(!(await page.getByText(byLang(/^Otras sesiones/, /^Other terminal sessions/)).count()), `${tag} the list has no "Otras sesiones"`);
  if (desk) {
    await page.locator('.side .row[data-id="prog-agenda"] a.t').hover();
    await page.waitForTimeout(800);
    check(!(await page.locator('.hc').count()), `${tag} no hover preview`);
  }
  // a collapsed row with work running: one line, its ring as its only glyph (no progress cells, owner 2026-11-13)
  const cells = await page.locator('.side .row[data-id="prog-metrics"]').evaluate((r) => ({ cells: r.querySelectorAll('.cells').length, ring: !!r.querySelector('.g .fspin circle'), h: Math.round(r.getBoundingClientRect().height), below: !!r.nextElementSibling?.classList.contains('cells') }));
  check(!cells.cells && cells.ring && !cells.below && cells.h === (desk ? 28 : 44), `${tag} a working row is one line with its ring: ${JSON.stringify(cells)}`);
  await noOverflow('compact list');
  await shot('95-lista-compacta');

  // ---- dragging inside a folder in Prioridad: it moves there, the folder is Manual, Deshacer gives Prioridad back
  const before = await folderIds('programas');
  await drag('prog-agenda', 'prog-sync');
  await until(async () => (await posted(/\/api\/cards\/prog-agenda\/place$/)).length === 1, `${tag} a drop posts /place`);
  const place = (await posted(/\/api\/cards\/prog-agenda\/place$/))[0].body;
  check(place.list === 'programas' && place.before === 'prog-sync' && place.shown?.slice(0, before.length).join() === before.join(), `${tag} the place, with the order he saw: ${JSON.stringify(place)}`);
  await until(async () => (await folderIds('programas'))[0] === 'prog-agenda', `${tag} the row moved to the top`);
  check((await lists()).folders.programas.mode === 'manual', `${tag} the folder is Manual now`);
  await page.waitForSelector('.toast.show .tact');
  check((await page.locator('.toast.show').innerText()).startsWith(tr('Carpeta en orden manual')) && (await page.locator('.toast.show .tact').innerText()) === tr('Deshacer'), `${tag} the toast says it and offers Deshacer`);
  await page.locator('.toast.show .tact').click();
  await until(async () => (await lists()).folders.programas.mode === 'priority', `${tag} Deshacer: Prioridad again`);
  await until(async () => (await folderIds('programas')).join() === before.join(), `${tag} Deshacer: the order of Prioridad again`);

  // ---- the folder's own menu: Manual keeps the order he sees; Prioridad from the same menu
  if (desk) await page.locator('.fold[data-folder="programas"] .sech').hover();
  await page.locator('.fold[data-folder="programas"] .sortb').click();
  check((await page.locator('.sortm [role="menuitemradio"][aria-checked="true"]').innerText()).startsWith(tr('Prioridad')), `${tag} the sort menu says Prioridad`);
  await noOverflow('sort menu');
  await shot('96-menu-orden');
  await page.locator('.sortm [data-mode="manual"]').click();
  await until(async () => (await lists()).folders.programas.mode === 'manual', `${tag} the menu sets Manual`);
  check((await posted(/\/api\/lists\/programas\/mode$/)).at(-1).body.shown?.slice(0, before.length).join() === before.join(), `${tag} Manual starts from the order he sees`);
  check((await folderIds('programas')).join() === before.join(), `${tag} nothing moves when Manual starts`);
  // in Manual a drag asks nothing and changes no mode
  await drag('prog-build-notes', 'prog-tablero');
  await until(async () => (await folderIds('programas')).indexOf('prog-build-notes') === (await folderIds('programas')).indexOf('prog-tablero') - 1, `${tag} in Manual the row goes where it was dropped`);
  await page.waitForTimeout(300);
  check(!(await page.locator('.toast.show .tact').count()), `${tag} in Manual a drag asks nothing`);
  // it survives a reload (the order is the server's)
  const manual = await folderIds('programas');
  await page.reload();
  await page.waitForSelector('.side .row[data-id="prog-agenda"]');
  check((await folderIds('programas')).join() === manual.join(), `${tag} the manual order survives a reload`);
  await shot('97-carpeta-manual');

  // ---- Esc cancels a drag: nothing posted, nothing moved
  const placed = (await posted(/\/place$/)).length;
  await drag('prog-export', 'prog-sync', { release: false });
  if (desk) {
    check((await page.locator('.dropline').count()) === 1 && (await page.locator('.dghost').innerText()) === 'Export', `${tag} mid-drag: the line and the name follow`);
    await shot('98-arrastrando');
  }
  await page.keyboard.press('Escape');
  if (desk) await page.mouse.up();
  else await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 7, bubbles: true })));
  await page.waitForTimeout(300);
  check((await posted(/\/place$/)).length === placed && (await folderIds('programas')).join() === manual.join() && !(await page.locator('.dropline').count()), `${tag} Esc cancels the drag`);
  if (!desk) {
    // a touch that moves before the long press is a scroll, never a drag
    await drag('prog-export', 'prog-sync', { hold: false });
    await page.waitForTimeout(300);
    check((await posted(/\/place$/)).length === placed, `${tag} a quick touch move scrolls, it does not drag`);
  }

  // ---- into Fijados: pinned at the drop place; out of Fijados into its folder: unpinned
  await drag('prog-reporte', 'orchestrator');
  await until(async () => (await lists()).pinned.join() === 'prog-metrics,prog-reporte,orchestrator', `${tag} dropped in Fijados, pinned there: ${(await lists()).pinned}`);
  check((await apiState()).cards.find((c) => c.id === 'prog-reporte').pinned === true, `${tag} it is pinned`);
  // (the list shows the server's next state frame: wait for it, not only for the server)
  await until(async () => (await folderIds('pin')).join() === 'prog-metrics,prog-reporte,orchestrator', `${tag} Fijados shows it at the drop place: ${await folderIds('pin')}`);
  if (desk) {
    // mid-drag into Fijados, for the screenshot
    await drag('prog-theme', 'orchestrator', { release: false });
    await shot('99-arrastrar-en-fijados');
    await page.keyboard.press('Escape');
    await page.mouse.up();
  }
  await drag('prog-reporte', 'prog-sync');
  await until(async () => (await apiState()).cards.find((c) => c.id === 'prog-reporte').pinned === false, `${tag} dropped in its folder, unpinned`);
  check(!(await lists()).pinned.includes('prog-reporte'), `${tag} it left Fijados`);
  // working state never reorders Fijados
  await mock('/__mock/scenario', { patch: { id: 'orchestrator', turn: 'working', workingSince: new Date().toISOString(), why: null } });
  await page.waitForTimeout(400);
  check((await folderIds('pin')).join() === 'prog-metrics,orchestrator', `${tag} a pinned thread that starts working stays in his place: ${await folderIds('pin')}`);

  // ---- the keyboard: Alt+↑ / Alt+↓ on a focused row; and Mover … in its ⋯
  if (desk) {
    await page.locator('.side .row[data-id="prog-login"] a.t').focus();
    const up = await folderIds('programas');
    await page.keyboard.press('Alt+ArrowUp');
    await until(async () => (await folderIds('programas')).indexOf('prog-login') === up.indexOf('prog-login') - 1, `${tag} Alt+↑ moves the focused row up one`);
    check(await page.evaluate(() => document.activeElement?.closest('.row')?.dataset.id === 'prog-login'), `${tag} the focus stays on it`);
    await page.keyboard.press('Alt+ArrowDown');
    await until(async () => (await folderIds('programas')).indexOf('prog-login') === up.indexOf('prog-login'), `${tag} Alt+↓ moves it back`);
    await page.locator('.side .row[data-id="prog-login"]').hover();
    await page.locator('.side .row[data-id="prog-login"] .cmenu').click();
    await page.locator('.cmpop [data-act="top"]').click();
    await until(async () => (await folderIds('programas'))[0] === 'prog-login', `${tag} Mover al principio`);
    await page.locator('.side .row[data-id="prog-login"]').hover();
    await page.locator('.side .row[data-id="prog-login"] .cmenu').click();
    check((await page.locator('.cmpop [data-act="top"]').isDisabled()) && !(await page.locator('.cmpop [data-act="up"], .cmpop [data-act="down"]').count()), `${tag} the first row is at the top already; one place up or down is not in the menu`);
    await page.keyboard.press('Escape');
    await page.locator('.side .row[data-id="prog-login"] a.t').focus();
    await page.keyboard.press('Alt+ArrowDown');
    await until(async () => (await folderIds('programas'))[1] === 'prog-login', `${tag} Alt+↓ moves the first row down`);
  } else {
    // on a phone the thread's own ⋯ moves it
    await page.goto(`${WEB}/#/card/prog-login`);
    await openThreadMenu(page);
    await page.locator('.cmpop [data-act="top"]').click();
    await until(async () => (await lists()).folders.programas.ids[0] === 'prog-login', `${tag} Mover al principio from the thread's ⋯`);
    await page.goto(`${WEB}/#/`);
  }

  // ---- Apariencia: one Orden for every folder
  await page.goto(`${WEB}/#/config/apariencia`);
  await page.waitForSelector(tr('.seg[aria-label="Orden de las carpetas"]'));
  check((await page.locator(tr('.seg[aria-label="Densidad de la lista"] [aria-checked="true"]')).innerText()) === tr('Compacta'), `${tag} compact is the default density`);
  await page.locator(tr('.seg[aria-label="Orden de las carpetas"] [role="radio"]'), { hasText: tr('Prioridad') }).click();
  await until(async () => Object.values((await lists()).folders).every((f) => f.mode === 'priority'), `${tag} Prioridad for every folder`);
  await page.locator(tr('.seg[aria-label="Orden de las carpetas"] [role="radio"]'), { hasText: tr('Manual') }).click();
  await until(async () => Object.values((await lists()).folders).every((f) => f.mode === 'manual'), `${tag} Manual for every folder`);
  await noOverflow('Apariencia');
  await shot('100-apariencia-orden');
  // Cómoda gives the rows back their room
  await page.locator(tr('.seg[aria-label="Densidad de la lista"] [role="radio"]'), { hasText: tr('Cómoda') }).click();
  check((await page.evaluate(() => document.documentElement.dataset.density)) === 'comfy', `${tag} Cómoda is an option`);
  await page.locator(tr('.seg[aria-label="Densidad de la lista"] [role="radio"]'), { hasText: tr('Compacta') }).click();

  // ---- Salud de Forge lists the tmux sessions that are not threads, read only
  await page.goto(`${WEB}/#/config/salud`);
  await page.waitForSelector('[data-others]');
  const others = (await apiState()).others.map((o) => o.session);
  check(others.length > 0 && (await page.locator('[data-others] p').innerText()) === others.join(' · ') && !(await page.locator('[data-others] button').count()), `${tag} Salud names the other sessions, read only`);

  // ---- the header is the name (and its glyph); one chip only for a result; one menu, the title's on a desk and ⋯ on a phone
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await page.waitForSelector('.thead h1');
  const head = await page.evaluate(() => ({ h1: document.querySelector('.thead h1')?.textContent, glyph: !!document.querySelector('.thead .hg .fdot, .thead .hg .fq, .thead .hg .fspin, .thead .hg .fmoon, .thead .hg span'), st: !!document.querySelector('.thead .st'), chips: [...document.querySelectorAll('.thead [data-chip]')].map((c) => `${c.dataset.chip}:${c.textContent}`), menu: document.querySelectorAll('.thead .cmenu').length, onTitle: !!document.querySelector('.thead .ttm > h1 ~ .cmenu'), fit: !!document.querySelector('.fitb, .fithint') }));
  check(head.h1 === 'Reporte' && !head.st && head.chips.join() === `result:${L.forge.resultChip}` && head.menu === 1 && head.onTitle === desk && !head.fit, `${tag} the header: ${JSON.stringify(head)}`);
  await noOverflow('header');
  await shot('101-encabezado-solo-nombre');

  // ---- opening a thread: at its end; read above and left, the same place again; after a reload, the end
  const atEnd = () => page.evaluate(() => { const el = document.querySelector('.chatv .cscroll'); return !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 4; });
  // what is new since he last looked takes more than a screen
  await mock('/__mock/conversation', { card: 'prog-tablero', append: Array.from({ length: 12 }, (_, i) => ({ k: 'text', md: `Avance ${i + 1}: ${'revisé otra parte del tablero y anoté lo que falta. '.repeat(4)}` })) });
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.waitForTimeout(300);
  check(await atEnd(), `${tag} a thread opens at its end`);
  check(await page.locator('#unread').count() === 1, `${tag} the unread mark is still there`);
  // the unread part is above the screen: "N nuevos ↑" leads to it
  const pill = page.locator('.cnew');
  await pill.waitFor();
  check(byLang(/^\d+ nuevos?$/, /^\d+ new$/).test(await pill.innerText()), `${tag} the pill counts what is new above: ${await pill.innerText()}`);
  await shot('102-abre-abajo');
  await pill.click();
  await page.waitForFunction(() => { const d = document.querySelector('#unread'); const el = document.querySelector('.chatv .cscroll'); if (!d || !el) return false; const r = d.getBoundingClientRect(), v = el.getBoundingClientRect(); return r.top >= v.top && r.bottom <= v.bottom; });
  // read above, go to another thread, come back: the same block at the same height
  await page.locator('.chatv .cscroll').evaluate((el) => (el.scrollTop = Math.round(el.scrollHeight / 3)));
  await page.waitForTimeout(400);
  const spot = () => page.evaluate(() => { const el = document.querySelector('.chatv .cscroll'); const v = el.getBoundingClientRect(); const b = [...el.querySelectorAll('.cbk[data-id]')].find((n) => n.getBoundingClientRect().bottom > v.top); return { id: b?.dataset.id, off: Math.round(b.getBoundingClientRect().top - v.top) }; });
  const left = await spot();
  // something new while he reads above: nothing moves
  await mock('/__mock/conversation', { card: 'prog-tablero', append: [{ k: 'text', md: 'NUEVO-MIENTRAS-LEE' }] });
  await page.waitForTimeout(500);
  const still = await spot();
  check(still.id === left.id && Math.abs(still.off - left.off) <= 2, `${tag} reading above, a new event moves nothing: ${JSON.stringify([left, still])}`);
  await page.goto(`${WEB}/#/card/prog-theme`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.waitForTimeout(400);
  const back = await spot();
  check(back.id === left.id && Math.abs(back.off - left.off) <= 2, `${tag} back to it: the same place: ${JSON.stringify([left, back])}`);
  await page.reload();
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.waitForTimeout(400);
  check(await atEnd(), `${tag} after a reload: its end`);
  // at its end, a new event keeps it at the end
  await mock('/__mock/conversation', { card: 'prog-tablero', append: [{ k: 'text', md: 'NUEVO-AL-FINAL' }] });
  await page.locator('.cbk.k-text', { hasText: 'NUEVO-AL-FINAL' }).waitFor();
  await page.waitForTimeout(300);
  check(await atEnd(), `${tag} at its end, it follows what arrives`);

  // ---- pasted text: his words are the message, the paste a folded block, never the tags
  await mock('/__mock/conversation', { card: 'prog-tablero', append: [{ k: 'user', text: 'Mira este error', pasted: [{ text: 'TypeError: x\n  at main\n  at run', lines: 3 }] }] });
  const bubble = page.locator('.cbk.k-user', { hasText: 'Mira este error' }).last();
  await bubble.waitFor();
  check((await bubble.locator('.cut').innerText()) === 'Mira este error' && (await bubble.locator('.cpaste .cph').innerText()) === tr('Texto pegado · 3 líneas') && !(await bubble.locator('.cpt').count()) && !/pasted_content/.test(await bubble.innerText()), `${tag} a pasted block, folded`);
  await bubble.locator('.cpaste .cph').click();
  check((await bubble.locator('.cpt').innerText()) === 'TypeError: x\n  at main\n  at run', `${tag} it opens to the pasted text`);
  await bubble.scrollIntoViewIfNeeded();
  await shot('103-texto-pegado');

  // ---- the terminal's box already holds text: he sees what it says; his message stays; he can send his in its place
  await mock('/__mock/scenario', { patch: { id: 'prog-theme', mockTermDraft: 'texto que dejaste a medias en la terminal' } });
  await page.goto(`${WEB}/#/card/prog-theme`);
  await page.waitForSelector('.qp .qbox');
  await page.locator('.ccb textarea').fill('MI-MENSAJE-R4');
  page.expectedStatus = 409; // the refusal is the point; set before Enter, it can answer before press() returns
  await submit(page, page.locator('.ccb textarea'));
  await page.waitForSelector('.cdraft');
  check((await page.locator('.cdraft p').innerText()) === tr('La terminal ya tiene un texto sin enviar: «texto que dejaste a medias en la terminal»') && (await page.locator('.ccb textarea').inputValue()) === 'MI-MENSAJE-R4', `${tag} the notice says what the box holds and his text stays`);
  check(!(await posted(/\/api\/cards\/prog-theme\/send$/)).some((e) => e.body.replaceDraft), `${tag} nothing replaced on its own`);
  await noOverflow('terminal draft');
  await shot('104-terminal-con-texto');
  await page.locator('.cdraft [data-act="replace-draft"]').click();
  await until(async () => (await posted(/\/api\/cards\/prog-theme\/send$/)).some((e) => e.body.replaceDraft === true && e.body.text === 'MI-MENSAJE-R4'), `${tag} Enviar el mío y borrar ese posts /send with replaceDraft`);
  await page.waitForSelector('.cdraft', { state: 'detached' });
  check((await page.locator('.ccb textarea').inputValue()) === '', `${tag} sent: the composer is empty`);
  page.expectedStatus = undefined;
  await s.close();
}

/**
 * Round 4: a new session is an empty conversation: one line ("¿Qué hacemos en Programas?") and the thread's own
 * composer with "+", the folder, the agent and model, and send. Sending starts it at once as its thread (the same
 * POST /api/sessions with the folder, agent and model chosen); a refusal brings the text back with why; a folder's own
 * "Nueva sesión en …" opens it in that folder; Esc with nothing written goes back; the draft waits for him.
 */
async function newSessionConversation(view) {
  await mock('/__mock/reset');
  const tag = `[${view} sesión nueva]`;
  const desk = view === 'desk';
  for (const scheme of ['light', 'dark']) {
    const s = await session(view, { context: { colorScheme: scheme } });
    const { page, noOverflow } = s;
    await page.goto(`${WEB}/#/new`);
    await page.waitForSelector('.newv .ccb textarea');
    await s.shot(`${scheme}-105-nueva-sesion-vacia`);
    await s.close();
  }
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const posted = async () => (await log()).filter((e) => e.method === 'POST' && e.path === '/api/sessions');

  // ---- the empty state: one line, the composer, autofocused, and nothing of the old form
  await page.goto(`${WEB}/${desk ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id]');
  // owner 2026-11-13: New chat is the list's first entry (the header no longer has the pencil)
  if (desk) await page.locator('.side .navrow[data-nav="new"]').click();
  else await page.locator('.tabbar a', { hasText: tr('Nueva') }).click();
  await page.waitForSelector('.newv .ccb textarea');
  const empty = await page.evaluate(() => ({ q: document.querySelector('.newv .nsq')?.textContent?.replace(/\s+/g, ' ').trim(), focused: document.activeElement === document.querySelector('.newv .ccb textarea'), ph: document.querySelector('.newv .ccb textarea')?.getAttribute('placeholder'), old: !!document.querySelector('#nTask, #nName, .setup, .prev, .form'), folder: document.querySelector('.newv [data-slot="folder"] .v')?.textContent, model: document.querySelector('.newv [data-slot="model"] .v')?.textContent, plus: !!document.querySelector('.newv .ccf .plus'), clip: !!document.querySelector('.newv .ccf .cci:not(.plus):not(.mic)') }));
  check(empty.q === `${L.forge.start.askIn}Programas ?` || empty.q === `${L.forge.start.askIn}Programas?`, `${tag} the one line: ${empty.q}`);
  check((desk ? empty.focused : true) && empty.ph === tr('Escribe lo que quieres que haga…') && !empty.old && empty.folder === 'Programas' && empty.model === 'Opus 5.5' && empty.plus && !empty.clip, `${tag} the empty conversation: ${JSON.stringify(empty)}`);
  await noOverflow('new session');
  await shot('105b-nueva-sesion');
  // the agent and model: the same choices as a thread's menu; the account at its foot
  await page.locator('.newv [data-slot="model"]').click();
  const menu = await page.evaluate(() => ({ heads: [...document.querySelectorAll('.cpop .cph2')].map((h) => h.textContent), models: [...document.querySelectorAll('.cpop [data-model]')].map((b) => b.dataset.model), foot: document.querySelector('.cpop [data-act="account"]')?.textContent }));
  check(menu.heads.join('|') === 'Claude Code|Codex' && menu.models.join() === 'claude:claude-opus-5-5,claude:claude-sonnet-5-5,codex:gpt-6-sol,codex:gpt-6-astra' && menu.foot === tr('Cuenta: automática'), `${tag} the model menu: ${JSON.stringify(menu)}`);
  await page.locator('.cpop [data-model="codex:gpt-6-sol"]').click();
  // the folder: the chip in the bar, or the word in the line
  await page.locator('.newv [data-slot="folder-word"]').click();
  await page.locator('.cpop [role="menuitemradio"]', { hasText: tr('Clientes y leads') }).click();
  check((await page.locator('.newv [data-slot="folder"] .v').textContent()) === tr('Clientes y leads'), `${tag} the folder word and the chip are one choice`);
  // the draft waits while he goes elsewhere
  await page.locator('.newv .ccb textarea').fill('Pide a Mira Example que revise el parche');
  await page.goto(`${WEB}/#/card/prog-theme`);
  await page.waitForSelector('.thead h1');
  await page.goto(`${WEB}/#/new`);
  await page.waitForSelector('.newv .ccb textarea');
  check((await page.locator('.newv .ccb textarea').inputValue()) === tr('Pide a Mira Example que revise el parche'), `${tag} the draft survives going away and back`);
  await page.locator('.newv [data-slot="model"]').click();
  await page.locator('.cpop [data-model="codex:gpt-6-sol"]').click();
  await page.locator('.newv [data-slot="folder"]').click();
  await page.locator('.cpop [role="menuitemradio"]', { hasText: tr('Clientes y leads') }).click();

  // ---- a refusal: the text comes back with why, nothing else changes
  page.expectedStatus = 502;
  await page.route('**/api/sessions', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'agent did not start' }) }));
  await submit(page, page.locator('.newv .ccb textarea'));
  await page.waitForSelector('.newv .nserr');
  check((await page.locator('.newv .ccb textarea').inputValue()) === tr('Pide a Mira Example que revise el parche') && (await page.locator('.newv .nserr').textContent()).startsWith(L.forge.start.failed.split('.')[0]), `${tag} a refused start gives the text back, with why`);
  check(!(await apiState()).cards.some((c) => c.id.startsWith('customer-031')), `${tag} no row is left behind`);
  await page.unroute('**/api/sessions');
  page.expectedStatus = undefined;

  // ---- sent: the thread at once (its name, his message), its row spins in its folder, the same route with the choices
  await submit(page, page.locator('.newv .ccb textarea'));
  await page.waitForURL(/#\/card\//);
  await page.locator('.cbk.k-user', { hasText: tr('Pide a Mira Example que revise el parche') }).first().waitFor();
  await until(async () => (await posted()).length === 1, `${tag} one POST /api/sessions`);
  const body = (await posted())[0].body;
  check(body.task === tr('Pide a Mira Example que revise el parche') && body.board === 'clientes' && body.agent === 'codex' && body.model === 'gpt-6-sol' && body.account === 'auto' && /^customer-/.test(body.name), `${tag} the start: ${JSON.stringify(body)}`);
  // (its first four words, without a short joining word at the end)
  await until(async () => (await log()).some((e) => e.method === 'PATCH' && e.path === `/api/cards/${body.name}` && e.body.name === tr('Pide a Mira Example')), `${tag} its name is his first words`);
  await page.waitForFunction(() => document.querySelector('.thead h1')?.textContent === 'Pide a Mira Example');
  const row = await page.evaluate((id) => ({ folder: document.querySelector(`.side .row[data-id="${id}"]`)?.closest('.fold')?.dataset.folder, spin: !!document.querySelector(`.side .row[data-id="${id}"] .fspin`) }), body.name);
  check(row.folder === 'clientes' && row.spin, `${tag} its row spins in its folder: ${JSON.stringify(row)}`);
  check((await page.locator('.ccb textarea').count()) === 1 && !(await page.locator('.ccb textarea').isDisabled()), `${tag} the composer is ready for the next message`);
  await noOverflow('new session sent');
  await shot('106-nueva-sesion-enviada');
  // the list's task poller does not ask a session that just started for its background work (it has no transcript to
  // read yet: the server answers 409); it waits until the card has had its conversation for a whole pass
  if (desk) {
    const asked = [];
    const onReq = (r) => r.url().includes(`/api/cards/${body.name}/conversation/tasks`) && asked.push(r.url());
    page.on('request', onReq);
    await page.goto(`${WEB}/#/card/prog-tablero`);
    await page.waitForSelector('.chatv .cbk.k-text');
    await page.waitForTimeout(9000);
    page.off('request', onReq);
    check(!asked.length, `${tag} no tasks request for a session that just started: ${asked.join(' ')}`);
  }

  // ---- a folder's own "Nueva sesión en …": that folder chosen, and sending starts it there
  if (desk) {
    await page.goto(`${WEB}/#/inbox`);
    await page.locator('.fold[data-folder="programas"] .sech').hover();
  } else await page.goto(`${WEB}/#/`);
  const pencil = page.locator('.fold[data-folder="programas"] .newf');
  check((await pencil.getAttribute('title')) === tr('Nueva sesión en Programas'), `${tag} the folder's pencil says what it does`);
  if (desk) await shot('107-nueva-en-carpeta');
  await pencil.click();
  await page.waitForSelector('.newv .ccb textarea');
  check((await page.locator('.newv .nsq').textContent()).replace(/\s+/g, ' ').includes('Programas') && (await page.locator('.newv [data-slot="folder"] .v').textContent()) === 'Programas', `${tag} the folder's pencil opens it in that folder`);
  await page.locator('.newv .ccb textarea').fill('Exporta los entradas nuevos');
  await submit(page, page.locator('.newv .ccb textarea'));
  await until(async () => (await posted()).some((e) => e.body.board === 'programas' && e.body.task === tr('Exporta los entradas nuevos')), `${tag} sent from the folder's pencil, it starts in that folder`);
  await page.waitForURL(/#\/card\//);
  // ---- Esc with nothing written goes back where he was
  const here = page.url();
  await page.goto(`${WEB}/#/new`);
  await page.waitForSelector('.newv .ccb textarea');
  await page.locator('.newv .ccb textarea').focus();
  await page.keyboard.press('Escape');
  await page.waitForFunction((u) => location.href === u, here).catch(() => check(false, `${tag} Esc with nothing written goes back (${page.url()})`));
  await s.close();
}

// Owner 2026-11-24: "When I start a new chat and want to attach images, I cannot ... It should work perfectly". A new
// chat's composer takes files exactly like a thread's: the "+" picker, a paste in the box or on the page, a drop on the
// page or on the box, several at once, removing one; the chips show; the first message reaches the session ONCE with
// its files (their ids go with POST /api/sessions, no second message); files alone start it; a big file goes in chunks
// with a truthful bar and a cancel; a start or an upload that fails gives the text and the files back.
// VERIFY_SHOTS_DIR=<dir> also copies this section's screenshots there (evidence for a review)
const NEWATTACH_SHOTS = process.env.VERIFY_SHOTS_DIR || '';
async function newSessionAttach(view) {
  await mock('/__mock/reset');
  const tag = `[${view} sesión nueva con archivos]`;
  const s = await session(view);
  const { page, noOverflow } = s;
  const box = page.locator('.newv .ccb textarea');
  const png = samplePng();
  const pdf = Buffer.from('%PDF-1.4 informe de octubre');
  const chips = () => page.evaluate(() => [...document.querySelectorAll('.newv .ccth .th:not(.paste)')].map((t) => ({ name: t.getAttribute('title'), img: !!t.querySelector('img'), loaded: (t.querySelector('img')?.naturalWidth ?? 0) > 0 })));
  const names = async () => (await chips()).map((c) => c.name);
  const entries = async (pred) => (await log()).filter(pred);
  const starts = () => entries((e) => e.method === 'POST' && e.path === '/api/sessions');
  const announced = () => entries((e) => e.method === 'POST' && e.path === '/api/uploads');
  const finished = () => entries((e) => e.filename && e.method === 'POST' && /^\/api\/uploads\/[^/]+\/finish$/.test(e.path));
  const fresh = async () => {
    await page.goto(`${WEB}/#/card/prog-tablero`);
    await page.waitForSelector('.thead h1');
    await page.goto(`${WEB}/#/new`);
    await page.waitForSelector('.newv .ccb textarea');
  };
  const pick = async (files) => {
    await page.locator('.newv .ccf .plus').click();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.cpop [data-act="attach"]').click()]);
    check(chooser.isMultiple(), `${tag} the picker takes several files at once`);
    await chooser.setFiles(files);
  };
  const b64 = png.toString('base64');
  // a paste: in the box (its own handler), or on the page with nothing focused (the page's handler)
  const paste = (where) => page.evaluate(([where, b64]) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' }));
    if (where === 'page') document.activeElement?.blur();
    const target = where === 'page' ? document.body : document.querySelector('.newv .ccb textarea');
    const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e.defaultPrevented;
  }, [where, b64]);
  // a drag that hovers (the dashed "drop here" shows), then drops; true when the page took it (the browser opens nothing)
  const drag = (selector, files) => page.evaluate(([selector, files]) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([f.text], f.name, { type: f.type }));
    const t = document.querySelector(selector);
    t.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    t.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    window.__nsDrop = { t, dt };
  }, [selector, files]);
  const drop = () => page.evaluate(() => {
    const { t, dt } = window.__nsDrop;
    const e = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
    t.dispatchEvent(e);
    delete window.__nsDrop;
    return e.defaultPrevented;
  });
  // (a send button that is off is a failed check, not a stuck walk)
  const send = async () => (page.touch && (await page.locator('.newv .ccs').isDisabled()) ? check(false, `${tag} the send button is on at ${page.url()}`) : submit(page, box));
  // a wait that, when it does not come, is a failed check (the rest of the walk goes on)
  const seen = (p, message) => p.then(() => true, () => (check(false, message), false));
  if (NEWATTACH_SHOTS) mkdirSync(NEWATTACH_SHOTS, { recursive: true });
  const keep = async (name) => {
    await s.shot(name);
    if (NEWATTACH_SHOTS) copyFileSync(shots.at(-1), path.join(NEWATTACH_SHOTS, path.basename(shots.at(-1))));
  };

  // ---- every way in: the "+" picker (an image and a PDF at once), a paste in the box and on the page, a drop on the
  // page and on the box
  await fresh();
  await pick([{ name: 'foto.png', mimeType: 'image/png', buffer: png }, { name: 'informe de octubre.pdf', mimeType: 'application/pdf', buffer: pdf }]);
  await page.waitForFunction(() => document.querySelectorAll('.newv .ccth .th').length === 2);
  await page.waitForFunction(() => document.querySelector('.newv .ccth .th img')?.naturalWidth > 0);
  const picked = await chips();
  check(JSON.stringify(picked) === JSON.stringify([{ name: 'foto.png', img: true, loaded: true }, { name: 'informe de octubre.pdf', img: false, loaded: false }]), `${tag} the picker: the image as a thumbnail, the PDF by its name: ${JSON.stringify(picked)}`);
  check((await page.locator('.newv .ccth .th.doc .dn').textContent()) === 'informe de octubre.pdf' && (await page.locator('.newv .ccth .th button').first().getAttribute('aria-label')) === tr('Quitar foto.png'), `${tag} each chip names its file and can be removed`);
  check(!(await page.locator('.newv .ccs').isDisabled()), `${tag} with files the send button is on (even with no text)`);
  await noOverflow('new chat with an image and a PDF');
  await keep('newattach-01-imagen-y-pdf');
  check(await paste('box'), `${tag} a paste in the box is taken`);
  await page.waitForFunction(() => document.querySelectorAll('.newv .ccth .th').length === 3);
  check(/^pegado-\d{8}-\d{6}\.png$/.test((await names())[2]), `${tag} a pasted image is named like a screenshot: ${(await names())[2]}`);
  check(await paste('page'), `${tag} a paste on the page (nothing focused) is taken`);
  await page.waitForFunction(() => document.querySelectorAll('.newv .ccth .th').length === 4);
  await drag('.newv .nsempty', [{ text: 'PNG-SOLTADA', name: 'soltada.png', type: 'image/png' }]);
  if (await seen(page.locator('.newv .cdrop').waitFor({ timeout: 5000 }), `${tag} files over the page show where they go`)) check((await page.locator('.newv .cdrop').textContent()).includes(L.dropHere), `${tag} the drop area says what it does`);
  if (!page.touch) await keep('newattach-02-soltar');
  check(await drop(), `${tag} a drop on the page is the page's (the browser does not open the file)`);
  await page.locator('.newv .cdrop').waitFor({ state: 'detached' });
  await drag('.newv .ccb', [{ text: 'notas de la revisión', name: 'notas.txt', type: 'text/plain' }]);
  await seen(page.locator('.newv .cdrop').waitFor({ timeout: 5000 }), `${tag} files over the box show where they go`);
  check(await drop(), `${tag} a drop on the box is taken`);
  await seen(page.waitForFunction(() => document.querySelectorAll('.newv .ccth .th').length === 6, null, { timeout: 5000 }), `${tag} the two drops added their files: ${JSON.stringify(await names())}`);
  // remove one (the page's paste): it goes, and it is not sent
  const before = await names();
  await page.locator('.newv .ccth .th').nth(3).locator('button').click();
  const after = await names();
  check(after.length === 5 && JSON.stringify(after) === JSON.stringify(before.filter((_, i) => i !== 3)), `${tag} removing one takes only that one: ${JSON.stringify(after)}`);
  await noOverflow('new chat with five files');
  await keep('newattach-03-cinco-archivos');

  // ---- sent with text: each file saved first (in the order shown), then ONE start that carries their ids; no second
  // message; the opening thread shows them in his bubble
  await box.fill('Revisa estos archivos');
  await send();
  await page.waitForURL(/#\/card\//);
  await until(async () => (await starts()).length === 1, `${tag} one POST /api/sessions`, 10000);
  const [start] = await starts();
  const ann = await announced(), fin = await finished();
  check(JSON.stringify(ann.map((e) => e.body.name)) === JSON.stringify(after) && ann.every((e, i) => e.body.size === [png.length, pdf.length, png.length, 'PNG-SOLTADA'.length, Buffer.byteLength('notas de la revisión')][i]), `${tag} each file announced in order with its size: ${JSON.stringify(ann.map((e) => e.body))}`);
  check(fin.length === 5 && fin[0].sha256 === createHash('sha256').update(png).digest('hex') && fin[1].sha256 === createHash('sha256').update(pdf).digest('hex'), `${tag} the exact bytes arrived: ${JSON.stringify(fin.map((e) => [e.filename, e.bytes]))}`);
  check(start && start.body.task === 'Revisa estos archivos' && JSON.stringify(start.body.uploadIds) === JSON.stringify(fin.map((e) => e.path.split('/')[3])), `${tag} the start carries the text and the files' ids in order: ${JSON.stringify(start?.body)}`);
  const log1 = await log();
  check(log1.findIndex((e) => e.method === 'POST' && e.path === '/api/sessions') > log1.findLastIndex((e) => e.filename && /^\/api\/uploads\//.test(e.path)), `${tag} the start comes after every file is saved`);
  const id = start.body.name;
  await page.waitForTimeout(600);
  check(!(await entries((e) => e.path.startsWith(`/api/cards/${id}/`) && /\/(send|uploads)/.test(e.path))).length, `${tag} no second message and no upload to the new card: the files are in the first message`);
  await page.locator('.cbk.k-user', { hasText: 'Revisa estos archivos' }).first().waitFor();
  const users = await page.evaluate(() => [...document.querySelectorAll('.cbk.k-user')].map((b) => b.textContent));
  check(users.length === 1 && users[0].includes('informe-de-octubre.pdf') && users[0].includes('notas.txt') && users[0].endsWith('Revisa estos archivos'), `${tag} one first message, with its files: ${JSON.stringify(users)}`);

  // ---- files alone: no text, it starts with just them
  await fresh();
  await drag('.newv .nsempty', [{ text: '%PDF-1.4 solo', name: 'contrato.pdf', type: 'application/pdf' }]);
  await drop();
  await seen(page.waitForFunction(() => document.querySelectorAll('.newv .ccth .th').length === 1, null, { timeout: 5000 }), `${tag} a dropped PDF is attached`);
  await send();
  await seen(page.waitForURL(/#\/card\//, { timeout: 8000 }), `${tag} files alone open the thread`);
  await until(async () => (await starts()).length === 2, `${tag} files alone start it`, 10000);
  const alone = (await starts())[1]?.body ?? {};
  check(alone.task === '' && alone.uploadIds?.length === 1 && alone.name?.startsWith('prog-'), `${tag} files alone: no text, one id: ${JSON.stringify(alone)}`);
  await seen(page.locator('.cbk.k-user', { hasText: 'contrato.pdf' }).first().waitFor({ timeout: 8000 }), `${tag} files alone: his bubble names the file`);

  // ---- a big file: in chunks, a truthful bar over the opening thread's composer, and its cancel gives everything back
  await fresh();
  const big = randomBytes(9 * MiB);
  await mock('/__mock/scenario', { upload: { hold: true } });
  await pick([{ name: 'grabacion.m4a', mimeType: 'audio/mp4', buffer: big }]);
  await box.fill('Transcribe la grabación');
  await send();
  await page.waitForURL(/#\/card\//);
  const barShown = await seen(page.locator('.cc .upbar').waitFor({ timeout: 8000 }), `${tag} the big file's bar shows in the opening thread`);
  const bigPuts = () => entries((e) => e.method === 'PUT' && e.path.startsWith('/api/uploads/') && e.bytes > 1024);
  await until(async () => (await bigPuts()).length === 3, `${tag} the big file goes in three chunks`, 15000);
  const puts = await bigPuts();
  check(puts.length === 3 && sameSet(puts.map((e) => e.offset), [0, 4 * MiB, 8 * MiB]) && puts.reduce((a, e) => a + e.bytes, 0) === 9 * MiB, `${tag} 4 MiB chunks, several at once: ${JSON.stringify(puts.map((e) => [e.offset, e.bytes]))}`);
  const bar = await page.evaluate(() => ({ name: document.querySelector('.cc .upbar .upn')?.textContent, pct: Number.parseInt(document.querySelector('.cc .upbar .upp')?.textContent ?? '', 10), now: Number(document.querySelector('.cc .upbar [role="progressbar"]')?.getAttribute('aria-valuenow')), bubble: document.querySelector('.cbk.k-user .cuimg')?.textContent, starting: !!document.querySelector('.cstarting') }));
  check(bar.name === 'grabacion.m4a' && bar.pct === bar.now && bar.pct >= 0 && bar.pct <= 100 && bar.bubble === 'grabacion.m4a' && bar.starting, `${tag} the opening thread: the file's bar (name, percent) and his bubble: ${JSON.stringify(bar)}`);
  check((await starts()).length === 2, `${tag} nothing starts before the file is saved`);
  await noOverflow('opening thread uploading');
  await keep('newattach-04-subiendo');
  page.cancelling = true;
  if (barShown) await page.locator('.cc .upbar .upx').click();
  await mock('/__mock/scenario', { upload: { hold: false } });
  if (!barShown) await fresh();
  await page.waitForURL(/#\/new/);
  await page.waitForSelector('.newv .ccb textarea');
  page.cancelling = false;
  check((await box.inputValue()) === 'Transcribe la grabación' && JSON.stringify(await names()) === '["grabacion.m4a"]' && !(await page.locator('.newv .nserr').count()), `${tag} cancelled: his text and the file are back, with no error`);
  check((await starts()).length === 2 && !(await apiState()).cards.some((c) => c.id.startsWith('prog-transcribe')), `${tag} cancelled: no session started, no row left`);
  const startsBefore = (await starts()).length;
  await send();
  await until(async () => (await starts()).length === startsBefore + 1, `${tag} sent again, it starts`, 20000);
  const bigDone = (await finished()).at(-1);
  check(bigDone?.filename === 'grabacion.m4a' && bigDone.bytes === 9 * MiB && bigDone.sha256 === createHash('sha256').update(big).digest('hex') && (await starts()).at(-1)?.body.uploadIds?.[0] === bigDone.path.split('/')[3], `${tag} the big file's exact bytes, then the start with its id`);
  await seen(page.waitForURL(/#\/card\//, { timeout: 8000 }), `${tag} sent again, the thread opens`);

  // ---- a start the server refuses: the text AND the files come back (the image still shows), with why; then it starts
  await fresh();
  await pick([{ name: 'foto.png', mimeType: 'image/png', buffer: png }, { name: 'informe de octubre.pdf', mimeType: 'application/pdf', buffer: pdf }]);
  await box.fill('Con foto y PDF');
  page.expectedStatus = 502;
  await page.route('**/api/sessions', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'agent did not start' }) }));
  await send();
  await page.waitForSelector('.newv .nserr');
  await seen(page.waitForFunction(() => document.querySelector('.newv .ccth .th img')?.naturalWidth > 0, null, { timeout: 5000 }), `${tag} a refused start gives back the image, still showing`);
  check((await box.inputValue()) === 'Con foto y PDF' && JSON.stringify(await chips()) === JSON.stringify(picked) && (await page.locator('.newv .nserr').textContent()) === L.forge.start.failed, `${tag} a refused start gives back the text and the files: ${JSON.stringify(await chips())}`);
  await noOverflow('refused start with files');
  await keep('newattach-05-rechazado');
  await page.unroute('**/api/sessions');
  page.expectedStatus = undefined;
  // ---- an upload the server refuses (no space): the same, with that reason
  page.expectedStatus = 507;
  await page.route('**/api/uploads', (route) => route.fulfill({ status: 507, contentType: 'application/json', body: JSON.stringify({ error: 'upload quota exceeded' }) }));
  await send();
  if (await seen(page.waitForFunction((t) => document.querySelector('.newv .nserr')?.textContent === t, L.uploadNoSpace, { timeout: 8000 }), `${tag} a refused upload says why`)) check((await box.inputValue()) === 'Con foto y PDF' && (await chips()).length === 2, `${tag} a refused upload keeps the text and the files`);
  await page.unroute('**/api/uploads');
  page.expectedStatus = undefined;
  if (!page.url().includes('#/new')) await fresh();
  const n = (await starts()).length;
  await send();
  await until(async () => (await starts()).length === n + 1 && (await starts())[n].body.uploadIds?.length === 2, `${tag} sent again, it starts with both files`, 10000);
  await seen(page.waitForURL(/#\/card\//, { timeout: 8000 }), `${tag} sent again, the thread opens`);

  // ---- while it opens: what he attaches and writes goes in as its next message, files and all
  await fresh();
  const c0 = (await starts()).length;
  await box.fill('Primero esto');
  await page.route('**/api/sessions', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await send();
  await page.waitForURL(/#\/card\//);
  await page.locator('.cstarting').waitFor();
  await page.locator('.ccb textarea').evaluate((el, b64) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, b64);
  await page.locator('.ccth .th img').waitFor();
  await page.locator('.ccb textarea').fill('y esta captura');
  await submit(page, page.locator('.ccb textarea'));
  await page.locator('.cbk.k-user .cuth img').waitFor().catch(() => check(false, `${tag} the queued message shows its thumbnail`));
  const openedId = await until(async () => (await starts()).length === c0 + 1, `${tag} it starts`, 10000).then(async () => (await starts()).at(-1)?.body.name);
  await page.unroute('**/api/sessions');
  await until(async () => (await entries((e) => e.path === `/api/cards/${openedId}/send` && e.body?.text === 'y esta captura' && e.body.uploadIds?.length === 1)).length === 1, `${tag} once open, the queued text goes with its file`, 10000);
  check((await entries((e) => e.filename && e.path.startsWith(`/api/cards/${openedId}/uploads/`))).length === 1, `${tag} the queued file is saved on the new card`);

  // ---- Codex with Texto en vivo (the protocol transport): the same start, with the files' ids
  await fresh();
  await page.locator('.newv [data-slot="model"]').click();
  await page.locator('.cpop [data-model="codex:gpt-6-sol"]').click();
  await page.locator('.newv [data-slot="model"]').click();
  await page.locator('.cpop [data-act="live-text"]').click();
  await page.keyboard.press('Escape');
  await pick([{ name: 'foto.png', mimeType: 'image/png', buffer: png }]);
  await box.fill('Describe la foto');
  const c1 = (await starts()).length;
  await send();
  await until(async () => (await starts()).length === c1 + 1, `${tag} the live-text start`, 10000);
  const live = (await starts()).at(-1)?.body ?? {};
  check(live.agent === 'codex' && live.transport === 'protocol' && live.uploadIds?.length === 1 && live.task === 'Describe la foto', `${tag} Codex, Texto en vivo: the files go in its first message too: ${JSON.stringify(live)}`);
  await page.evaluate(() => localStorage.removeItem('forja.newSession.liveText'));
  await s.close();
}

// Owner GO 2026-11-30 ("¿Uso Texto en vivo por defecto en los hilos nuevos?"): in a fresh browser a new Claude or Codex
// chat has Texto en vivo on and starts on the protocol transport; once he turns it off, this browser keeps it off.
async function liveTextDefault(view) {
  await mock('/__mock/reset');
  const tag = `[${view} texto en vivo por defecto]`;
  const s = await session(view, { liveDefault: true });
  const { page, noOverflow } = s;
  const starts = async () => (await log()).filter((e) => e.method === 'POST' && e.path === '/api/sessions');
  const stored = () => page.evaluate(() => localStorage.getItem('forja.newSession.liveText'));
  const box = page.locator('.newv .ccb textarea');
  const toggle = page.locator('.cpop [data-act="live-text"]');
  await page.goto(`${WEB}/#/new`);
  await box.waitFor();
  check((await stored()) === null, `${tag} a fresh browser has no stored choice`);
  await page.locator('.newv [data-slot="model"]').click();
  await toggle.waitFor();
  check((await toggle.getAttribute('aria-checked')) === 'true', `${tag} the switch is on by default`);
  await noOverflow('live text on by default');
  await s.shot('texto-en-vivo-por-defecto');
  await page.keyboard.press('Escape');
  await box.fill('Revisa la cola en vivo');
  await submit(page, box);
  await until(async () => (await starts()).length === 1, `${tag} one start`, 10000);
  const first = (await starts())[0]?.body ?? {};
  check(first.agent === 'claude' && first.transport === 'protocol', `${tag} by default the new chat starts on the protocol transport: ${JSON.stringify(first)}`);
  await page.waitForURL(/#\/card\//);
  check((await apiState()).cards.find((c) => c.id === first.name)?.transport === 'protocol', `${tag} its thread is a protocol thread`);
  // turned off, it stays off in this browser (a reload too), and the next new chat starts on the terminal
  await page.goto(`${WEB}/#/new`);
  await box.waitFor();
  await page.locator('.newv [data-slot="model"]').click();
  await toggle.click();
  check((await toggle.getAttribute('aria-checked')) === 'false' && (await stored()) === '0', `${tag} turned off, this browser remembers it: ${await stored()}`);
  await page.keyboard.press('Escape');
  await page.reload();
  await box.waitFor();
  await page.locator('.newv [data-slot="model"]').click();
  await toggle.waitFor();
  check((await toggle.getAttribute('aria-checked')) === 'false', `${tag} after a reload it is still off`);
  await s.shot('texto-en-vivo-apagado');
  await page.keyboard.press('Escape');
  await box.fill('Revisa la cola en la terminal');
  await submit(page, box);
  await until(async () => (await starts()).length === 2, `${tag} a second start`, 10000);
  const second = (await starts())[1]?.body ?? {};
  check(second.agent === 'claude' && second.transport === undefined, `${tag} off, the new chat starts on the terminal: ${JSON.stringify(second)}`);
  await s.close();
}

async function waitingQuestions(view) {
  await mock('/__mock/reset');
  const tag = `[${view} waiting]`;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const TEXT = '¿Activo el modo por lotes de Módulo Delta?';
  await mock('/__mock/scenario', { patch: { id: 'prog-batches', requestedBy: 'customer-011', pending: [{ noteId: 'nw1', title: 'Tema de colores', at: new Date(Date.now() - 3600000).toISOString(), by: 'customer-011' }], questions: [{ id: 'qw1', for: 'customer-011', text: TEXT, recommendation: 'Sí: lo necesita la prueba de listas grandes.', askedAt: new Date(Date.now() - 600000).toISOString(), via: 'board', page: { url: '/pages/qw1', state: 'tablero' } }] } });
  const state = await apiState();
  const delta = state.cards.find((c) => c.id === 'customer-011');
  check(delta?.waiting?.length === 1 && delta.waiting[0].cardId === 'prog-batches' && !delta.questions.length, `${tag} the customer card carries the program's question as waiting: ${JSON.stringify(delta?.waiting)}`);
  check(!state.inbox.some((i) => i.cardId === 'customer-011') && state.inbox.filter((i) => i.questions.some((q) => q.id === 'qw1')).length === 1, `${tag} Para ti has the question once, on the program`);

  await page.goto(`${WEB}/#/card/customer-011`);
  await page.waitForSelector('.qp[data-q="qw1"]');
  const cardUrl = page.url();
  check((await page.locator('.thead .hg .fq').count()) === 1, `${tag} the thread's ? ring says it waits for a decision`);
  check((await page.locator('.qp .lbl').textContent()) === tr('Pregunta de Batches para esta tarea'), `${tag} pinned under whose question it is: ${await page.locator('.qp .lbl').textContent()}`);
  check((await page.locator('.qp[data-q="qw1"] .qt').textContent()) === TEXT, `${tag} the question is shown`);
  // the page opens in the panel beside the thread (the whole screen on a phone), never leaving the thread
  await page.locator('.qp[data-q="qw1"] [data-page]').click();
  await page.waitForSelector('.dp .pg iframe[src="/pages/qw1"]');
  await page.frameLocator('.pg iframe[src="/pages/qw1"]').locator('h1').waitFor();
  check((await page.frameLocator('.pg iframe[src="/pages/qw1"]').locator('h1').textContent()) === TEXT, `${tag} the framed page is the question's own`);
  check(page.url() === cardUrl && (await page.locator('.thead[data-id="customer-011"]').count()) === 1, `${tag} the page opened without leaving the thread: ${page.url()}`);
  await noOverflow('waiting question');
  await shot(view === 'phone' ? '78-esperando-pagina' : '78-hilo-esperando');
  await page.locator(view === 'phone' ? tr('.dp .dh button[aria-label="Volver"]') : tr('.dp .dh button[aria-label="Cerrar el panel"]')).click();
  await page.waitForSelector('.dp', { state: 'detached' });
  if (view === 'phone') await shot('79-hilo-esperando');
  // the answer is the program's: the card's own box answers it on the asking card, and the customer thread waits no more
  await page.locator('.qp[data-q="qw1"] .qbox textarea').fill('Sí, adelante');
  await page.locator('.qp[data-q="qw1"] .qsend').click();
  await page.waitForSelector('.qp[data-q="qw1"]', { state: 'detached', timeout: 12000 });
  const sent = (await log()).filter((e) => (e.path.endsWith('/answer') && e.body?.questionId === 'qw1') || e.path === '/api/questions/qw1/answer');
  const reached = (await log()).filter((e) => e.method === 'DELIVER' && e.body.questionId === 'qw1');
  check(sent.length === 1 && sent[0].path === '/api/questions/qw1/answer' && sent[0].body.text === tr('Sí, adelante') && reached.length === 1 && reached[0].body.cardId === 'prog-batches', `${tag} answered on the asking card: ${JSON.stringify(sent.map((e) => e.path))} ${JSON.stringify(reached.map((e) => e.body.cardId))}`);
  check(!(await page.locator('.qp').count()) && !(await page.locator('.cbk.k-user.pend').count()), `${tag} after the answer nothing is pinned and nothing was typed into the customer's session`);
  await s.close();
}

// ---- a thread's ⋯ menu near the bottom of the screen (the list's last row): it opens above when there is no room
// below, stays on the screen with 8 px to spare, and scrolls when it is taller than the screen; on the phone the
// thread's own ⋯ (its rows have none) stays inside the screen too
async function menuNearBottom(view) {
  await mock('/__mock/reset');
  const tag = `[${view} menu near bottom]`;
  const desk = view === 'desk';
  const s = await session(view);
  const { page } = s;
  // a long list: sixteen more working sessions
  for (let i = 1; i <= 16; i++) await fetch(`${MOCK}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `prog-relleno-${i}`, task: '', agent: 'claude', model: 'claude-opus-5-5', account: 'auto', board: 'programas' }) });
  await page.goto(`${WEB}/${desk ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id="prog-relleno-16"]');
  const lowest = async () => {
    // the list's last row, scrolled until it sits at the bottom of the screen
    const id = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.side .row[data-id]')];
      const last = rows.at(-1);
      const list = document.querySelector('.side .list');
      list.scrollTop = list.scrollHeight;
      return last.dataset.id;
    });
    await page.waitForTimeout(150);
    return `.side .row[data-id="${id}"]`;
  };
  const fits = () => page.evaluate(() => {
    const vh = innerHeight, vw = innerWidth;
    const pop = document.querySelector('.cmpop');
    const r = pop.getBoundingClientRect();
    const b = document.querySelector('.cmenu.on').getBoundingClientRect();
    const items = [...pop.querySelectorAll('[role="menuitem"]')].map((x) => x.getBoundingClientRect());
    return { button: [Math.round(b.top), Math.round(b.bottom)], inside: r.top >= 7.5 && r.bottom <= vh - 7.5 && r.left >= 7.5 && r.right <= vw - 7.5, itemsShown: items.every((x) => x.top >= r.top - 0.5 && x.bottom <= r.bottom + 0.5), above: r.bottom <= b.top, below: r.top >= b.bottom, scrolls: pop.scrollHeight > pop.clientHeight, rect: [Math.round(r.top), Math.round(r.bottom), Math.round(r.left), Math.round(r.right)], vh };
  });
  const allClickable = async (what) => {
    const items = page.locator('.cmpop [role="menuitem"]:not([aria-disabled="true"])');
    for (let i = 0; i < (await items.count()); i++) {
      const ok = await items.nth(i).click({ trial: true, timeout: 2000 }).then(() => true, (e) => e.message.split('\n')[0]);
      check(ok === true, `${tag} ${what} item ${i + 1} can be clicked: ${ok}`);
    }
  };
  if (!desk) {
    await page.goto(`${WEB}/#/card/prog-relleno-16`);
    await openThreadMenu(page);
    await page.waitForSelector('.cmpop');
    const f = await fits();
    check(f.inside && f.itemsShown && f.below, `${tag} the thread's menu opens under its button, inside the screen: ${JSON.stringify(f)}`);
    await allClickable('menu');
    await s.shot('menu-hilo');
    return s.close();
  }
  const open = async (row) => {
    await page.locator(row).hover();
    await page.locator(`${row} .cmenu`).click();
    await page.waitForSelector('.cmpop');
    await page.waitForTimeout(100);
  };
  const row = await lowest();
  const room = await page.locator(row).evaluate((b) => innerHeight - b.getBoundingClientRect().bottom);
  check(room < 140, `${tag} the row sits near the bottom: ${Math.round(room)} px below it`);
  await open(row);
  let f = await fits();
  check(f.inside && f.itemsShown && f.above, `${tag} the menu opens above its button, inside the screen: ${JSON.stringify(f)}`);
  await allClickable('menu');
  await s.shot('menu-abajo');
  const id = row.match(/data-id="([^"]+)"/)[1];
  const pinned = page.waitForResponse((r) => r.url().endsWith(`/api/cards/${id}`) && r.request().method() === 'PATCH', { timeout: 5000 }).then((r) => r.status(), () => 0);
  await page.locator('.cmpop [role="menuitem"]', { hasText: tr('Fijar arriba') }).click();
  check((await pinned) === 200, `${tag} its items work: Fijar arriba sends PATCH pinned`);
  // a screen lower than the menu (a desktop window made short; a phone is never this short): the thread's own
  // menu, the tallest with Detalles open, fits with 8 px to spare and scrolls
  await page.setViewportSize({ width: 1440, height: 270 });
  await page.goto(`${WEB}/#/card/prog-relleno-16`);
  await openThreadMenu(page);
  await openDetails(page);
  await page.waitForTimeout(100);
  f = await fits();
  check(f.inside && f.scrolls, `${tag} on a short screen the menu fits and scrolls: ${JSON.stringify(f)}`);
  const last = page.locator('.cmpop [role="menuitem"]').last();
  await last.scrollIntoViewIfNeeded();
  const lastOk = await last.click({ trial: true, timeout: 2000 }).then(() => true, (e) => e.message.split('\n')[0]);
  check(lastOk === true, `${tag} on a short screen the last item scrolls into reach: ${lastOk}`);
  await s.shot('menu-pantalla-corta');
  await s.close();
}

// ---- a text box only where a message can arrive (the card's canMessage): a routine without a session and a closed
// program session offer none; a routine with a session (running or asleep) and a running session do
async function messageBox(view) {
  await mock('/__mock/reset');
  const tag = `[${view} message box]`;
  const s = await session(view);
  const { page } = s;
  const open = async (id) => {
    await page.goto(`${WEB}/#/card/${id}`);
    await page.waitForSelector(`.thead[data-id="${id}"] h1`);
    await page.waitForTimeout(300);
  };
  const boxes = () => page.locator('.tbot form.say').count();
  // a routine that is a program (no session): nothing to write to, and nothing in the box's place
  await open('routine-checks');
  check((await boxes()) === 0, `${tag} a routine without a session shows no text box`);
  check(!(await page.locator('.tbot').count()), `${tag} and leaves no empty conversation block in its place`);
  await s.shot('mensaje-rutina-sin-sesion');
  // a closed program session: Forge cannot deliver to it (Despertar first)
  await open('prog-build');
  check((await boxes()) === 0, `${tag} a closed program session shows no text box`);
  // a routine with its session (forge-draft, owner 2026-11-13): its thread is a conversation like any session, so its
  // composer writes to it (never the old box under a terminal), and the message arrives
  await open('routine-changes');
  await page.locator('.chatv .ccb textarea').waitFor();
  check((await boxes()) === 0 && !(await page.locator('.tbot').count()) && (await page.locator('.thead .tabs [role="tab"]').count()) === 2, `${tag} a routine with a session has the conversation view and its composer`);
  await s.shot('mensaje-rutina-con-sesion');
  const sent = page.waitForResponse((r) => r.url().endsWith('/api/cards/routine-changes/send'), { timeout: 5000 }).then((r) => r.status(), () => 0);
  await page.locator('.chatv .ccb textarea').fill('Revisa también los cambios de ayer');
  await submit(page, page.locator('.chatv .ccb textarea'));
  check((await sent) === 200, `${tag} the routine session takes the message`);
  // a routine whose session sleeps (the server starts it with the message): the box too
  await mock('/__mock/scenario', { patch: { id: 'routine-builds', canMessage: true } });
  await open('routine-builds');
  check((await boxes()) === 1, `${tag} a routine whose session sleeps still shows the text box`);
  // Para ti writes nowhere itself: a decision answers or opens its thread, a notice opens it
  // (the routine with a session was seen above: its result is news again)
  await mock('/__mock/scenario', { patch: { id: 'routine-changes', seenAt: null } });
  await mock('/__mock/scenario', { patch: { id: 'routine-checks', questions: [{ id: 'qprod', text: '¿Reintento la lectura de los registros?', askedAt: new Date().toISOString(), via: 'board' }] } });
  await page.goto(`${WEB}/#/inbox/c:routine-checks`);
  await page.waitForSelector('.dec[data-q="qprod"]');
  check(!(await page.locator('.ptv form.say').count()) && (await page.locator('.dec .yn').count()) === 2, `${tag} Para ti shows the routine's question with Sí / No and no text box`);
  await s.shot('mensaje-para-ti');
  // Automatizaciones (2026-11-12): a notice's Abrir leads to the automation's page; its session is one link away
  await openFinished(page);
  await page.locator('.ntc[data-id="c:routine-changes"] a.b', { hasText: tr('Abrir') }).click();
  await page.waitForSelector('[data-auto-page="changes"] [data-act="open-session"]');
  await page.locator('[data-act="open-session"]').click();
  await page.waitForSelector('.thead[data-id="routine-changes"]');
  await page.locator('.chatv .ccb textarea').waitFor();
  check((await boxes()) === 0, `${tag} the routine with a session is reached from its notice, and its thread has the composer`);
  await s.close();
}

// ---- a message on its way is only that: until the server takes it (200) his bubble says "Enviando…" and no turn shows
// for it; refused, the text and the file come back with a line that stays by the composer and "Intentar de nuevo", which
// sends once. A session already in a turn keeps showing it.
async function refusedSend(view) {
  await mock('/__mock/reset');
  const tag = `[${view} ${LANG} no se envió]`;
  const s = await session(view, { context: { colorScheme: view === 'desk' ? 'dark' : 'light' } });
  const { page, noOverflow } = s;
  const CARD = 'prog-tablero';
  const TEXT = 'Prueba de un envío rechazado';
  await mock('/__mock/conversation', { card: CARD, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });
  await page.goto(`${WEB}/#/card/${CARD}`);
  const box = page.locator('.ccb textarea');
  await box.waitFor();
  await page.waitForSelector('.cbk.k-work[data-running="1"]', { state: 'detached' });
  // every state the conversation goes through while a send waits
  const watch = () => page.evaluate(() => {
    window.__sendSaw = { turn: 0, says: [] };
    const look = () => {
      if (document.querySelector('.ccol .cbk[data-running="1"]')) window.__sendSaw.turn++;
      for (const b of document.querySelectorAll('.ccol .cbk.pend .cus')) if (!window.__sendSaw.says.includes(b.textContent)) window.__sendSaw.says.push(b.textContent);
    };
    window.__sendWatch?.disconnect();
    window.__sendWatch = new MutationObserver(look);
    window.__sendWatch.observe(document.querySelector('.ccol'), { subtree: true, childList: true, attributes: true, characterData: true });
    look();
  });
  const saw = () => page.evaluate(() => window.__sendSaw);
  const tries = [];
  let answer = () => {};
  // each try waits until the check lets it go: `refuse` answers 409, `take` reaches the server
  await page.route(`**/api/cards/${CARD}/send`, async (route) => {
    tries.push(JSON.parse(route.request().postData()).text);
    const how = await new Promise((r) => (answer = r));
    if (how === 'refuse') await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"screen blocked"}' });
    else await route.continue();
  });
  const pending = page.locator('.ccol .cbk.pend');
  const line = page.locator('.cc .cnosent');
  const waitingTry = async (n) => {
    await until(async () => tries.length === n && (await pending.count()) === 1, `${tag} try ${n} is on its way: ${tries.length}`);
    await page.waitForTimeout(1200);
    const now = await saw();
    check(now.turn === 0 && now.says.join() === L.chat.sending && (await pending.count()) === 1, `${tag} try ${n}: only "${L.chat.sending}", no turn: ${JSON.stringify(now)}`);
  };

  page.expectedStatus = 409;
  await page.locator('.ccf input[type="file"]').setInputFiles([{ name: 'vuelve.png', mimeType: 'image/png', buffer: samplePng() }]);
  await box.fill(TEXT);
  await watch();
  await submit(page, box);
  await waitingTry(1);
  await s.shot('envio-01-enviando');
  answer('refuse');
  await line.waitFor();
  check((await line.locator('p').textContent()) === L.chat.sendRefused && (await line.locator('[data-act="resend"]').textContent()) === L.chat.resend, `${tag} the line says it was not sent, with Intentar de nuevo: ${await line.innerText()}`);
  check((await box.inputValue()) === TEXT && (await page.locator('.ccth .th[title="vuelve.png"]').count()) === 1 && !(await pending.count()) && (await saw()).turn === 0, `${tag} the text and the file are back, no bubble and no turn was ever shown`);
  if (view === 'phone') check((await line.locator('[data-act="resend"]').boundingBox()).height >= 40, `${tag} its button is a whole touch target`);
  await noOverflow('the line of a refused send');
  // longer than any toast: it stays
  await page.waitForTimeout(5000);
  check((await line.count()) === 1, `${tag} the line stays`);
  await s.shot('envio-02-no-se-envio');
  // editing takes it away
  await box.press('End');
  await box.pressSequentially('.');
  await line.waitFor({ state: 'detached' });
  await box.fill(TEXT);
  await page.locator('.ccth .th[title="vuelve.png"] button').click();
  await watch();
  await submit(page, box);
  await waitingTry(2);
  answer('refuse');
  await line.waitFor();
  // Intentar de nuevo, pressed twice, and Enter while it goes: one try
  await watch();
  await line.locator('[data-act="resend"]').dblclick();
  if (view === 'desk') await box.press('Enter');
  await waitingTry(3);
  check(!(await line.count()) && (await box.inputValue()) === '', `${tag} the line goes when he sends again`);
  answer('take');
  // taken: now it is sent and the turn it starts shows
  await page.waitForSelector('.ccol .cbk[data-running="1"]');
  await until(async () => !(await pending.count()), `${tag} the bubble becomes his message`);
  check(tries.length === 3 && (await page.locator('.ccol .cbk.k-user', { hasText: TEXT }).count()) === 1 && !(await line.count()), `${tag} one message at the end, three tries in all: ${tries.length}`);
  check((await box.inputValue()) === '', `${tag} the box is empty`);
  await s.shot('envio-03-enviado');
  // a session already in a turn keeps showing it while his next message goes, and after it is refused
  await mock('/__mock/conversation', { card: CARD, status: { screen: { kind: 'running' } } });
  await page.waitForSelector('.ccol .cbk.k-work[data-running="1"]');
  await box.fill(TEXT);
  await submit(page, box);
  await until(async () => tries.length === 4 && (await pending.count()) === 1, `${tag} a message in the middle of a turn is on its way`);
  check((await pending.locator('.cus').textContent()) === L.chat.sending && (await page.locator('.ccol .cbk.k-work[data-running="1"]').count()) === 1, `${tag} it says "${L.chat.sending}" and the turn that runs stays`);
  answer('refuse');
  await line.waitFor();
  check((await box.inputValue()) === TEXT && !(await pending.count()) && (await page.locator('.ccol .cbk.k-work[data-running="1"]').count()) === 1, `${tag} refused, the turn that runs stays and the text is back`);
  await box.fill('');
  await page.unroute(`**/api/cards/${CARD}/send`);
  page.expectedStatus = undefined;
  await s.close();
}

// ---- a message that may have arrived (its answer was lost, the server cannot confirm it, the page closed): it is never
// said to be "not sent"; it keeps its key, words and files, also across a reload, so sending it again delivers it once;
// it goes by itself when the conversation shows it; edited it is another message; and what he wrote meanwhile is his
// next message, never joined to it
/** What a page's storage keeps of the messages he sent to a thread, oldest first (chat/outbox.ts). */
const outboxOf = (page, id) => page.evaluate((prefix) => Object.keys(localStorage).filter((k) => k.startsWith(prefix)).map((k) => JSON.parse(JSON.parse(localStorage.getItem(k)).v)).sort((a, b) => a.at - b.at), `forge.send.${id}/`);

async function lostAnswer(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} ${LANG} respuesta perdida]`;
  // (the cut answers and refusals are this check's own; every other failed request still counts)
  const s = await session(view, { ignoreConsole: /ERR_FAILED|status of (404|409)/, context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const T = L.chat;
  const CARD = 'prog-tablero';
  const URL_ = `/api/cards/${CARD}/send`;
  const shot = (name) => s.shot(`${scheme}-envio-${name}`);
  const sends = async (text) => (await log()).filter((e) => e.path === URL_ && (text === undefined || e.body.text === text)).map((e) => ({ text: e.body.text, key: e.body.idempotencyKey, ids: (e.body.uploadIds ?? []).join() }));
  const box = page.locator('.ccb textarea');
  const line = page.locator('.cc .cnosent:not(.own)');
  const own = page.locator('.cc .cnosent.own');
  const says = (l) => l.locator('p').innerText();
  const mine = (text) => page.evaluate((t) => [...document.querySelectorAll('.ccol .cbk.k-user .cut')].filter((x) => x.textContent.trim() === t).length, text);
  const never = async (l, what) => {
    const text = await l.innerText();
    check(!/not sent|no se envi/i.test(text), `${tag} ${what}: it never says it was not sent: ${text}`);
  };
  // (read again before anything new is said: unlike the server, the sample stream does not start with the newest turns,
  // so what is said before the page is read would be left out)
  const reloaded = async () => {
    await page.reload();
    await page.waitForSelector('.ccol .cbk.k-text');
  };
  const idle = async () => {
    await until(async () => !(await page.locator('.ccol .cbk.pend').count()), `${tag} no bubble is left waiting`, 20000);
    await page.waitForSelector('.ccol .cbk.k-work[data-running="1"]', { state: 'detached', timeout: 20000 });
  };
  const own409 = [];
  page.on('response', (r) => r.status() === 409 && r.url().endsWith(URL_) && own409.push(r.url()));
  const cut = [];
  let mode = 'pass';
  let release = () => {};
  let reached = () => {};
  // what the server says of a key: of one these answers left in doubt, the same; `deaf`, nothing
  let deaf = false;
  const doubtful = new Set();
  const answers = async (route) => {
    if (deaf) { cut.push('asked'); return route.abort('failed'); }
    if (doubtful.has(route.request().url().split('/').at(-1))) return route.fulfill({ json: { state: 'uncertain' } });
    return route.continue();
  };
  await page.route(`**${URL_}s/*`, answers);
  await page.route(`**${URL_}`, async (route) => {
    const how = mode;
    const key = JSON.parse(route.request().postData()).idempotencyKey;
    doubtful[how === 'uncertain' ? 'add' : 'delete'](key);
    if (how === 'pass') return route.continue();
    if (how === 'uncertain' || how === 'reused') return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: how === 'reused' ? 'key reused' : 'delivery uncertain' }) });
    cut.push(how);
    // `lose`: the server takes it and its answer never comes; `cut`: it never reaches the server; `wait`: the same, when
    // the check says; `taken` and `hang`: the page closes first, with and without the server having it
    if (how === 'lose' || how === 'taken') await route.fetch();
    if (how === 'wait') await new Promise((r) => { release = r; reached(); });
    reached();
    if (['lose', 'cut', 'wait'].includes(how)) await route.abort('failed');
  });
  const start = async (how, text) => {
    mode = how;
    await box.fill(text);
    await submit(page, box);
  };
  await mock('/__mock/conversation', { card: CARD, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });
  await page.goto(`${WEB}/#/card/${CARD}`);
  await box.waitFor();
  await page.waitForSelector('.ccol .cbk.k-text');

  // ---- delivered, its answer lost, and the conversation shows it: nothing is left to do
  const ONE = 'Llegó aunque se perdió la respuesta';
  await start('lose', ONE);
  await until(async () => (await mine(ONE)) === 1, `${tag} it arrived`);
  await until(async () => !(await line.count()) && (await box.inputValue()) === '' && !(await own.count()), `${tag} its line and its text go by themselves`);
  mode = 'pass';
  await idle();
  check((await mine(ONE)) === 1 && (await sends(ONE)).length === 1, `${tag} one message, sent once`);
  // the same words later, on purpose, are another message
  await start('pass', ONE);
  await until(async () => (await mine(ONE)) === 2, `${tag} the same words later are a second message`, 20000);
  await idle();
  const twice = await sends(ONE);
  check(twice[0].key !== twice[1].key, `${tag} with its own key`);

  // ---- delivered, its answer lost, and the conversation does not show it yet: it says so, also after a reload, and
  // sent again it is the same message
  // (while the server does not say it either)
  const TWO = 'Todavía no se ve en la conversación';
  deaf = true;
  await mock('/__mock/scenario', { holdSaid: true });
  await start('lose', TWO);
  await line.waitFor();
  check((await says(line)) === T.sendUnknown && (await line.locator('[data-act="resend"]').innerText()) === T.resend && (await box.inputValue()) === TWO, `${tag} it may have arrived, with Intentar de nuevo: ${await line.innerText()}`);
  await never(line, 'a lost answer');
  await noOverflow('a lost answer');
  await shot('04-respuesta-perdida');
  mode = 'pass';
  await reloaded();
  await line.waitFor();
  check((await says(line)) === T.sendUnknown && (await box.inputValue()) === TWO && !(await own.count()), `${tag} a reload keeps the text and the line`);
  await line.locator('[data-act="resend"]').click();
  await until(async () => (await sends(TWO)).length === 2, `${tag} it is sent again`);
  await line.waitFor({ state: 'detached' });
  deaf = false;
  await mock('/__mock/scenario', { holdSaid: false });
  await until(async () => (await mine(TWO)) === 1, `${tag} the conversation shows it`, 20000);
  await idle();
  const two = await sends(TWO);
  check(two[0].key === two[1].key && (await mine(TWO)) === 1 && (await box.inputValue()) === '', `${tag} the same key, one message: ${JSON.stringify(two)}`);

  // ---- the same, and the server says it has it: no line, and its bubble stands for it until the conversation shows it
  const all = (text) => page.evaluate((t) => [...document.querySelectorAll('.ccol .cbk.k-user')].filter((x) => x.querySelector('.cut')?.textContent.trim() === t).map((x) => (x.matches('.pend') ? 'bubble' : 'shown')).join(), text);
  const watchAll = (text) => page.evaluate((t) => {
    window.__drawn = new Set();
    const look = () => window.__drawn.add([...document.querySelectorAll('.ccol .cbk.k-user')].filter((x) => x.querySelector('.cut')?.textContent.trim() === t).length + (document.querySelector('.cc .cnosent') ? ' with a line' : ''));
    window.__drawnBy?.disconnect();
    window.__drawnBy = new MutationObserver(look);
    window.__drawnBy.observe(document.body, { subtree: true, childList: true, characterData: true });
  }, text);
  const drawn = () => page.evaluate(() => [...window.__drawn].join());
  const HAS = 'El servidor dice que la tiene';
  await mock('/__mock/scenario', { holdSaid: true });
  await watchAll(HAS);
  await start('lose', HAS);
  await until(async () => (await page.locator('.ccol .cbk.pend .cus').innerText().catch(() => '')) === T.sentToSession, `${tag} it is sent, though its answer was lost and the conversation does not show it`);
  await page.waitForTimeout(1500);
  check((await all(HAS)) === 'bubble' && !(await line.count()) && !(await own.count()) && (await box.inputValue()) === '' && !(await outboxOf(page, CARD)).length, `${tag} its bubble stays, with nothing left to send: ${await all(HAS)}`);
  await mock('/__mock/scenario', { holdSaid: false });
  await until(async () => (await all(HAS)) === 'shown', `${tag} and gives way to the message: ${await all(HAS)}`);
  check((await drawn()).split(',').every((n) => n === '0' || n === '1') && (await sends(HAS)).length === 1, `${tag} never twice, never with a line: ${await drawn()}`);
  mode = 'pass';
  await idle();
  // the server does not answer at first: it may have arrived; then it says so, and its line goes by itself
  const LATER = 'El servidor lo dice después';
  deaf = true;
  await mock('/__mock/scenario', { holdSaid: true });
  await start('lose', LATER);
  await line.waitFor();
  check((await says(line)) === T.sendUnknown, `${tag} without the server's word it may have arrived`);
  deaf = false;
  await until(async () => !(await line.count()) && (await box.inputValue()) === '' && (await all(LATER)) === 'bubble', `${tag} once it says it has it, its line goes, and its bubble stands for it: ${await all(LATER)}`, 15000);
  await mock('/__mock/scenario', { holdSaid: false });
  await until(async () => (await all(LATER)) === 'shown', `${tag} until the conversation shows it: ${await all(LATER)}`);
  mode = 'pass';
  await idle();
  check((await sends(LATER)).length === 1, `${tag} sent once`);
  // it never reached the server, and the server says so
  const NEVER = 'Nunca llegó al servidor';
  await start('cut', NEVER);
  await line.waitFor();
  check((await says(line)) === T.sendNot && (await line.locator('[data-act="resend"]').innerText()) === T.resend && (await box.inputValue()) === NEVER, `${tag} the server never had it: not sent: ${await line.innerText()}`);
  mode = 'pass';
  await line.locator('[data-act="resend"]').click();
  await until(async () => (await all(NEVER)) === 'shown', `${tag} and it goes`, 20000);
  await idle();
  // a server without that route (an older one, while it is updated): it may have arrived, and goes again with its key
  const OLDER = 'Un servidor de antes';
  const old = `**${URL_}s/*`;
  const notThere = (route) => (cut.push('404'), route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
  await page.route(old, notThere);
  await start('lose', OLDER);
  await line.waitFor();
  await page.waitForTimeout(1500);
  check((await says(line)) === T.sendUnknown && (await box.inputValue()) === OLDER, `${tag} an older server: it may have arrived, whatever the conversation shows: ${await line.innerText()}`);
  mode = 'pass';
  await line.locator('[data-act="resend"]').click();
  await until(async () => !(await line.count()) && (await all(OLDER)) === 'shown', `${tag} sent again it is there once: ${await all(OLDER)}`, 20000);
  const olderKeys = await sends(OLDER);
  check(olderKeys.length === 2 && olderKeys[0].key === olderKeys[1].key, `${tag} with its key`);
  await page.unroute(old, notThere);
  await idle();
  // the server says it does not have it, and it has not kept every key since then: it may have arrived, and sent again it
  // could arrive twice
  const LOST = 'El servidor perdió sus llaves';
  await mock('/__mock/scenario', { loseKeys: true });
  await start('cut', LOST);
  await line.waitFor();
  check((await says(line)) === T.heldUncertain && (await line.locator('[data-act="resend"]').innerText()) === T.sendAnyway && (await box.inputValue()) === LOST, `${tag} a server that lost its keys cannot say that it was not sent: ${await line.innerText()}`);
  await never(line, 'a server that lost its keys');
  await noOverflow('a server that lost its keys');
  await page.waitForTimeout(1500);
  check((await says(line)) === T.heldUncertain, `${tag} and it still says so after it asks again: ${await line.innerText()}`);
  mode = 'pass';
  await line.locator('[data-act="resend"]').click();
  await until(async () => !(await line.count()) && (await all(LOST)) === 'shown', `${tag} sent again it is there: ${await all(LOST)}`, 20000);
  const lostKeys = await sends(LOST);
  check(lostKeys.length === 1 && !(await outboxOf(page, CARD)).length, `${tag} once`);
  await idle();
  await mock('/__mock/scenario', { keepKeys: true });
  // a switch between agents gave it back: his line goes, and the thread's own one has it
  const GIVEN = 'Un cambio de agente la devolvió';
  deaf = true;
  await start('cut', GIVEN);
  await line.waitFor();
  const given = (await outboxOf(page, CARD)).at(-1).key;
  mode = 'pass';
  await page.route(old, (route) => route.fulfill({ json: { state: 'delivered', held: true, keysSince: new Date(0).toISOString() } }));
  await until(async () => !(await line.count()) && (await box.inputValue()) === '' && !(await outboxOf(page, CARD)).length, `${tag} held: his own line goes`, 15000);
  check(!(await page.locator('.ccol .cbk.pend').count()), `${tag} held: with no bubble`);
  await mock('/__mock/conversation', { card: CARD, status: { held: [{ id: given, text: GIVEN, state: 'not_sent', at: new Date().toISOString() }] } });
  await until(async () => (await own.count()) === 1 && (await own.innerText()).includes(GIVEN) && (await own.innerText()).includes(T.heldNotSent), `${tag} held: the thread's line has it, once`);
  await mock('/__mock/conversation', { card: CARD, status: { held: [] } });
  await until(async () => !(await own.count()), `${tag} held: over`);
  await page.unroute(old);
  await page.route(old, answers);
  deaf = false;

  // ---- what is drawn, when others are like it: "ok" sent again stays until its own message shows, though he had written
  // "book it" before; and one that nothing matches goes by itself, a moment after a newer message shows
  await mock('/__mock/conversation', { card: CARD, append: [{ k: 'user', text: 'book it' }] });
  await until(async () => (await all('book it')) === 'shown', `${tag} another message is there`);
  await start('cut', 'ok');
  await line.waitFor();
  mode = 'pass';
  await mock('/__mock/scenario', { holdSaid: true });
  await line.locator('[data-act="resend"]').click();
  await until(async () => (await page.locator('.ccol .cbk.pend .cus').innerText().catch(() => '')) === T.sentToSession, `${tag} "ok" is sent`);
  await page.waitForTimeout(600);
  check((await all('ok')) === 'bubble', `${tag} "ok" keeps its bubble beside "book it": ${await all('ok')}`);
  await mock('/__mock/scenario', { holdSaid: false });
  await until(async () => (await all('ok')) === 'shown', `${tag} until its own message shows: ${await all('ok')}`);
  await idle();
  const ODD = 'Uno que la conversación guarda de otra forma';
  await mock('/__mock/scenario', { holdSaid: true });
  await start('pass', ODD);
  await until(async () => (await page.locator('.ccol .cbk.pend .cus').innerText().catch(() => '')) === T.sentToSession, `${tag} one more is sent`);
  await mock('/__mock/conversation', { card: CARD, append: [{ k: 'user', text: 'Una más nueva' }] });
  await until(async () => (await all('Una más nueva')) === 'shown', `${tag} a newer one shows`);
  await page.waitForTimeout(500);
  check((await all(ODD)) === 'bubble', `${tag} another message is not taken for it: ${await all(ODD)}`);
  await until(async () => (await all(ODD)) === '', `${tag} and a moment later its bubble goes by itself`, 5000);
  await mock('/__mock/scenario', { holdSaid: false });
  await idle();

  // ---- the server cannot confirm it: Revisar de nuevo asks again with the same key
  const THREE = 'Forge no sabe si llegó';
  await start('uncertain', THREE);
  await line.waitFor();
  check((await says(line)) === T.sendUncertain && (await line.locator('[data-act="resend"]').innerText()) === T.checkAgain && (await box.inputValue()) === THREE, `${tag} uncertain: ${await line.innerText()}`);
  await never(line, 'uncertain');
  await noOverflow('uncertain');
  await shot('05-puede-que-llego');
  await line.locator('[data-act="resend"]').click();
  await page.waitForTimeout(400);
  await line.waitFor();
  check((await says(line)) === T.sendUncertain && (await box.inputValue()) === THREE, `${tag} still uncertain, it stays as it was`);
  mode = 'pass';
  await line.locator('[data-act="resend"]').click();
  await until(async () => (await mine(THREE)) === 1, `${tag} once it is known it arrives once`, 20000);
  await idle();
  check(!(await line.count()) && (await box.inputValue()) === '', `${tag} and nothing is left in the box`);
  // edited while uncertain: the same line warns about the first one, and this one is new
  const FOUR = 'Uno que edito a medias';
  await start('uncertain', FOUR);
  await line.waitFor();
  const firstKey = (await outboxOf(page, CARD)).at(-1).key;
  await box.press('End');
  await box.pressSequentially(' ya');
  check((await line.count()) === 1 && (await says(line)) === T.sendEdited && !(await line.locator('[data-act="resend"]').count()), `${tag} editing it warns that the first may have arrived: ${await line.innerText()}`);
  await never(line, 'edited');
  await noOverflow('edited');
  await shot('06-editado');
  mode = 'pass';
  await submit(page, box);
  await until(async () => (await mine(`${FOUR} ya`)) === 1, `${tag} the edited one arrives`, 20000);
  await idle();
  check((await sends(`${FOUR} ya`))[0].key !== firstKey && !(await line.count()), `${tag} as a new message, with a new key`);

  // ---- the key belongs to another version: it says so, and Enviar como nuevo sends this one with its own key
  const FIVE = 'La clave ya es de otro';
  await start('reused', FIVE);
  await line.waitFor();
  const oldKey = (await outboxOf(page, CARD)).at(-1).key;
  check((await says(line)) === T.sendReused && (await line.locator('[data-act="resend"]').innerText()) === T.sendAsNew, `${tag} key reused: ${await line.innerText()}`);
  await never(line, 'key reused');
  await shot('07-enviar-como-nuevo');
  mode = 'pass';
  await line.locator('[data-act="resend"]').click();
  await until(async () => (await mine(FIVE)) === 1, `${tag} it arrives as a new message`, 20000);
  await idle();
  check((await sends(FIVE))[0].key !== oldKey, `${tag} with a key of its own`);

  // ---- with a file: a retry sends the first upload, never a second copy; if the server lost it, it is uploaded again
  // with the same key; after a reload it goes from its upload
  const withFile = async (how, text) => {
    await page.locator('.ccf input[type="file"]').setInputFiles([{ name: 'plano.png', mimeType: 'image/png', buffer: samplePng() }]);
    await page.waitForSelector('.ccth .th img');
    await start(how, text);
  };
  const ups = async () => (await log()).filter((e) => e.method === 'POST' && e.path === `/api/cards/${CARD}/uploads`).length;
  const filesIn = (text) => page.evaluate((t) => [...document.querySelectorAll('.ccol .cbk.k-user')].filter((x) => x.querySelector('.cut')?.textContent.trim() === t).map((x) => x.querySelectorAll('img').length).join(), text);
  const SIX = 'Con su plano';
  let before = await ups();
  deaf = true;
  await mock('/__mock/scenario', { holdSaid: true });
  await withFile('lose', SIX);
  await line.waitFor();
  check((await box.inputValue()) === SIX && (await page.locator('.ccth .th[title="plano.png"]').count()) === 1, `${tag} its text and its file are back`);
  mode = 'pass';
  await line.locator('[data-act="resend"]').click();
  await until(async () => (await sends(SIX)).length === 2, `${tag} with its file, sent again`);
  deaf = false;
  await mock('/__mock/scenario', { holdSaid: false });
  await until(async () => (await mine(SIX)) === 1, `${tag} the one with a file arrives`, 20000);
  await idle();
  const six = await sends(SIX);
  check(six[0].key === six[1].key && six[0].ids && six[0].ids === six[1].ids && (await ups()) === before + 1 && (await filesIn(SIX)) === '1', `${tag} one upload, one message, with its file: ${JSON.stringify(six)} ${await filesIn(SIX)}`);
  const SEVEN = 'El servidor olvidó el archivo';
  before = await ups();
  await withFile('cut', SEVEN);
  await line.waitFor();
  await mock('/__mock/scenario', { forgetUploads: true });
  mode = 'pass';
  await line.locator('[data-act="resend"]').click();
  await until(async () => (await mine(SEVEN)) === 1, `${tag} it is uploaded again by itself`, 20000);
  await idle();
  const seven = await sends(SEVEN);
  check(seven.length === 2 && seven[0].key === seven[1].key && seven[0].ids !== seven[1].ids && (await ups()) === before + 2 && (await filesIn(SEVEN)) === '1', `${tag} the same key with the new upload, one message with its file: ${JSON.stringify(seven)}`);
  // it may have arrived, he reloads, and the server forgot its file: only he can attach it again, and it says so
  const GONE = 'Sus archivos ya no están';
  deaf = true;
  await withFile('cut', GONE);
  await line.waitFor();
  await reloaded();
  await own.waitFor();
  await mock('/__mock/scenario', { forgetUploads: true });
  mode = 'pass';
  const refusedFile = page.waitForResponse((r) => r.status() === 409);
  await own.locator('[data-act="resend"]').click();
  await refusedFile;
  await until(async () => (await own.count()) === 1 && (await own.innerText()).includes(T.filesGoneMaybe), `${tag} without its files it says so, and that the first may have arrived: ${await own.innerText().catch(() => '')}`);
  check((await own.innerText()).includes('plano.png') && !(await own.locator('[data-act="resend"]').count()), `${tag} and offers nothing that cannot help`);
  await noOverflow('files gone');
  await own.locator('[data-act="discard"]').click();
  await own.waitFor({ state: 'detached' });
  deaf = false;
  const EIGHT = 'Recargo con un archivo';
  await withFile('cut', EIGHT);
  await line.waitFor();
  mode = 'pass';
  await reloaded();
  await own.waitFor();
  check((await own.innerText()).includes(EIGHT) && (await own.innerText()).includes('plano.png') && (await box.inputValue()) === '', `${tag} after a reload it waits on its own line with its file: ${await own.innerText()}`);
  await shot('08-con-archivo-tras-recargar');
  await own.locator('[data-act="resend"]').click();
  await until(async () => (await mine(EIGHT)) === 1, `${tag} and goes with it`, 20000);
  await idle();
  check((await filesIn(EIGHT)) === '1' && !(await own.count()), `${tag} one message with its file after the reload`);

  // ---- he writes B while A is on its way and the connection drops: two messages, each with its own line and key
  const A = 'Mensaje A que se queda sin conexión';
  const B = 'Mensaje B que escribo mientras';
  const gone = new Promise((r) => (reached = r));
  deaf = true;
  await start('wait', A);
  await gone;
  await box.fill(B);
  release();
  await own.waitFor();
  check((await box.inputValue()) === B && (await own.locator('b').innerText()) === A && (await own.innerText()).includes(T.sendUnknown) && !(await line.count()), `${tag} A on its own line, B alone in the box: ${await own.innerText()} / ${await box.inputValue()}`);
  await never(own, 'A');
  if (view === 'phone') check((await own.locator('[data-act="resend"]').boundingBox()).height >= 40 && (await own.locator('[data-act="discard"]').boundingBox()).height >= 40, `${tag} its buttons are whole touch targets`);
  await noOverflow('A and B');
  await shot('09-a-y-b');
  mode = 'pass';
  await own.locator('[data-act="resend"]').click();
  await until(async () => (await mine(A)) === 1, `${tag} A arrives`, 20000);
  deaf = false;
  check((await box.inputValue()) === B && !(await own.count()), `${tag} B is still his to finish`);
  await idle();
  await submit(page, box);
  await until(async () => (await mine(B)) === 1, `${tag} B arrives`, 20000);
  await idle();
  const [a, b] = [(await sends(A)).at(-1), (await sends(B)).at(-1)];
  check(a.key !== b.key && (await mine(A)) === 1 && !(await sends()).some((x) => x.text?.includes(A) && x.text.includes(B)), `${tag} never joined`);
  // its line can be dismissed, and then nothing of it is sent
  const C = 'Uno que descarto';
  const gone2 = new Promise((r) => (reached = r));
  await start('wait', C);
  await gone2;
  await box.fill('otra cosa');
  release();
  await own.waitFor();
  await own.locator('[data-act="discard"]').click();
  await own.waitFor({ state: 'detached' });
  mode = 'pass';
  await reloaded();
  await box.waitFor();
  await page.waitForTimeout(500);
  check(!(await own.count()) && !(await line.count()) && (await box.inputValue()) === 'otra cosa' && !(await sends(C)).length, `${tag} dismissed, it does not come back`);
  await box.fill('');

  // ---- the page closes while it is on its way: not taken, it comes back with its key; taken, nothing is left
  const leave = async (how, text) => {
    const there = new Promise((r) => (reached = r));
    await start(how, text);
    await there;
    const held = (await outboxOf(page, CARD)).at(-1).key;
    mode = 'pass';
    await reloaded();
    await box.waitFor();
    return held;
  };
  const NINE = 'La página se cierra a medio envío';
  deaf = true;
  const held = await leave('hang', NINE);
  await line.waitFor();
  check((await box.inputValue()) === NINE && (await says(line)) === T.sendUnknown, `${tag} a message the page left behind comes back`);
  if (view === 'desk') {
    await box.focus();
    await box.press('Enter');
  } else await line.locator('[data-act="resend"]').click();
  await until(async () => (await mine(NINE)) === 1, `${tag} and arrives once`, 20000);
  await idle();
  check((await sends(NINE)).at(-1).key === held, `${tag} with the key it left with`);
  deaf = false;
  // (and with the server's word, it says that it was not sent)
  const LEFT = 'La página se cierra y no llegó';
  await leave('hang', LEFT);
  await line.waitFor();
  check((await box.inputValue()) === LEFT && (await says(line)) === T.sendNot, `${tag} one the server never had comes back as not sent: ${await line.innerText()}`);
  await box.fill('');
  const TEN = 'Llegó justo antes de cerrar';
  await leave('taken', TEN);
  await until(async () => (await mine(TEN)) === 1, `${tag} the conversation has the one that was taken`, 20000);
  await page.waitForTimeout(500);
  check((await box.inputValue()) === '' && !(await line.count()) && !(await own.count()) && (await mine(TEN)) === 1, `${tag} nothing asks to send it again`);
  await page.unroute(`**${URL_}`);
  const failed = problems.requests.filter((x) => x.includes(URL_));
  // (a question about a send that a reload catches on its way is not reported: never more of those than it cut)
  const asks = failed.filter((x) => x.includes(`${URL_}s/`)).length;
  const cutAsks = cut.filter((how) => how === 'asked' || how === '404').length;
  check(failed.length - asks === cut.length - cutAsks + own409.length && asks <= cutAsks, `${tag} only the answers it cut or refused failed: ${failed.length - asks} of ${cut.length - cutAsks} + ${own409.length}, and ${asks} questions of ${cutAsks}`);
  for (const x of [...failed, ...sessionProbes()]) problems.requests.splice(problems.requests.indexOf(x), 1);
  await s.close();
}
/** After three requests in a row that a check cut, the page asks /api/me whether its session is over; leaving the page cuts
 * that one (src/api.ts, `probeSession`). */
const sessionProbes = () => problems.requests.filter((x) => /GET \S+\/api\/me net::ERR_ABORTED/.test(x));

// ---- the held list and what he does in it himself: a slow answer still puts his thread where it goes, a double click
// restores one thread, a dimmed row is no place to drop another, and a name he is writing is his until he ends it
async function heldActions() {
  await mock('/__mock/reset');
  const tag = `[desk ${LANG} la lista quieta, lo suyo]`;
  const s = await session('desk', { ignoreConsole: /status of 503/, initScript: 'window.__skew = 0; { const now = Date.now.bind(Date); Date.now = () => now() + window.__skew; }' });
  const { page } = s;
  const rowSel = (id) => `.side .row[data-id="${id}"]`;
  const row = (id) => page.locator(rowSel(id));
  const state = (id, patch) => mock('/__mock/scenario', { patch: { id, ...patch } });
  const elsewhere = async (method, id, body) => { const c = (await apiState()).cards.find((x) => x.id === id); return fetch(`${MOCK}/api/cards/${id}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: c.sessionId, sessionCreated: c.sessionCreated, ...body }) }); };
  const at = (id) => page.evaluate((sel) => { const r = document.querySelector(sel); return r ? `${r.closest('.fold').dataset.folder}${r.classList.contains('arch') ? ' arch' : ''}${r.classList.contains('left') ? ' left' : ''}` : ''; }, rowSel(id));
  const away = () => page.mouse.move(900, 450);
  const settledList = async () => { await away(); await page.waitForFunction(() => !document.querySelector('.side .list[data-hold]')); };
  const open = async () => { await page.goto('about:blank'); await page.goto(`${WEB}/#/inbox`); await row('prog-build').waitFor(); };
  /** The next `method` to `glob` answers 12 s later by his clock, with `status` (0: the server's own). */
  const slow = async (glob, method, status, later = 12000) => {
    let asked;
    const reached = new Promise((r) => (asked = r));
    let go;
    const answer = new Promise((r) => (go = r));
    await page.route(glob, async (route) => {
      if (route.request().method() !== method) return route.continue();
      asked();
      await answer;
      return status ? route.fulfill({ status, contentType: 'application/json', body: '{"error":"no"}' }) : route.continue();
    });
    return async () => { await reached; await page.evaluate((ms) => { window.__skew += ms; }, later); go(); await page.waitForTimeout(700); await page.unroute(glob); };
  };

  // Reabrir, answered after 12 s
  await open();
  await page.locator('.fold[data-folder="programas"] [data-archived]').click();
  await row('prog-almacenamiento').hover();
  await row('prog-almacenamiento').locator('.cmenu').click();
  let late = await slow('**/api/cards/prog-almacenamiento/reopen', 'POST', 0);
  await page.locator('.cmpop [data-act="reopen"]').click();
  await row('prog-build').hover();
  await late();
  await until(async () => (await at('prog-almacenamiento')) === 'programas', `${tag} reopened after 12 s, it is in its folder: ${await at('prog-almacenamiento')}`, 2000);
  // Fijar, refused after 12 s
  await settledList();
  await row('prog-export').hover();
  late = await slow('**/api/cards/prog-export', 'PATCH', 503);
  page.expectedStatus = 503;
  await row('prog-export').locator('[data-act="pin"]').click();
  await until(async () => (await at('prog-export')) === 'pin', `${tag} pinned at once`);
  await row('prog-build').hover();
  await late();
  // (his pin moved the list once: the refusal says so, and moves nothing under him until he leaves)
  check((await at('prog-export')) === 'pin left', `${tag} its pin refused after 12 s, it dims where it is: ${await at('prog-export')}`);
  await away();
  await until(async () => (await at('prog-export')) === 'programas', `${tag} and he leaves: it is back in its folder: ${await at('prog-export')}`, 2000);
  // a drag to another place in its folder, refused after 12 s
  await settledList();
  const order = () => page.evaluate(() => [...document.querySelectorAll('.fold[data-folder="programas"] > .row[data-id]:not(.arch)')].map((r) => r.dataset.id).join());
  const before = await order();
  late = await slow('**/api/cards/prog-compare/place', 'POST', 503);
  const drag = async (id, y) => {
    const b = await row(id).boundingBox();
    await page.mouse.move(b.x + 60, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + 64, b.y + b.height / 2 - 12, { steps: 4 });
    await page.mouse.move(b.x + 64, y, { steps: 6 });
  };
  await drag('prog-compare', (await row('prog-tablero').boundingBox()).y + 4);
  await page.mouse.up();
  await until(async () => (await order()) !== before, `${tag} dropped above Tablero at once`);
  const dropped = await order();
  await late();
  check((await order()) === dropped, `${tag} its drop refused after 12 s, nothing moves under him: ${await order()}`);
  await away();
  await until(async () => (await order()) === before, `${tag} and he leaves: it is back in its place: ${await order()}`, 2000);
  page.expectedStatus = undefined;

  // a double click on Restaurar: one thread, though the next one takes its place
  await mock('/__mock/reset');
  for (const id of ['prog-queue', 'prog-batches']) await elsewhere('DELETE', id, { force: true });
  await open();
  await page.locator('.fold[data-folder="programas"] [data-deleted]').click();
  await until(async () => (await page.locator('.drow').count()) === 2, `${tag} two deleted threads`);
  const button = await page.locator('.drow button').first().boundingBox();
  const next = await page.locator('.drow button').nth(1).boundingBox();
  // (the restored row comes in above and the next one goes up: pressed where the other's button is by then)
  await page.mouse.move(button.x + 10, button.y + button.height / 2);
  const one = await page.locator('.drow').first().getAttribute('data-deleted-id');
  await page.mouse.click(button.x + 10, button.y + button.height / 2);
  await until(async () => (await page.locator('.drow').count()) === 1, `${tag} the first one is restored at once`);
  const other = await page.locator('.drow button').first().boundingBox();
  await page.evaluate(([x, y]) => { const b = document.elementFromPoint(x, y); b?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2, clientX: x, clientY: y })); }, [other.x + 10, other.y + other.height / 2]);
  await page.waitForTimeout(500);
  const restored = (await log()).filter((e) => /\/restore$/.test(e.path)).map((e) => e.path.split('/')[3]);
  check(restored.join() === one && !!next, `${tag} the second press of a double click restores nothing else: ${restored}`);

  // a dimmed row is no place to drop another: its order is asked beside a thread that is there
  await mock('/__mock/reset');
  await open();
  await row('prog-build').hover();
  await state('prog-queue', { board: 'clientes' });
  await until(async () => (await at('prog-queue')) === 'programas left', `${tag} Queue left, dimmed`);
  const dim = await row('prog-queue').boundingBox();
  await drag('prog-build', dim.y + 6);
  await page.mouse.up();
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-build/place'), `${tag} the drop is sent`);
  const place = (await log()).filter((e) => e.path === '/api/cards/prog-build/place').at(-1)?.body ?? {};
  check(place.before !== 'prog-queue' && place.after !== 'prog-queue' && !!(place.before || place.after || place.position), `${tag} never beside a thread that is no longer there: ${JSON.stringify(place)}`);

  // pinned, and archived before the pin is answered: the answer does not undo the hold, nothing moves under the pointer
  await mock('/__mock/reset');
  await open();
  await row('prog-export').hover();
  const answer = await slow('**/api/cards/prog-export', 'PATCH', 0, 0);
  await row('prog-export').locator('[data-act="pin"]').click();
  await until(async () => (await at('prog-export')) === 'pin', `${tag} pinned at once`);
  await row('prog-export').hover();
  await row('prog-export').locator('[data-act="archive"]').click();
  await until(async () => (await at('prog-export')) === 'pin left', `${tag} archived, it dims in its place`);
  const all = () => page.evaluate(() => [...document.querySelectorAll('.side .row[data-id]')].map((r) => r.dataset.id).join());
  const still = await all();
  await answer();
  check((await all()) === still && (await at('prog-export')) === 'pin left', `${tag} the late answer of the pin moves nothing: ${await at('prog-export')}`);

  // the name he is writing, with the pointer on the list, while its thread changes folder and is archived elsewhere
  await mock('/__mock/reset');
  await open();
  await row('prog-queue').hover();
  await row('prog-queue').locator('a.t').dblclick();
  const box = page.locator('.side input.rename');
  await box.waitFor();
  await page.keyboard.type('Nom');
  const names = async () => (await log()).filter((e) => e.method === 'PATCH' && e.path === '/api/cards/prog-queue' && 'name' in e.body).map((e) => e.body.name);
  for (const [what, patch] of [['folder', { board: 'clientes' }], ['archived', { closedAt: new Date().toISOString() }]]) {
    await state('prog-queue', patch);
    await page.waitForTimeout(700);
    check(!(await names()).length && (await box.count()) === 1 && (await box.evaluate((b) => document.activeElement === b && b.value === 'Nom')), `${tag} ${what}: his cursor and what he wrote stay, and half a name is not saved: ${await names()}`);
  }
  await s.shot('quieta-03-renombrando');
  if (await box.count()) {
    await page.keyboard.type('bre');
    await page.keyboard.press('Enter');
  }
  await until(async () => (await names()).join() === 'Nombre', `${tag} the whole name is saved once: ${await names()}`);
  await s.close();
}

// ---- the list moves by itself (its order, its folders, a pin or an archive from another device, a scroll, a whole new
// list after a cut) while he has a thread's menu, its Detalles, its Borrar question or its name open: it stays the same
// one, in its place, with its focus, until he closes it or the thread is gone; and it only ever acts on its thread
async function movesUnderHim(view, scheme) {
  const desk = view === 'desk';
  const tag = `[${view} ${scheme} ${LANG} la lista se mueve]`;
  const ID = 'prog-queue';
  const NAME = 'Queue';
  const s = await session(view, { expectOffline: true, ignoreConsole: /ERR_INTERNET_DISCONNECTED/, context: { colorScheme: scheme } });
  const { page } = s;
  const row = page.locator(`.side .row[data-id="${ID}"]`);
  const state = (patch, id = ID) => mock('/__mock/scenario', { patch: { id, ...patch } });
  const card = async () => (await apiState()).cards.find((c) => c.id === ID);
  const elsewhere = (method, path, body) => fetch(`${MOCK}/api/cards/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const folderOf = () => page.evaluate((id) => document.querySelector(`.side .row[data-id="${id}"]`)?.closest('.fold')?.dataset.folder ?? null, ID);
  const placeOf = () => page.evaluate((id) => [...document.querySelectorAll('.side .row[data-id]')].findIndex((r) => r.dataset.id === id), ID);
  const goes = (what, fn) => until(async () => !desk || (await fn()), `${tag} (its row really moved: ${what})`);
  const MOVES = {
    order: async () => {
      const was = await placeOf();
      await state({ agentState: 'busy', turn: 'working', why: null, workingSince: new Date().toISOString(), activity: { state: 'turn' } });
      await goes('order', async () => (await placeOf()) !== was);
    },
    scroll: async () => {
      if (!desk) return;
      const to = await page.evaluate(() => { const l = document.querySelector('.side .list'); l.scrollTop = l.scrollTop > 40 ? 0 : l.scrollHeight; return l.scrollTop; });
      await page.waitForTimeout(100);
      check((await page.evaluate(() => document.querySelector('.side .list').scrollTop)) === to, `${tag} the list stays where he scrolled it`);
    },
    folder: async () => { await state({ board: 'clientes' }); await goes('folder', async () => (await folderOf()) === 'clientes'); },
    pin: async () => { await elsewhere('PATCH', ID, { pinned: true }); await goes('pinned elsewhere', async () => (await folderOf()) === 'pin'); },
    fresh: async () => {
      await page.context().setOffline(true);
      await page.locator('.offline').waitFor({ timeout: 20000 });
      await state({ pinned: false, board: 'programas', name: 'Otra cola' });
      for (const id of ['prog-reporte', 'prog-login', 'prog-sync']) await state({ closedAt: new Date().toISOString() }, id);
      await page.context().setOffline(false);
      await page.locator('.offline').waitFor({ state: 'detached', timeout: 20000 });
      await goes('a whole new list', async () => (await folderOf()) === 'programas' && !(await page.locator('.side .row[data-id="prog-reporte"]').count()));
    },
    archive: async () => { await state({ closedAt: new Date().toISOString() }); await goes('archived elsewhere', async () => (await placeOf()) === -1); },
  };
  const OPEN = {
    menu: { sel: '.cmpop', open: async () => {} },
    details: { sel: '.cmpop', open: async () => openDetails(page) },
    delete: { sel: '.cdlg', open: async () => { await page.locator('.cmpop [data-act="delete"]').click(); await page.waitForSelector('.cdlg'); } },
    rename: { sel: desk ? '.side input.rename' : '.thead input.rename', open: async () => { await page.locator('.cmpop [data-act="rename"]').click(); await page.keyboard.type('Nom'); } },
  };
  const start = async (what) => {
    await mock('/__mock/reset');
    await page.goto('about:blank');
    await page.goto(`${WEB}/${desk ? '#/inbox' : `#/card/${ID}`}`);
    if (desk) {
      await row.scrollIntoViewIfNeeded();
      await row.hover();
      await row.locator('.cmenu').click();
      await page.locator('.cmpop').waitFor();
    } else {
      await page.waitForSelector(`.thead[data-id="${ID}"]`);
      await openThreadMenu(page);
    }
    await page.locator('.cmpop').waitFor();
    await OPEN[what].open();
    // (while the pointer is over the list nothing in it moves by itself)
    await page.mouse.move(900, 20);
    await page.waitForTimeout(150);
    await page.evaluate((sel) => { window.__mine = document.querySelector(sel); window.__focus = document.activeElement; }, OPEN[what].sel);
  };
  const now = (what) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { same: false };
    const r = el.getBoundingClientRect();
    return { same: el === window.__mine, focus: document.activeElement === window.__focus && document.activeElement !== document.body, at: [r.left, r.right, r.top].map(Math.round).join(), says: el.matches('.cdlg') ? el.querySelector('h2').textContent : el.getAttribute('aria-label'), items: [...el.querySelectorAll('[role="menuitem"]')].map((b) => b.dataset.act).join(), value: el.value };
  }, OPEN[what].sel);
  const mine = async () => (await log()).filter((e) => ['PATCH', 'DELETE', 'POST'].includes(e.method) && /^\/api\/cards\/[^/]+($|\/(end|unread|place|reopen|wake))/.test(e.path)).map((e) => `${e.method} ${e.path} ${JSON.stringify(e.body.pinned ?? e.body.name ?? '')}`);

  for (const what of ['menu', 'details', 'delete', 'rename']) {
    await start(what);
    const first = await now(what);
    for (const [name, move] of Object.entries(MOVES)) {
      // (a name is edited in its row: with the row out of the list there is nothing to edit)
      if (what === 'rename' && (name === 'archive' || name === 'fresh')) continue;
      await move();
      await page.waitForTimeout(350);
      const at = await now(what);
      if (what === 'rename') {
        check(at.value === 'Nom' && (await page.evaluate((sel) => document.activeElement?.matches(sel), OPEN.rename.sel)), `${tag} rename, ${name}: what he typed and his cursor stay: ${JSON.stringify(at)}`);
        continue;
      }
      check(at.same && at.focus && at.at === first.at && at.items === first.items, `${tag} ${what}, ${name}: the same one, in its place, with its focus: ${JSON.stringify(first)} → ${JSON.stringify(at)}`);
      if (name === 'folder') await s.shot(`${scheme}-se-mueve-${what}`);
    }
    // what he chooses goes to that thread and nowhere else
    if (what === 'menu') {
      check((await now(what)).says === L.forge.moreOf('Otra cola'), `${tag} the menu is still that thread's: ${(await now(what)).says}`);
      // (pinned and unpinned elsewhere meanwhile: it does what it said when he opened it)
      await page.locator('.cmpop [data-act="pin"]').click();
      await until(async () => (await mine()).at(-1) === `PATCH /api/cards/${ID} true`, `${tag} Fijar pins that thread`);
    } else if (what === 'details') {
      check((await page.locator('.cmpop .mfacts').count()) === 1, `${tag} Detalles stays open`);
      await page.keyboard.press('Escape');
      await page.locator('.cmpop').waitFor({ state: 'detached' });
    } else if (what === 'delete') {
      check((await now(what)).says === L.confirmDelete('Otra cola'), `${tag} the question is still about that thread: ${(await now(what)).says}`);
      await page.locator('.cdlg .btn.danger').click();
      await until(async () => (await mine()).some((x) => x.startsWith(`DELETE /api/cards/${ID} `)), `${tag} Borrar deletes that thread`);
    } else {
      await page.keyboard.type('bre');
      await page.keyboard.press('Enter');
      await until(async () => (await mine()).at(-1) === `PATCH /api/cards/${ID} "Nombre"`, `${tag} the name he finished typing is saved once: ${await mine()}`);
    }
    const others = (await mine()).filter((x) => !x.includes(`/api/cards/${ID} `));
    check(!others.length && (await mine()).filter((x) => x.startsWith('PATCH') && x.includes('"Nom"')).length === 0, `${tag} ${what}: nothing went to another thread, nothing half typed was saved: ${JSON.stringify(await mine())}`);
  }

  // Esc gives the focus back to its thread, wherever its row is now
  for (const what of ['menu', 'delete']) {
    await start(what);
    await MOVES.folder();
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.locator(OPEN[what].sel).waitFor({ state: 'detached' });
    const on = await page.evaluate(() => { const a = document.activeElement; return { more: !!a?.matches('.cmenu'), id: a?.closest('[data-id]')?.dataset.id, seen: !!a?.offsetParent }; });
    check(on.more && on.id === ID && on.seen, `${tag} ${what}: Esc gives the focus back to its thread: ${JSON.stringify(on)}`);
    // the thread itself is deleted from another device: what was open about it goes, and nothing is sent
    await start(what);
    const before = await mine();
    const c = await card();
    await elsewhere('DELETE', ID, { sessionId: c.sessionId, sessionCreated: c.sessionCreated, force: true });
    await page.locator(OPEN[what].sel).waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
    check(!(await page.locator(OPEN[what].sel).count()) && (await mine()).length === before.length + 1, `${tag} ${what}: it closes when its thread is gone`);
  }
  await s.close();
}

// ---- the server did it and its answer was lost: the state shows it, and nothing says it failed; and what the list and
// an open menu offer follows the state (one failed read of the deleted list, a conversation that goes)
async function lostActions(view) {
  const desk = view === 'desk';
  const tag = `[${view} ${LANG} sin respuesta]`;
  const s = await session(view, { ignoreConsole: /ERR_FAILED|status of 50[03]/, expectOffline: true });
  const { page } = s;
  const F = L.forge;
  const ID = 'prog-reporte';
  const cardOf = async (id = ID) => (await apiState()).cards.find((c) => c.id === id);
  const deletedOf = async () => (await (await fetch(`${MOCK}/api/deleted`)).json()).items;
  const act = async (path, method, body) => { const c = await cardOf(); return fetch(`${MOCK}/api/cards/${ID}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: c.sessionId, sessionCreated: c.sessionCreated, ...body }) }); };
  const press = async (name) => { await openThreadMenu(page); await page.locator(`.cmpop [data-act="${name}"]`).click(); };
  const says = () => page.evaluate(() => document.querySelector('.toast.show')?.textContent ?? '');
  for (const [name, path, before, does, done, shows] of [
    ['pin', '', null, () => press('pin'), async () => (await cardOf()).pinned === true, null],
    ['rename', '', null, async () => { await press('rename'); await page.locator('.thead input.rename').fill('Informe'); await page.keyboard.press('Enter'); }, async () => (await cardOf()).name === 'Informe', async () => (await page.locator('.thead h1').textContent()) === 'Informe'],
    ['archive', '/end', null, () => press('archive'), async () => !!(await cardOf()).closedAt, async () => !(await page.locator(`.side .row[data-id="${ID}"]:not(.arch)`).count())],
    ['delete', '', null, async () => { await press('delete'); await page.locator('.cdlg .danger').click(); }, async () => !(await cardOf()), async () => (await page.locator('[data-deleted="programas"]').count()) === 1],
    ['restore', '/restore', () => act('', 'DELETE', { force: true }), async () => { await page.locator('[data-deleted="programas"]').click(); await page.locator('.drow button').click(); }, async () => !!(await cardOf()), async () => (await page.locator(`.side .row[data-id="${ID}"]`).count()) === 1],
    ['reopen', '/reopen', () => act('/end', 'POST', { force: true }), () => press('reopen'), async () => !(await cardOf()).closedAt, null],
  ]) {
    await page.goto('about:blank');
    await mock('/__mock/reset');
    await before?.();
    let calls = 0;
    const glob = `**/api/cards/${ID}${path}`;
    await page.route(glob, async (route) => {
      if (route.request().method() === 'GET') return route.continue();
      calls++;
      await route.fetch();
      return route.abort('failed');
    });
    await page.goto(`${WEB}/${name === 'restore' ? '#/' : `#/card/${ID}`}`);
    await page.waitForSelector(name === 'restore' ? '[data-deleted="programas"]' : `.thead[data-id="${ID}"]`);
    await does();
    await until(done, `${tag} ${name}: the server did it`);
    const heard = [];
    for (let i = 0; i < 16; i++) { const t = await says(); if (t) heard.push(t); await page.waitForTimeout(100); }
    check(calls === 1 && !heard.length, `${tag} ${name}: its answer was lost and the state shows it: nothing is said: ${calls} ${heard[0] ?? ''}`);
    if (shows) await until(shows, `${tag} ${name}: and it shows done`);
    await page.unroute(glob);
  }
  // the server stopped it and could not save it yet (503): it is done, so nothing is said; any other 503 did not do it
  for (const [name, path, done, no] of [
    ['archive', '/end', async () => !!(await cardOf()).closedAt, F.notDone.archive('Reporte')],
    ['delete', '', async () => !(await cardOf()), F.notDone.remove('Reporte')],
  ]) for (const stopped of [true, false]) {
    await page.goto('about:blank');
    await mock('/__mock/reset');
    const glob = `**/api/cards/${ID}${path}`;
    page.expectedStatus = 503;
    await page.route(glob, async (route) => {
      if (route.request().method() === 'GET') return route.continue();
      if (stopped) await route.fetch();
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: stopped ? 'stopped, but not saved yet' : 'request failed' }) });
    });
    await page.goto(`${WEB}/#/card/${ID}`);
    await page.waitForSelector(`.thead[data-id="${ID}"]`);
    await press(name);
    if (name === 'delete') await page.locator('.cdlg .danger').click();
    if (stopped) await until(done, `${tag} ${name}: stopped`);
    const heard = [];
    for (let i = 0; i < 16; i++) { const t = await says(); if (t) heard.push(t); await page.waitForTimeout(100); }
    if (stopped) check(!heard.length && !(await page.locator(`.side .row[data-id="${ID}"]:not(.arch)`).count()), `${tag} ${name}: stopped and not saved yet, nothing is said, and it shows done: ${heard[0] ?? ''}`);
    else check(!!heard[0]?.startsWith(no) && !(await done()), `${tag} ${name}: another 503 says that it was not done: ${heard[0] ?? '(nothing)'}`);
    await page.unroute(glob);
    page.expectedStatus = undefined;
  }
  // it never reached the server: it says nobody knows, never that it failed, and the list says what is true
  await page.goto('about:blank');
  await mock('/__mock/reset');
  await page.route(`**/api/cards/${ID}`, (route) => (route.request().method() === 'PATCH' ? route.abort('failed') : route.continue()));
  await page.goto(`${WEB}/#/card/${ID}`);
  await page.waitForSelector(`.thead[data-id="${ID}"]`);
  await press('pin');
  await page.waitForFunction(() => document.querySelector('.toast.show')?.textContent, null, { timeout: 12000 }).catch(() => {});
  check((await says()) === F.notDone.unknown('Reporte') && !(await cardOf()).pinned, `${tag} not confirmed: ${await says()}`);
  await s.shot('sin-respuesta-01-sin-confirmar', { withToast: true });
  await page.unroute(`**/api/cards/${ID}`);

  // the first read of the deleted list fails: the next change of the list reads it again
  await page.goto('about:blank');
  await mock('/__mock/reset');
  await act('', 'DELETE', { force: true });
  let reads = 0;
  page.expectedStatus = 500;
  await page.route('**/api/deleted', (route) => (++reads === 1 ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"no"}' }) : route.continue()));
  await page.goto(`${WEB}/#/`);
  await page.waitForSelector('.side .row[data-id]');
  await until(async () => reads === 1, `${tag} the deleted list is read`);
  check(!(await page.locator('[data-deleted]').count()) && (await deletedOf()).length === 1, `${tag} and that read failed`);
  await mock('/__mock/scenario', { patch: { id: 'prog-sync', name: 'Otro' } });
  await page.waitForSelector('[data-deleted="programas"]', { timeout: 5000 }).catch(() => {});
  check((await page.locator('[data-deleted="programas"]').count()) === 1, `${tag} with the next change Borrados is there (${reads} reads)`);
  await page.unroute('**/api/deleted');
  page.expectedStatus = undefined;

  // while its reads fail, twenty changes are not twenty reads: one at a time, each after a longer pause; a 403 is the last
  for (const [status, most] of [[500, 3], [403, 1]]) {
    await page.goto('about:blank');
    await mock('/__mock/reset');
    let n = 0, now = 0, together = 0;
    page.expectedStatus = status;
    await page.route('**/api/deleted', async (route) => {
      n++;
      together = Math.max(together, ++now);
      await new Promise((r) => setTimeout(r, 250));
      await route.fulfill({ status, contentType: 'application/json', body: '{"error":"no"}' }).catch(() => {});
      now--;
    });
    await page.goto(`${WEB}/#/`);
    await page.waitForSelector('.side .row[data-id]');
    await until(async () => n === 1, `${tag} ${status}: the deleted list is read`);
    for (let i = 0; i < 20; i++) { await mock('/__mock/scenario', { patch: { id: 'prog-sync', name: `Otro ${i}` } }); await page.waitForTimeout(150); }
    await page.waitForTimeout(400);
    check(n <= most && together === 1, `${tag} ${status}: twenty changes, ${n} reads, ${together} at a time`);
    // (one still being answered ends first)
    await page.goto('about:blank');
    await until(async () => now === 0, `${tag} ${status}: its last read ends`);
    await page.unroute('**/api/deleted');
    page.expectedStatus = undefined;
  }

  // one read that never answers is given up after 15 s, and the next one brings the list
  await page.goto('about:blank');
  await mock('/__mock/reset');
  await act('', 'DELETE', { force: true });
  let hung = 0;
  await page.route('**/api/deleted', (route) => (++hung === 1 ? undefined : route.continue()));
  await page.goto(`${WEB}/#/`);
  await page.waitForSelector('.side .row[data-id]');
  await until(async () => (await page.locator('[data-deleted="programas"]').count()) === 1, `${tag} a read that hangs does not stop the deleted list (${hung} reads)`, 22000);
  await page.unroute('**/api/deleted');

  // Cloudflare's own errors are no answer either: the server may have done it
  await page.goto('about:blank');
  await mock('/__mock/reset');
  page.expectedStatus = 522;
  await page.route(`**/api/cards/${ID}`, (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 522, contentType: 'text/html', body: '<h1>522</h1>' }) : route.continue()));
  await page.goto(`${WEB}/#/card/${ID}`);
  await page.waitForSelector(`.thead[data-id="${ID}"]`);
  await press('pin');
  await page.waitForFunction(() => document.querySelector('.toast.show')?.textContent, null, { timeout: 12000 }).catch(() => {});
  check((await says()) === F.notDone.unknown('Reporte'), `${tag} 522 is not a refusal: ${await says()}`);
  await page.unroute(`**/api/cards/${ID}`);
  page.expectedStatus = undefined;

  // an open menu whose thread loses its conversation: Reabrir goes, and nothing else comes to its place
  await page.goto('about:blank');
  await mock('/__mock/reset');
  await act('/end', 'POST', { force: true });
  await page.goto(`${WEB}/#/card/${ID}`);
  await page.waitForSelector(`.thead[data-id="${ID}"]`);
  await openThreadMenu(page);
  const items = () => page.evaluate(() => [...document.querySelectorAll('.cmpop [role="menuitem"]')].filter((x) => x.dataset.act !== 'reopen').map((x) => `${x.dataset.act} ${Math.round(x.getBoundingClientRect().top)}`).join());
  await page.locator('.cmpop [data-act="reopen"]').waitFor();
  const was = await items();
  await mock('/__mock/scenario', { patch: { id: ID, conversationKept: false } });
  await page.locator('.cmpop [data-act="reopen"]').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
  check(!(await page.locator('.cmpop [data-act="reopen"]').count()) && (await items()) === was, `${tag} Reabrir leaves the open menu, every other item in its place: ${await items()}`);
  await page.keyboard.press('Escape');
  await s.close();
}

// ---- a press is for the thread he pointed at, or for none: another client moves what he had just moved, a pointer that
// rests until the list goes on, the wheel
async function aimStays() {
  const tag = `[desk ${LANG} lo que apunta]`;
  const s = await session('desk');
  const { page } = s;
  const rowSel = (id) => `.side .row[data-id="${id}"]`;
  const row = (id) => page.locator(rowSel(id));
  const other = (id, body) => fetch(`${MOCK}/api/cards/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const acts = async () => (await log()).filter((e) => ['POST', 'PATCH', 'DELETE'].includes(e.method) && /^\/api\/cards\/[^/]+(\/(end|close|reopen|place))?$/.test(e.path)).map((e) => `${e.path.split('/').slice(3).join('/')}${'pinned' in e.body ? ` ${e.body.pinned}` : ''}`);
  const under = (x, y) => page.evaluate(([a, b]) => { const e = document.elementFromPoint(a, b); return `${e?.closest('.row')?.dataset.id} ${e?.closest('[data-act]')?.dataset.act}`; }, [x, y]);
  const open = async () => { await page.goto('about:blank'); await mock('/__mock/reset'); await page.goto(`${WEB}/#/inbox`); await row('prog-reporte').waitFor(); };
  const middle = async (l) => { const b = await l.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };

  // he pins a thread above, and 5.5 s later points at Archivar of another; a second client unpins the first
  await open();
  await row('prog-agenda').hover();
  await row('prog-agenda').locator('[data-act="pin"]').click();
  await page.mouse.move(655, 200);
  await page.waitForTimeout(5500);
  await row('prog-reporte').hover();
  const [x, y] = await middle(row('prog-reporte').locator('[data-act="archive"]'));
  await page.mouse.move(x, y);
  await other('prog-agenda', { pinned: false });
  await page.waitForTimeout(1000);
  check((await under(x, y)) === 'prog-reporte archive', `${tag} nothing moves under his pointer: ${await under(x, y)}`);
  await page.mouse.click(x, y);
  await until(async () => (await acts()).length === 3, `${tag} Archivar is sent`);
  check((await acts()).join() === 'prog-agenda true,prog-agenda false,prog-reporte/end', `${tag} and only the thread he pointed at is archived: ${await acts()}`);

  // his pointer rests until the list goes on, and another thread comes under it: a press, a right click or a drag do nothing
  await open();
  await row('prog-build').hover();
  const [px, py] = await middle(row('prog-build').locator('[data-act="archive"]'));
  await page.mouse.move(px, py);
  await mock('/__mock/scenario', { patch: { id: 'prog-queue', board: 'clientes' } });
  await until(async () => !(await under(px, py)).startsWith('prog-build '), `${tag} after a while the list goes on`, 25000);
  const now = await under(px, py);
  await page.waitForTimeout(400);
  await page.mouse.click(px, py);
  await page.mouse.click(px, py, { button: 'right' });
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(400);
  check(!(await acts()).length && !(await page.locator('.cmpop').count()) && page.url().endsWith('#/inbox'), `${tag} ${now} came under a still pointer: the press does nothing: ${await acts()} ${page.url()}`);
  // (that press says he is there: without moving, the next one counts once it has been there for half a second)
  await page.waitForTimeout(700);
  await page.mouse.click(px, py);
  await until(async () => (await acts()).join() === `${now.split(' ')[0]}/end`, `${tag} his second press counts, without moving: ${await acts()}`);
  await open();
  await row('prog-build').hover();
  await page.mouse.move(px, py);
  await mock('/__mock/scenario', { patch: { id: 'prog-queue', board: 'clientes' } });
  await until(async () => !(await under(px, py)).startsWith('prog-build '), `${tag} after a while the list goes on, again`, 25000);
  await page.mouse.move(px + 1, py);
  await page.mouse.click(px + 1, py);
  const id = now.split(' ')[0];
  await until(async () => (await acts()).join() === `${id}/end`, `${tag} he moves: now it is for ${id}: ${await acts()}`);

  // what he was over is gone (the empty Fijados, once he drops there) and he leaves in one move: the list is no longer held
  for (let i = 0; i < 5; i++) {
    await open();
    for (const c of (await apiState()).cards.filter((k) => k.pinned)) await other(c.id, { pinned: false });
    await page.mouse.move(700, 300);
    await until(async () => !(await page.locator('.fold[data-folder="pin"] .row').count()), `${tag} nothing is pinned`);
    await row('prog-queue').scrollIntoViewIfNeeded();
    const from = await row('prog-queue').boundingBox();
    const list = await page.locator('.side .list').boundingBox();
    await page.mouse.move(from.x + 70, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + 70, from.y + from.height / 2 - 8, { steps: 3 });
    await page.mouse.move(from.x + 70, list.y + 4, { steps: 10 });
    await until(async () => (await page.locator('.side .list').evaluate((el) => el.scrollTop)) === 0, `${tag} the list goes up to Fijados`);
    const zone = await page.locator('.fold[data-folder="pin"] .dropzone').boundingBox();
    await page.mouse.move(from.x + 70, zone.y + zone.height / 2, { steps: 3 });
    await page.locator('.dropline').waitFor();
    // (at once: with a frame in between, the browser still says that he left)
    await Promise.all([page.mouse.up(), page.mouse.move(700, 300)]);
    await until(async () => (await apiState()).cards.find((k) => k.id === 'prog-queue').pinned === true, `${tag} it is pinned`);
    await mock('/__mock/scenario', { patch: { id: 'prog-export', board: 'clientes' } });
    await until(async () => (await page.locator('.fold[data-folder="clientes"] .row[data-id="prog-export"]').count()) === 1, `${tag} dropped and gone in one move: what another device does shows (${i + 1})`, 2000);
  }

  // "Mostrar N más", and then "Archivados" is where it was: his next press there, without moving, is for it; the second
  // press of a double click is not
  for (const [how, count] of [['a press', 1], ['a double click', 2]]) {
    await open();
    const F = '.fold[data-folder="programas"] ';
    const more = page.locator(`${F}.more:not([data-archived])`);
    await more.scrollIntoViewIfNeeded();
    const [mx, my] = await middle(more);
    await page.mouse.move(mx, my);
    await page.mouse.click(mx, my);
    await until(async () => (await page.locator(`${F}.row`).count()) > 13, `${tag} ${how}: the rest shows`);
    // (once its rows are in their places, as when the list scrolls to it)
    await page.waitForFunction(() => !document.querySelector('.side .list').getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect?.target?.closest?.('.row') && a.effect.getComputedTiming().endTime < 5000));
    const y = await page.evaluate(([sel, top]) => { const t = document.querySelector(sel); const l = t.closest('.list'); const b = t.getBoundingClientRect(); l.scrollTop += b.top + b.height / 2 - top; const c = t.getBoundingClientRect(); return c.top + c.height / 2; }, [`${F}.more[data-archived]`, my]);
    check(Math.abs(y - my) < 4, `${tag} ${how}: (Archivados is under the pointer: ${Math.round(y)} ${Math.round(my)})`);
    // (a press counts for what has been there for half a second)
    if (count === 1) await page.waitForTimeout(600);
    await page.mouse.down({ clickCount: count });
    await page.mouse.up({ clickCount: count });
    await page.waitForTimeout(400);
    check((await page.locator(`${F}.row.arch`).count() > 0) === (count === 1), `${tag} ${how} there ${count === 1 ? 'opens' : 'does not open'} Archivados`);
  }

  // the menu key is for the row that has the focus, wherever the mouse rests
  await open();
  await row('prog-queue').hover();
  await row('prog-reporte').locator('a.t').focus();
  await page.keyboard.press('ContextMenu');
  await page.locator('.cmpop').waitFor({ timeout: 2000 }).catch(() => {});
  check((await page.locator('.cmpop').count()) === 1, `${tag} the menu key opens the menu with the mouse on another row`);
  if (await page.locator('.cmpop').count()) await page.locator('.cmpop [data-act="pin"]').click();
  await until(async () => (await acts()).join() === 'prog-reporte true', `${tag} and it is the menu of the row with the focus: ${await acts()}`);
  // also once the list went on under a mouse left there
  await open();
  await row('prog-build').hover();
  const [kx, ky] = await middle(row('prog-build').locator('a.t'));
  await page.mouse.move(kx, ky);
  await mock('/__mock/scenario', { patch: { id: 'prog-queue', board: 'clientes' } });
  await until(async () => !(await under(kx, ky)).startsWith('prog-build '), `${tag} the list goes on under the mouse`, 25000);
  await row('prog-reporte').locator('a.t').focus();
  await page.keyboard.press('ContextMenu');
  await page.locator('.cmpop').waitFor({ timeout: 2000 }).catch(() => {});
  check((await page.locator('.cmpop').count()) === 1, `${tag} the menu key opens it then too`);

  // his own wheel brings another thread under the pointer: that is the one he points at now
  await open();
  const [wx, wy] = await middle(row('prog-queue').locator('a.t'));
  await page.mouse.move(wx, wy);
  await page.mouse.wheel(0, 120);
  await until(async () => !(await under(wx, wy)).startsWith('prog-queue '), `${tag} the list scrolls`);
  await page.waitForTimeout(300);
  const seen = (await under(wx, wy)).split(' ')[0];
  await page.mouse.click(wx, wy);
  await until(async () => (await page.locator(`.thead[data-id="${seen}"]`).count()) === 1, `${tag} after his wheel, the press opens ${seen}`);
  await s.close();
}

// ---- nothing comes under his pointer in Para ti or in the search (src/components/listHold.ts): a question another device
// answers keeps its place, dimmed, until he leaves; what he does himself shows at once; and Para ti counts what he can act on
async function aimInbox() {
  const tag = `[desk ${LANG} lo que apunta, Para ti]`;
  const s = await session('desk');
  const { page } = s;
  const cards = async () => (await apiState()).cards;
  const asks = async (q) => (await cards()).find((c) => c.questions.some((x) => x.id === q));
  /** Another device answers it. */
  const elsewhere = async (...ids) => { for (const id of ids) { const c = await asks(id); await mock('/__mock/scenario', { patch: { id: c.id, questions: c.questions.filter((x) => x.id !== id) } }); } await page.waitForTimeout(400); };
  const posts = async () => (await log()).filter((e) => e.method === 'POST' && /^\/api\/(questions|cards)\/.*(answer|dismiss)$/.test(e.path)).map((e) => `${e.body.questionId ?? e.path.split('/')[3]} ${e.path.split('/').at(-1)}`);
  const middle = async (l) => { const b = await l.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
  const open = async (all, scenario = true) => {
    await page.goto('about:blank');
    await mock('/__mock/reset');
    if (scenario) await mock('/__mock/scenario', { cards: true });
    await page.goto(`${WEB}/#/inbox`);
    await page.waitForSelector('.dec');
    if (all) { await page.locator('.ptv [role="tab"]').nth(1).click(); await page.waitForSelector('.all .it'); }
  };
  const one = () => page.evaluate(() => document.querySelector('.dec')?.dataset.q);
  const badge = () => page.evaluate(() => Number(document.querySelector('[data-nav="inbox"] .cnt')?.textContent ?? 0));

  // Todas: the first question goes, and the row he points at opens the one it shows
  await open(true);
  const rows = await page.evaluate(() => [...document.querySelectorAll('.all .it[data-q]')].map((x) => x.dataset.q));
  let [x, y] = await middle(page.locator(`.all .it[data-q="${rows[1]}"]`));
  await page.mouse.move(x, y);
  const before = await badge();
  await elsewhere(rows[0]);
  check((await page.locator('.all .un.left').count()) === 1 && (await badge()) === before - 1 && (await page.locator('.ptv .oh .st').textContent()) === L.forge.decisionsN(before - 1), `${tag} the one that went keeps its place, dimmed, and no number counts it`);
  await s.shot('para-ti-quieta-01-todas');
  await page.mouse.click(x, y);
  await until(async () => (await one()) === rows[1], `${tag} his press opens the question he pointed at: ${await one()}`);
  check(!(await page.locator('.ptv .left').count()), `${tag} and what he did brings the list up to date`);

  // the same, and he leaves: the list goes on
  await open(true);
  await page.mouse.move(x, y);
  await elsewhere(rows[0]);
  await page.mouse.move(60, 450);
  await until(async () => !(await page.locator(`.all .it[data-q="${rows[0]}"]`).count()), `${tag} once he leaves, it goes`);

  // one by one: the question he reads is answered on another device; no button of the next one takes its place
  await open(false);
  const shown = await one();
  await page.locator('.dec .qskip').hover();
  await elsewhere(shown);
  check((await one()) === shown && (await page.locator('.dec.left').count()) === 1, `${tag} the question under his pointer does not change by itself: ${await one()}`);
  await s.shot('para-ti-quieta-02-una');
  await page.keyboard.press(L.yesKey.toLowerCase());
  await page.locator('.dec .qskip').click();
  await until(async () => (await one()) !== shown && !(await page.locator('.dec.left').count()), `${tag} Omitir goes on to the next`);
  // (Omitir again and again, without moving: his own steps are never held back)
  const second = await one();
  await page.waitForTimeout(600);
  const at = await middle(page.locator('.dec .qskip'));
  await page.mouse.move(...at);
  await page.mouse.click(...at);
  await until(async () => (await one()) !== second, `${tag} and to the one after it`);
  check(!(await posts()).length, `${tag} and nothing was answered: ${await posts()}`);

  // a press on a question that came under a pointer that was still does nothing
  await open(false);
  const other = await one();
  // (where the next one has its first answer)
  await page.locator('.dec .qskip').click();
  await until(async () => (await one()) !== other, `${tag} the next question shows`);
  const next = await one();
  const [px, py] = await middle(page.locator('.dec [data-opt]').first());
  await open(false);
  await page.mouse.move(px, py);
  await elsewhere(other);
  await until(async () => (await one()) !== other, `${tag} after a while the next question comes`, 25000);
  const under = () => page.evaluate(([a, b]) => { const e = document.elementFromPoint(a, b); return `${e?.closest('.dec')?.dataset.q} ${e?.closest('[data-opt]')?.dataset.opt}`; }, [px, py]);
  check((await under()) === `${next} o1`, `${tag} (its first answer is under him now: ${await under()})`);
  await page.mouse.click(px, py);
  await page.waitForTimeout(400);
  check(!(await posts()).length && !(await page.locator('.dec .qo.on, .dec [aria-pressed="true"], .dec [aria-checked="true"]').count()) && (await one()) === next, `${tag} a press on what came under a still pointer answers nothing: ${await posts()}`);
  await s.close();

  // the microphone, without moving: once to speak and once to stop, also after more than 15 s with the list changing behind
  const s3 = await session('desk', { initScript: `navigator.mediaDevices && (navigator.mediaDevices.getUserMedia = async () => { const c = new AudioContext(); const o = c.createOscillator(); const d = c.createMediaStreamDestination(); o.connect(d); o.start(); return d.stream; });` });
  const p3 = s3.page;
  await p3.route('**/api/dictation*', (route) => route.fulfill({ json: { text: 'dictado' } }));
  for (const long of [false, true]) {
    await p3.goto('about:blank');
    await mock('/__mock/reset');
    await mock('/__mock/scenario', { cards: true });
    await p3.goto(`${WEB}/#/inbox`);
    await p3.locator('.dec .qmic').waitFor();
    const said = await p3.evaluate(() => document.querySelector('.dec').dataset.q);
    await p3.waitForTimeout(700);
    const [mx, my] = await middle(p3.locator('.dec .qmic'));
    await p3.mouse.move(mx, my);
    await p3.mouse.click(mx, my);
    await p3.locator('.dec .qmic.on').waitFor();
    await p3.waitForTimeout(700);
    if (long) {
      const list = () => p3.evaluate(() => document.querySelector('.ptb').dataset.hold ?? 'free');
      const last = (await cards()).filter((k) => k.questions.length && !k.questions.some((q) => q.id === said)).at(-1);
      await mock('/__mock/scenario', { patch: { id: last.id, questions: [] } });
      await until(async () => (await list()) === 'free', `${tag} the list goes on after a while`, 25000);
      await mock('/__mock/scenario', { patch: { id: last.id, questions: last.questions } });
      await p3.waitForTimeout(700);
      check((await p3.locator('.dec .qmic.on').count()) === 1 && (await p3.evaluate(() => document.querySelector('.dec').dataset.q)) === said, `${tag} it still records, on the same question`);
    }
    await p3.mouse.click(mx, my);
    await until(async () => !(await p3.locator('.dec .qmic.on').count()), `${tag} the second press stops the recording${long ? ', after more than 15 s' : ''}`);
    await until(async () => (await p3.locator('.dec .qbox textarea').inputValue()).includes('dictado'), `${tag} and what he said is in the box`);
  }
  // he answers the last question and leaves the pointer there: another one that comes shows at once, a customer waiting or not
  for (const customer of [false, true]) {
    await p3.goto('about:blank');
    await mock('/__mock/reset');
    await mock('/__mock/scenario', { cards: true });
    for (const k of await cards()) if (k.questions.length) await mock('/__mock/scenario', { patch: { id: k.id, questions: k.id === 'prog-agenda' ? [{ id: 'q-last', text: '¿La última?', askedAt: new Date().toISOString(), via: 'board' }] : [] } });
    if (customer) await mock('/__mock/scenario', { patch: { id: 'customer-026', why: 'customer', seenAt: null, since: new Date().toISOString() } });
    await p3.goto(`${WEB}/#/inbox`);
    await p3.locator('.dec .yn.p').waitFor();
    const left = (await apiState()).inbox.filter((x) => !x.old && x.priority === 'decision').map((x) => x.id);
    check(left.join() === 'c:prog-agenda', `${tag} (only one decision is left: ${left})`);
    check((await p3.locator('.ntc').count() > 0) === customer, `${tag} (${customer ? 'a customer waits too' : 'nothing else asks'})`);
    await p3.locator('.dec .yn.p').click();
    await p3.locator('.dec').waitFor({ state: 'detached' });
    await p3.waitForTimeout(600);
    await mock('/__mock/scenario', { patch: { id: 'prog-export', questions: [{ id: 'q-new', text: '¿Otra?', askedAt: new Date().toISOString(), via: 'board' }] } });
    await until(async () => (await p3.locator('.dec[data-q="q-new"]').count()) === 1, `${tag} another question shows at once${customer ? ', with a customer waiting' : ''}`, 3000);
  }
  await s3.close();

  // after a long rest he goes on with the arrow key: he is there, and the answer under his pointer takes his press
  const p4 = (await session('desk')).page;
  const at4 = (x, y) => p4.evaluate(([a, b]) => { const e = document.elementFromPoint(a, b); return `${e?.closest('.dec')?.dataset.q} ${e?.closest('[data-opt]')?.dataset.opt}`; }, [x, y]);
  const free = () => until(async () => !(await p4.evaluate(() => document.querySelector('.ptb').dataset.hold)), `${tag} the list goes on after a while`, 25000);
  const fresh4 = async (...patches) => {
    await p4.goto('about:blank');
    await mock('/__mock/reset');
    await mock('/__mock/scenario', { cards: true });
    for (const patch of patches) await mock('/__mock/scenario', { patch });
    await p4.goto(`${WEB}/#/inbox`);
    await p4.waitForSelector('.dec');
    await p4.waitForTimeout(700);
  };
  await fresh4();
  await p4.mouse.move(px, py);
  await free();
  await p4.keyboard.press('ArrowRight');
  await until(async () => (await at4(px, py)) === `${next} o1`, `${tag} the arrow brings the next question under him`);
  await p4.waitForTimeout(700);
  await p4.mouse.click(px, py);
  await until(async () => (await p4.locator('.dec [data-opt="o1"][aria-checked="true"]').count()) === 1, `${tag} and its answer takes his press, without moving`);

  // Antiguas: a double click drops one, never the next one of the same thread that takes its place
  const longAgo = new Date(Date.now() - 9 * 86400000).toISOString();
  await fresh4({ id: 'prog-export', mockOld: true, questions: ['a', 'b', 'c'].map((x) => ({ id: `q-old-${x}`, text: `Vieja ${x}`, askedAt: longAgo, via: 'board' })) });
  await p4.locator('.ptv [role="tab"]').nth(1).click();
  await p4.locator('.g-old .tg').click();
  const drop = p4.locator('.g-old li[data-id="c:prog-export"] button');
  await drop.scrollIntoViewIfNeeded();
  await p4.waitForTimeout(600);
  await drop.dblclick({ delay: 20 });
  await p4.waitForTimeout(600);
  const dropped = (await log()).filter((e) => e.method === 'POST' && /^\/api\/questions\/q-old-.\/dismiss$/.test(e.path)).map((e) => e.path.split('/')[3]);
  check(dropped.length === 1, `${tag} a double click drops one old question: ${dropped}`);

  // Todas: another question of the same thread takes the row he pointed at, while he rests: his press does not open it
  await fresh4();
  await p4.locator('.ptv [role="tab"]').nth(1).click();
  const theirs = await asks('qn1');
  const rowOf = p4.locator('.all .it[data-q="qn1"]');
  const [rx, ry] = await middle(rowOf);
  await p4.mouse.move(rx, ry);
  // (once the list no longer waits for him: before that, the one that goes is dimmed in its place)
  await free();
  await mock('/__mock/scenario', { patch: { id: theirs.id, questions: [{ ...theirs.questions[0], id: 'q-in-place', text: 'Otra del mismo hilo' }] } });
  await until(async () => (await p4.evaluate(([a, b]) => document.elementFromPoint(a, b)?.closest('.it')?.dataset.q, [rx, ry])) === 'q-in-place', `${tag} another one of the same thread takes its row`, 25000);
  await p4.mouse.click(rx, ry);
  await p4.waitForTimeout(400);
  check((await p4.locator('.all').count()) === 1, `${tag} a press on it, without moving, does not open it`);
  await p4.context().close();

  // he answers, and leaves in one move while the button he pressed goes: Para ti is no longer held
  const p5 = (await session('desk')).page;
  for (let i = 0; i < 5; i++) {
    await p5.goto('about:blank');
    await mock('/__mock/reset');
    await mock('/__mock/scenario', { cards: true });
    await p5.goto(`${WEB}/#/inbox`);
    await p5.locator('.ptv [role="tab"]').nth(1).click();
    await p5.waitForSelector('.all .it');
    const ids = await p5.evaluate(() => [...document.querySelectorAll('.all .it[data-q]')].map((x) => x.dataset.q));
    // (a row he opens goes, and the question alone comes in its place)
    const [ax, ay] = await middle(p5.locator(`.all .it[data-q="${ids[0]}"]`));
    await p5.mouse.move(ax, ay);
    await p5.mouse.down();
    await Promise.all([p5.mouse.up(), p5.mouse.move(60, 450)]);
    await p5.waitForSelector('.dec');
    const now5 = await p5.evaluate(() => document.querySelector('.dec').dataset.q);
    const asker = await asks(now5);
    await mock('/__mock/scenario', { patch: { id: asker.id, questions: asker.questions.filter((q) => q.id !== now5) } });
    await until(async () => (await p5.evaluate(() => document.querySelector('.dec')?.dataset.q)) !== now5, `${tag} opened and gone in one move: what another device answers goes (${i + 1})`, 2000);
  }
  await p5.context().close();

  // the search: what works or rests goes to another place; the results do not, while he writes nothing else
  const s2 = await session('desk');
  const p2 = s2.page;
  await mock('/__mock/reset');
  await p2.goto(`${WEB}/#/inbox`);
  await p2.waitForSelector('.side .row[data-id]');
  const keys = () => p2.evaluate(() => [...document.querySelectorAll('.pi')].map((e) => e.dataset.key));
  for (const how of ['his click', 'Enter']) {
    await p2.keyboard.press('Control+k');
    await p2.waitForSelector('.pal');
    await p2.keyboard.type('mód');
    await until(async () => (await keys()).length > 4, `${tag} the search finds them`);
    const was = await keys();
    const pick = p2.locator('.pi').nth(3);
    const [a, b] = await middle(pick);
    await p2.mouse.move(a, b);
    await mock('/__mock/scenario', { patch: { id: was[1], closedAt: new Date().toISOString() } });
    await p2.waitForTimeout(400);
    check((await keys()).join() === was.join(), `${tag} ${how}: the results keep their places: ${await keys()}`);
    if (how === 'Enter') await p2.keyboard.press('Enter');
    else await p2.mouse.click(a, b);
    await until(async () => (await p2.locator(`.thead[data-id="${was[3]}"]`).count()) === 1, `${tag} ${how} opens ${was[3]}: ${await p2.evaluate(() => location.hash)}`);
    await mock('/__mock/reset');
  }

  // one question open and one answer on its way in the same thread: only the first counts
  await p2.goto('about:blank');
  await mock('/__mock/reset');
  await p2.goto(`${WEB}/#/inbox`);
  await p2.waitForSelector('.dec');
  const n = () => p2.evaluate(() => Number(document.querySelector('[data-nav="inbox"] .cnt')?.textContent ?? 0));
  const start = await n();
  const c = (await cards()).find((k) => k.questions.filter((q) => !q.answerPending).length === 1 && !k.closedAt && !k.questions[0].old && !k.customer);
  await mock('/__mock/scenario', { patch: { id: c.id, questions: [...c.questions, { ...c.questions[0], id: 'q-on-its-way', text: 'Otra', answerPending: true, pendingAnswer: { text: 'Si', optionIds: [], at: new Date().toISOString(), via: 'board' } }] } });
  await p2.waitForTimeout(600);
  check((await n()) === start, `${tag} an answer on its way is not one more to answer: ${start}, ${await n()}`);
  await s2.close();
}

// ---- an answer of his that may not have reached the session (`answerUncertain`, docs/ref-api.md): it says so where the
// question is (Para ti one by one and in Todas, its thread), with what he answered, Enviar otra vez and Deshacer; it is
// an open question in every number, and it goes by itself when the server confirms it
async function unsureAnswer(view, scheme) {
  const desk = view === 'desk';
  const tag = `[${view} ${scheme} ${LANG} respuesta sin confirmar]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const C = L.forge.card;
  const shot = (name) => s.shot(`${scheme}-sin-llegar-${name}`);
  const box = page.locator('.qsent.unsure');
  const cardOf = async (id) => (await apiState()).cards.find((c) => c.id === id);
  const count = () => page.evaluate(() => Number(document.querySelector('[data-nav="inbox"] .cnt, .tabs [data-tab="inbox"] .cnt')?.textContent ?? document.title.match(/\((\d+)\)/)?.[1] ?? 0));
  const posts = async (what) => (await log()).filter((e) => e.method === 'POST' && e.path.startsWith('/api/questions/') && e.path.endsWith(`/${what}`)).map((e) => ({ id: e.path.split('/')[3], body: e.body }));
  /** The server cannot say whether the answer to that card's question arrived. */
  const unsure = async (id, pick) => {
    const c = await cardOf(id);
    const q = c.questions.find(pick);
    const answer = q.options?.length ? { optionIds: [q.options[0].id], text: 'con cuidado' } : { text: tr('Sí'), optionIds: [] };
    const pendingAnswer = { ...answer, at: new Date().toISOString(), deliverAt: new Date(Date.now() - 1000).toISOString(), via: 'board', uncertain: true };
    await mock('/__mock/scenario', { patch: { id, questions: c.questions.map((x) => (x.id === q.id ? { ...x, answerPending: true, answerUncertain: true, pendingAnswer } : x)) } });
    return { q, answer, what: [q.options?.[0].label, answer.text].filter(Boolean).join(' — ') };
  };
  const [ID, Q] = ['prog-theme', 'qo1'];
  const pick = (q) => q.id === Q;
  const reset = async () => { await mock('/__mock/reset'); await mock('/__mock/scenario', { cards: true }); };
  const says = async (where, what) => {
    await box.waitFor({ timeout: 5000 }).catch(() => {});
    const text = (await box.count()) ? await box.innerText() : '(nothing)';
    check(text.includes(what) && text.includes(C.unsure) && (await box.locator('[data-act="resend"]').innerText()) === C.sendAgain && (await box.locator('[data-act="undo"]').innerText()) === C.undo, `${tag} ${where}: what he answered, that it may not have arrived, and his two ways on: ${text}`);
    check(!(await page.getByText(L.answerSending).count()), `${tag} ${where}: it never says it will get there`);
  };

  await reset();
  // it was open, he answered, and the server is not sure: still open in every number
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.dec, .ptv');
  const before = await count();
  const status = async () => (desk ? page.evaluate((id) => document.querySelector(`.side .row[data-id="${id}"]`)?.dataset.status, ID) : 'ask');
  const first = await unsure(ID, pick);
  await page.goto(`${WEB}/#/card/${ID}`);
  await says('its thread', first.what);
  check((await count()) === before && (await status()) === 'ask', `${tag} it counts as an open question: ${before} → ${await count()}, ${await status()}`);
  await noOverflow('an answer that may not have arrived');
  check(await box.locator('[data-act="undo"]').evaluate((b) => { const r = b.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.bottom - 2)?.closest('button') === b; }), `${tag} both buttons are in sight in its thread`);
  await shot('01-hilo');
  // (nothing else answers it meanwhile: no box, no other option)
  check(!(await page.locator(`[data-q="${Q}"] .qbox`).count()), `${tag} no second answer beside it`);
  await box.locator('[data-act="resend"]').click();
  await until(async () => (await posts('answer')).length === 1, `${tag} it is sent again`);
  const sent = (await posts('answer'))[0];
  check(sent.id === first.q.id && JSON.stringify(sent.body) === JSON.stringify({ optionIds: first.answer.optionIds, text: first.answer.text }), `${tag} the same answer to the same question: ${JSON.stringify(sent)}`);
  await until(async () => !(await box.count()) && (await count()) === before - 1, `${tag} it arrived: the question leaves, and the number goes down: ${await count()}`);

  // Deshacer: open again, with what he had chosen
  await page.goto('about:blank');
  await reset();
  const second = await unsure(ID, pick);
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent(`c:${ID}`)}`);
  await says('Para ti', second.what);
  await noOverflow('an answer that may not have arrived, in Para ti');
  await shot('02-para-ti');
  await box.locator('[data-act="undo"]').click();
  await until(async () => (await posts('undo')).length === 1 && !(await box.count()), `${tag} Deshacer takes it back`);
  await page.locator(`[data-q="${Q}"] .qbox textarea`).waitFor();
  check((await page.locator(`[data-q="${Q}"] .qbox textarea`).inputValue()) === second.answer.text && (await page.locator(`[data-q="${Q}"] [data-opt="${second.answer.optionIds[0]}"]`).getAttribute('aria-checked')) === 'true', `${tag} the question is open again with his answer in it`);
  check((await count()) === before && !(await posts('answer')).length, `${tag} still one of the open ones, and nothing was sent`);

  // confirmed by itself: it goes, whatever he was looking at
  await page.goto('about:blank');
  await reset();
  await unsure(ID, pick);
  await page.goto(`${WEB}/#/card/${ID}`);
  await box.waitFor();
  const c = await cardOf(ID);
  await mock('/__mock/scenario', { patch: { id: ID, questions: c.questions.filter((q) => !q.answerUncertain) } });
  await until(async () => !(await box.count()) && (await count()) === before - 1, `${tag} the server confirms it and it goes by itself`);
  check(!(await posts('answer')).length && !(await posts('undo')).length, `${tag} with nothing pressed`);

  // one he just answered here (it left his screen at once) comes back when the server cannot confirm it
  await page.goto('about:blank');
  await reset();
  await page.goto(`${WEB}/#/card/${ID}`);
  await page.locator(`[data-q="${Q}"] [data-opt="${second.answer.optionIds[0]}"]`).click();
  await mock('/__mock/scenario', { patch: { id: ID, turn: (await cardOf(ID)).turn } });
  const held = (await cardOf(ID)).questions;
  await page.locator(`[data-q="${Q}"] .qsend`).click();
  await until(async () => (await count()) === before - 1, `${tag} answered, it leaves`);
  await mock('/__mock/scenario', { patch: { id: ID, why: 'question', questions: held } });
  await unsure(ID, pick);
  await says('answered here', second.what);

  // one he answered here, and another device takes it back or reopens it: open again under the same id, here too and
  // without a reload, whether his page hears of his answer before that or after; and it stays open
  // (the check answers for the server: the sample's agent would take the answer and close the question again)
  for (const when of ['before', 'after']) {
    await page.goto('about:blank');
    await reset();
    const open = await cardOf(ID);
    const glob = `**/api/questions/${Q}/answer`;
    const without = () => mock('/__mock/scenario', { patch: { id: ID, questions: open.questions.filter((q) => q.id !== Q) } });
    const reopened = () => mock('/__mock/scenario', { patch: { id: ID, questions: open.questions, turn: open.turn, why: open.why } });
    const shows = page.locator(`[data-q="${Q}"] .qbox`);
    let reply = null;
    await page.route(glob, async (route) => {
      await without();
      if (when === 'after') await new Promise((r) => (reply = r));
      const at = new Date().toISOString();
      await route.fulfill({ json: { ok: true, pendingAnswer: { optionIds: second.answer.optionIds, text: '', at, deliverAt: at } } });
    });
    await page.goto(`${WEB}/#/card/${ID}`);
    await page.locator(`[data-q="${Q}"] [data-opt="${second.answer.optionIds[0]}"]`).click();
    await page.locator(`[data-q="${Q}"] .qsend`).click();
    await until(async () => !(await shows.count()) && (await count()) === before - 1, `${tag} answered, it leaves (${when})`);
    await page.waitForTimeout(400);
    await reopened();
    await until(async () => (await count()) === before, `${tag} reopened on another device, it counts again (${when}): ${await count()} of ${before}`, 3000);
    reply?.();
    await page.waitForTimeout(800);
    check((await shows.count()) === 1 && (await count()) === before, `${tag} reopened on another device, it is open here and stays so (his answer heard ${when}): ${await shows.count()}, ${await count()} of ${before}`);
    await page.unroute(glob);
  }

  // an answer the server refuses after a while: the question is there again, with what he wrote
  {
    await page.goto('about:blank');
    await reset();
    const glob = `**/api/questions/${Q}/answer`;
    page.expectedStatus = 503;
    await page.route(glob, async (route) => { await new Promise((r) => setTimeout(r, 900)); await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"no"}' }); });
    await page.goto(`${WEB}/#/card/${ID}`);
    const slow = page.locator(`[data-q="${Q}"] .qbox textarea`);
    await slow.fill('Lo que escribí');
    await page.locator(`[data-q="${Q}"] .qsend`).click();
    await page.waitForResponse((r) => r.status() === 503);
    await until(async () => (await slow.count()) === 1 && (await slow.inputValue()) === 'Lo que escribí' && (await count()) === before, `${tag} refused after a while, it is back with his words`, 3000);
    await page.unroute(glob);
    page.expectedStatus = undefined;
  }

  // the page of a question, on its own screen: while the server cannot confirm its answer it says so with the board's two
  // buttons, never "sent", also after a reload; sent again it arrives, and taken back it can be answered again
  for (const next of ['resend', 'undo']) {
    await page.goto('about:blank');
    await mock('/__mock/reset');
    const asks = (await apiState()).cards.find((c) => (c.questions ?? []).some((q) => q.id === 'q4'));
    const said = 'La primera: sí';
    const glob = '**/api/pages/q4/answers';
    const at = new Date().toISOString();
    await page.route(glob, async (route) => {
      await mock('/__mock/scenario', { patch: { id: asks.id, questions: asks.questions.map((q) => (q.id === 'q4' ? { ...q, answerPending: true, answerUncertain: true, pendingAnswer: { optionIds: [], text: said, at, deliverAt: at, via: 'board', uncertain: true } } : q)) } });
      await route.fulfill({ json: { ok: true } });
    });
    await page.goto(`${WEB}/#/pagina/q4`);
    await page.frameLocator('.pgscreen iframe').locator('h1').waitFor();
    const post = () => page.frames().find((f) => f.url().endsWith('/pages/q4')).evaluate((text) => {
      window.heard = [];
      addEventListener('message', (e) => e.source === parent && e.data?.type === 'forja-page-answered' && window.heard.push(e.data.ok));
      parent.postMessage({ type: 'forja-page-answer', text }, '*');
    }, said);
    await post();
    const bar = page.locator('.pgscreen .pgbar .ok');
    const sure = async (where) => {
      await until(async () => (await page.locator('.pgscreen .qsent.unsure').count()) === 1, `${tag} the page, ${where}: its answer may not have arrived`);
      const t = await page.locator('.pgscreen').innerText();
      check(t.includes(C.unsure) && t.includes(said) && !(await bar.count()) && (await box.locator('[data-act="resend"]').innerText()) === C.sendAgain && (await box.locator('[data-act="undo"]').innerText()) === C.undo, `${tag} the page, ${where}: the same as on the board, never "sent": ${t}`);
    };
    await sure('answered');
    await noOverflow('a page whose answer may not have arrived');
    await shot(`05-pagina-${next}`);
    if (next === 'resend') {
      await page.reload();
      await sure('after a reload');
      await box.locator('[data-act="resend"]').click();
      await until(async () => !(await box.count()) && (await bar.count()) === 1, `${tag} the page: sent again, it is answered`);
      check((await posts('answer')).some((x) => x.id === 'q4' && x.body.text === said), `${tag} the page: the same answer went again`);
    } else {
      await box.locator('[data-act="undo"]').click();
      await until(async () => !(await box.count()) && !(await bar.count()), `${tag} the page: taken back, it is open`);
      const heard = () => page.frames().find((f) => f.url().endsWith('/pages/q4')).evaluate(() => window.heard.join());
      await until(async () => (await heard()) === 'true,false', `${tag} the page hears that it can answer again`);
      await page.unroute(glob);
      await post();
      await until(async () => (await bar.innerText().catch(() => '')) === L.pageAnswered, `${tag} the page: answered again, it is sent`);
    }
    await page.unroute(glob);
  }
  await page.goto('about:blank');
  await reset();

  // he writes another answer (from a page that did not know yet) and the first one had arrived: the question closes with
  // that one, what he just wrote waits in the thread, never as sent, and goes as a message when he says so
  for (const where of ['para-ti', 'hilo']) {
    await page.goto('about:blank');
    await reset();
    const closes = (await cardOf(ID)).questions.filter((q) => q.id !== Q);
    const glob = `**/api/questions/${Q}/answer`;
    page.expectedStatus = 409;
    await page.route(glob, async (route) => {
      await mock('/__mock/scenario', { patch: { id: ID, questions: closes } });
      await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"already delivered"}' });
    });
    await page.goto(where === 'hilo' ? `${WEB}/#/card/${ID}` : `${WEB}/#/inbox/${encodeURIComponent(`c:${ID}`)}`);
    const other = 'Mejor otra cosa:\n  con su detalle';
    await page.locator(`[data-q="${Q}"] .qbox textarea`).fill(other);
    await page.locator(`[data-q="${Q}"] .qsend`).click();
    await page.waitForFunction((t) => document.querySelector('.toast.show')?.textContent.startsWith(t), C.firstArrivedToast, { timeout: 5000 }).catch(() => {});
    const toast = await page.locator('.toast').textContent();
    check(toast === `${C.firstArrivedToast}${C.seeUnsent}`, `${tag} ${where}: the first one did arrive, and this one was not sent: ${toast}`);
    await until(async () => !(await page.locator(`[data-q="${Q}"]`).count()) && (await count()) === before - 1, `${tag} ${where}: its question closes`);
    if (where === 'para-ti') await page.locator('.toast .tact').click();
    const line = page.locator('.cc .cnosent');
    await until(async () => (await line.count()) === 1, `${tag} ${where}: it waits in the thread`);
    const kept = `${await line.innerText()}\n${await page.locator('.ccb textarea').inputValue()}`;
    check(kept.includes(other) && kept.includes(C.firstArrived) && !(await page.getByText(C.sentChoice(other)).count()) && !(await page.locator('.ccol .cbk.k-user', { hasText: 'Mejor otra cosa' }).count()), `${tag} ${where}: his words whole, and nothing looks sent: ${JSON.stringify(kept)}`);
    await noOverflow(`${where}: what he wrote waits`);
    await shot(`04-ya-habia-llegado-${where}`);
    await page.reload();
    await until(async () => (await line.count()) === 1 && `${await line.innerText()}\n${await page.locator('.ccb textarea').inputValue()}`.includes(other), `${tag} ${where}: also after a reload`);
    check(!(await log()).some((e) => /\/api\/cards\/[^/]+\/send$/.test(e.path)), `${tag} ${where}: nothing was sent by itself`);
    await line.locator('[data-act="resend"]').click();
    await until(async () => (await log()).some((e) => e.path === `/api/cards/${ID}/send` && e.body.text === other) && !(await line.count()), `${tag} ${where}: he sends it, as a message`);
    await page.unroute(glob);
    page.expectedStatus = undefined;
  }

  // the same refusal while the first one is still on its way: it is not said to have arrived
  await page.goto('about:blank');
  await reset();
  {
    const c = await cardOf(ID);
    const glob = `**/api/questions/${Q}/answer`;
    page.expectedStatus = 409;
    await page.route(glob, async (route) => {
      await mock('/__mock/scenario', { patch: { id: ID, questions: c.questions.map((q) => (q.id === Q ? { ...q, answerPending: true, pendingAnswer: { optionIds: [q.options[0].id], text: '', at: new Date().toISOString(), deliverAt: new Date(Date.now() - 1000).toISOString(), via: 'board' } } : q)) } });
      await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"already delivered"}' });
    });
    await page.goto(`${WEB}/#/card/${ID}`);
    await page.locator(`[data-q="${Q}"] .qbox textarea`).fill('Mejor mañana');
    await page.locator(`[data-q="${Q}"] .qsend`).click();
    const line = page.locator('.cc .cnosent');
    await until(async () => (await line.count()) === 1, `${tag} on its way: what he wrote waits in the thread`);
    const kept = `${await line.innerText()}\n${await page.locator('.ccb textarea').inputValue()}`;
    check(kept.includes('Mejor mañana') && kept.includes(C.hadAnswer) && !kept.includes(C.firstArrived), `${tag} on its way: his words, and only what is known: ${JSON.stringify(kept)}`);
    await until(async () => (await page.locator('.toast').textContent()) === `${C.hadAnswerToast}${C.seeUnsent}`, `${tag} on its way: the notice says so too`);
    await page.unroute(glob);
  }

  // a page's answer that comes too late: the page hears why, and its text waits in the thread that asked
  await page.goto('about:blank');
  await mock('/__mock/reset');
  {
    const asks = (await apiState()).cards.find((c) => (c.questions ?? []).some((q) => q.id === 'q4'));
    const closes = asks.questions.filter((q) => q.id !== 'q4');
    await page.route('**/api/pages/q4/answers', async (route) => {
      await mock('/__mock/scenario', { patch: { id: asks.id, questions: closes } });
      // (from then on the server says the page's question is answered)
      await page.route('**/api/pages/q4', async (r) => r.fulfill({ json: { ...(await (await r.fetch()).json()), state: 'answered' } }));
      await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"already delivered"}' });
    });
    await page.goto(`${WEB}/#/pagina/q4`);
    await page.frameLocator('.pgscreen iframe').locator('h1').waitFor();
    const reply = await page.frames().find((f) => f.url().endsWith('/pages/q4')).evaluate(() => new Promise((resolve) => {
      window.stays = true;
      addEventListener('message', (e) => e.source === parent && e.data?.type === 'forja-page-answered' && resolve(e.data));
      parent.postMessage({ type: 'forja-page-answer', text: 'La primera: no', files: [{ file: new File(['x'], 'nota.txt') }] }, '*');
    }));
    check(reply.ok === false && reply.error === `${C.firstArrivedToast} ${C.filesLeft}`, `${tag} the page hears that the first answer arrived, and that its files stay there: ${JSON.stringify(reply)}`);
    await until(async () => (await page.locator('.pgscreen .pgbar .ok').count()) === 1, `${tag} the page says its question is closed`);
    check(await page.frames().find((f) => f.url().endsWith('/pages/q4'))?.evaluate(() => window.stays === true), `${tag} the page stays as he left it`);
    await page.goto(`${WEB}/#/card/${asks.id}`);
    const line = page.locator('.cc .cnosent');
    await until(async () => (await line.count()) === 1 && `${await line.innerText()}\n${await page.locator('.ccb textarea').inputValue()}`.includes('La primera: no'), `${tag} the page's answer waits in its thread`);
    check((await line.innerText()).includes(`${C.firstArrived} ${C.filesLeft}`), `${tag} and its line says that its files did not come: ${await line.innerText()}`);
    check(!(await log()).some((e) => /\/api\/cards\/[^/]+\/send$/.test(e.path)), `${tag} the page's answer: nothing was sent by itself`);
    await page.unroute('**/api/pages/q4/answers');
    await page.unroute('**/api/pages/q4');
    page.expectedStatus = undefined;
  }
  await page.goto('about:blank');
  await reset();

  // it may not have arrived, then it is on its way again, and then it is open (another device took it back): the page hears
  // that it can answer
  {
    await page.goto('about:blank');
    await mock('/__mock/reset');
    const asks = (await apiState()).cards.find((c) => (c.questions ?? []).some((q) => q.id === 'q4'));
    const at = new Date().toISOString();
    const is = (more) => mock('/__mock/scenario', { patch: { id: asks.id, questions: asks.questions.map((q) => (q.id === 'q4' ? { ...q, ...more } : q)) } });
    const pendingAnswer = { optionIds: [], text: 'sí', at, deliverAt: at, via: 'board' };
    await page.goto(`${WEB}/#/pagina/q4`);
    await page.frameLocator('.pgscreen iframe').locator('h1').waitFor();
    const frame = page.frames().find((f) => f.url().endsWith('/pages/q4'));
    await frame.evaluate(() => { window.heard = []; addEventListener('message', (e) => e.source === parent && e.data?.type === 'forja-page-answered' && window.heard.push(e.data.ok)); });
    await is({ answerPending: true, answerUncertain: true, pendingAnswer: { ...pendingAnswer, uncertain: true } });
    await until(async () => (await box.count()) === 1, `${tag} the page: it may not have arrived`);
    await is({ answerPending: true, pendingAnswer });
    await until(async () => !(await box.count()) && (await page.getByText(L.answerSending).count()) === 1, `${tag} the page: on its way again`);
    check((await frame.evaluate(() => window.heard.length)) === 0, `${tag} the page: it hears nothing while it is on its way`);
    await is({});
    await until(async () => (await frame.evaluate(() => window.heard.join())) === 'false', `${tag} the page: open again, it hears that it can answer`, 3000);
  }

  // a slow reading of the board, from before he answered, does not bring his question back
  {
    await page.goto('about:blank');
    await reset();
    const others = (await apiState()).cards.find((c) => c.id !== ID && !c.closedAt && c.kind === 'session' && (c.questions ?? []).some((q) => !q.page));
    await unsure(others.id, (q) => !q.page);
    await page.goto(`${WEB}/#/card/${others.id}`);
    await box.waitFor();
    let release = null;
    await page.route('**/api/state', async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      if (!release) await new Promise((r) => (release = r));
      await route.fulfill({ response, body });
    });
    await box.locator('[data-act="resend"]').click();
    await until(async () => !!release, `${tag} the board is being read`);
    await page.evaluate((id) => { location.hash = `#/card/${id}`; }, ID);
    await page.locator(`[data-q="${Q}"] [data-opt="${second.answer.optionIds[0]}"]`).click();
    await page.locator(`[data-q="${Q}"] .qsend`).click();
    await until(async () => !(await page.locator(`[data-q="${Q}"]`).count()) && !(await cardOf(ID)).questions.some(pick), `${tag} he answers another one meanwhile`);
    await page.waitForTimeout(500);
    const left = await count();
    // (what comes back from now on is seen, even for a moment)
    await page.evaluate((q) => { window.__back = 0; new MutationObserver(() => document.querySelector(`[data-q="${q}"]`) && window.__back++).observe(document.body, { subtree: true, childList: true }); }, Q);
    release();
    await page.waitForTimeout(800);
    check((await page.evaluate(() => window.__back)) === 0 && (await count()) === left, `${tag} the slow reading does not bring it back: ${await page.evaluate(() => window.__back)}, ${left} → ${await count()}`);
    await page.unroute('**/api/state');
  }

  // in Todas, inside a group of questions: the same, for a Sí
  await page.goto('about:blank');
  await mock('/__mock/reset');
  const own = (await cardOf(ID)).questions.find((q) => !q.page && !q.options?.length);
  const third = await unsure(ID, (q) => q.id === own.id);
  await page.goto(`${WEB}/#/inbox`);
  await page.locator('.ptv [role="tab"]').nth(1).click();
  await page.waitForSelector('.grp');
  await openGroups(page);
  await says('Todas', third.what);
  await noOverflow('an answer that may not have arrived, in Todas');
  await shot('03-todas');
  await box.locator('[data-act="resend"]').click();
  await until(async () => (await posts('answer')).length === 1 && !(await box.count()), `${tag} Todas: sent again, it leaves`);
  check(JSON.stringify((await posts('answer'))[0]) === JSON.stringify({ id: own.id, body: { text: third.answer.text } }), `${tag} Todas: the same Sí: ${JSON.stringify(await posts('answer'))}`);
  await s.close();
}
// ---- the same thread in two tabs: each keeps what the other could not send, and what he sees again is there once
async function twoTabs(view) {
  const tag = `[${view} ${LANG} dos pestañas]`;
  const CARD = 'prog-tablero';
  const URL_ = `/api/cards/${CARD}/send`;
  await mock('/__mock/reset');
  await mock('/__mock/conversation', { card: CARD, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });
  const s = await session(view, { ignoreConsole: /ERR_FAILED/, expectOffline: true });
  const a = s.page;
  const context = a.context();
  const box = (p) => p.locator('.ccb textarea');
  const line = (p) => p.locator('.cc .cnosent');
  const open = async (p) => { await p.goto(`${WEB}/#/card/${CARD}`); await box(p).waitFor(); await p.waitForSelector('.ccol .cbk.k-text'); };
  const sends = async () => (await log()).filter((e) => e.path === URL_).map((e) => e.body.text);
  const tab = async () => Object.assign(await context.newPage(), { touch: a.touch });
  const b = await tab();
  await open(a);
  await open(b);
  await a.route(`**${URL_}`, (r) => r.abort('failed'));
  await box(a).fill('primero');
  await submit(a, box(a));
  await until(async () => (await line(a).count()) === 1, `${tag} it did not go`);
  await until(async () => (await line(b).count()) === 1 && (await line(b).innerText()).includes('primero'), `${tag} the other tab shows it too`);
  await box(b).fill('segundo');
  await submit(b, box(b));
  await until(async () => (await sends()).join() === 'segundo', `${tag} the other one sends its own`);
  check((await line(a).count()) === 1 && (await box(a).inputValue()) === 'primero', `${tag} the first tab still has what it could not send`);
  await s.shot('dos-pestanas');
  // what he writes and does not send, too: one tab emptying its box does not empty the other's
  await box(b).fill('borrador');
  await box(b).fill('');
  await a.close();
  await b.close();
  const c = await tab();
  await open(c);
  await until(async () => (await box(c).inputValue()) === 'primero' && (await line(c).count()) === 1, `${tag} opened again, it is there once: ${await box(c).inputValue()} ${await line(c).allInnerTexts()}`);
  // two tabs show it: sent from one, it leaves the other, and it arrives once
  const d = await tab();
  await open(d);
  await until(async () => (await line(d).count()) === 1, `${tag} and in one more tab`);
  await line(c).locator('[data-act="resend"]').click();
  await until(async () => (await sends()).join() === 'segundo,primero', `${tag} it is sent once: ${await sends()}`);
  await until(async () => !(await line(d).count()) && !(await line(c).count()) && (await box(d).inputValue()) === '' && !(await outboxOf(d, CARD)).length, `${tag} and nothing of it is left in either: ${await line(d).allInnerTexts()} ${await box(d).inputValue()}`, 15000);
  await context.close();

  // a tab that was sending is frozen (it answers nobody, and its message can still arrive): the other one never says that it
  // was not sent, and warns when he edits it
  // (in a browser of its own: one takes only so many connections to a server)
  await mock('/__mock/reset');
  await mock('/__mock/conversation', { card: CARD, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });
  const s2 = await session(view, { ignoreConsole: /ERR_FAILED/, expectOffline: true });
  const f = s2.page;
  await open(f);
  await f.route(`**${URL_}`, () => {});
  await box(f).fill('tercero');
  await submit(f, box(f));
  await until(async () => (await f.locator('.ccol .cbk.pend').count()) === 1, `${tag} a third one is on its way`);
  const life = await f.context().newCDPSession(f);
  // (stopped by the debugger: what a frozen tab is for the others)
  await life.send('Debugger.enable');
  const stopped = new Promise((r) => life.once('Debugger.paused', r));
  await life.send('Debugger.pause');
  await stopped;
  const g = Object.assign(await f.context().newPage(), { touch: f.touch });
  await open(g);
  const its = g.locator('.cc .cnosent', { hasText: L.chat.sendUnknown });
  await until(async () => (await its.count()) === 1, `${tag} its tab is frozen: it may have arrived: ${await line(g).allInnerTexts()}`);
  await g.waitForTimeout(2500);
  check((await its.count()) === 1 && !(await g.getByText(L.chat.sendNot, { exact: true }).count()), `${tag} and still, after the server says that it does not have it: ${await line(g).allInnerTexts()}`);
  if ((await box(g).inputValue()) === 'tercero') {
    await box(g).press('End');
    await box(g).pressSequentially('!');
    check((await line(g).allInnerTexts()).some((x) => x.includes(L.chat.sendEdited)), `${tag} edited, it warns that the first may arrive: ${await line(g).allInnerTexts()}`);
    await box(g).fill('');
  } else check(false, `${tag} it is in the box: ${await box(g).inputValue()}`);
  await life.send('Debugger.disable');
  await f.context().close();
}

// ---- the list never moves under his pointer or his finger: while he points at a row's Archivar, rows above it change
// folder, are pinned, archived or deleted elsewhere and new ones arrive, and the button he is about to press is still
// that thread's; what left waits in its place, dimmed, and takes no press; it all settles when the pointer leaves
async function stillUnderHim(view, scheme) {
  await mock('/__mock/reset');
  const desk = view === 'desk';
  const tag = `[${view} ${scheme} ${LANG} la lista quieta]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page } = s;
  const rowSel = (id) => `.side .row[data-id="${id}"]`;
  const state = (id, patch) => mock('/__mock/scenario', { patch: { id, ...patch } });
  const cardOf = async (id) => (await apiState()).cards.find((c) => c.id === id);
  const elsewhere = async (method, id, body) => { const c = await cardOf(id); return fetch(`${MOCK}/api/cards/${id}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: c.sessionId, sessionCreated: c.sessionCreated, ...body }) }); };
  const folderOf = (id) => page.evaluate((sel) => document.querySelector(sel)?.closest('.fold')?.dataset.folder ?? null, rowSel(id));
  const rows = () => page.evaluate(() => [...document.querySelectorAll('.side .row[data-id]')].map((r) => r.dataset.id));
  const sent = async () => (await log()).filter((e) => /\/api\/cards\/[^/]+\/(end|close)$/.test(e.path)).map((e) => e.path.split('/')[3]);
  const TARGET = 'prog-build';
  await page.goto(`${WEB}/${desk ? '#/inbox' : '#/'}`);
  await page.locator(rowSel(TARGET)).waitFor();
  if (desk) {
    await page.locator(rowSel(TARGET)).hover();
    const button = page.locator(`${rowSel(TARGET)} [data-act="archive"]`);
    await button.hover();
    const box = await button.boundingBox();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const under = () => page.evaluate(([px, py]) => { const el = document.elementFromPoint(px, py); return `${el?.closest('.row')?.dataset.id} ${el?.closest('[data-act]')?.dataset.act}`; }, [x, y]);
    const mark = (id) => page.evaluate((sel) => document.querySelector(`${sel} > .g, ${sel} > .ago`)?.outerHTML ?? '', rowSel(id));
    const first = await rows();
    const agenda = await mark('prog-agenda');
    const same = async (what, id) => {
      // (a mark that changes on another row says the state that brings the move is drawn)
      await until(async () => (await mark('prog-agenda')) !== agenda || what !== 'folder', `${tag} marks go on changing in place`);
      await page.waitForTimeout(500);
      check((await under()) === `${TARGET} archive` && (await rows()).join() === first.join(), `${tag} ${what}: the same button under the pointer, every row in its place: ${await under()} ${(await rows()).filter((r, i) => r !== first[i]).slice(0, 4)}`);
      if (id) check(await page.evaluate((sel) => { const r = document.querySelector(sel); return !!r?.classList.contains('left') && r.inert && Number(getComputedStyle(r).opacity) < 0.6; }, rowSel(id)), `${tag} ${what}: the row that left waits there, dimmed`);
    };
    await state('prog-agenda', { agentState: 'busy', turn: 'working', why: null, workingSince: new Date().toISOString(), activity: { state: 'turn' } });
    await state('prog-queue', { board: 'clientes' });
    await same('folder', 'prog-queue');
    await elsewhere('PATCH', 'prog-export', { pinned: true });
    await same('pinned elsewhere', 'prog-export');
    await state('prog-compare', { closedAt: new Date().toISOString() });
    await same('archived elsewhere', 'prog-compare');
    await elsewhere('DELETE', 'prog-login', { force: true });
    await same('deleted elsewhere', 'prog-login');
    await fetch(`${MOCK}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'prog-nuevo', task: '', agent: 'claude', model: 'claude-opus-5-5', account: 'auto', board: 'programas' }) });
    await same('a new one');
    await s.shot(`${scheme}-quieta-01-apuntando`);
    // a row that left takes no press
    const gone = await page.locator(rowSel('prog-queue')).boundingBox();
    await page.mouse.click(gone.x + 60, gone.y + gone.height / 2);
    check(!(await page.evaluate(() => location.hash)).includes('prog-queue'), `${tag} a dimmed row does not open`);
    // Archivar, pressed twice: that thread, once, and it dims where it was
    await page.mouse.move(x, y);
    await page.mouse.dblclick(x, y);
    await until(async () => (await sent()).length > 0, `${tag} Archivar is sent`);
    await page.waitForTimeout(500);
    check((await sent()).join() === TARGET && (await rows()).join() === first.join(), `${tag} only the thread he pressed is archived, and nothing slides in its place: ${await sent()}`);
    check(await page.evaluate((sel) => document.querySelector(sel).classList.contains('left'), rowSel(TARGET)), `${tag} his own archived row dims at once`);
    // the pointer leaves: everything goes where it belongs
    await page.mouse.move(900, 450);
    await until(async () => (await folderOf('prog-queue')) === 'clientes' && (await folderOf('prog-export')) === 'pin' && !(await page.locator(`${rowSel(TARGET)}, ${rowSel('prog-compare')}, ${rowSel('prog-login')}`).count()) && (await page.locator(rowSel('prog-nuevo')).count()) === 1 && !(await page.locator('.side .row.left').count()), `${tag} once the pointer leaves, the list is as it is now`);
    await s.shot(`${scheme}-quieta-02-al-salir`);
    // what he moves himself goes at once
    await page.locator(rowSel('prog-reporte')).hover();
    await page.locator(`${rowSel('prog-reporte')} [data-act="pin"]`).click();
    await until(async () => (await folderOf('prog-reporte')) === 'pin', `${tag} his own pin shows at once`);
    // archived right after: it keeps its place, dimmed, like any other
    await page.locator(rowSel('prog-reporte')).hover();
    await page.locator(`${rowSel('prog-reporte')} [data-act="archive"]`).click();
    await until(async () => (await sent()).includes('prog-reporte') && (await folderOf('prog-reporte')) === 'pin' && (await page.locator(`${rowSel('prog-reporte')}.left`).count()) === 1, `${tag} archived right after its pin, it dims where it is`);
    // a pointer left there for long does not keep new things from him
    await page.mouse.move(x, y);
    await state('prog-theme', { board: 'clientes' });
    await page.waitForTimeout(1000);
    check((await folderOf('prog-theme')) === 'programas', `${tag} it waits while the pointer is there`);
    await until(async () => (await folderOf('prog-theme')) === 'clientes', `${tag} a resting pointer lets the list go on`, 20000);
  } else {
    // a finger: from its touch to its tap nothing moves
    const cdp = await page.context().newCDPSession(page);
    await page.waitForTimeout(600);
    const box = await page.locator(rowSel(TARGET)).boundingBox();
    const point = { x: Math.round(box.x + 80), y: Math.round(box.y + box.height / 2) };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    const at = Date.now();
    await Promise.all([state('prog-queue', { board: 'clientes' }), state('prog-export', { closedAt: new Date().toISOString() })]);
    // (under the long press that starts a drag)
    await page.waitForTimeout(Math.max(0, 250 - (Date.now() - at)));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await until(async () => (await page.evaluate(() => location.hash)).startsWith('#/card/'), `${tag} the tap opens a thread`);
    check((await page.evaluate(() => location.hash)) === `#/card/${TARGET}`, `${tag} the tap opens the thread he touched: ${await page.evaluate(() => location.hash)}`);
    await page.goto(`${WEB}/#/`);
    await until(async () => (await folderOf('prog-queue')) === 'clientes', `${tag} and then the list goes on`);
  }
  await s.close();
}

// ---- messages a switch between Claude and Codex could not hand over (`held` in the status): each is a line of its own,
// like any unsent one, with Enviar and Descartar; none is said to be read later, and none stops what he writes
async function heldLines(view, scheme) {
  const tag = `[${view} ${scheme} ${LANG} de vuelta tras el cambio]`;
  const T = L.chat;
  const CARD = 'prog-tablero';
  const s = await session(view, { ignoreConsole: /ERR_FAILED|status of (404|409)/, context: { colorScheme: scheme }, expectOffline: true });
  const { page, noOverflow } = s;
  const box = (p = page) => p.locator('.ccb textarea');
  const line = (id, p = page) => p.locator(`.cc .cnosent.own[data-key="${id}"]`);
  const posts = async () => (await log()).filter((e) => e.path === `/api/cards/${CARD}/held`).map((e) => `${e.body.id} ${e.body.action}${e.body.again ? ' again' : ''}`);
  const mine = (t, p = page) => p.evaluate((x) => [...document.querySelectorAll('.ccol .cbk.k-user:not(.pend)')].filter((b) => b.querySelector('.cut')?.textContent.trim() === x).length, t);
  const A = { id: 'held-line-a', text: 'Antes del cambio:\n  revisa el menú', state: 'not_sent', at: new Date().toISOString() };
  const B = { id: 'held-line-b', text: 'Y luego los colores', state: 'uncertain', at: new Date().toISOString() };
  const status = (patch) => mock('/__mock/conversation', { card: CARD, status: patch });
  const open = async (held, p = page) => {
    await p.goto('about:blank');
    await mock('/__mock/reset');
    await status({ working: null, phase: 'idle', screen: { kind: 'composer' }, held });
    await p.goto(`${WEB}/#/card/${CARD}`);
    await box(p).waitFor();
    await p.waitForSelector('.ccol .cbk.k-text');
  };
  const queueSays = () => page.locator('.ccol .cbk.pend').count();

  // both show, the oldest first, with what is known of each and its two buttons
  await open([A, B]);
  await until(async () => (await line(A.id).count()) === 1 && (await line(B.id).count()) === 1, `${tag} each has its line`);
  const [a, b] = [await line(A.id).innerText(), await line(B.id).innerText()];
  check(a.includes(A.text) && a.includes(T.heldNotSent) && b.includes(B.text) && b.includes(T.heldUncertain), `${tag} its words and what is known: ${JSON.stringify([a, b])}`);
  check((await page.locator('.cc .cnosent.own').evaluateAll((x) => x.map((y) => y.dataset.key).join())) === `${A.id},${B.id}` && !(await queueSays()), `${tag} in order, and none waits to be read`);
  check((await line(A.id).locator('[data-act="resend"]').innerText()) === L.forge.card.send && (await line(A.id).locator('[data-act="discard"]').getAttribute('aria-label')) === T.sendDiscard && (await line(B.id).locator('[data-act="resend"]').innerText()) === T.sendAnyway, `${tag} Enviar and Descartar`);
  await noOverflow('lines given back');
  await s.shot(`${scheme}-de-vuelta-01`);
  // he writes and sends another thing meanwhile
  await box().fill('Otra cosa');
  await submit(page, box());
  await until(async () => (await mine('Otra cosa')) === 1, `${tag} what he writes goes`);
  check((await line(A.id).count()) === 1 && (await line(B.id).count()) === 1 && !(await posts()).length, `${tag} and the lines stay, unsent`);

  // Enviar: it goes once, and its line goes
  await line(A.id).locator('[data-act="resend"]').dblclick();
  await until(async () => !(await line(A.id).count()), `${tag} sent, its line goes`);
  await until(async () => (await mine(A.text)) === 1 || (await mine(A.text.replace('  ', ' '))) === 1, `${tag} and it is in the conversation`, 20000);
  check((await posts()).join() === `${A.id} send`, `${tag} one press, one send: ${await posts()}`);
  // Descartar
  await line(B.id).locator('[data-act="discard"]').click();
  await until(async () => !(await line(B.id).count()) && (await posts()).at(-1) === `${B.id} discard`, `${tag} discarded, its line goes`);
  await page.waitForTimeout(400);
  check(!(await mine(B.text)) && !(await page.locator('.cc .cnosent').count()), `${tag} and it was not sent`);

  // refused: the line stays and says why; and the next press sends it
  await open([A]);
  await line(A.id).waitFor();
  const glob = `**/api/cards/${CARD}/held`;
  page.expectedStatus = 409;
  await page.route(glob, (r) => r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"screen blocked"}' }));
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => (await line(A.id).innerText()).includes(T.sendRefused), `${tag} refused, it stays and says why: ${await line(A.id).innerText()}`);
  await s.shot(`${scheme}-de-vuelta-02-rechazado`);
  page.expectedStatus = undefined;
  // without an answer nobody knows, and it says so
  await page.unroute(glob);
  await page.route(glob, (r) => r.abort('failed'));
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => (await line(A.id).innerText()).includes(T.sendUnknown), `${tag} no answer, it may have arrived: ${await line(A.id).innerText()}`);
  await page.unroute(glob);
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => !(await line(A.id).count()), `${tag} and then it goes`);

  // the server doubts it at his press, before its status says so: nothing goes, and now it asks for "de todos modos"
  await open([A]);
  await line(A.id).waitFor();
  page.expectedStatus = 409;
  let doubts = 1;
  await page.route(glob, (r) => (doubts-- > 0 ? r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"may have arrived"}' }) : r.continue()));
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => (await line(A.id).innerText()).includes(T.heldUncertain) && (await line(A.id).locator('[data-act="resend"]').innerText()) === T.sendAnyway, `${tag} it may have arrived, and it says that it could arrive twice: ${await line(A.id).innerText()}`);
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => !(await line(A.id).count()) && (await posts()).join() === `${A.id} send again`, `${tag} sent anyway, it goes again: ${await posts()}`);
  await page.unroute(glob);
  // the same when the server cannot confirm the send itself
  await open([A]);
  await line(A.id).waitFor();
  let unsureNow = true;
  await page.route(glob, (r) => (unsureNow ? ((unsureNow = false), r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"delivery uncertain"}' })) : r.continue()));
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => (await line(A.id).innerText()).includes(T.heldUncertain) && (await line(A.id).locator('[data-act="resend"]').innerText()) === T.sendAnyway, `${tag} not confirmed: the warning, and "de todos modos": ${await line(A.id).innerText()}`);
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => (await posts()).join() === `${A.id} send again`, `${tag} and it goes only as "again": ${await posts()}`);
  await page.unroute(glob);
  // over is over: with the live connection down the status still lists it, also when he comes back to the thread
  for (const [how, answer] of [['sent', { status: 200, body: '{"ok":true}' }], ['gone', { status: 404, body: '{"error":"not held"}' }]]) {
    const E = { ...A, id: `held-line-${how}` };
    page.expectedStatus = 404;
    await open([E]);
    await line(E.id).waitFor();
    await page.route(glob, (r) => r.fulfill({ ...answer, contentType: 'application/json' }));
    await line(E.id).locator('[data-act="resend"]').click();
    await until(async () => !(await line(E.id).count()), `${tag} ${how}: its line goes`);
    await page.waitForTimeout(5600);
    check(!(await line(E.id).count()), `${tag} ${how}: and it does not come back, though the status still lists it`);
    await page.evaluate(() => { location.hash = '#/card/prog-reporte'; });
    await page.waitForSelector('.thead[data-id="prog-reporte"]');
    await page.evaluate((id) => { location.hash = `#/card/${id}`; }, CARD);
    await page.waitForSelector(`.thead[data-id="${CARD}"]`);
    await page.waitForSelector('.ccol .cbk.k-text');
    await page.waitForTimeout(500);
    check(!(await line(E.id).count()), `${tag} ${how}: nor when he opens the thread again`);
    await page.unroute(glob);
    page.expectedStatus = 409;
  }
  // many of them scroll in their own box, and what he writes in stays in sight
  await open(Array.from({ length: 14 }, (_, i) => ({ ...A, id: `held-line-many-${i}`, text: `Mensaje ${i + 1}\n${'con varias palabras '.repeat(6)}` })));
  await until(async () => (await page.locator('.cc .cnosent.own').count()) === 14, `${tag} fourteen lines`);
  const seen = await page.evaluate(() => { const b = document.querySelector('.ccb').getBoundingClientRect(); const l = document.querySelector('.cunsent'); const c = document.querySelector('.cmain, .ccol')?.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), high: innerHeight, scrolls: !!l && l.scrollHeight > l.clientHeight + 40, reading: Math.round(c?.height ?? 0) }; });
  check(seen.top > 0 && seen.bottom <= seen.high && seen.scrolls && seen.reading > 120, `${tag} the box stays in sight with fourteen of them: ${JSON.stringify(seen)}`);
  const lastOne = line('held-line-many-13').locator('[data-act="discard"]');
  await lastOne.scrollIntoViewIfNeeded();
  await s.shot(`${scheme}-de-vuelta-04-muchos`);
  await lastOne.click();
  await until(async () => (await page.locator('.cc .cnosent.own').count()) === 13, `${tag} and the last one can be reached`);
  // Descartar while another device sends it: it stays, and he is told
  await open([B]);
  await line(B.id).waitFor();
  await page.route(glob, (r) => r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"sending"}' }));
  await line(B.id).locator('[data-act="discard"]').click();
  await until(async () => (await page.locator('.toast.show').textContent().catch(() => '')) === T.heldSending && (await line(B.id).count()) === 1, `${tag} it is being sent: it is not discarded`);
  await page.unroute(glob);
  page.expectedStatus = undefined;
  await line(B.id).locator('[data-act="resend"]').click();
  await until(async () => !(await line(B.id).count()) && (await posts()).join() === `${B.id} send again`, `${tag} one that may have arrived goes with "again": ${await posts()}`);
  // asleep, and it does not wake up: the line stays, and nobody says that it may have arrived
  await open([A]);
  await line(A.id).waitFor();
  const card = (await apiState()).cards.find((c) => c.id === CARD);
  await mock('/__mock/scenario', { patch: { id: CARD, session: null, agentState: 'gone', asleep: true, canWake: true } });
  page.expectedStatus = 502;
  await page.route(`**/api/cards/${CARD}/wake`, (r) => r.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"agent did not start"}' }));
  await page.waitForTimeout(500);
  await line(A.id).locator('[data-act="resend"]').click();
  await until(async () => (await line(A.id).innerText()).includes(T.wakeFailed) && !(await posts()).length, `${tag} it did not wake up: nothing went, and it says so: ${await line(A.id).innerText()}`);
  await page.unroute(`**/api/cards/${CARD}/wake`);
  page.expectedStatus = undefined;
  await mock('/__mock/scenario', { patch: { id: CARD, session: card.session, agentState: card.agentState, asleep: false } });
  // written by another session, with a file: it says who, and names the file
  const D = { id: 'held-line-d', text: 'Ya quedó la revisión', state: 'not_sent', at: new Date().toISOString(), from: 'reviewer', files: ['informe.pdf'] };
  await open([D]);
  await line(D.id).waitFor();
  const d = await line(D.id).innerText();
  check([T.fromSession('reviewer'), D.text, 'informe.pdf', T.heldNotSent].every((x) => d.includes(x)), `${tag} who wrote it and its file: ${JSON.stringify(d)}`);
  await noOverflow('a line of another session');
  await s.shot(`${scheme}-de-vuelta-03-de-otra`);
  await line(D.id).locator('[data-act="resend"]').click();
  await until(async () => !(await line(D.id).count()), `${tag} and it goes too`);

  // one that may have arrived leaves by itself once the session's record shows it
  await open([B]);
  await line(B.id).waitFor();
  await mock('/__mock/conversation', { card: CARD, append: [{ k: 'user', text: B.text }], status: { held: undefined } });
  await status({ held: null });
  await until(async () => !(await line(B.id).count()) && (await mine(B.text)) === 1, `${tag} confirmed, it goes by itself`);
  check(!(await posts()).length, `${tag} with nothing sent`);

  // sent from this page while it worked, and given back by a switch: its bubble no longer says it will be read
  await open(undefined);
  await status({ working: { verb: 'Working', elapsedMs: 0, tokens: 0 }, phase: 'running', screen: { kind: 'running' } });
  await page.waitForSelector('.ccol .cbk.k-work[data-running="1"]');
  await box().fill(B.text);
  await submit(page, box());
  await until(async () => (await queueSays()) === 1, `${tag} it waits for the session's next step`);
  await status({ queued: [], queuedCount: 0, held: [{ ...B, state: 'not_sent' }] });
  await until(async () => (await line(B.id).count()) === 1 && !(await queueSays()), `${tag} given back, only its line is left`);

  // two tabs press Enviar at once: it goes once, and leaves both
  if (scheme === 'light') {
    // (the second one can hear that it is gone)
    page.expectedStatus = 404;
    const two = Object.assign(await page.context().newPage(), { touch: page.touch });
    await open([A]);
    await two.goto(`${WEB}/#/card/${CARD}`);
    await Promise.all([line(A.id).waitFor(), line(A.id, two).waitFor()]);
    await Promise.all([line(A.id).locator('[data-act="resend"]').click(), line(A.id, two).locator('[data-act="resend"]').click()]);
    await until(async () => !(await line(A.id).count()) && !(await line(A.id, two).count()), `${tag} pressed in two tabs, it leaves both`);
    await page.waitForTimeout(1500);
    const n = (await (await fetch(`${MOCK}/api/cards/${CARD}/conversation`)).json()).events.filter((e) => e.k === 'user' && e.text === A.text).length;
    check((await posts()).length === 2 && n === 1, `${tag} two presses, one message: ${(await posts()).length}, ${n}`);
    await two.close();
  }
  await s.close();
}

// ---- which message of the conversation is the one he sent (src/chat/outbox.ts), by the module itself: exactly his words
// and exactly his files, in every form the server gives them
async function sameMessage() {
  const tag = '[outbox]';
  const { loadModules, randomSequences } = await import('./outbox-random.mjs');
  const { loaded: [M, fresh, feed, D], close } = await loadModules('/src/chat/outbox.ts', '/src/fresh.ts', '/src/chat/feed.ts', '/src/chat/drawn.ts');
  try {
    const { outbox, inHand, heard } = M;
    const { unsent } = fresh;
    const DAY = 25 * 3600_000;
    // what the server says of its key, for one that may have arrived, one said not to be sent, and one a reload cut on its
    // way: only `delivered` lets it go, whatever it is, and only a server that would know says that it was not sent
    const sure = { say: '', act: 'retry', maybe: false };
    const maybe = { say: '', act: 'check', maybe: true };
    for (const [w, x, is] of [
      ...[maybe, sure, undefined].map((held) => ['delivered', { held }, 'delivered']),
      // (another tab was sending it, and does not answer: it can be frozen, and still send it)
      ['unknown', { held: undefined, by: 'another-tab' }, 'maybe'],
      ['refused', { held: undefined, by: 'another-tab' }, 'maybe'],
      ...['unknown', 'refused'].flatMap((w) => [[w, { held: maybe }, 'not'], [w, { held: undefined }, 'not'], [w, { held: sure }, null]]),
      ...['uncertain', 'sending'].flatMap((w) => [[w, { held: maybe }, null], [w, { held: undefined }, 'maybe'], [w, { held: sure }, 'maybe']]),
      ['held', { held: maybe }, 'held'],
      // (its keys are lost: sent again it could arrive twice, and it says so once)
      ...[maybe, undefined].map((held) => ['forgotten', { held }, 'maybe']),
      ['forgotten', { held: sure }, null],
      ['forgotten', { held: maybe, forgot: true }, null],
      ...[maybe, sure].map((held) => [null, { held }, null]),
      [null, { held: undefined }, 'maybe'],
      // sent as new after another version that may have arrived: the server cannot rule that one out
      ['unknown', { held: maybe, older: true }, null],
      ['refused', { held: undefined, older: true }, 'maybe'],
    ]) {
      // (sent by this very tab, unless it says another)
      const { by } = M.firstTry('by', { text: '', files: [] });
      outbox.drop('by', ...outbox.get('by').map((y) => y.key));
      const one = { key: 'k-000001', text: 'ok', files: [], at: Date.now(), by, ...x };
      outbox.put('words', one);
      const said = heard('words', one, w);
      const left = outbox.get('words').length;
      outbox.drop('words', one.key);
      check(said === is && left === (is === 'delivered' || is === 'held' ? 0 : 1), `${tag} the server says ${w} of ${JSON.stringify(x)}: ${said}, ${left} left`);
    }
    // it "does not have" a key only when it has kept every one since before that message first went (minutes apart, two
    // clocks can say anything); anything else is no answer
    const now = Date.now();
    const ago = (ms) => new Date(now - ms).toISOString();
    for (const [answer, is] of [
      [{ state: 'unknown', keysSince: ago(DAY) }, 'unknown'],
      [{ state: 'unknown', keysSince: ago(-1000) }, 'forgotten'],
      [{ state: 'unknown', keysSince: ago(60_000) }, 'forgotten'],
      [{ state: 'unknown' }, 'forgotten'],
      [{ state: 'refused', keysSince: ago(-1000) }, 'refused'],
      [{ state: 'delivered', keysSince: ago(-1000) }, 'delivered'],
      [{ state: 'delivered', held: true, keysSince: ago(DAY) }, 'held'],
      [{ state: 'something new' }, null],
      [{}, null],
    ]) check(M.wordOf({ at: now }, answer) === is, `${tag} ${JSON.stringify(answer)} is ${is}: ${M.wordOf({ at: now }, answer)}`);
    // which message a bubble became, so that it is not drawn twice: all its words, and as many pictures and files
    const said = (text, more = {}) => ({ id: `e${Math.random()}`, k: 'user', text, at: new Date().toISOString(), ...more });
    const pic = (name) => ({ kind: 'image', name });
    const doc = (name) => ({ kind: 'file', name });
    // what each agent really wrote for a message that Forge typed into it (recorded: Claude Code 2.1.354, Codex 0.179.0),
    // as the server shows it
    const { normalizeClaude, normalizeCodex } = await import('../shared/transcript.mjs');
    const at = new Date().toISOString();
    const claude = (content) => normalizeClaude([{ type: 'user', uuid: 'r3', timestamp: at, message: { role: 'user', content } }]).events[0];
    const codex = (text) => normalizeCodex([{ type: 'event_msg', timestamp: at, payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'r4', content: [{ type: 'text', text }] } } }]).events[0];
    const typed = 'Reply only ok. rows\n  red\n\tone tab\tinside\ntrailing  \n\n\nafter two  blank lines\n    four';
    const long = `${`Reply only ok. ${'word '.repeat(4797)}`.slice(0, 23999)} tail after the cut`;
    const tagged = '[NOTA] Reply only ok.\n  second  line\tend';
    const marked = 'Reply only ok. It shows [Image #1] in the text';
    const folded = 'Reply only ok.\na\tb\n\tc\nd  e\n    f\ng';
    const paste = `\n\n<pasted_content id="53a8">\n${folded.replaceAll('\t', '    ')}\n</pasted_content id="53a8">\n`;
    // (an invented address: the server hides those, like a key)
    const secret = 'Escribe a nadie@example.com y avisa';
    const inPath = '/home/me/.forge/uploads/20261223/0b0e8f7a-1111-4222-8333-944445555666-plan.pdf\n';
    check(!codex(secret).text.includes('nadie@example.com'), `${tag} the server hides it: ${codex(secret).text}`);
    for (const [what, text, files, e, is] of [
      ['the same words, Claude Code', typed, [], claude(typed.replaceAll('\t', '    ')), true],
      ['the same words, Codex', typed, [], codex(typed), true],
      ['a long one that the server cuts, Claude Code', long, [], claude(long), true],
      ['a long one that the server cuts, Codex', long, [], codex(long), true],
      ['a long one with a file', long, ['plan.pdf'], { ...claude(inPath + long), attachments: [doc('plan.pdf')] }, true],
      ['another long one', long.replace('word word', 'word other'), [], claude(long), false],
      ['one that starts with a tag, Claude Code', tagged, [], claude(tagged.replace('\t', '    ')), true],
      ['one that starts with a tag, Codex', tagged, [], codex(tagged), true],
      ['"[Image #1]" in his words, Claude Code', marked, [], claude(marked), true],
      ['"[Image #1]" in his words, Codex', marked, [], codex(marked), true],
      ['"[Image #1]" and a photo', marked, ['foto.png'], { ...claude(marked), attachments: [pic('image')] }, true],
      ['a paste kept apart', folded, [], claude(paste), true],
      ['his words and a paste kept apart', `mira\n\n${folded}`, [], claude(`mira${paste}`), true],
      ['another paste kept apart', folded.replace('d  e', 'd x'), [], claude(paste), false],
      ['words that the server hides', secret, [], codex(secret), true],
      ['the terminal, with the file by its name', 'mira esto', ['plan.pdf'], said('plan.pdf\nmira esto', { attachments: [doc('plan.pdf')] }), true],
      ['a worker, words and files apart', 'mira esto', ['foto.png', 'a.pdf'], said('mira esto\nAttached file: a.pdf', { images: 1, attachments: [pic('foto.png'), doc('a.pdf')] }), true],
      ['the terminal, with the picture taken in', 'mira esto', ['foto.png'], said('mira esto', { images: 1, attachments: [pic('image')] }), true],
      ['a photo with no words', '', ['foto.png'], said('foto.png', { attachments: [pic('foto.png')] }), true],
      ['a photo with no words, another message', '', ['foto.png'], said('revisa el tablero'), false],
      ['two photos, one', '', ['a.png', 'b.png'], said('', { images: 1 }), false],
      ['"ok", words that contain it', 'ok', [], said('book it'), false],
      ['"ok", a photo that says ok', 'ok', [], said('ok', { images: 1 }), false],
      ['"ok" with a photo, "ok" alone', 'ok', ['foto.png'], said('ok'), false],
    ]) check(D.shows(e, { text, files }) === is, `${tag} ${what}: ${is ? 'its bubble goes' : 'its bubble stays'}`);
    // each message there is one bubble's only, and what was said before he sent it is nobody's
    const oks = [said('ok', { id: 'a' }), said('ok', { id: 'b' })];
    const ok = { text: 'ok', files: [], at: Date.now() };
    check(D.landed(ok, oks, new Set())?.id === 'a' && D.landed(ok, oks, new Set(['a']))?.id === 'b' && !D.landed(ok, oks, new Set(['a', 'b'])) && D.landed({ ...ok, after: 'a' }, oks, new Set())?.id === 'b' && !D.landed({ ...ok, after: 'b' }, oks, new Set()), `${tag} one message, one bubble`);
    // a message the stream brought before the newest page was read stays, though the page does not have it
    const old = [1, 2, 3].map((n) => ({ id: `p${n}`, k: 'text', md: '', at: new Date(1e12 + n * 1000).toISOString() }));
    const news = { id: 'n1', k: 'user', text: 'x', at: new Date(1e12 + 4000).toISOString() };
    const merged = feed.mergeNewest([news], old, new Map([[news.id, news]])).events.map((e) => e.id).join();
    check(merged === 'p1,p2,p3,n1', `${tag} a message the page lacks stays: ${merged}`);
    // its thread deleted: a file on its line no longer holds a new build
    inHand.set('k-A-000', [{}]);
    outbox.put('card', { key: 'k-A-000', text: 'ok', files: ['A.png'], at: Date.now(), held: maybe });
    check(unsent(), `${tag} its file holds a new build`);
    outbox.letFilesGo('card');
    check(!unsent() && outbox.get('card')[0]?.text === 'ok', `${tag} not once its thread is deleted, and its words stay`);
  } finally {
    await close();
  }
  // any order of all of it, thousands of times, in two tabs and on another device (it says the seed and the shortest one
  // that breaks)
  const pages = await loadModules('/src/chat/outbox.ts', '/src/chat/outbox.ts?tab=2', '/src/chat/outbox.ts?device');
  try {
    const { failed } = randomSequences(pages.loaded);
    check(!failed, `${tag} ${failed}`);
  } finally {
    await pages.close();
  }
}

// ---- a message on its line that may have arrived: what else happens meanwhile does not lose it, send it twice or say
// it was not sent (another message arrives, a new build, a server that restarted, a session that does not wake, a day)
async function unconfirmedSends(view, scheme) {
  const tag = `[${view} ${scheme} ${LANG} sin confirmar]`;
  const T = L.chat;
  const CARD = 'prog-tablero';
  const URL_ = `/api/cards/${CARD}/send`;
  const s = await session(view, {
    ignoreConsole: /ERR_FAILED|status of (403|409|502|503)/,
    context: { colorScheme: scheme },
    // a microphone that hears a tone, once the check lets it be granted
    initScript: `navigator.mediaDevices && (navigator.mediaDevices.getUserMedia = async () => { await new Promise((r) => (window.__grant = r)); const c = new AudioContext(); const o = c.createOscillator(); const d = c.createMediaStreamDestination(); o.connect(d); o.start(); return d.stream; });`,
  });
  const { page } = s;
  const shot = (name) => s.shot(`${scheme}-sinconfirmar-${name}`);
  const box = page.locator('.ccb textarea');
  const line = page.locator('.cc .cnosent:not(.own)');
  const own = page.locator('.cc .cnosent.own');
  const again = (l) => l.locator('[data-act="resend"]');
  const text = async (l) => (await l.count()) ? l.first().innerText() : '(no line)';
  const mine = (t) => page.evaluate((x) => [...document.querySelectorAll('.ccol .cbk.k-user:not(.pend)')].filter((b) => (b.querySelector('.cut')?.textContent.trim() ?? '') === x).map((b) => b.querySelectorAll('img').length).join(), t);
  const sends = async (t) => (await log()).filter((e) => e.path === URL_ && e.body.text === t).map((e) => e.body.idempotencyKey);
  const unsent = () => page.evaluate(() => window.forgeUnsent?.());
  const failed = [];
  page.on('response', (r) => r.status() >= 400 && failed.push(r.url()));
  let mode = 'pass';
  let release = null;
  const held = () => new Promise((r) => (release = r));
  /** Answers the one that waits, once it is there (a photo goes up first). */
  const letGo = async () => { await until(async () => !!release, `${tag} it reached the server`, 15000); const go = release; release = null; go?.(); };
  // what the server says of a key: of one these answers left in doubt, the same; `deaf`, nothing
  let deaf = false;
  const doubtful = new Set();
  await page.route(`**${URL_}s/*`, async (route) => {
    if (deaf) { failed.push(route.request().url()); return route.abort('failed'); }
    if (doubtful.has(route.request().url().split('/').at(-1))) return route.fulfill({ json: { state: 'uncertain' } });
    return route.continue();
  });
  await page.route(`**${URL_}`, async (route) => {
    // (refused on its way there, the server's word on the try before stays as it was)
    if (mode !== 'forbidden') doubtful[mode === 'uncertain' ? 'add' : 'delete'](JSON.parse(route.request().postData()).idempotencyKey);
    if (mode === 'pass') return route.continue();
    if (mode === 'wait') await held();
    failed.push(URL_);
    if (mode === 'taken') await route.fetch();
    if (mode === 'late') { failed.pop(); const response = await route.fetch(); await held(); return route.fulfill({ response }); }
    if (mode === 'forbidden') { failed.pop(); return route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"forbidden"}' }); }
    if (mode === 'uncertain') { failed.pop(); return route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"delivery uncertain"}' }); }
    return route.abort('failed');
  });
  const open = async () => {
    // (each case starts with nothing written or waiting; the page leaves first, so it never asks the new sample data
    // for what it was showing)
    if (page.url().startsWith(WEB)) await page.evaluate(() => { for (const st of [sessionStorage, localStorage]) for (const k of Object.keys(st)) if (/^forge\.(send|draft)/.test(k) || k.includes('draft')) st.removeItem(k); });
    await page.goto('about:blank');
    await mock('/__mock/reset');
    await mock('/__mock/conversation', { card: CARD, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });
    await page.goto(`${WEB}/#/card/${CARD}`);
    await box.waitFor();
    await box.fill('');
    await page.waitForSelector('.ccol .cbk.k-text');
  };
  const pic = () => page.locator('.ccf input[type="file"]').setInputFiles([{ name: 'plano.png', mimeType: 'image/png', buffer: samplePng() }]);
  const fresh = (patch) => page.evaluate(([id, p]) => {
    for (const k of Object.keys(localStorage).filter((x) => x.startsWith(`forge.send.${id}/`))) {
      const kept = JSON.parse(localStorage.getItem(k));
      localStorage.setItem(k, JSON.stringify({ ...kept, v: JSON.stringify({ ...JSON.parse(kept.v), ...p }) }));
    }
  }, [CARD, patch]);

  // a photo with no words, and then another message arrives: the photo is still there to send
  await open();
  mode = 'uncertain';
  await pic();
  await page.waitForSelector('.ccth .th img');
  await submit(page, box);
  await until(async () => (await line.count()) === 1, `${tag} the photo may have arrived`);
  await mock('/__mock/conversation', { card: CARD, append: [{ k: 'user', text: 'Revisa el tablero de octubre' }] });
  await until(async () => (await mine('Revisa el tablero de octubre')) === '0', `${tag} another message arrives`);
  await page.waitForTimeout(400);
  check((await line.count()) === 1 && (await page.locator('.ccth .th[title="plano.png"]').count()) === 1, `${tag} its line and its file stay: ${await text(line)}`);

  // a photo waiting on its own line while he writes: a new build waits for it, also from another thread; and when the
  // server restarted and forgot its upload, it is uploaded again as the same message
  await open();
  mode = 'wait';
  const PHOTO = 'Con foto, en su línea';
  await pic();
  await page.waitForSelector('.ccth .th img');
  await box.fill(PHOTO);
  await submit(page, box);
  await until(async () => (await page.locator('.ccol .cbk.pend').count()) === 1, `${tag} on its way`);
  await box.fill('Otra cosa');
  await page.waitForTimeout(600);
  await letGo();
  await until(async () => (await own.count()) === 1, `${tag} it waits on its own line`);
  check((await unsent()) === true, `${tag} a file on its line counts as unsent: a new build waits`);
  await page.evaluate(() => { location.hash = '#/card/prog-sync'; });
  await page.waitForSelector('.thead[data-id="prog-sync"]');
  check((await unsent()) === true, `${tag} also from another thread`);
  await page.evaluate((id) => { location.hash = `#/card/${id}`; }, CARD);
  await until(async () => (await own.count()) === 1, `${tag} back in its thread, its line is there`);
  await mock('/__mock/scenario', { forgetUploads: true });
  mode = 'pass';
  await again(own).click();
  await until(async () => (await mine(PHOTO)) === '1', `${tag} it arrives once, with its file: ${await mine(PHOTO)}`, 20000);
  const keys = await sends(PHOTO);
  check(keys.length === 2 && keys[0] === keys[1] && (await unsent()) === false, `${tag} the same message, and nothing is left unsent: ${keys}`);

  // a photo that did not go, and his phone sends another one of the same name to the same thread: his stays, with its
  // picture, also after a reload, until he sends it again; then the thread has both
  await open();
  mode = 'lost';
  const photo = (buffer) => page.locator('.ccf input[type="file"]').setInputFiles([{ name: 'image.png', mimeType: 'image/png', buffer }]);
  await photo(samplePng());
  await page.waitForSelector('.ccth .th img');
  await submit(page, box);
  await until(async () => (await line.count()) === 1 && (await page.locator('.ccth .th[title="image.png"]').count()) === 1, `${tag} the photo did not go`);
  const phone = await session('phone');
  await phone.page.goto(`${WEB}/#/card/${CARD}`);
  await phone.page.locator('.ccb textarea').waitFor();
  await phone.page.locator('.ccf input[type="file"]').setInputFiles([{ name: 'image.png', mimeType: 'image/png', buffer: Buffer.concat([samplePng(), Buffer.from('another')]) }]);
  await phone.page.waitForSelector('.ccth .th img');
  await submit(phone.page, phone.page.locator('.ccb textarea'));
  await until(async () => (await page.locator('.ccol .cbk.k-user:not(.pend) img').count()) === 1, `${tag} the phone's photo is in the thread`);
  await page.waitForTimeout(2500);
  check((await line.count()) === 1 && (await page.locator('.ccth .th[title="image.png"] img').count()) === 1 && (await outboxOf(page, CARD)).length === 1, `${tag} another photo of the same name does not take his: ${await text(line)}`);
  mode = 'pass';
  await again(line).click();
  await until(async () => (await page.locator('.ccol .cbk.k-user:not(.pend) img').count()) === 2 && !(await line.count()) && !(await page.locator('.ccol .cbk.pend').count()), `${tag} sent again, both are there`, 20000);
  await phone.close();

  // two photos with the same words: the conversation shows the second one before its own answer comes, and the first,
  // still unconfirmed, keeps its line, its file and its key
  const twin = async () => {
    await pic();
    await page.waitForSelector('.ccth .th img');
    await box.fill('Mira');
    await submit(page, box);
    await until(async () => (await page.locator('.ccol .cbk.pend').count()) === 1, `${tag} on its way`);
  };
  await open();
  mode = 'wait';
  await twin();
  await box.fill('Mi');
  await page.waitForTimeout(600);
  await letGo();
  await until(async () => (await own.count()) === 1, `${tag} the first one waits on its own line`);
  mode = 'late';
  await twin();
  await until(async () => (await mine('Mira')) === '1', `${tag} the second one shows up`);
  await page.waitForTimeout(500);
  check((await own.count()) === 1, `${tag} before its answer, the first one keeps its line`);
  await letGo();
  await page.waitForTimeout(800);
  check((await own.count()) === 1 && (await unsent()) === true, `${tag} and after it, with its file`);
  mode = 'pass';
  if (await own.count()) await again(own).click();
  await until(async () => (await mine('Mira')) === '1,1' && !(await own.count()), `${tag} sent again it arrives, and nothing is left: ${await mine('Mira')}`, 20000);

  // one the server had taken goes again while its twin is still unconfirmed: it does not stay "written in the session"
  await open();
  mode = 'uncertain';
  await box.fill('Va');
  await submit(page, box);
  await until(async () => (await line.count()) === 1, `${tag} the twin is unconfirmed`);
  await box.fill('Va!');
  await box.fill('');
  mode = 'taken';
  deaf = true;
  await box.fill('Va');
  await submit(page, box);
  await until(async () => (await mine('Va')) === '0' && (await line.count()) === 1, `${tag} the second one arrived, and its answer was lost`);
  mode = 'pass';
  await again(line).click();
  await until(async () => (await sends('Va')).length === 2, `${tag} it goes again, with its key`);
  await until(async () => !(await page.locator('.ccol .cbk.pend').count()), `${tag} its bubble goes: the conversation has it already`);
  deaf = false;
  check((await mine('Va')) === '0', `${tag} and it arrived once: ${await mine('Va')}`);

  // one goes again while a turn runs, with one just like it already in the conversation: it waits in the queue, and its
  // bubble and Enviar ya stay until it is read
  await open();
  mode = 'uncertain';
  await box.fill('Sigue');
  await submit(page, box);
  await until(async () => (await line.count()) === 1, `${tag} the first one is unconfirmed`);
  await mock('/__mock/conversation', { card: CARD, append: [{ k: 'user', text: 'Otra' }] });
  await box.fill('');
  mode = 'pass';
  await box.fill('Sigue');
  await submit(page, box);
  await until(async () => (await mine('Sigue')) === '0', `${tag} one like it is in the conversation`);
  // (its whole turn: before it shows, "not running" says nothing)
  await until(async () => (await page.locator('.ccol .cbk.k-text', { hasText: /«Sigue».*quede\./s }).count()) === 1 && !(await page.locator('.ccol .cbk.k-work[data-running="1"]').count()), `${tag} and its turn ends`, 20000);
  mode = 'uncertain';
  await box.fill('Sigue');
  await submit(page, box);
  await until(async () => (await line.count()) === 1, `${tag} and another one is unconfirmed`);
  await mock('/__mock/conversation', { card: CARD, status: { working: { verb: 'Working', elapsedMs: 0, tokens: 0 }, phase: 'running', screen: { kind: 'running' } } });
  await page.waitForSelector('.ccol .cbk.k-work[data-running="1"]');
  await mock('/__mock/conversation', { card: CARD, append: [{ k: 'user', text: 'Sigue' }] });
  await until(async () => (await mine('Sigue')) === '0,0', `${tag} one more like it shows`);
  mode = 'pass';
  await again(line).click();
  const now = page.locator('.ccol .cbk.pend [data-act="send-now"]');
  await until(async () => (await now.count()) === 1, `${tag} it waits in the queue, with Enviar ya`);
  await page.waitForTimeout(1500);
  check((await now.count()) === 1, `${tag} and stays there until it is read`);
  if (await now.count()) await now.click();
  await until(async () => (await mine('Sigue')) === '0,0,0' && !(await page.locator('.ccol .cbk.pend').count()), `${tag} read, its bubble is its message: ${await mine('Sigue')}`, 20000);

  // its thread is deleted: refused, its line and its file are still there; accepted, they do not hold a new build
  await open();
  mode = 'wait';
  await twin();
  await box.fill('Otra');
  await page.waitForTimeout(600);
  await letGo();
  await until(async () => (await own.count()) === 1, `${tag} a photo on its line`);
  const remove = async () => {
    await openThreadMenu(page);
    await page.locator('.cmpop [data-act="delete"]').click();
    await page.locator('.cdlg .btn.danger').click();
  };
  await page.route(`**/api/cards/${CARD}`, (route) => (route.request().method() === 'DELETE' ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"no"}' }) : route.continue()));
  await remove();
  await page.waitForSelector('.toast.show');
  await until(async () => (await own.count()) === 1 && (await unsent()) === true, `${tag} a refused delete keeps its line and its file`);
  await page.unroute(`**/api/cards/${CARD}`);
  await remove();
  await until(async () => !(await apiState()).cards.some((c) => c.id === CARD), `${tag} deleted`);
  await until(async () => (await unsent()) === false, `${tag} once its thread is deleted, nothing holds a new build`, 3000);
  await page.locator('.toast .tact').click();
  await until(async () => (await apiState()).cards.some((c) => c.id === CARD), `${tag} restored`);
  await page.evaluate((id) => { location.hash = `#/card/${id}`; }, CARD);
  await until(async () => (await text(own)).includes('Mira'), `${tag} restored, what he had not sent is there: ${await text(own)}`);

  // it may have arrived; sent again, the way there refuses it (a proxy, a session that expired): it says nothing about
  // the first one
  await open();
  mode = 'uncertain';
  await box.fill('Reintento sin permiso');
  await submit(page, box);
  await until(async () => (await line.count()) === 1, `${tag} uncertain`);
  mode = 'forbidden';
  const refusal = page.waitForResponse((r) => r.status() === 403);
  await again(line).click();
  await refusal;
  await until(async () => (await line.count()) === 1, `${tag} its line is back`);
  check((await line.locator('p').innerText()) === T.retryFailed, `${tag} a 403 keeps that the first may have arrived: ${await text(line)}`);

  // it may have arrived; sent again, the session does not wake: nobody knows more than before
  await open();
  mode = 'uncertain';
  const WAKE = 'Reintento sobre una dormida';
  await box.fill(WAKE);
  await submit(page, box);
  await until(async () => (await line.count()) === 1, `${tag} uncertain`);
  await mock('/__mock/scenario', { patch: { id: CARD, session: null, sessionId: null, agentState: 'gone', asleep: true, canWake: true, turn: 'rest', activity: { state: 'none' } } });
  await page.route(`**/api/cards/${CARD}/wake`, (route) => route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"agent did not start"}' }));
  await page.waitForTimeout(800);
  const woke = page.waitForResponse((r) => r.url().endsWith('/wake')).catch(() => null);
  await again(line).click();
  await woke;
  await until(async () => (await line.count()) === 1, `${tag} its line is back`);
  check((await line.locator('p').innerText().catch(() => '')) === T.retryFailed && !/not sent|no se envi/i.test(await text(line)) && (await again(line).innerText().catch(() => '')) === T.checkAgain && (await box.inputValue()) === WAKE, `${tag} a wake that fails does not say it was not sent: ${await text(line)}`);
  await s.noOverflow('a retry that failed');
  await shot('01-no-desperto');
  await page.unroute(`**/api/cards/${CARD}/wake`);

  // A fails while he dictates: the box is his voice's, A waits on its own line; from the press, before the microphone
  await open();
  for (const when of ['asking', 'recording']) {
    mode = 'wait';
    const A = `Mensaje A (${when})`;
    await box.fill(A);
    await submit(page, box);
    await until(async () => (await page.locator('.ccol .cbk.pend').count()) === 1, `${tag} A is on its way`);
    await page.locator('.ccb .mic').click();
    if (when === 'recording') {
      await page.waitForFunction(() => !!window.__grant);
      await page.evaluate(() => window.__grant());
      await page.locator('.ccb .rb.ok').waitFor();
    }
    await letGo();
    await until(async () => (await own.count()) === 1, `${tag} (${when}) A waits on its own line`);
    if (when === 'asking') await page.evaluate(() => window.__grant());
    await page.locator('.ccb .rb.ok').waitFor();
    await page.waitForTimeout(600);
    if (when === 'recording') await shot('02-dictando');
    await page.locator('.ccb .rb.ok').click();
    await until(async () => (await box.inputValue().catch(() => '')) !== '', `${tag} (${when}) his voice is in the box`, 8000);
    check(!(await box.inputValue()).includes('Mensaje A') && (await text(own)).includes(A), `${tag} (${when}) A and what he dictated are never joined: ${await box.inputValue()}`);
    await page.evaluate(() => { delete window.__grant; });
    if (await own.count()) await own.locator('[data-act="discard"]').click();
    await box.fill('');
  }

  // more than a week later, what he had not sent is still there: only the server's word or his own takes it away
  await open();
  mode = 'uncertain';
  const WEEK = 'De hace más de una semana';
  await box.fill(WEEK);
  await submit(page, box);
  await until(async () => (await line.count()) === 1, `${tag} it may have arrived`);
  await page.evaluate((id) => {
    for (const k of Object.keys(localStorage).filter((x) => x.startsWith(`forge.send.${id}/`))) localStorage.setItem(k, JSON.stringify({ ...JSON.parse(localStorage.getItem(k)), at: Date.now() - 8 * 86400_000 }));
  }, CARD);
  await page.reload();
  await until(async () => (await line.count()) === 1 && (await box.inputValue()) === WEEK && (await outboxOf(page, CARD)).length === 1, `${tag} eight days later it is still there: ${await text(line)}`);

  // a day later the server no longer remembers its key: it does not promise it, and says it before he sends it again
  await open();
  mode = 'lost';
  deaf = true;
  const DAY = 'De hace más de un día';
  await box.fill(DAY);
  await submit(page, box);
  await until(async () => (await text(line)).includes(T.sendUnknown), `${tag} within the day it is never sent twice, and it says so: ${await text(line)}`);
  await fresh({ at: Date.now() - 25 * 3600_000 });
  // (it answers again, and says that it does not know it)
  deaf = false;
  await page.reload();
  await until(async () => (await line.count()) === 1, `${tag} the next day it is still there`);
  check((await line.locator('p').innerText()) === T.sendForgotten && (await again(line).innerText()) === T.sendAnyway, `${tag} after a day it warns that it could arrive twice: ${await text(line)}`);
  await s.noOverflow('after a day');
  await shot('03-un-dia-despues');
  mode = 'pass';
  await again(line).click();
  await until(async () => (await mine(DAY)) === '0', `${tag} he sends it anyway`, 20000);
  await page.unroute(`**${URL_}`);
  // (every one of those answers was this check's own)
  for (const x of [...sessionProbes(), ...problems.requests.filter((r) => new RegExp(`(POST \\S*/${CARD}/(send|wake)|GET \\S*/${CARD}/sends/\\S+|DELETE \\S*/${CARD})( |$)`).test(r))]) problems.requests.splice(problems.requests.indexOf(x), 1);
  await s.close();
}

// ---- a thread's life (2026-12): one menu from its row, a right-click, its title on a desk and the phone's ⋯, in one
// order; Marcar como no leída; one question before Borrar that says what is lost; "Borrados · N" with Restaurar; a
// thread whose conversation file is missing promises nothing; every action shows at once and goes back with its reason
async function threadLife(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} ${LANG} vida del hilo]`;
  const desk = view === 'desk';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const F = L.forge;
  const shot = (name, o) => s.shot(`${scheme}-vida-${name}`, o);
  const rowSel = (id) => `.side .row[data-id="${id}"]`;
  const row = (id) => page.locator(rowSel(id));
  const logged = async (pred) => (await log()).filter(pred);
  const cardOf = async (id) => (await apiState()).cards.find((c) => c.id === id);
  const deletedOf = async () => (await (await fetch(`${MOCK}/api/deleted`)).json()).items;
  const toast = (text) => page.waitForFunction((t) => document.querySelector('.toast.show')?.textContent === t, text, { timeout: 5000 }).then(() => true, () => false);
  const noToast = () => page.waitForSelector('.toast.show', { state: 'detached', timeout: 9000 });
  const home = desk ? '#/inbox' : '#/';
  const toHome = async () => {
    await page.goto(`${WEB}/${home}`);
    await page.waitForSelector('.side .row[data-id]');
  };
  const thread = async (id) => {
    await page.goto(`${WEB}/#/card/${id}`);
    await page.waitForSelector(`.thead[data-id="${id}"] h1`);
  };
  const acts = () => page.evaluate(() => [...document.querySelectorAll('.cmpop > *')].map((n) => (n.tagName === 'HR' ? '/' : (n.dataset.act ?? n.className))).join(' '));
  const closeMenu = async () => {
    await page.keyboard.press('Escape');
    await page.waitForSelector('.cmpop', { state: 'detached' });
  };
  const rowMenu = async (id) => {
    await row(id).scrollIntoViewIfNeeded();
    await row(id).hover();
    await row(id).locator('.cmenu').click();
    await page.waitForSelector('.cmpop');
  };
  /** The thread's menu: its row's on a desk, its own ⋯ on a phone (where opening it is the only way). */
  const menuOf = async (id) => {
    if (desk) return rowMenu(id);
    await thread(id);
    await openThreadMenu(page);
    await page.waitForSelector('.cmpop');
  };
  const pick = (act) => page.locator(`.cmpop [data-act="${act}"]`).click();
  /** Holds the next request of `method` to `path` until the check lets it go: `ok` reaches the server. */
  const hold = async (glob, method) => {
    let go;
    const answer = new Promise((x) => (go = x));
    let reached;
    const asked = new Promise((x) => (reached = x));
    await page.route(glob, async (route) => {
      if (route.request().method() !== method) return route.continue();
      reached();
      const how = await answer;
      if (how === 'ok') return route.continue();
      if (how === 'cut') return route.abort('failed');
      return route.fulfill({ status: how, contentType: 'application/json', body: '{"error":"no"}' });
    });
    return { asked, go: async (how) => { go(how); }, off: () => page.unroute(glob) };
  };

  // ---- 1 and 2: one menu, one order, from every place
  await toHome();
  const FULL = 'pin rename unread / top / switch / terminal copy details / archive delete';
  await menuOf('prog-tablero');
  const fromRow = await acts();
  check(fromRow === FULL, `${tag} the menu's order: ${fromRow}`);
  await noOverflow('menu');
  await shot('01-menu');
  await closeMenu();
  if (desk) {
    await row('prog-tablero').click({ button: 'right' });
    await page.waitForSelector('.cmpop');
    check((await acts()) === FULL, `${tag} a right-click opens the same menu: ${await acts()}`);
    await closeMenu();
    // the title: a click on the name itself, the same menu under it, starting where the name starts
    await thread('prog-tablero');
    check((await page.locator('.thead .cmenu').count()) === 1 && (await page.locator('.thead h1').count()) === 1, `${tag} the header has one menu button, the title's`);
    await page.locator('.thead h1').click();
    await page.waitForSelector('.cmpop');
    const at = await page.evaluate(() => { const t = document.querySelector('.ttm').getBoundingClientRect(); const p = document.querySelector('.cmpop').getBoundingClientRect(); return { dx: Math.round(p.left - t.left), dy: Math.round(p.top - t.bottom) }; });
    check((await acts()) === FULL && Math.abs(at.dx) <= 2 && at.dy >= 0 && at.dy <= 12, `${tag} the title opens the same menu under it: ${await acts()} ${JSON.stringify(at)}`);
    await shot('02-menu-del-titulo');
    await page.locator('.thead h1').click();
    await page.waitForSelector('.cmpop', { state: 'detached' });
    // the keyboard alone: focus is visible, Enter opens, the arrows walk, Esc gives the focus back
    await page.locator('.thead .cmenu').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    const ring = await page.evaluate(() => ({ on: document.activeElement?.matches('.thead .cmenu'), name: document.activeElement?.getAttribute('aria-label'), shadow: getComputedStyle(document.querySelector('.ttm')).boxShadow }));
    check(ring.on && ring.name === F.moreOf('Tablero') && ring.shadow !== 'none', `${tag} the title is reached with Tab, with a clear focus: ${JSON.stringify(ring)}`);
    await shot('03-titulo-con-foco');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.cmpop');
    check((await page.evaluate(() => document.activeElement?.dataset.act)) === 'pin', `${tag} Enter opens it on its first item`);
    await page.keyboard.press('ArrowUp');
    check((await page.evaluate(() => document.activeElement?.dataset.act)) === 'delete', `${tag} the arrows go round`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.cmpop', { state: 'detached' });
    check(await page.evaluate(() => document.activeElement?.matches('.thead .cmenu')), `${tag} Esc gives the focus back to the title`);
    // a double click still renames, with no menu left behind
    await page.locator('.thead h1').dblclick();
    await page.waitForSelector('.thead input.rename');
    check(!(await page.locator('.cmpop').count()), `${tag} a double click on the title renames`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.thead h1');
  }
  // Detalles: closed until asked, opened in place, and the menu stays inside the screen
  await thread('prog-tablero');
  await openThreadMenu(page);
  check(!(await page.locator('.cmpop .mfacts').count()) && (await page.locator('.cmpop [data-act="details"]').getAttribute('aria-expanded')) === 'false', `${tag} Detalles starts closed`);
  await openDetails(page);
  const det = await page.evaluate(() => { const r = document.querySelector('.cmpop').getBoundingClientRect(); return { open: document.querySelector('.cmpop [data-act="details"]').getAttribute('aria-expanded'), text: document.querySelector('.mfacts').textContent, inside: r.top >= 7.5 && r.bottom <= innerHeight - 7.5 && r.left >= 7.5 && r.right <= innerWidth - 7.5 }; });
  check(det.open === 'true' && det.text.includes('Claude Code') && det.inside, `${tag} Detalles opens the technical facts in place: ${JSON.stringify(det)}`);
  await noOverflow('Detalles');
  await shot('04-detalles');
  await closeMenu();

  // ---- Marcar como no leída: its dot at once, no number anywhere, until it is opened again
  const counts = () => page.evaluate(() => ({ title: document.title, folders: [...document.querySelectorAll('.fold .ny')].map((n) => n.textContent).join(), badge: document.querySelector('[data-nav="inbox"] .cnt, .tabbar .cnt')?.textContent ?? '' }));
  await toHome();
  const before = await counts();
  const unread = await hold('**/api/cards/prog-batches/unread', 'POST');
  await menuOf('prog-batches');
  await pick('unread');
  await unread.asked;
  await page.waitForSelector(desk ? `${rowSel('prog-batches')} .fdot` : '.thead .hg .fdot', { timeout: 1000 });
  await unread.go('ok');
  await until(async () => (await cardOf('prog-batches'))?.dot === true, `${tag} the server keeps it unread`);
  await unread.off();
  if (!desk) {
    // it was open: looking at it on does not read it
    await page.waitForTimeout(700);
    check((await cardOf('prog-batches')).dot === true && (await page.locator('.thead .hg .fdot').count()) === 1, `${tag} the open thread he marked stays unread`);
    await toHome();
    await page.waitForSelector(`${rowSel('prog-batches')} .fdot`);
  }
  const after = await counts();
  check(JSON.stringify(after) === JSON.stringify(before), `${tag} unread counts nowhere: ${JSON.stringify([before, after])}`);
  check((await row('prog-batches').locator('.g').getAttribute('data-reason')) === F.reason.unread, `${tag} its dot says it is unread`);
  await shot('05-no-leida');
  if (desk) {
    await rowMenu('prog-batches');
    check(!(await page.locator('.cmpop [data-act="unread"]').count()), `${tag} an unread thread does not offer it again`);
    await closeMenu();
    // from its own title: it stays unread while it is open
    await thread('prog-agenda');
    await openThreadMenu(page);
    await pick('unread');
    await until(async () => (await cardOf('prog-agenda'))?.dot === true, `${tag} marked from its title`);
    await page.waitForTimeout(700);
    check((await cardOf('prog-agenda')).dot === true && (await page.locator('.thead .hg .fdot').count()) === 1, `${tag} the open thread he marked stays unread`);
  }
  await thread('prog-batches');
  await until(async () => (await cardOf('prog-batches'))?.dot === false, `${tag} opening it reads it`);
  await page.waitForSelector('.thead .hg .fdot', { state: 'detached' });

  // ---- 3: one question that says what is lost and what comes back; working too
  const dialog = () => page.evaluate(() => ({ t: document.querySelector('.cdlg h2')?.textContent, b: [...document.querySelectorAll('.cdlg p')].map((x) => x.textContent), n: document.querySelectorAll('.cdlg').length }));
  const asks = async (id, name, lines, shotName) => {
    await toHome();
    await menuOf(id);
    await pick('delete');
    await page.waitForSelector('.cdlg');
    const d = await dialog();
    check(d.n === 1 && d.t === L.confirmDelete(name) && d.b.join('|') === [L.confirmDeleteBody, ...lines].join('|'), `${tag} Borrar ${name}: ${JSON.stringify(d)}`);
    if (shotName) {
      await noOverflow(shotName);
      await shot(shotName);
    }
  };
  const cancel = async () => {
    await page.locator('.cdlg .btn', { hasText: L.cancel }).click();
    await page.waitForSelector('.cdlg', { state: 'detached' });
  };
  await asks('prog-batches', 'Batches', []);
  await cancel();
  const theme = await cardOf('prog-theme');
  await mock('/__mock/scenario', { patch: { id: 'prog-theme', pending: [{ noteId: 'n-a', title: 'Una', at: new Date().toISOString(), by: 'owner' }, { noteId: 'n-b', title: 'Dos', at: new Date().toISOString(), by: 'owner' }] } });
  await until(async () => (await cardOf('prog-theme')).pending?.length === 2, `${tag} two approved tasks`);
  await asks('prog-theme', 'Theme', [L.deleteLoses(theme.questions.length), L.deleteKeeps(2)], '06-borrar-con-pregunta');
  // the keyboard stays between its two buttons, and Esc keeps the thread
  await page.keyboard.press('Tab');
  const one = await page.evaluate(() => document.activeElement?.textContent);
  await page.keyboard.press('Tab');
  check(one === L.cancel && (await page.evaluate(() => document.activeElement?.classList.contains('danger'))), `${tag} Tab stays in the question`);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.cdlg', { state: 'detached' });
  check(!(await logged((e) => e.method === 'DELETE')).length, `${tag} nothing was deleted yet`);

  // ---- 6: deleted at once, before the server answers; one request, with force; the toast offers Restaurar
  await asks('prog-sync', 'Sync', [L.deleteKeeps((await cardOf('prog-sync')).pending.length)]);
  const del = await hold('**/api/cards/prog-sync', 'DELETE');
  await page.locator('.cdlg .btn.danger').click();
  await del.asked;
  if (!desk) await page.waitForSelector('.side .row[data-id]');
  await page.waitForSelector(rowSel('prog-sync'), { state: 'detached', timeout: 1000 });
  check(!(await page.locator('.cdlg').count()), `${tag} a working session gets no second question`);
  await page.locator('.fold[data-folder="programas"] [data-deleted]', { hasText: F.deletedN(1) }).waitFor({ timeout: 1000 });
  await del.go('ok');
  check(await toast(`${L.deleted}${F.restore}`), `${tag} the toast offers Restaurar`);
  await del.off();
  const sent = await logged((e) => e.method === 'DELETE' && e.path === '/api/cards/prog-sync');
  check(sent.length === 1 && sent[0].body.force === true && !!sent[0].body.sessionId, `${tag} one DELETE, with force and identity: ${JSON.stringify(sent.map((e) => e.body))}`);
  await shot('07-borrada', { withToast: true });
  await page.locator('.toast .tact').click();
  await page.waitForSelector(rowSel('prog-sync'), { timeout: 1000 });
  await until(async () => !!(await cardOf('prog-sync')) && !(await deletedOf()).length, `${tag} Restaurar in the toast brings it back`);
  check((await cardOf('prog-sync')).session === null && !(await logged((e) => e.path === '/api/cards/prog-sync/wake')).length, `${tag} it comes back asleep, its agent not started`);
  check(await toast(F.restored), `${tag} and says so`);
  await until(async () => !(await page.locator('[data-deleted]').count()), `${tag} an empty Borrados is not there`);

  // ---- 4: "Borrados · N" under Archivados: folded, then the name, when, how long, Restaurar
  await noToast();
  for (const [id, name] of [['prog-queue', 'Queue'], ['prog-batches', 'Batches']]) {
    await asks(id, name, id === 'prog-queue' ? (await cardOf(id)).pending?.length ? [L.deleteKeeps((await cardOf(id)).pending.length)] : [] : []);
    await page.locator('.cdlg .btn.danger').click();
    await until(async () => (await deletedOf()).some((x) => x.id === id), `${tag} ${id} is deleted`);
  }
  await toHome();
  const fold = page.locator('.fold[data-folder="programas"] [data-deleted]');
  await page.locator('.fold[data-folder="programas"] [data-deleted]', { hasText: F.deletedN(2) }).waitFor();
  check((await fold.getAttribute('aria-expanded')) === 'false' && !(await page.locator('.drow').count()), `${tag} Borrados starts folded`);
  const under = await page.evaluate(() => { const f = document.querySelector('.fold[data-folder="programas"]'); return f.querySelector('[data-archived]').getBoundingClientRect().bottom <= f.querySelector('[data-deleted]').getBoundingClientRect().top + 1; });
  check(under, `${tag} it sits under Archivados`);
  check((await page.locator('[data-deleted]').count()) === 1, `${tag} only in the folder they were in`);
  await fold.click();
  await fold.scrollIntoViewIfNeeded();
  const rows = await page.evaluate(() => [...document.querySelectorAll('.drow')].map((d) => ({ id: d.dataset.deletedId, n: d.querySelector('.dn').textContent.trim(), s: d.querySelector('small').textContent, b: d.querySelector('button').textContent, h: d.querySelector('button').getBoundingClientRect().height })));
  check(rows.map((x) => x.id).join() === 'prog-batches,prog-queue' && rows.map((x) => x.n).join() === 'Batches,Queue' && rows.every((x) => x.s === `${F.deletedAgo(L.ago.now)} · ${F.daysLeft(30)}` && x.b === F.restore && (desk || x.h >= 40)), `${tag} newest first, when, and the days left: ${JSON.stringify(rows)}`);
  await noOverflow('Borrados');
  await shot('08-borrados');
  // a restore the server refuses: it is back under Borrados, with why
  page.expectedStatus = 503;
  const no = await hold('**/api/cards/prog-batches/restore', 'POST');
  await page.locator('[data-deleted-id="prog-batches"] button').click();
  await no.asked;
  await page.waitForSelector('[data-deleted-id="prog-batches"]', { state: 'detached', timeout: 1000 });
  await page.waitForSelector(rowSel('prog-batches'), { timeout: 1000 });
  await no.go(503);
  // (nothing moves under a pointer, and this check presses with one on a phone too: it dims, and goes back when he leaves)
  await page.waitForSelector(`${rowSel('prog-batches')}.left`);
  await page.mouse.move(desk ? 900 : 200, desk ? 450 : 20);
  await page.waitForSelector('[data-deleted-id="prog-batches"]');
  check((await toast(`${F.notDone.restore(rows[0].n)}: ${F.notDone.why.server}.`)) && !(await row('prog-batches').count()), `${tag} a refused restore says why and goes back`);
  await no.off();
  page.expectedStatus = undefined;
  await page.locator('[data-deleted-id="prog-batches"] button').click();
  await until(async () => !!(await cardOf('prog-batches')), `${tag} Restaurar brings it back`);
  await page.waitForSelector(rowSel('prog-batches'));
  // it survives a reload: the list is the server's
  await page.reload();
  await page.locator('.fold[data-folder="programas"] [data-deleted]', { hasText: F.deletedN(1) }).waitFor();
  // an archived one goes back under Archivados
  await page.locator('.fold[data-folder="programas"] [data-archived]').click();
  await page.waitForSelector(rowSel('prog-almacenamiento'));
  const owed = (await cardOf('prog-almacenamiento')).pending?.length ?? 0;
  if (desk) await rowMenu('prog-almacenamiento');
  else await menuOf('prog-almacenamiento');
  await pick('delete');
  await page.waitForSelector('.cdlg');
  check((await dialog()).b.join('|') === [L.confirmDeleteBody, ...(owed ? [L.deleteKeeps(owed)] : [])].join('|'), `${tag} an archived one asks the same: ${JSON.stringify(await dialog())}`);
  await page.locator('.cdlg .btn.danger').click();
  check(await toast(`${L.deleted}${F.restore}`), `${tag} the archived one is deleted`);
  await page.locator('.toast .tact').click();
  await until(async () => !!(await cardOf('prog-almacenamiento'))?.closedAt, `${tag} it comes back archived`);
  if (!desk) await toHome();
  await page.waitForSelector(`${rowSel('prog-almacenamiento')}.arch`);

  // ---- 6: what the server refuses goes back, with its reason; no connection says so
  await noToast();
  await toHome();
  page.expectedStatus = 503;
  const refusedDelete = await hold('**/api/cards/prog-reporte', 'DELETE');
  await thread('prog-reporte');
  await openThreadMenu(page);
  await pick('delete');
  await page.locator('.cdlg .btn.danger').click();
  await refusedDelete.asked;
  check(await page.waitForFunction((h) => location.hash === h || location.hash === '#/', home, { timeout: 1000 }).then(() => true, () => false), `${tag} the open thread closes at once`);
  await refusedDelete.go(503);
  check(await toast(`${F.notDone.remove('Reporte')}: ${F.notDone.why.server}.`), `${tag} a refused delete says why: ${await page.locator('.toast').textContent()}`);
  await page.waitForSelector('.thead[data-id="prog-reporte"]');
  await refusedDelete.off();
  check(!!(await cardOf('prog-reporte')) && !(await deletedOf()).some((x) => x.id === 'prog-reporte'), `${tag} and the thread is where it was`);
  await shot('09-no-se-borro', { withToast: true });
  // the pin, the name and the archive: shown before the answer, back after a refusal
  await toHome();
  const pinIn = `.fold[data-folder="pin"] > .row[data-id="prog-reporte"]`;
  for (const [act, glob, method, shown, back, what] of [
    // (a phone shows no list beside the thread: the pin's place is checked on a desk)
    ...(desk ? [['pin', '**/api/cards/prog-reporte', 'PATCH', async () => (await page.locator(pinIn).count()) > 0, async () => !(await page.locator(pinIn).count()), F.notDone.pin('Reporte')]] : []),
    ['archive', '**/api/cards/prog-reporte/end', 'POST', async () => !(await page.locator('.side .row[data-id="prog-reporte"]:not(.arch)').count()), async () => (await page.locator(desk ? '.side .row[data-id="prog-reporte"]:not(.arch)' : '.thead[data-id="prog-reporte"]').count()) === 1, F.notDone.archive('Reporte')],
  ]) {
    await noToast();
    const h = await hold(glob, method);
    await menuOf('prog-reporte');
    await pick(act);
    await h.asked;
    await until(shown, `${tag} ${act} shows before the server answers`, 1000);
    await h.go(503);
    check(await toast(`${what}: ${F.notDone.why.server}.`), `${tag} ${act} refused says why: ${await page.locator('.toast').textContent()}`);
    // (where it was, once his pointer is off the list)
    if (desk) await page.mouse.move(900, 450);
    await until(back, `${tag} ${act} goes back`);
    await h.off();
  }
  page.expectedStatus = undefined;
  await noToast();
  await thread('prog-reporte');
  await openThreadMenu(page);
  const name = await hold('**/api/cards/prog-reporte', 'PATCH');
  await pick('rename');
  await page.locator('.thead input.rename').fill('Otro nombre');
  await page.keyboard.press('Enter');
  await name.asked;
  await page.locator('.thead h1', { hasText: 'Otro nombre' }).waitFor({ timeout: 1000 });
  const reqs = problems.requests.length;
  const cons = problems.console.length;
  await name.go('cut');
  check(!(await page.locator('.toast.show').count()) && (await page.locator('.thead h1').textContent()) === 'Otro nombre', `${tag} no answer: it waits for the state before it says anything`);
  await page.waitForFunction((t) => document.querySelector('.toast.show')?.textContent === t, F.notDone.unknown('Reporte'), { timeout: 12000 }).catch(() => {});
  check((await page.locator('.toast').textContent()) === F.notDone.unknown('Reporte'), `${tag} the state does not show it: nobody knows, and it says so: ${await page.locator('.toast').textContent()}`);
  await page.locator('.thead h1', { hasText: 'Reporte' }).waitFor();
  await page.waitForTimeout(200);
  // (the cut request is this check's own: exactly one, and its one console line)
  check(problems.requests.length === reqs + 1 && problems.console.length <= cons + 1, `${tag} only the cut request failed`);
  problems.requests.length = reqs;
  problems.console.length = cons;
  await name.off();

  // ---- 5: a thread whose conversation is gone: nothing offers to bring it back, and it says so in plain words
  await mock('/__mock/reset');
  await page.reload();
  const last = (await cardOf('prog-build')).session;
  check(last === null, `${tag} prog-build does not run`);
  await mock('/__mock/scenario', { patch: { id: 'prog-build', conversationKept: false } });
  await mock('/__mock/scenario', { patch: { id: 'prog-almacenamiento', conversationKept: false } });
  await toHome();
  const writes = async () => (await logged((e) => /\/api\/cards\/(prog-build|prog-almacenamiento)\/(wake|reopen|send|message)$/.test(e.path))).length;
  for (const id of ['prog-build', 'prog-almacenamiento']) {
    await thread(id);
    await page.waitForTimeout(500);
    const text = await page.locator('.thread').innerText();
    check(text.includes(F.conversationLost), `${tag} ${id} says its conversation is gone`);
    check(![L.wake, L.chat.asleepLine, L.chat.archivedLine, L.reopen].some((x) => text.includes(x)), `${tag} ${id} promises nothing: ${text.slice(0, 300)}`);
    check((await page.locator('.thread textarea:not([disabled]):not(.xterm-helper-textarea)').count()) === 0, `${tag} ${id} has nowhere to write`);
    await noOverflow('conversation gone');
    await shot(id === 'prog-build' ? '10-sin-conversacion' : '11-archivada-sin-conversacion');
    await openThreadMenu(page);
    const items = await acts();
    check(!/\b(wake|reopen|terminal|switch|move-host)\b/.test(items) && (await page.locator('.cmpop .mnote').textContent()).trim() === F.conversationLost && /delete$/.test(items), `${tag} its menu says it too: ${items}`);
    await shot(id === 'prog-build' ? '12-menu-sin-conversacion' : '13-menu-archivada-sin-conversacion');
    await closeMenu();
  }
  check((await writes()) === 0, `${tag} opening them woke nothing`);
  // restored while another tmux session has its name: it says what to do, offers no Despertar nor Reabrir, and wakes
  // again once the name is free
  const conflict = 'A session with this name is running. Rename the other tmux session to free the name. Nothing was stopped.';
  await mock('/__mock/scenario', { patch: { id: 'prog-build', conversationKept: true, sessionConflict: conflict, line: conflict, canWake: false } });
  await toHome();
  await thread('prog-build');
  await page.waitForTimeout(500);
  const said = await page.locator('.thread').innerText();
  check(said.split(F.sessionConflict).length === 2 && ![L.wake, L.reopen, L.chat.asleepLine].some((x) => said.includes(x)), `${tag} a taken name is said once, in his language, with nothing to press: ${said.slice(0, 300)}`);
  check((await page.locator('.thread textarea:not([disabled]):not(.xterm-helper-textarea)').count()) === 0, `${tag} and nowhere to write`);
  await noOverflow('a taken name');
  await shot('14-nombre-ocupado');
  await openThreadMenu(page);
  check(!/\b(wake|reopen|terminal|switch|move-host)\b/.test(await acts()) && (await page.locator('.cmpop .mnote').textContent()).trim() === F.sessionConflict, `${tag} its menu says it too: ${await acts()}`);
  await shot('15-menu-nombre-ocupado');
  // deleted and restored with the name still taken: the toast says it instead of a plain Restaurada
  await pick('delete');
  await page.locator('.cdlg .btn.danger').click();
  check(await toast(`${L.deleted}${F.restore}`), `${tag} it can be deleted`);
  await page.locator('.toast .tact').click();
  check(await toast(F.sessionConflict), `${tag} restoring it says the name is taken`);
  await mock('/__mock/scenario', { patch: { id: 'prog-build', sessionConflict: null, line: '', canWake: true } });
  await thread('prog-build');
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-build/wake')).length === 1, `${tag} with the name free it wakes as always`);
  await s.close();
}

// ---- marking a thread unread on one device never notifies another one: with the tab hidden and this page the one that
// notifies, the dot arrives and nothing else (no notification, no sound, no number); a question does notify
const NOTIFIES = () => {
  window.__notes = [];
  window.__sounds = 0;
  delete window.PushManager; // the server cannot push to this browser: the page notifies by itself
  const stub = function (title, o) { window.__notes.push(`${title}|${o?.tag}`); };
  stub.permission = 'granted';
  stub.requestPermission = async () => 'granted';
  Object.defineProperty(window, 'Notification', { configurable: true, value: stub });
  if (window.ServiceWorkerRegistration) ServiceWorkerRegistration.prototype.showNotification = async function (title, o) { window.__notes.push(`${title}|${o?.tag}`); };
  HTMLMediaElement.prototype.play = async function () { window.__sounds++; };
};
async function unreadIsQuiet(view) {
  await mock('/__mock/reset');
  const tag = `[${view} ${LANG} no leída en silencio]`;
  const s = await session(view, { initScript: `(${HIDEABLE})();(${NOTIFIES})();` });
  const { page } = s;
  await page.goto(`${WEB}/${view === 'desk' ? '#/inbox' : '#/'}`);
  const row = (id) => page.locator(`.side .row[data-id="${id}"]`);
  await row('prog-batches').waitFor();
  const seen = () => page.evaluate(() => ({ notes: window.__notes, sounds: window.__sounds, title: document.title, cnt: document.querySelector('[data-nav="inbox"] .cnt, .tabbar .cnt')?.textContent ?? '', folders: [...document.querySelectorAll('.fold .ny')].map((n) => n.textContent).join() }));
  await page.evaluate(() => window.__setHidden(true));
  const before = await seen();
  // another device marks it
  await fetch(`${MOCK}/api/cards/prog-batches/unread`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  await row('prog-batches').locator('.fdot').waitFor();
  await page.waitForTimeout(500);
  const after = await seen();
  check(!before.notes.length && JSON.stringify(after) === JSON.stringify(before), `${tag} only its dot arrives: ${JSON.stringify([before, after])}`);
  // the same page does notify a question, also on the thread he marked unread
  for (const id of ['prog-agenda', 'prog-batches']) {
    await mock('/__mock/scenario', { patch: { id, questions: [{ id: `quiet-${id}`, text: '¿Seguimos con la prueba?', askedAt: new Date().toISOString(), via: 'board' }] } });
    await until(async () => (await seen()).notes.filter((n) => n.endsWith(`|${id}`)).length === 1, `${tag} a question on ${id} notifies once: ${JSON.stringify((await seen()).notes)}`);
  }
  await page.evaluate(() => window.__setHidden(false));
  await s.close();
}

// ---- big files (docs/ref-api.md §6): sent in chunks with a progress bar, in the composer and on the terminal ----
const BIG_FILE = path.join(out, 'grabacion-60mb.m4a');
const MiB = 1024 * 1024;
async function bigUpload(view) {
  await mock('/__mock/reset');
  const tag = `[${view} archivo grande]`;
  const s = await session(view);
  const { page, noOverflow } = s;
  const bytes = randomBytes(60 * MiB);
  writeFileSync(BIG_FILE, bytes);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const logged = async (pred) => (await log()).filter(pred);
  const finishes = (card) => logged((e) => e.filename && e.path.startsWith(`/api/cards/${card}/uploads/`) && e.path.endsWith('/finish'));
  const puts = (card) => logged((e) => e.method === 'PUT' && e.path.startsWith(`/api/cards/${card}/uploads/`));
  const pct = (scope) => page.locator(`${scope} .upbar .upp`).textContent().then((t) => Number.parseInt(t ?? '', 10), () => -1);
  const evidence = async (name) => {
    await s.shot(name, { withToast: true });
    shots.at(-1) && evidence.files.push(shots.at(-1));
  };
  evidence.files = [];

  // the composer: a 60 MB recording goes in 4 MiB chunks, four at a time, with a bar over the box; then the text
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await mock('/__mock/conversation', { card: 'prog-tablero', status: { screen: { kind: 'composer' } } });
  const box = page.locator('.ccb textarea');
  await mock('/__mock/scenario', { upload: { hold: true } });
  await page.locator('.ccf input[type="file"]').setInputFiles(BIG_FILE);
  await box.fill('Transcribe la nota de voz');
  await submit(page, box);
  await page.locator('.cc .upbar').waitFor({ timeout: 8000 });
  await until(async () => (await puts('prog-tablero')).length >= 4 && (await pct('.cc')) > 0, `${tag} chunks go out and the bar moves`, 15000);
  const atHold = await puts('prog-tablero');
  check(atHold.length === 4 && atHold.every((e) => e.bytes === 4 * MiB), `${tag} four 4 MiB chunks at once: ${JSON.stringify(atHold.map((e) => [e.offset, e.bytes]))}`);
  check((await page.locator('.cc .upbar .upn').textContent()) === 'grabacion-60mb.m4a' && (await page.locator('.cc .upbar [role="progressbar"]').getAttribute('aria-valuenow')) === String(await pct('.cc')), `${tag} the bar names the file and says its percent`);
  await noOverflow('upload bar in the composer');
  await evidence('subida-compositor');
  await mock('/__mock/scenario', { upload: { hold: false } });
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-tablero/send' && e.body?.text === tr('Transcribe la nota de voz'))).length === 1, `${tag} the text goes once every byte arrived`, 30000);
  const [done] = await finishes('prog-tablero');
  check(done?.bytes === 60 * MiB && done?.sha256 === sha && done.composeOnly === true, `${tag} the server got the exact 60 MB (hash) as a compose-only upload: ${JSON.stringify(done)}`);
  const composed = (await logged((e) => e.path === '/api/cards/prog-tablero/send')).at(-1)?.body;
  check(composed?.uploadIds?.length === 1 && composed.uploadIds[0] === done?.path.split('/')[5], `${tag} the finished upload's id goes with the text: ${JSON.stringify(composed)}`);
  await page.locator('.cc .upbar').waitFor({ state: 'detached' });
  check(!(await page.locator('.ccth .th').count()), `${tag} the bar and the attachment leave once it is sent`);

  // a chunk that fails is sent again; the file still arrives whole
  const before = (await log()).length;
  await mock('/__mock/scenario', { upload: { fail: [8 * MiB] } });
  page.expectedStatus = 503;
  await page.locator('.ccf input[type="file"]').setInputFiles(BIG_FILE);
  await box.fill('Otra vez');
  await submit(page, box);
  await until(async () => (await logged((e) => e.path === '/api/cards/prog-tablero/send' && e.body?.text === 'Otra vez')).length === 1, `${tag} a send with a failed chunk still arrives`, 30000);
  const retried = (await log()).slice(before).filter((e) => e.method === 'PUT' && e.offset === 8 * MiB);
  const again = (await log()).slice(before).find((e) => e.filename);
  check(retried.length === 2 && again?.sha256 === sha, `${tag} the failed chunk was sent again and the bytes match: ${retried.length} tries`);
  check(!(await page.locator('.toast.show').count()), `${tag} a retried chunk shows no error`);
  page.expectedStatus = undefined;

  // cancelling: the bar goes, the server drops what it got, the text and the file come back to the box
  await mock('/__mock/scenario', { upload: { hold: true } });
  page.cancelling = true;
  const cancelAt = (await log()).length;
  await page.locator('.ccf input[type="file"]').setInputFiles(BIG_FILE);
  await box.fill('Esto no va');
  await submit(page, box);
  await page.locator('.cc .upbar').waitFor({ timeout: 8000 });
  await until(async () => (await log()).slice(cancelAt).some((e) => e.method === 'PUT'), `${tag} the cancelled upload had started`, 8000);
  await page.locator('.cc .upbar .upx').click();
  await page.locator('.cc .upbar').waitFor({ state: 'detached' });
  await until(async () => (await log()).slice(cancelAt).some((e) => e.method === 'DELETE' && /\/uploads\/[^/]+$/.test(e.path)), `${tag} cancel drops the server's partial upload`);
  await page.waitForFunction(() => document.querySelector('.ccb textarea')?.value === 'Esto no va');
  check((await page.locator('.ccth .th[title="grabacion-60mb.m4a"]').count()) === 1 && !(await page.locator('.cbk.pend', { hasText: 'Esto no va' }).count()), `${tag} cancel gives back the text and the file`);
  check(!(await logged((e) => e.path === '/api/cards/prog-tablero/send' && e.body?.text === 'Esto no va')).length && !(await page.locator('.toast.show').count()), `${tag} nothing is sent and no error shows`);
  await mock('/__mock/scenario', { upload: { hold: false } });
  page.cancelling = false;
  await page.locator('.ccth .th[title="grabacion-60mb.m4a"] button').click();
  await box.fill('');

  // the terminal: the same file through the paperclip, its path typed into the terminal when it arrives (prog-sync's
  // Terminal tab: a live Codex session opens on Conversación like any session)
  await page.goto(`${WEB}/#/card/prog-sync`);
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await page.locator('.xterm-screen').waitFor();
  await mock('/__mock/scenario', { upload: { hold: true } });
  await page.locator('.termbox input[type="file"]').setInputFiles(BIG_FILE);
  await page.locator('.termbox .upbar').waitFor({ timeout: 8000 });
  await until(async () => (await puts('prog-sync')).length >= 4 && (await pct('.termbox')) > 0, `${tag} terminal: the bar moves`, 15000);
  await noOverflow('upload bar on the terminal');
  await evidence('subida-terminal');
  await mock('/__mock/scenario', { upload: { hold: false } });
  await page.waitForFunction((t) => document.querySelector('.toast.show')?.textContent === t, tr('Listo: la ruta quedó escrita en la terminal'), { timeout: 30000 });
  const [typed] = await finishes('prog-sync');
  check(typed?.sha256 === sha && typed.composeOnly === false, `${tag} terminal: exact bytes, path typed by the server: ${JSON.stringify(typed)}`);
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent?.replace(/\s+/g, '').includes('0000-grabacion-60mb.m4a'), null, { timeout: 5000 }).catch(() => check(false, `${tag} terminal: the path shows in the terminal`));
  check(!(await page.locator('.termbox .upbar').count()), `${tag} terminal: the bar leaves when it is done`);

  // over 2 GB: refused before anything is sent, in plain words
  await page.waitForSelector('.toast.show', { state: 'detached' });
  await page.evaluate(() => {
    const size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size');
    Object.defineProperty(File.prototype, 'size', { configurable: true, get() { return this.name === 'enorme.mov' ? 3 * 1024 ** 3 : size.get.call(this); } });
  });
  const tooBigAt = (await log()).length;
  await page.locator('.termbox input[type="file"]').setInputFiles({ name: 'enorme.mov', mimeType: 'video/quicktime', buffer: Buffer.from('x') });
  await page.waitForFunction((t) => document.querySelector('.toast.show')?.textContent === t, tr('El archivo pesa más de 2 GB.'), { timeout: 4000 }).catch(() => check(false, `${tag} over 2 GB says so`));
  check(!(await log()).slice(tooBigAt).some((e) => e.path.includes('/uploads')), `${tag} over 2 GB sends nothing`);
  console.log(`${tag} evidence: ${evidence.files.join(', ')}`);
  await s.close();
}

// ---- hidden tabs: the server keeps a few streams and terminals for every tab together. A tab hidden for 30 s closes its
// board stream, its conversation stream and its terminal; shown again it reads /api/state and opens them again. A
// terminal that cannot connect says so over the screen, with Reintentar, instead of staying black ----
const HIDEABLE = () => {
  let hidden = false;
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  window.__setHidden = (h) => {
    hidden = h;
    document.dispatchEvent(new Event('visibilitychange'));
  };
};
const live = async () => (await fetch(`${MOCK}/__mock/live`)).json();
async function hiddenTabs(view) {
  await mock('/__mock/reset');
  const tag = `[${view} hidden tabs]`;
  const s = await session(view, { initScript: HIDEABLE, ignoreConsole: /WebSocket connection to .* failed/ });
  const { page } = s;
  if (view === 'desk') {
    await page.clock.install();
    // in steps: one long jump over a live terminal's many timers can stop short (the fake clock's loop limit)
    const skip = async (ms) => {
      for (let t = 0; t < ms; t += 1000) await page.clock.fastForward(1000);
    };
    // a card with a conversation (the board stream + its conversation stream, both counted in sse) and one with a terminal
    // and a conversation card whose Terminal tab was shown once: the terminal stays (hidden) behind Conversación
    for (const [id, want, viaTerm] of [['prog-tablero', { sse: 2, conversation: 1 }], ['prog-sync', { sse: 1, terminals: 1 }], ['prog-tablero', { sse: 2, conversation: 1, terminals: 1 }, true]]) {
      await page.goto(`${WEB}/#/card/${id}`);
      // (a Codex session whose rollout is not readable: its conversation view asks nothing; its Terminal tab holds the socket)
      if (id === 'prog-sync') {
        await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
        await termUp(page);
      } else await page.waitForSelector('.chatv .cbk.k-text');
      if (viaTerm) {
        await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
        await termUp(page);
        await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
        check(await page.locator('.termbox').evaluate((el) => el.hidden), `${tag} the terminal stays mounted, hidden, behind Conversación`);
      }
      const has = (l, w) => Object.entries(w).every(([k, n]) => l[k] === n);
      await until(async () => has(await live(), want), `${tag} ${id}: open card holds ${JSON.stringify(want)}, got ${JSON.stringify(await live())}`);
      const before = await live();
      await page.evaluate(() => window.__setHidden(true));
      await skip(20000);
      await page.waitForTimeout(300);
      const brief = await live();
      check(JSON.stringify(brief) === JSON.stringify(before), `${tag} ${id}: hidden 20 s keeps everything open: ${JSON.stringify(brief)} vs ${JSON.stringify(before)}`);
      await skip(11000);
      await until(async () => { const l = await live(); return !l.sse && !l.conversation && !l.terminals; }, `${tag} ${id}: hidden 31 s closes every stream and the terminal, got ${JSON.stringify(await live())}`);
      const refetch = page.waitForResponse((r) => r.url() === `${MOCK}/api/state` || r.url() === `${WEB}/api/state`, { timeout: 5000 }).then((r) => r.status(), () => 0);
      await page.evaluate(() => window.__setHidden(false));
      check((await refetch) === 200, `${tag} ${id}: shown again it reads /api/state`);
      await until(async () => has(await live(), want), `${tag} ${id}: shown again it reopens ${JSON.stringify(want)}, got ${JSON.stringify(await live())}`);
      if (id === 'prog-sync') {
        await termUp(page).catch(() => check(false, `${tag} the terminal draws the session again`));
        check(!(await page.locator('.tfail').count()), `${tag} no failure state on a terminal that reconnected`);
      }
      // the next case starts on Conversación again
      if (viaTerm || id === 'prog-sync') await page.evaluate(() => { try { localStorage.removeItem('forja.conv.tab.prog-tablero'); localStorage.removeItem('forja.conv.tab.prog-sync'); } catch { /* no storage */ } });
    }
  }
  await s.close();
  // the server refuses the terminal (its limit): a newly opened card says so, with Reintentar, and recovers once a slot is free
  await mock('/__mock/scenario', { refuseTerminals: true });
  const f = await session(view, { ignoreConsole: /WebSocket connection to .* failed/ });
  await f.page.goto(`${WEB}/#/card/prog-sync`);
  await f.page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await f.page.waitForSelector('.termbox .tfail', { timeout: 8000 }).catch(() => check(false, `${tag} a refused terminal shows its failure state`));
  const fail = await f.page.evaluate(() => ({ text: document.querySelector('.tfail p')?.textContent, button: document.querySelector('.tfail button')?.textContent, role: document.querySelector('.tfail')?.getAttribute('role') }));
  check(fail.text === tr('No se pudo conectar con la terminal.') && fail.button === tr('Reintentar') && fail.role === 'alert', `${tag} failure state: ${JSON.stringify(fail)}`);
  await f.shot('terminal-sin-conexion');
  await mock('/__mock/scenario', { refuseTerminals: false });
  await f.page.locator('.tfail button').click();
  await termUp(f.page).catch(() => check(false, `${tag} Reintentar opens the terminal`));
  await f.page.waitForSelector('.termbox .tfail', { state: 'detached', timeout: 3000 }).catch(() => check(false, `${tag} the failure state leaves once the terminal is open`));
  await f.shot('terminal-reintentada');
  await f.close();
}

// ---- an automation's session thread is a conversation like any session (forge-draft): the Conversación / Terminal
// tabs, the composer and the question pinned to it, on a desk and on a phone; no terminal-plus-box layout
async function routineConversation(view) {
  await mock('/__mock/reset');
  const tag = `[${view} rutina con conversación]`;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  await page.goto(`${WEB}/#/card/routine-issues`);
  await page.waitForSelector('.chatv .cbk.k-text');
  const r = await page.evaluate(() => ({
    tabs: [...document.querySelectorAll('.thead .tabs [role="tab"]')].map((b) => `${b.textContent}:${b.getAttribute('aria-selected')}`),
    composer: document.querySelectorAll('.chatv .ccb textarea').length,
    pinned: document.querySelector('.chatv .cabove .qp')?.getAttribute('data-q') ?? null,
    old: document.querySelectorAll('.tbot, .tbot form.say').length,
    model: !!document.querySelector('.chatv [data-slot="model"]'),
  }));
  check(r.tabs.join('|') === `${L.chat.tabChat}:true|${L.chat.tabTerminal}:false` && r.composer === 1 && r.pinned === 'q21' && r.old === 0 && r.model, `${tag} tabs, the new composer and the pinned question: ${JSON.stringify(r)}`);
  await noOverflow('routine conversation');
  await s.shot('light-rutina-conversacion');
  await s.close();
}

// ---- the thread's open questions on its Terminal tab (owner 2026-11-13: "why can't I see on the right the questions
// the session has?"): the same question, answerable there, as one card attached to the terminal: at its right on a wide
// desk (>= 1400 px), at its foot below that, above the key row on a phone (closed to one line there by default); the
// terminal makes room (nothing covers its last rows); Sí and words go through /answer, never typed as keys; closed or
// open is remembered per thread
async function termQuestions(view) {
  await mock('/__mock/reset');
  const tag = `[${view} preguntas en la terminal]`;
  const wide = view === 'wide';
  // wide: 1600 px; desk: a 1280 px window, under the 1400 px where the card moves to the right
  const s = await session(view === 'phone' ? 'phone' : 'desk', { context: { colorScheme: 'light', ...(view === 'phone' ? {} : { viewport: { width: wide ? 1600 : 1280, height: 860 } }) } });
  const { page, noOverflow } = s;
  const card = 'prog-theme';
  await page.goto(`${WEB}/#/card/${card}`);
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(page);
  await page.locator('.tq').waitFor();
  const box = () => page.evaluate(() => {
    const r = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right }; };
    const tq = document.querySelector('.tq');
    return { cls: tq.className, head: tq.querySelector('.tqt .l')?.textContent, term: r('.termbox:not([hidden])'), tq: r('.tq'), keys: r('.dock .keys'), n: tq.querySelector('.tqn span')?.textContent ?? null, q: tq.dataset.q };
  });
  let b = await box();
  if (view === 'phone') {
    check(/\bshut\b/.test(b.cls) && byLang(/^3 preguntas abiertas · /, /^3 open questions · /).test(b.head) && b.tq.bottom <= b.keys.top + 1 && b.term.bottom <= b.tq.top + 1, `${tag} closed to one line above the key row, under the terminal: ${JSON.stringify(b)}`);
    await s.shot('pregunta-terminal-cerrada');
    await page.locator('.tq .tqt').click();
    b = await box();
  }
  check(/\bopen\b/.test(b.cls) && b.head === tr('Necesita tu decisión') && b.n === tr('1 de 3'), `${tag} open: the label, 1 de 3: ${JSON.stringify(b)}`);
  if (wide) check(/\bbeside\b/.test(b.cls) && b.tq.left >= b.term.right - 1 && b.tq.right - b.tq.left >= 320 && b.tq.right - b.tq.left <= 360, `${tag} a wide desk: a column at the terminal's right: ${JSON.stringify(b)}`);
  else check(/\bdock\b/.test(b.cls) && b.term.bottom <= b.tq.top + 1, `${tag} the card under the terminal, covering none of its rows: ${JSON.stringify(b)}`);
  // the terminal made room: its window fits the box that is left (the last row is inside the box)
  const fitsNow = () => page.evaluate(() => { const t = document.querySelector('.termbox:not([hidden])'); const rows = t.querySelectorAll('.xterm-rows > div'); const last = rows[rows.length - 1]?.getBoundingClientRect(); return { ok: !!last && last.bottom <= t.getBoundingClientRect().bottom + 1, last: last?.bottom, box: t.getBoundingClientRect().bottom, rows: rows.length }; });
  await until(async () => (await fitsNow()).ok, `${tag} the terminal's last row is inside its box: ${JSON.stringify(await fitsNow())}`, 4000);
  await noOverflow('questions on the Terminal tab');
  await s.shot('pregunta-terminal');
  // one at a time, next and previous
  await page.locator(tr('.tq .tqn button[aria-label="Pregunta siguiente"]')).click();
  check((await box()).n === tr('2 de 3'), `${tag} next: 2 de 3`);
  await page.locator(tr('.tq .tqn button[aria-label="Pregunta anterior"]')).click();
  check((await box()).n === tr('1 de 3'), `${tag} previous: 1 de 3`);
  // Sí answers through /answer (affirm), no key and nothing typed by the browser
  const sent0 = (await log()).length;
  const first = (await box()).q;
  await page.locator('.tq .b.yn', { hasText: tr('Sí') }).click();
  await until(async () => (await log()).slice(sent0).some((e) => e.path === `/api/cards/${card}/answer` && e.body.questionId === first && e.body.affirm === true), `${tag} Sí posts /answer with affirm`);
  await until(async () => (await page.locator('.tq').getAttribute('data-q')) !== first, `${tag} the next question takes its place`);
  // words: the card's own box (contract §5) answers the question shown
  const second = await page.locator('.tq').getAttribute('data-q');
  await page.locator('.tq .qbox textarea').fill('Mejor el lunes');
  if (view === 'phone') await page.locator('.tq .qsend').click();
  else await page.locator('.tq .qbox textarea').press('Enter');
  await until(async () => (await log()).slice(sent0).some((e) => e.path === `/api/questions/${second}/answer` && e.body.text === tr('Mejor el lunes')), `${tag} words post /answer`);
  check(!(await log()).slice(sent0).some((e) => /\/(send|key|message)$/.test(e.path)), `${tag} nothing typed into the pane by the browser`);
  // closed or open, remembered per thread
  await page.locator('.tq').waitFor();
  await page.locator('.tq .tqt').click();
  check(/\bshut\b/.test((await box()).cls), `${tag} closed to one line`);
  await page.reload();
  await page.locator('.tq').waitFor();
  check(/\bshut\b/.test((await box()).cls), `${tag} still closed after a reload`);
  await page.locator('.tq .tqt').click();
  await page.reload();
  await page.locator('.tq').waitFor();
  check(/\bopen\b/.test((await box()).cls), `${tag} open again after a reload`);
  // and on Conversación it is the composer's pinned question, not this card
  await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
  await page.locator('.cabove .qp').waitFor();
  check(!(await page.locator('.tq').count()), `${tag} Conversación shows the composer's pinned question instead`);
  await s.close();
}

// ---- the acceptance run with real sessions (2026-11-13), the web's part: D04 a message the CLI holds in its queue keeps
// its row and Enviar ya through a reload and on a second device (status.queued); D05 a protocol thread's controls take
// the worker's acknowledgement as success and never point to a terminal; D02 his message that arrives after the answer
// goes back to its place, so the answer is its own turn; D09 ⌘K finds folders and automations
async function realWeb(view) {
  await mock('/__mock/reset');
  const tag = `[${view} sesiones reales]`;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  const card = 'prog-tablero';
  const conv = (body) => mock('/__mock/conversation', { card, ...body });
  const toasts = async () => page.evaluate(() => window.__toasts ?? []);
  const watchToasts = () => page.evaluate(() => { window.__toasts = []; new MutationObserver(() => { const t = document.querySelector('.toast.show')?.textContent; if (t && window.__toasts.at(-1) !== t) window.__toasts.push(t); }).observe(document.body, { subtree: true, childList: true, characterData: true }); });

  // D04 (the 10 points, 3): queued while it works, then a reload: his bubble in the running turn, its mark and Enviar ya
  // are still there (from status.queued), and on a second device
  await conv({ status: { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, phase: 'running', screen: { kind: 'running' } } });
  await page.goto(`${WEB}/#/card/${card}`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.locator('.cstop').waitFor();
  await page.locator('.ccb textarea').fill('COLA-RECARGA');
  // (its /send answered before the reload: a reload during it would cut the request, which is not what is tested)
  const delivered = page.waitForResponse((r) => r.url().endsWith(`/api/cards/${card}/send`), { timeout: 8000 }).then((r) => r.status(), () => 0);
  await submit(page, page.locator('.ccb textarea'));
  const bubble = (p) => p.locator('.ccol > .cbk.pend[data-state="queued"]', { hasText: 'COLA-RECARGA' });
  await bubble(page).waitFor();
  check((await delivered) === 200, `${tag} the queued message was sent`);
  await page.reload();
  await page.waitForSelector('.chatv .cbk.k-text');
  await bubble(page).waitFor({ timeout: 8000 }).catch(() => {});
  const row = async (p) => p.evaluate(() => { const b = [...document.querySelectorAll('.ccol > .cbk.pend[data-state="queued"]')].find((x) => x.textContent.includes('COLA-RECARGA')); return { text: b?.querySelector('.cut')?.textContent ?? null, mark: b?.querySelector('.cus')?.firstChild?.textContent ?? null, now: !!b?.querySelector('[data-act="send-now"]'), pill: !!document.querySelector('[data-slot="queued"]'), row: !!document.querySelector('.cqd') }; });
  const after = await row(page);
  check(after.text === 'COLA-RECARGA' && after.mark === tr('la lee en su siguiente paso') && after.now && !after.pill && !after.row, `${tag} after a reload the queued message keeps its bubble, its mark and Enviar ya: ${JSON.stringify(after)}`);
  await s.shot('real-cola-tras-recargar');
  const other = await session(view, { context: { colorScheme: 'light' } });
  await other.page.goto(`${WEB}/#/card/${card}`);
  await bubble(other.page).waitFor({ timeout: 8000 }).catch(() => {});
  const second = await row(other.page);
  check(second.text === 'COLA-RECARGA' && second.now, `${tag} a second device shows the same bubble: ${JSON.stringify(second)}`);
  const sent0 = (await log()).length;
  await bubble(other.page).locator('[data-act="send-now"]').click();
  await until(async () => (await log()).slice(sent0).some((e) => e.path === `/api/cards/${card}/conversation/control` && e.body.op === 'interrupt'), `${tag} Enviar ya from the second device interrupts`);
  await until(async () => !(await bubble(page).count()), `${tag} delivered: the waiting bubble leaves the first page too`);
  check((await log()).filter((e) => e.path === `/api/cards/${card}/send` && e.body.text === 'COLA-RECARGA').length === 1, `${tag} sent exactly once`);
  await other.close();

  // the server lane's note: with every task finished, what finished stays reachable from a quiet pill (no ring) that
  // opens the panel on the finished list; with neither running nor finished tasks there is no pill
  const iso = (ms) => new Date(Date.now() - ms).toISOString();
  await conv({ tasks: [
    { id: 'f1', kind: 'shell', toolEventId: null, label: 'npm run build', status: 'done', startedAt: iso(300000), endedAt: iso(240000), durationMs: 60000, elapsedMs: 60000, outputBytes: 10, childId: null },
    { id: 'f2', kind: 'agent', toolEventId: null, label: 'Revisar el tablero', status: 'failed', startedAt: iso(600000), endedAt: iso(500000), durationMs: 100000, elapsedMs: 100000, outputBytes: null, childId: 'f2' },
  ] });
  const pill = page.locator('[data-slot="tasks"]');
  await until(async () => (await pill.count()) === 1 && (await pill.textContent()) === tr('Terminados · 2'), `${tag} a quiet Terminados · 2 pill with every task finished`);
  check(!(await pill.locator('.fspin').count()) && (await pill.getAttribute('class')).includes('quiet'), `${tag} the finished pill has no ring`);
  await pill.click();
  await page.locator('.dp .cbg').waitFor();
  const panel = await page.evaluate(() => ({ heads: [...document.querySelectorAll('.cbg h3')].map((h) => h.textContent), rows: [...document.querySelectorAll('.cbg h3[data-section="done"] + ul li button')].map((b) => b.dataset.task), none: !!document.querySelector('.cbg .ctk-none') }));
  check(panel.heads.join('|') === tr('En curso · 0|Terminados · 2') && panel.rows.join('|') === 'f1|f2' && panel.none, `${tag} it opens on the panel, nothing running and what finished: ${JSON.stringify(panel)}`);
  await s.shot('real-solo-terminados');
  await page.locator(view === 'phone' ? '.cbg .cdh .cmc.back' : '.cbg .cdh .cmc').click();
  await conv({ tasks: [] });
  await until(async () => !(await pill.count()), `${tag} no pill with no tasks at all`);

  // D02: his message reaches this page after the answer to it (another device, a late stream): it goes back before the
  // answer, which then is its own turn, not part of the previous one
  // (on a quiet thread of its own: the one above is still answering its queued message)
  const quiet = 'customer-001';
  await page.goto(`${WEB}/#/card/${quiet}`);
  await page.waitForSelector('.chatv .cbk.k-text');
  const t0 = Date.now();
  await mock('/__mock/conversation', { card: quiet, append: [{ k: 'text', md: 'RESPUESTA-TARDE: la respuesta a su mensaje.', at: new Date(t0).toISOString() }] });
  // (its words appear one after another: wait for the whole answer, as he would have read it)
  await page.locator('.cbk.k-text', { hasText: tr('la respuesta a su mensaje') }).waitFor();
  await mock('/__mock/conversation', { card: quiet, append: [{ k: 'user', text: 'PREGUNTA-TARDE desde el teléfono', at: new Date(t0 - 3000).toISOString() }] });
  await page.locator('.cbk.k-user', { hasText: 'PREGUNTA-TARDE' }).waitFor();
  await page.locator('.cbk.k-text', { hasText: tr('la respuesta a su mensaje') }).waitFor();
  const order = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.ccol > .cbk')];
    const u = all.findIndex((b) => b.textContent.includes('PREGUNTA-TARDE'));
    const a = all.findIndex((b) => b.textContent.includes('RESPUESTA-TARDE'));
    return { u, a, between: all.slice(u + 1, a).map((b) => b.className), last: all.slice(-4).map((b) => `${b.className}|${b.textContent.slice(0, 30)}`) };
  });
  check(order.u >= 0 && order.a === order.u + 1, `${tag} the late message goes right before its answer (a turn of its own): ${JSON.stringify(order)}`);
  await s.shot('real-mensaje-tarde');

  // D05: a protocol thread: a control the worker took ({ok:true}) is a success; a refusal points to the Registro
  const made = await (await fetch(`${MOCK}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'prog-protocolo', task: 'Revisa la cola', agent: 'claude', board: 'programas', transport: 'protocol' }) })).json();
  const pid = made.id ?? made.card?.id ?? 'prog-protocolo';
  await page.goto(`${WEB}/#/card/${pid}`);
  await page.locator('.chatv .ccb textarea').waitFor();
  await mock('/__mock/conversation', { card: pid, status: { working: { verb: null, elapsedMs: 0, tokens: 0 }, phase: 'working', screen: { kind: 'running' } } });
  await page.locator('.cstop').waitFor();
  await watchToasts();
  await page.locator('.ccb textarea').fill('COLA-PROTOCOLO');
  await submit(page, page.locator('.ccb textarea'));
  await page.locator('.ccol > .cbk.pend [data-act="send-now"]').click();
  await until(async () => (await toasts()).length > 0, `${tag} Enviar ya says what happened`);
  let said = await toasts();
  check(said.every((x) => !byLang(/terminal|no lo aceptó/i, /terminal|didn't accept/i).test(x)) && said.includes(tr('Enviado ahora')) && !said.some((x) => byLang(/Detenido/, /Stopped/).test(x)), `${tag} (N05: Enviar ya says Enviado ahora, never Detenido) a protocol control the worker took is a success: ${JSON.stringify(said)}`);
  // a refusal on a protocol thread names its Registro, never a terminal
  await mock('/__mock/conversation', { card: pid, status: { working: { verb: null, elapsedMs: 0, tokens: 0 }, phase: 'working', screen: { kind: 'running' } } });
  await page.locator('.cstop').waitFor();
  await page.route(`**/api/cards/${pid}/conversation/control`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ accepted: false }) }));
  await watchToasts();
  await page.locator('.cstop').click();
  await until(async () => (await toasts()).length > 0, `${tag} a refusal is said`);
  said = await toasts();
  check(said.includes(tr('La sesión no lo aceptó. Revisa el registro.')) && said.every((x) => !/terminal/i.test(x)), `${tag} a protocol refusal points to the Registro: ${JSON.stringify(said)}`);
  await page.unroute(`**/api/cards/${pid}/conversation/control`);
  await s.shot('real-protocolo-control');

  // pass 2 (N03): a protocol answer streamed under one id and finished under another (the real Claude journal) ends as
  // ONE readable block, here and on a second device: no copy, no words still fading, no caret
  const twin = await session(view, { context: { colorScheme: 'light' } });
  await twin.page.goto(`${WEB}/#/card/${pid}`);
  await twin.page.locator('.chatv .ccb textarea').waitFor();
  await mock('/__mock/conversation', { card: pid, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });
  const LANTERN = 'La linterna azul colgaba al borde del puerto, meciéndose despacio mientras la tarde caía sobre el agua. Su luz era fresca y paciente, un pequeño mar de claridad que guiaba a los barcos de regreso. LINTERNA-FIN';
  await mock('/__mock/conversation', { card: pid, stream: { text: LANTERN, ms: 25, words: 3, otherId: true } });
  for (const [p, who] of [[page, 'this page'], [twin.page, 'a second device']]) {
    await p.locator('.cbk.k-text', { hasText: 'LINTERNA-FIN' }).first().waitFor({ timeout: 10000 });
    await p.waitForTimeout(1500);
    const one = await p.evaluate(() => ({ blocks: [...document.querySelectorAll('.cbk.k-text')].filter((b) => b.textContent.includes('La linterna azul')).length, streaming: document.querySelectorAll('.cbk.k-text .md.streaming').length, fading: document.querySelectorAll('.cbk.k-text .w').length, caret: document.querySelectorAll('.cbk.k-text .caret').length }));
    check(one.blocks === 1 && !one.streaming && !one.fading && !one.caret, `${tag} N03 a streamed answer whose final has another id ends as one readable block on ${who}: ${JSON.stringify(one)}`);
  }
  await s.shot('real2-texto-en-vivo-un-bloque');
  await twin.close();

  // pass 2 (N07, web side): a fast model's whole answer arrives within a second (deltas over ~900 ms, the final right
  // after): it still flows word by word, with at least 4 different lengths painted before the whole text
  const FAST = Array.from({ length: 64 }, (_, i) => `palabra${i + 1}`).join(' ') + ' RAPIDO-FIN';
  await page.evaluate(() => {
    window.__flow = { lengths: [], done: false };
    const tick = () => {
      const b = [...document.querySelectorAll('.cbk.k-text')].find((x) => x.textContent.includes('palabra1 '));
      if (b) {
        const n = b.textContent.trim().length;
        const L = window.__flow.lengths;
        if (L[L.length - 1] !== n) L.push(n);
        if (b.textContent.includes('RAPIDO-FIN') && !b.querySelector('.md.streaming')) window.__flow.done = true;
      }
      if (!window.__flow.done) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await mock('/__mock/conversation', { card: pid, stream: { text: FAST, ms: 110, words: 9 } });
  await until(async () => page.evaluate(() => window.__flow.done), `${tag} N07 the fast answer finishes`, 8000);
  const flow = await page.evaluate(() => window.__flow.lengths);
  const full = Math.max(...flow);
  check(flow.filter((n) => n < full).length >= 4, `${tag} N07 a one-second answer is painted in at least 4 steps before the whole text: ${JSON.stringify(flow)}`);

  // pass 2 (N04): a Codex protocol turn sends its own message items (userMessage, reasoning) as rows: they are not
  // steps, and nothing already on screen moves while they arrive
  await mock('/__mock/conversation', { card: pid, status: { working: { verb: null, elapsedMs: 0, tokens: 0 }, phase: 'working', screen: { kind: 'running' } } });
  await page.locator('.cstop').waitFor();
  const tops = () => page.evaluate(() => { const v = document.querySelector('.cscroll').getBoundingClientRect().top; return [...document.querySelectorAll('.ccol > .cbk[data-id]')].slice(-4).map((b) => Math.round((b.getBoundingClientRect().top - v) * 10) / 10); });
  const topsBefore = await tops();
  for (const [i, name] of ['userMessage', 'reasoning', 'agentMessage'].entries()) {
    await mock('/__mock/conversation', { card: pid, append: [{ id: `xp:item:${i}`, k: 'tool', kind: 'other', name, label: name, status: 'running' }] });
    await page.waitForTimeout(250);
    await mock('/__mock/conversation', { card: pid, append: [{ id: `xp:item:${i}`, k: 'tool', kind: 'other', name, label: name, status: 'done' }] });
    await page.waitForTimeout(250);
  }
  const topsAfter = await tops();
  const moved = Math.max(0, ...topsBefore.map((x, i) => Math.abs(x - (topsAfter[i] ?? x))));
  check(moved <= 1 && !(await page.locator('.cbk', { hasText: /^(userMessage|reasoning|agentMessage)$/ }).count()), `${tag} N04 a Codex turn's message items are not rows and move nothing (${moved} px): ${JSON.stringify({ topsBefore, topsAfter })}`);
  await mock('/__mock/conversation', { card: pid, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });

  // pass 2 (N08): reading far above, new messages arrive (his own from another device too): "N nuevos" counts them and
  // takes him to the first one
  await page.goto(`${WEB}/#/card/${card}`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(500);
  await conv({ append: [{ id: 'n8:u', k: 'user', text: 'NUEVO-UNO desde el escritorio' }] });
  await page.waitForTimeout(300);
  await conv({ append: [{ id: 'n8:t', k: 'text', md: 'NUEVO-DOS: la respuesta.' }] });
  await page.locator('.cjump.cnewb').waitFor({ timeout: 5000 }).catch(() => {});
  const fresh = await page.locator('.cjump.cnewb').textContent().catch(() => null);
  check(fresh === tr('2 nuevos'), `${tag} N08 scrolled up, the new messages show as "2 nuevos": ${fresh}`);
  check(!(await page.locator('.cnav .cnb', { hasText: tr('Siguiente sin leer') }).count()), `${tag} N08 one pill: no "Siguiente sin leer" beside "N nuevos"`);
  await s.shot('real2-n-nuevos');
  await page.locator('.cjump.cnewb').click();
  await until(async () => page.evaluate(() => { const v = document.querySelector('.cscroll').getBoundingClientRect(); const n = document.querySelector('.cbk[data-id="n8:u"]')?.getBoundingClientRect(); return !!n && n.top >= v.top - 1 && n.bottom <= v.bottom + 1; }), `${tag} N08 "N nuevos" takes him to the first new message (in view; at the top when there is room below it)`);

  // D09: ⌘K finds a folder (it opens in the list, at the top) and an automation
  await page.goto(`${WEB}/${view === 'desk' ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .fold[data-folder="programas"]');
  if (!(await page.locator('.fold[data-folder="programas"] .sec.closed').count())) await page.locator('.fold[data-folder="programas"] .sec').click();
  if (view === 'phone') await page.goto(`${WEB}/#/card/prog-sync`);
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal input');
  await page.keyboard.type('Programas');
  await page.locator('.pal .pi[data-key="f:programas"]').waitFor();
  check((await page.locator('.pal .pi[data-key="f:programas"] small').textContent()) === tr('Carpeta'), `${tag} ⌘K finds the folder Programas`);
  await noOverflow('palette with a folder');
  await s.shot('real-paleta-carpeta');
  await page.locator('.pal .pi[data-key="f:programas"]').click();
  await until(async () => (await page.locator('.fold[data-folder="programas"] .sec[aria-expanded="true"]').count()) === 1, `${tag} the folder opens`);
  await page.waitForTimeout(400);
  const at = await page.evaluate(() => { const list = document.querySelector('.side .list'); const f = document.querySelector('.fold[data-folder="programas"]').getBoundingClientRect(); const l = list.getBoundingClientRect(); return { top: Math.round(f.top - l.top), url: location.hash, scroll: Math.round(list.scrollTop), room: list.scrollHeight - list.clientHeight }; });
  // (at its top, or as far as the list scrolls: the 10 points, 8 put a section and an entry above the folders)
  check((Math.abs(at.top) <= 2 || at.scroll >= at.room - 1) && (view === 'desk' || at.url === '#/'), `${tag} the list shows the folder at its top${view === 'phone' ? ' (the phone goes to the list)' : ''}: ${JSON.stringify(at)}`);
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal input');
  await page.keyboard.type('Cambios del');
  await page.locator('.pal .pi[data-key="auto:changes"]').waitFor();
  await page.locator('.pal .pi[data-key="auto:changes"]').click();
  await page.waitForURL(/#\/automatizacion\/changes$/);
  check(true, `${tag} an automation opens from ⌘K`);
  await s.close();
}

// ---- a turn that runs stays still (the owner's report 2026-11-13: "it bounces a lot"), in the steps contract's layout
// (owner's GO 2026-11-30, like the Codex app): while it works, his message, "Trabajando · N s" over a hairline, then
// the agent's text and every step as its own row in transcript order as they come (a step that runs spins in its row),
// and the status line last ("Pensando" while no step runs). Sampled every animation frame for each transport's
// event shapes (Claude and Codex, terminal and protocol): (a) what is already on screen never moves (each block's top
// inside the conversation; the status line, the turn's last line, is the only thing that moves down) and nothing shown
// is removed; (b) the live turn never gets shorter; (c) pinned to the end, the last line keeps its distance to the
// composer within 1 px. When the turn
// ends its head becomes "Trabajó 14 s ›" in place, folds the intermediate text and steps, and keeps the final answer with
// Copiar under it; opening the head brings them back in order.
const SHAPES = {
  // Claude Code in a terminal: its tool calls with their kinds, thinking, the pane's live line, a turn_duration at the end
  'claude-terminal': { card: 'prog-tablero', tool: (k, label, kind) => ({ k: 'tool', kind, name: kind === 'bash' ? 'Bash' : kind === 'read' ? 'Read' : 'Grep', label }), thinking: true, live: true, stream: false, end: true },
  // Codex in a terminal: every call is an exec with its command; no thinking rows; task_complete at the end
  'codex-terminal': { card: 'prog-compare', tool: (k, label) => ({ k: 'tool', kind: 'bash', name: 'exec', label }), thinking: false, live: false, stream: false, end: true },
  // a Claude protocol session: items named by their tool, text written in deltas, the end only in its status
  // (its final text comes under another id than its deltas, as the real Claude journal numbers them)
  'claude-protocol': { card: 'prog-tablero', tool: (k, label, kind) => ({ k: 'tool', kind: 'other', name: kind === 'bash' ? 'Bash' : kind === 'read' ? 'Read' : 'Grep', label: kind === 'bash' ? 'Bash' : kind === 'read' ? 'Read' : 'Grep' }), thinking: false, live: false, stream: true, otherId: true, end: false },
  // a Codex protocol session: commandExecution items, its own reasoning items (not steps), deltas, no turn event
  'codex-protocol': { card: 'prog-compare', tool: () => ({ k: 'tool', kind: 'other', name: 'commandExecution', label: 'commandExecution' }), thinking: false, live: false, stream: true, end: false, reasoning: true },
};
async function stableTurn(view) {
  for (const [shape, sh] of Object.entries(SHAPES)) {
    if (process.env.VERIFY_SHAPE && process.env.VERIFY_SHAPE !== shape) continue;
    await mock('/__mock/reset');
    const tag = `[${view} turno estable · ${shape}]`;
    const scheme = (view === 'desk') === (shape.startsWith('claude')) ? 'light' : 'dark';
    const s = await session(view, { context: { colorScheme: scheme, permissions: ['clipboard-read', 'clipboard-write'] } });
    const { page } = s;
    const card = sh.card;
    const conv = (body) => mock('/__mock/conversation', { card, ...body });
    await conv({ status: { working: null, screen: { kind: 'composer' } } });
    await page.goto(`${WEB}/#/card/${card}`);
    await page.waitForSelector('.chatv .cbk.k-text');
    await page.locator('.cstop').waitFor({ state: 'detached' });
    await page.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const S = (window.__stable = { frames: 0, footNotLast: 0, maxShift: 0, worst: '', removed: 0, gone: [], drops: 0, maxDrop: 0, gapMin: Infinity, gapMax: -Infinity, inTurn: false, ended: false, liveMax: 0, steps: [], doing: [] });
      const col = document.querySelector('.ccol');
      const tops = new WeakMap();
      const known = new Set();
      let lastLive = null;
      const frame = () => {
        S.frames++;
        const heads = col.querySelectorAll(':scope > .cbk.k-work');
        const head = heads[heads.length - 1];
        // the turn ended: its head says so in the same frame it folds (what folds is measured after, on purpose)
        if (S.inTurn && head?.dataset.running === '0') S.ended = true;
        if (!S.ended) {
          const colTop = col.getBoundingClientRect().top;
          const blocks = [...col.querySelectorAll(':scope > .cbk')];
          for (const el of known) if (!el.isConnected) { S.removed++; S.gone.push(`${el.className}: ${el.textContent.slice(0, 40)}`); known.delete(el); }
          for (const el of blocks) {
            known.add(el);
            // (the status line is the running turn's last line: it moves down as the turn grows, by design)
            const top = el.getBoundingClientRect().top - colTop;
            if (!tops.has(el)) tops.set(el, top);
            else if (el.classList.contains('k-foot')) tops.set(el, top);
            else {
              const d = Math.abs(top - tops.get(el));
              if (d > S.maxShift) { S.maxShift = d; S.worst = el.className; }
            }
          }
        }
        if (S.inTurn && !S.ended) {
          const feet = col.querySelectorAll(':scope > .cbk.k-foot');
          const foot = feet[feet.length - 1];
          // the running turn's last line (its text or his bubble; the status line when nothing came yet)
          const all = col.querySelectorAll(':scope > .cbk');
          const end = all[all.length - 1];
          if (head && foot && end) {
            const h = end.getBoundingClientRect().bottom - head.getBoundingClientRect().top;
            const snap = [];
            for (let el = head; el; el = el.nextElementSibling) snap.push(`${el.className}:${el.dataset.id ?? ''}:${Math.round(el.getBoundingClientRect().height)}:${el.textContent.slice(0, 24)}`);
            if (lastLive !== null && h < lastLive - 0.5) { S.drops++; S.maxDrop = Math.max(S.maxDrop, lastLive - h); if (!S.dropAt) S.dropAt = { before: S.snap, after: snap }; }
            S.snap = snap;
            lastLive = h;
            S.liveMax = Math.max(S.liveMax, h);
            // (only while the conversation is taller than its box: a short one grows down towards the composer)
            const sc = document.querySelector('.cscroll');
            if (sc.scrollHeight > sc.clientHeight + 2) {
              // pinned to the end: how far the view is from the conversation's end (its last line can be a text, a bubble or
              // the status line, each with its own margin)
              const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
              S.gapMin = Math.min(S.gapMin, gap);
              S.gapMax = Math.max(S.gapMax, gap);
            }
            // every step is its own row as soon as it starts (the steps contract), and the status line ends the turn
            let n = 0;
            let lastEl = null;
            for (let el = head.nextElementSibling; el; el = el.nextElementSibling) {
              if (el.matches('.k-act')) n += el.querySelectorAll('li.cai[data-status]:not(.cexp)').length;
              if (!el.matches('.pend')) lastEl = el;
            }
            if (lastEl !== foot) S.footNotLast++;
            if (S.steps.at(-1) !== String(n)) S.steps.push(String(n));
            // what it does now: the rows that spin, and the status line's words
            const spinning = [...head.parentElement.querySelectorAll(':scope > .cbk.k-act li.cai[data-status="running"]')].filter((li) => li.querySelector(':scope > .caib .fspin')).map((li) => li.querySelector(':scope > .caib .l').textContent);
            const now = [...spinning, foot.querySelector('.cturnf')?.textContent ?? ''].filter(Boolean).join(' + ');
            if (now && S.doing.at(-1) !== now) S.doing.push(now);
          }
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    const wait = (ms) => page.waitForTimeout(ms);
    const at = () => new Date().toISOString();
    const say = async (id, md) => {
      if (!sh.stream) return conv({ append: [{ id, k: 'text', md }] });
      await conv({ stream: { text: md, ms: 25, words: 3, otherId: !!sh.otherId } });
      await page.locator('.cbk.k-text', { hasText: md.replace(/[*`]/g, '').slice(-20) }).last().waitFor();
      await wait(300);
    };
    // (the seed's last turn of this card ends first: a session at rest has ended its turn)
    if (shape.startsWith('claude')) await conv({ append: [{ id: 'st:end0', k: 'turn', ms: 60000 }] });
    const user = { id: sh.stream ? 'user:41' : 'st:u', k: 'user', text: 'Busca dónde se valida la sesión y corrígelo.', at: at() };
    await conv({ append: [user], status: { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, screen: { kind: 'running' } } });
    await page.locator('.cbk.k-work[data-running="1"]').last().waitFor();
    await page.evaluate(() => (window.__stable.inTurn = true));
    if (sh.thinking) await conv({ append: [{ id: 'st:th1', k: 'thinking', ms: 2000 }] });
    await wait(500);
    const labels = ['auth.ts', 'guard · src', 'session.ts', 'npm test -- auth', 'Editar la validación', 'npm test -- auth', 'server.log', 'npm test'];
    const kinds = ['read', 'search', 'read', 'bash', 'bash', 'bash', 'read', 'bash'];
    for (let k = 0; k < 8; k++) {
      // the terminal shows a block that comes and goes (text, then a long command): only the foot's line says it
      if (sh.live) await conv({ live: k % 2 ? `● Locating guard code\n  Bash(cd server && sed -n '1,200p' src/auth.ts | grep -n guard && npm test -- auth --reporter=dot ${k})` : null });
      if (sh.reasoning) await conv({ append: [{ id: `xp:r:${k}`, k: 'tool', kind: 'other', name: 'reasoning', label: 'reasoning', status: 'done' }] });
      await wait(250);
      const id = `st:c${k}`;
      const base = { id, ...sh.tool(k, labels[k], kinds[k]), at: at() };
      await conv({ append: [{ ...base, status: 'running' }] });
      await wait(350);
      await conv({ append: [{ ...base, status: 'done', ms: 900 + k * 100, summary: 'ok' }], ...(sh.live ? { live: null } : {}) });
      await wait(200);
      if (k === 2) await say('st:t1', 'Encontré el guardia: valida la sesión antes de leer la cookie. Lo muevo **después** de la lectura.');
      if (k === 4) {
        if (sh.thinking) await conv({ append: [{ id: 'st:th2', k: 'thinking', ms: 3000 }] });
        await say('st:t2', 'El cambio pasa las pruebas de auth; corro el resto para estar seguro.');
        await wait(900);
        if (sh.live) await conv({ live: '● Running the full suite\n  Bash(npm test)' });
        await wait(300);
        check((await page.locator('.cbk.k-text', { hasText: tr('Encontré el guardia') }).count()) === 1, `${tag} the agent's text shows as text while it works`);
        await s.shot(`${scheme}-ten-1-${shape}-a-la-mitad`);
      }
    }
    if (sh.live) await conv({ live: null });
    await say('st:t3', 'Listo. La sesión se valida después de leer la cookie y las pruebas pasan (212 de 212). Dejé el cambio en `server/src/auth.ts`.');
    await wait(sh.stream ? 300 : 1200);
    await conv({ ...(sh.end ? { append: [{ id: 'st:r', k: 'turn', ms: 14000 }] } : {}), status: { working: null, screen: { kind: 'composer' } } });
    await page.locator('.cbk.k-work[data-running="0"]').last().waitFor();
    await wait(600);
    await s.shot(`${scheme}-ten-2-${shape}-termino`);
    const r = await page.evaluate(() => ({ ...window.__stable, gone: [...new Set(window.__stable.gone)] }));
    console.log(`${tag} frames ${r.frames} · max shift of what was on screen ${r.maxShift.toFixed(2)} px · removed ${r.removed} · live area drops ${r.drops} (max ${r.maxDrop.toFixed(2)} px, grew to ${Math.round(r.liveMax)} px) · last line to composer ${r.gapMin.toFixed(2)}–${r.gapMax.toFixed(2)} px · steps ${r.steps.join('→')} · now ${r.doing.join(' | ')}`);
    check(r.frames > 300, `${tag} sampled every frame: ${r.frames}`);
    check(r.maxShift <= 0.5, `${tag} nothing already on screen moved: ${r.maxShift} px (${r.worst})`);
    check(r.removed === 0, `${tag} nothing shown was removed: ${r.gone.join(' / ')}`);
    check(r.footNotLast === 0, `${tag} the status line is always the running turn's last line: ${r.footNotLast} frames not`);
    check(r.drops === 0, `${tag} the live turn never got shorter: ${r.drops} drops, up to ${r.maxDrop} px ${JSON.stringify(r.dropAt ?? null)}`);
    check(r.gapMax - r.gapMin <= 1, `${tag} pinned to the end, the last line stays put: ${r.gapMin}–${r.gapMax} px`);
    check(r.steps.join('|') === '0|1|2|3|4|5|6|7|8', `${tag} each step is its own row as soon as it starts, in order: ${r.steps.join('→')}`);
    const said = r.doing.join(' | ');
    if (shape === 'claude-terminal') check(/auth\.ts/.test(said) && /guard · src/.test(said) && /npm test -- auth/.test(said) && byLang(/Pensando/, /Thinking/).test(said), `${tag} the step that runs spins in its own row; the status line says Pensando between steps: ${said}`);
    if (shape === 'codex-terminal') check(/npm test/.test(said), `${tag} the step that runs spins in its own row: ${said}`);
    if (shape === 'codex-protocol') check(said.includes(L.chat.protocolStep.bash) && !/commandExecution|reasoning/.test(said), `${tag} a protocol item says what it is in words: ${said}`);
    // ended: one head that folds everything intermediate; the final answer stays, with Copiar under it
    const head = await page.locator('.cbk.k-work').last().textContent();
    check(sh.end ? head === tr('Trabajó 14 s') : byLang(/^Trabajó \d+ s$/, /^Worked for \d+s$/).test(head ?? ''), `${tag} the head says how long it worked, in place: ${head}`);
    const folded = await page.evaluate(() => {
      const all = [...document.querySelectorAll('.ccol > .cbk')];
      const after = all.slice(all.lastIndexOf([...document.querySelectorAll('.ccol > .cbk.k-work')].at(-1)));
      return { interim: [...document.querySelectorAll('.cbk.k-text')].filter((b) => /Encontré el guardia|El cambio pasa/.test(b.textContent)).length, final: [...document.querySelectorAll('.cbk.k-text')].filter((b) => b.textContent.includes('212 de 212')).length, copy: !!after.at(-1)?.querySelector('[data-act="copy-reply"]'), rows: after.filter((b) => b.classList.contains('mid')).length, last: after.map((b) => b.className) };
    });
    check(folded.interim === 0 && folded.final === 1 && folded.copy && folded.rows === 0, `${tag} folded: only the final answer and Copiar: ${JSON.stringify(folded)}`);
    // Copiar under the answer copies its markdown
    if (shape === 'claude-terminal') {
      await page.locator('.ccol > .cbk.k-copy').last().locator('[data-act="copy-reply"]').click();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      check(copied === tr('Listo. La sesión se valida después de leer la cookie y las pruebas pasan (212 de 212). Dejé el cambio en `server/src/auth.ts`.'), `${tag} Copiar copies the answer as markdown: ${copied}`);
    }
    await page.locator('.cbk.k-work').last().locator('button.cworkb').click();
    const opened = await page.evaluate(() => {
      const all = [...document.querySelectorAll('.ccol > .cbk')];
      const i1 = all.findIndex((b) => b.textContent.includes('Encontré el guardia'));
      const i2 = all.findIndex((b) => b.textContent.includes('El cambio pasa'));
      const fin = all.findIndex((b) => b.textContent.includes('212 de 212'));
      return { i1, i2, fin, mid: all.filter((b) => b.classList.contains('mid')).length, steps: all.filter((b) => b.classList.contains('mid') && b.classList.contains('k-act')).length };
    });
    check(opened.i1 > 0 && opened.i1 < opened.i2 && opened.i2 < opened.fin && opened.steps >= 1, `${tag} opened, the intermediate part comes back in order before the answer: ${JSON.stringify(opened)}`);
    if (shape === 'claude-terminal' || shape === 'codex-protocol') await s.shot(`${scheme}-ten-2-${shape}-abierto`);
    // (the 10 points, 9) the turn ended and the session only waits on its own background job: every "working" sign of
    // the thread follows the same truth as its header: no spinner head, no status line, no Detener, the normal
    // composer; one calm line with the clock says what it waits on; what he sends is a new turn
    await mock('/__mock/scenario', { patch: { id: card, activity: { state: 'background', job: { label: 'npm run dev', since: new Date(Date.now() - 3 * 3600000).toISOString(), kind: 'shell', alive: true, quietMs: null } } } });
    await page.locator('.thead .hst').waitFor();
    await page.locator('.ccol > .cbk.k-wait').waitFor();
    const waiting = await page.evaluate(() => ({
      header: document.querySelector('.thead .hst')?.textContent,
      clock: !!document.querySelector('.thead .hg .fclock'),
      line: document.querySelector('.ccol > .cbk.k-wait .l')?.textContent,
      runningHead: document.querySelectorAll('.cbk.k-work[data-running="1"]').length,
      foot: document.querySelectorAll('.cbk.k-foot').length,
      headSpin: document.querySelectorAll('.cbk.k-work .fspin').length,
      lastHead: [...document.querySelectorAll('.cbk.k-work')].at(-1)?.textContent,
      stop: document.querySelectorAll('.cstop').length,
      placeholder: document.querySelector('.ccb textarea')?.getAttribute('placeholder'),
      send: document.querySelector('.ccs')?.getAttribute('aria-label'),
    }));
    check(waiting.header === tr('Esperando a npm run dev · 3 h') && waiting.clock && waiting.line === waiting.header && !waiting.runningHead && !waiting.foot && !waiting.headSpin && byLang(/^Trabajó/, /^Worked/).test(waiting.lastHead ?? '') && !waiting.stop && !byLang(/mientras trabaja/, /while it works/).test(waiting.placeholder ?? '') && waiting.send === tr('Enviar'), `${tag} waiting on its own job after the turn: one truth in the header and the body: ${JSON.stringify(waiting)}`);
    if (shape === 'claude-terminal') await s.shot(`${scheme}-ten-9-${shape}-esperando-tras-el-turno`);
    // (owner 2026-11-13) its turn is over but its own agents work, or a command of its own runs: WORKING (the ring in
    // the header, the row and the folder's count), the same words in the header and in one calm line under the turn,
    // always with how long; still no Detener and the normal composer
    const ago = (ms) => new Date(Date.now() - ms).toISOString();
    for (const [st, act, said] of [
      ['agents', { state: 'agents', count: 3, job: { label: 'Revisar diseño', since: ago(5 * 60000), kind: 'agent', alive: true, quietMs: null } }, `${L.forge.wait.agents('Revisar diseño', 2)} · ${L.dur.min(5)}`],
      ['command', { state: 'command', job: { label: 'npm test', since: ago(4 * 3600000), kind: 'shell', alive: true, quietMs: 45 * 60000, cpuPct: 3 } }, `${L.forge.wait.command('npm test')} · ${L.dur.h(4)} · ${L.forge.wait.quiet(L.dur.min(45))}`],
    ]) {
      await mock('/__mock/scenario', { patch: { id: card, activity: act } });
      await page.locator(`.ccol > .cbk.k-wait[data-state="${st}"]`).waitFor();
      const w = await page.evaluate((id) => ({
        header: document.querySelector('.thead .hst')?.textContent,
        ring: !!document.querySelector('.thead .hg .fspin'),
        row: document.querySelector(`.side .row[data-id="${id}"]`) ? !!document.querySelector(`.side .row[data-id="${id}"] .g .fspin`) : null,
        line: document.querySelector('.ccol > .cbk.k-wait .l')?.textContent,
        lineRing: !!document.querySelector('.ccol > .cbk.k-wait .fspin'),
        stop: document.querySelectorAll('.cstop').length,
        placeholder: document.querySelector('.ccb textarea')?.getAttribute('placeholder'),
      }), card);
      check(w.header === said && w.ring && w.row !== false && w.line === said && w.lineRing && !w.stop && !byLang(/mientras trabaja/, /while it works/).test(w.placeholder ?? ''), `${tag} ${st}: working, said the same in the header and the thread, no Detener: ${JSON.stringify(w)}`);
      if (shape === 'claude-terminal') await s.shot(`${scheme}-06-${st}-${view}`);
    }
    // the time ticks: 1 min becomes 2 min without a reload (the clock moves every 30 s)
    if (shape === 'claude-terminal' && view === 'desk' && scheme === 'light') {
      await mock('/__mock/scenario', { patch: { id: card, activity: { state: 'command', job: { label: 'npm test', since: ago(88000), kind: 'shell', alive: true, quietMs: null } } } });
      await page.waitForFunction((t) => document.querySelector('.thead .hst')?.textContent === t, tr('Corriendo · npm test · 1 min'));
      await page.waitForFunction((t) => document.querySelector('.thead .hst')?.textContent === t, tr('Corriendo · npm test · 2 min'), { timeout: 40000 });
      check(true, `${tag} the duration ticks`);
    }
    // back to the background job the next steps expect
    await mock('/__mock/scenario', { patch: { id: card, activity: { state: 'background', job: { label: 'npm run dev', since: ago(3 * 3600000), kind: 'shell', alive: true, quietMs: null } } } });
    await page.locator('.ccol > .cbk.k-wait[data-state="background"]').waitFor();
    await page.evaluate(() => { window.__queuedSeen = 0; new MutationObserver(() => { if (document.querySelector('.ccol > .cbk.pend[data-state="queued"]')) window.__queuedSeen++; }).observe(document.querySelector('.ccol'), { subtree: true, childList: true, attributes: true }); });
    await page.locator('.ccb textarea').fill('Y ahora revisa el registro.');
    await submit(page, page.locator('.ccb textarea'));
    await page.locator('.ccol > .cbk.k-user', { hasText: tr('Y ahora revisa el registro.') }).first().waitFor();
    await page.waitForTimeout(300);
    check(!(await page.evaluate(() => window.__queuedSeen)), `${tag} what he sends while it only waits is a new turn, never a queued message`);
    await s.close();
  }
}

// ---- Conversación for every Claude session card, no switch; moving between Conversación and Terminal keeps where the
// owner was reading, and the tab he chose last for a card is remembered in this browser (owner 2026-10-28) ----
async function convTabs(view) {
  await mock('/__mock/reset');
  const tag = `[${view} conv tabs]`;
  const s = await session(view);
  const { page, noOverflow } = s;
  const tabs = () => page.evaluate(() => [...document.querySelectorAll('.thead .tabs [role="tab"]')].map((b) => `${b.textContent}:${b.getAttribute('aria-selected')}`).join('|'));
  const onChat = `${L.chat.tabChat}:true|${L.chat.tabTerminal}:false`;
  const onTerm = `${L.chat.tabChat}:false|${L.chat.tabTerminal}:true`;
  const tab = (name) => page.locator('.thead .tabs [role="tab"]', { hasText: name }).click();
  // where the owner is reading: the scroller's offset and the first block in view (its bottom below the top edge). Read
  // after two animation frames, as painted: new text appears a line at a time and the view follows it before each paint,
  // but a read between a line and the next paint sees the end one line (24 px) short
  const reading = () => page.evaluate(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const el = document.querySelector('.cscroll');
    const top = el.getBoundingClientRect().top;
    const first = [...el.querySelectorAll('.cbk[data-id]')].find((n) => n.getBoundingClientRect().bottom > top);
    return { top: Math.round(el.scrollTop), id: first?.dataset.id ?? null, offset: first ? Math.round(first.getBoundingClientRect().top - top) : null, gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), hidden: !!el.closest('[hidden]') };
  });
  // the technical facts live in the thread's ⋯ (Forge): no Conversación switch among them
  const technical = async () => {
    await openThreadMenu(page);
    await openDetails(page);
    const ok = !(await page.locator('[role="switch"]').count()) && !new RegExp(lit('Conversación')).test(await page.locator('.cmpop .mfacts').innerText());
    return ok;
  };
  const closeMenu = async () => {
    await page.keyboard.press('Escape');
    await page.locator('.cmpop').waitFor({ state: 'detached' });
  };

  // a Claude program card and a Claude customer card open on Conversación; Técnico has no switch
  for (const [id, name] of [['prog-tablero', 'programa'], ['customer-001', 'cliente']]) {
    await page.goto(`${WEB}/#/card/${id}`);
    await page.waitForSelector('.chatv .cbk.k-text');
    check((await tabs()) === onChat && !(await page.locator('.xterm').count()), `${tag} ${id} opens on Conversación, no terminal yet: ${await tabs()}`);
    await noOverflow(`${id} conversation`);
    await s.shot(`convtabs-${name}-conversacion`);
    check(await technical(), `${tag} ${id}: the technical facts have no Conversación switch`);
    await s.shot(`convtabs-${name}-tecnico`);
    await closeMenu();
  }
  // a Codex card whose rollout the server has not found yet: the conversation view all the same (owner 2026-11-13: no
  // terminal with a box under it), one line saying the conversation shows up there, and nothing asked of the server
  await page.goto(`${WEB}/#/card/prog-sync`);
  await page.locator('.chatv .cempty').waitFor();
  check((await tabs()) === onChat && (await page.locator('.chatv .ccb textarea').count()) === 1 && !(await page.locator('.tbot').count()) && !(await log()).some((e) => e.path?.startsWith('/api/cards/prog-sync/conversation')), `${tag} a Codex card without its rollout: tabs, the composer, nothing asked yet`);
  check(await technical(), `${tag} a Codex card: no switch either`);
  await closeMenu();
  await s.shot('convtabs-codex-terminal');
  // a Codex card with its rollout (increment 4) opens on Conversación like a Claude one: the composer writes through
  // /send; the model picker, the permission mode and the "/" menu are Claude Code's, so they are not there
  await page.goto(`${WEB}/#/card/prog-compare`);
  await page.locator('.chatv .cbk.k-text', { hasText: '409 de 412' /* what the session wrote (data) */ }).waitFor();
  check((await tabs()) === onChat, `${tag} a Codex card with its rollout opens on Conversación: ${await tabs()}`);
  // (the 10 points, 2: one head folds what is intermediate; the final answer stays)
  check((await page.locator('.cbk.k-work[data-running="0"] .cworkb').first().innerText()) === tr('Trabajó 2 min 12 s'), `${tag} a Codex turn folds its steps`);
  // increment 5: its model menu shows Codex's models (its own checked, the others chosen in its terminal) and the switch
  // to Claude Code; it has no effort levels and no permission mode
  check(!(await page.locator('[data-slot="permission-mode"]').count()) && (await page.locator('[data-slot="model"]').innerText()) === 'GPT-6 Sol', `${tag} a Codex composer shows its model and no permission mode`);
  await page.locator('[data-slot="model"]').click();
  await page.waitForSelector('.cpop');
  const cmenu = await page.evaluate(() => ({ heads: [...document.querySelectorAll('.cpop .cph2')].map((h) => h.textContent), own: [...document.querySelectorAll('.cpop > button')].map((b) => `${b.textContent}:${b.getAttribute('aria-checked')}:${b.disabled}`), other: [...document.querySelectorAll('.cpop .csw button')].map((b) => b.dataset.switch), slider: document.querySelectorAll('.cpop .ctrack').length }));
  check(cmenu.heads.join('|') === tr('Codex|Cambiar este hilo a Claude Code') && cmenu.own.join() === 'GPT-6 Sol:true:false,GPT-6 Astra:false:false' && cmenu.other.join() === 'claude:claude-opus-5-5,claude:claude-sonnet-5-5' && cmenu.slider === 1, `${tag} a Codex thread's model menu: ${JSON.stringify(cmenu)}`);
  await page.keyboard.press('Escape');
  await page.locator('.cpop').waitFor({ state: 'detached' });
  await page.locator('.ccb textarea').fill('/');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  check(!(await page.locator('.cslash [data-kind="cmd"]').count()) && (await page.locator('.cslash [data-kind="skill"]').count()) > 0, `${tag} a Codex composer's "/" menu lists its skills, never the Claude commands`);
  await page.locator('.ccb textarea').fill('Manda el resumen a equipo de pruebas');
  await submit(page, page.locator('.ccb textarea'));
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-compare/send' && e.body.text === tr('Manda el resumen a equipo de pruebas')), `${tag} a Codex composer posts /send`);
  await page.locator('.cbk.k-user:not(.pend)', { hasText: tr('Manda el resumen a equipo de pruebas') }).waitFor();
  check(!(await log()).some((e) => e.path === '/api/cards/prog-compare/conversation/control'), `${tag} a Codex composer calls no Claude control`);
  await noOverflow('codex conversation');
  await s.shot('convtabs-codex-conversacion');

  // in the middle of a long conversation: Terminal and back is the same place, the same first block at the same height
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2)));
  await page.waitForTimeout(400);
  const middle = await reading();
  check(middle.top > 600 && middle.gap > 600 && middle.id, `${tag} scrolled to the middle: ${JSON.stringify(middle)}`);
  await s.shot('convtabs-medio-antes');
  await tab('Terminal');
  await termUp(page);
  check((await tabs()) === onTerm, `${tag} Terminal selected: ${await tabs()}`);
  await noOverflow('terminal tab');
  await s.shot('convtabs-terminal');
  await tab(tr('Conversación'));
  await page.waitForTimeout(400);
  const back = await reading();
  check(!back.hidden && Math.abs(back.top - middle.top) <= 3 && back.id === middle.id && Math.abs(back.offset - middle.offset) <= 3, `${tag} back on Conversación at the same place: ${JSON.stringify(back)} vs ${JSON.stringify(middle)}`);
  check(await page.locator('.termbox').evaluate((el) => el.hidden), `${tag} the terminal stays mounted (hidden) behind Conversación`);
  await s.shot('convtabs-medio-despues');
  // and the terminal fits its box again when shown: its screen is as wide as before
  const termW = () => page.locator('.xterm-screen').evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await tab('Terminal');
  await termUp(page);
  const w1 = await termW();
  check(w1 > 200, `${tag} the terminal is drawn again when shown (${w1} px)`);

  // at the end: away to Terminal, new blocks arrive meanwhile, back at the end showing them
  await tab(tr('Conversación'));
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await page.waitForTimeout(400);
  check((await reading()).gap < 4, `${tag} at the end`);
  await tab('Terminal');
  await termUp(page);
  await mock('/__mock/conversation', { card: 'prog-tablero', append: [{ k: 'text', md: `Primer bloque nuevo. ${'Mientras estabas en la terminal. '.repeat(12)}` }, { k: 'text', md: `MIENTRAS-TERMINAL: el último bloque. ${'Llegó sin que lo vieras. '.repeat(12)}` }] });
  await until(async () => (await page.locator('.cbk.k-text', { hasText: 'MIENTRAS-TERMINAL' }).count()) === 1, `${tag} the new blocks arrive behind the Terminal tab`);
  await tab(tr('Conversación'));
  await page.waitForTimeout(400);
  const end = await reading();
  const seen = await page.evaluate(() => {
    const el = document.querySelector('.cscroll').getBoundingClientRect();
    const n = [...document.querySelectorAll('.cbk.k-text')].find((b) => b.textContent.includes('MIENTRAS-TERMINAL'))?.getBoundingClientRect();
    return !!n && n.bottom <= el.bottom + 2 && n.bottom > el.top;
  });
  check(end.gap < 4 && seen, `${tag} back at the end with the new blocks on screen: ${JSON.stringify(end)} seen=${seen}`);
  await s.shot('convtabs-final-con-nuevos');

  // the tab chosen last for a card survives a reload; another card still opens on Conversación
  await tab('Terminal');
  await termUp(page);
  await page.reload();
  await termUp(page);
  check((await tabs()) === onTerm && !(await page.locator('.chatpane:not([hidden])').count()), `${tag} after a reload the card opens on Terminal, as left: ${await tabs()}`);
  await s.shot('convtabs-recarga-terminal');
  await page.goto(`${WEB}/#/card/customer-001`);
  await page.waitForSelector('.chatv .cbk.k-text');
  check((await tabs()) === onChat, `${tag} another card keeps its own tab (Conversación): ${await tabs()}`);
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await termUp(page);
  await tab(tr('Conversación'));
  await page.reload();
  await page.waitForSelector('.chatv .cbk.k-text');
  check((await tabs()) === onChat && !(await page.locator('.xterm').count()), `${tag} back to Conversación, a reload opens there: ${await tabs()}`);
  await s.close();

  // without storage (blocked site data) the card opens on Conversación and the tabs still work
  const blocked = await session(view, { initScript: () => Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new Error('blocked'); } }) });
  await blocked.page.goto(`${WEB}/#/card/prog-tablero`);
  await blocked.page.waitForSelector('.chatv .cbk.k-text');
  const btabs = () => blocked.page.evaluate(() => [...document.querySelectorAll('.thead .tabs [role="tab"]')].map((b) => `${b.textContent}:${b.getAttribute('aria-selected')}`).join('|'));
  // (no storage: the device cannot have chosen a language, so it is English, the default)
  check((await btabs()) === `${EN.chat.tabChat}:true|${EN.chat.tabTerminal}:false`, `${tag} no storage: opens on Conversación, in English: ${await btabs()}`);
  await blocked.page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(blocked.page);
  check((await btabs()) === `${EN.chat.tabChat}:false|${EN.chat.tabTerminal}:true`, `${tag} no storage: Terminal still opens`);
  await blocked.close();
}

// A sleeping session's thread (owner 2026-11-12): its saved conversation with an enabled composer and one calm line;
// writing wakes it (one wake {ready}) and sends once. Forge (iteración 15): Para ti opens the thread, which is the one
// place that shows a session, so these checks run on the thread (they ran on Para ti's detail before).
async function paraTiConversation(view) {
  await mock('/__mock/reset');
  const tag = `[${view} hilo dormido]`;
  const s = await session(view);
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`light-${name}`, opts);
  const tabs = () => page.evaluate(() => [...document.querySelectorAll('.thead .tabs [role="tab"]')].map((b) => `${b.textContent}:${b.getAttribute('aria-selected')}`).join('|') + (document.querySelector('.ctabs') ? '|second row' : ''));
  // Para ti's "Responder en el hilo" opens the live thread: the same view, at the end, the toggle in its header
  await page.goto(`${WEB}/#/inbox/c:prog-theme`);
  await page.waitForSelector('.dec[data-id="c:prog-theme"]');
  await page.locator('.dec a.b', { hasText: tr('Responder en el hilo') }).click();
  await page.waitForSelector('.chatv .cbk.k-text');
  check((await tabs()) === `${L.chat.tabChat}:true|${L.chat.tabTerminal}:false`, `${tag} live: the Conversación / Terminal toggle, one row: ${await tabs()}`);
  check(!(await page.locator('.csleep').count()), `${tag} live: no asleep line`);
  const end = await page.locator('.cscroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  check(end < 120 || (await page.locator('#unread').count()) === 1, `${tag} live: it opens at the end or at Hasta aquí leíste (${end} px from the end)`);
  check(await page.locator('.ccb textarea').isEnabled(), `${tag} live: the composer is ready`);
  await noOverflow('hilo vivo');
  await shot('hilo-vivo');

  // a sleeping Claude session opened (the owner 2026-11-19): it wakes at once. While the server starts it (held here),
  // its saved conversation, an enabled composer and Despertando…; this start then fails, so the thread shows why with
  // Despertar, and writing to it still wakes it
  let releaseOpenWake;
  const openWakeHeld = new Promise((resolve) => (releaseOpenWake = resolve));
  let openWakes = 0;
  await page.route('**/api/cards/prog-login/wake', async (route) => {
    if (JSON.parse(route.request().postData() || '{}').ready === true) return route.continue();
    openWakes++;
    await openWakeHeld;
    await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'agent did not start' }) });
  });
  await page.goto(`${WEB}/#/card/prog-login`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.waitForSelector('.csleep .fspin');
  check((await page.locator('.csleep').textContent()) === tr('Despertando…'), `${tag} opened asleep: Despertando… at once`);
  check(!(await page.locator('.wact').count()) && (await page.locator('.ccb textarea').isEnabled()) && openWakes === 1, `${tag} opened asleep: one wake, no Despertar to press, the composer is ready (${openWakes})`);
  check((await tabs()) === `${L.chat.tabChat}:true|${L.chat.tabTerminal}:false`, `${tag} asleep: the toggle: ${await tabs()}`);
  // older pages while scrolling up
  const before = await page.locator('.cbk').count();
  await until(async () => {
    await page.locator('.cscroll').evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
    return (await page.locator('.cbk').count()) > before;
  }, `${tag} asleep: scrolling up shows older turns`, 8000);
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await noOverflow('hilo dormido');
  await shot('hilo-dormido-despertando');
  // its Terminal: the last screen and Despertando…
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await page.waitForSelector('.wact .btn.p[aria-busy="true"]');
  check((await tabs()) === `${L.chat.tabChat}:false|${L.chat.tabTerminal}:true` && (await page.locator('.wact .btn.p').textContent()) === tr('Despertando…'), `${tag} opened asleep: Terminal selected, Despertando…: ${await tabs()}`);
  await shot('hilo-dormido-terminal');
  await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
  // the start fails: its reason and Despertar, at once, and no second try by itself
  page.expectedStatus = 502;
  releaseOpenWake();
  await page.waitForSelector('.csleep .cwake');
  check((await page.locator('.csleep').textContent()) === tr('No arrancó. Intenta de nuevo.') + tr('Despertar'), `${tag} a failed start: its reason and Despertar: ${await page.locator('.csleep').textContent()}`);
  await page.waitForTimeout(1500);
  check(openWakes === 1, `${tag} a failed start is not retried by itself (${openWakes})`);
  await noOverflow('hilo no arrancó');
  await shot('hilo-no-arranco');
  page.expectedStatus = undefined;
  // writing wakes it: the message shows at once, Despertando…, one wake {ready}, one send, then live. Its only question
  // is old and pinned: a Ya no aplica first, so what is written goes to the session instead of answering it
  await page.locator('.qp button', { hasText: tr('Ya no aplica') }).click();
  await page.waitForSelector('.qp', { state: 'detached' });
  const sent0 = (await log()).length;
  await page.locator('.ccb textarea').fill('Sigue con la sesión de 30 días');
  await submit(page, page.locator('.ccb textarea'));
  await page.waitForSelector('.cbk.k-user.pend');
  await page.waitForSelector('.csleep .fspin');
  check((await page.locator('.csleep').textContent()) === tr('Despertando…'), `${tag} waking: Despertando…`);
  await shot('hilo-despertando');
  await page.waitForSelector('.csleep', { state: 'detached', timeout: 8000 });
  await until(async () => (await log()).slice(sent0).some((e) => e.path === '/api/cards/prog-login/send'), `${tag} the message is sent after the wake`);
  const calls = (await log()).slice(sent0).filter((e) => e.path.startsWith('/api/cards/prog-login/'));
  const wakes = calls.filter((e) => e.path.endsWith('/wake'));
  const sends = calls.filter((e) => e.path.endsWith('/send'));
  check(wakes.length === 1 && wakes[0].body.ready === true && sends.length === 1 && sends[0].body.text === tr('Sigue con la sesión de 30 días') && calls.indexOf(wakes[0]) < calls.indexOf(sends[0]), `${tag} one wake {ready}, then one send: ${JSON.stringify(calls.map((e) => e.path))}`);
  check(!(await page.locator('.wact').count()) && (await page.locator('.cbk.k-user', { hasText: tr('Sigue con la sesión de 30 días') }).count()) === 1, `${tag} live now, the message shown once`);
  await shot('hilo-despierta');
  await page.unroute('**/api/cards/prog-login/wake');
  await s.close();
}

// ---- 200 threads and a state frame every ~2 s (the brief's bar): rows are memoized by card, so a frame that changes one
// card renders that row again and no other; the list stays without horizontal overflow ----
async function listPerf(view) {
  await mock('/__mock/reset');
  const tag = `[${view} lista de 200]`;
  const s = await session(view);
  const { page, noOverflow } = s;
  const have = (await apiState()).cards.length;
  const post = (i) => fetch(`${MOCK}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `prog-carga-${i + 1}`, task: `Tarea de carga ${i + 1}`, agent: 'claude', model: 'claude-opus-5-5', account: 'auto', board: i % 3 ? 'programas' : 'clientes' }) });
  for (let i = 0; i < 200 - have; i += 20) await Promise.all(Array.from({ length: Math.min(20, 200 - have - i) }, (_, k) => post(i + k)));
  check((await apiState()).cards.length >= 200, `${tag} the state carries 200 cards`);
  await page.goto(`${WEB}/${view === 'desk' ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id="prog-carga-1"]');
  // the list's background-work pass reads every working card once; let it settle before counting
  await page.waitForTimeout(6000);
  await page.evaluate(() => ((window).__forjaPerf = { tiles: 0 }));
  for (let k = 0; k < 3; k++) {
    await mock('/__mock/scenario', { patch: { id: 'prog-reporte', work: `Reporte, vuelta ${k}` } });
    await page.waitForTimeout(2000);
  }
  const rendered = await page.evaluate(() => (window).__forjaPerf.tiles);
  check(rendered >= 1 && rendered <= 6, `${tag} three frames that change one card render only that row (${rendered} row renders)`);
  const frame = await page.evaluate(async () => {
    const t0 = performance.now();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return Math.round(performance.now() - t0);
  });
  check(frame < 100, `${tag} the page still paints promptly (${frame} ms for two frames)`);
  // round 4: a denser list; on a 1500×900 desk at least 26 rows fit in the list without scrolling
  if (view === 'desk') {
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.waitForTimeout(300);
    // the list's lines in view: thread rows, the folders' headers and their "Mostrar N más" / "Archivados" lines
    const fit = await page.evaluate(() => { const list = document.querySelector('.side .list').getBoundingClientRect(); const inside = (sel) => [...document.querySelectorAll(sel)].filter((r) => { const b = r.getBoundingClientRect(); return b.top >= list.top && b.bottom <= list.bottom + 0.5; }).length; return { rows: inside('.side .list .row[data-id]'), lines: inside('.side .list .row[data-id], .side .list .sech, .side .list .more') }; });
    // (the 10 points, 8: the fixed Automatizaciones entry under Para ti and the section of automations that need him
    // take their lines at the top: at least 24 lines, 20 of them threads)
    check(fit.lines >= 24 && fit.rows >= 20, `${tag} at 1500×900 ${fit.lines} lines of the list fit, ${fit.rows} of them threads (at least 24 lines)`);
  }
  await noOverflow('200 threads');
  await s.shot('lista-200');
  await s.close();
}

// ---- Automatizaciones (owner's GO 2026-11-12): the list's section, an automation's page (Cuándo, Instrucciones,
// Sesión, Notas, Historial, a run's result in the panel, Ejecutar ahora, Activa / Pausada, renaming, Eliminar), a new
// one (and "créala hablando"), Para ti's Abrir, Configuración's line, the list page and a service identity's read-only
// page, at desktop and phone size in light and dark. Its PNGs are named auto-*. ----
const AUTO_IDS = ['issues', 'cleanup', 'review', 'checks', 'releases', 'artifacts', 'changes'];
const autoApi = async (p) => (await fetch(`${MOCK}/api/automations${p}`)).json();
async function automationsUi(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} automatizaciones]`;
  const desk = view === 'desk';
  const full = scheme === 'light';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`${scheme}-auto-${name}`, opts);
  const writes = async (since) => (await log()).slice(since).filter((e) => e.path.startsWith('/api/automations'));
  /** Every visible control on the page is at least 40 px tall on a phone. */
  const hitTargets = async (label) => {
    if (desk) return;
    const small = await page.evaluate(() => [...document.querySelectorAll('.autov button, .autov a.b, .autov a.ib, .autov input, .autov select, .autov textarea')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 39.5 && !el.closest('.linkb') && !el.classList.contains('linkb'); }).map((el) => `${el.className}:${Math.round(el.getBoundingClientRect().height)}`));
    check(!small.length, `${tag} ${label}: touch targets under 40 px: ${small}`);
  };

  // ---- 1. (the 10 points, 8) out of the folders: one fixed entry under Para ti (on a phone at the top of the list) that
  // opens their own screen, Activas and En pausa, one row per automation with one fact each; the folder is gone
  await page.goto(`${WEB}/${desk ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .navrow[data-nav="automations"]');
  check(!(await page.locator('.fold[data-folder="rutinas"]').count()) && !(await page.locator('.side .row.arow').count()), `${tag} no Automatizaciones folder in the list`);
  // ONE badge, the size of the screen's first group "Te necesitan": the automations with an open question, nothing else
  // (a result to read, a failed run and a pause after failures ask nothing of him); never red
  const autosNow = (await autoApi('')).automations;
  const stNow = await apiState();
  const cardOf = (x) => stNow.cards.find((k) => k.id === `routine-${x.id}` && !k.closedAt);
  const asksHim = (x) => (cardOf(x)?.questions ?? []).some((q) => !q.answerPending);
  const needAuto = autosNow.filter(asksHim);
  const badge = page.locator('.navrow[data-nav="automations"] .cnt');
  check(needAuto.length > 0 && (await badge.textContent()) === String(needAuto.length) && !(await badge.evaluate((b) => b.classList.contains('bad'))) && (await badge.count()) === 1, `${tag} one badge: the automations that ask him (${needAuto.length}), never red`);
  check(!(await page.locator('.side .fold[data-folder="autos"]').count()) && !(await page.locator('.side .row[data-id^="routine-"]').count()), `${tag} no "Automatizaciones que te necesitan" section and no automation thread in the list`);
  if (desk) check(await page.evaluate(() => { const n = [...document.querySelectorAll('.side .nav > *')].map((x) => x.dataset.nav); return n.indexOf('automations') === n.indexOf('inbox') + 1; }), `${tag} the entry sits under Para ti`);
  await noOverflow('automatizaciones entry');
  await shot('01-lista');
  await page.locator('.navrow[data-nav="automations"]').click();
  await page.waitForSelector('[data-autos="index"] .alist li');
  const rows = await page.locator('[data-autos="index"] .alist a[data-auto]').evaluateAll((rs) => rs.map((r) => ({ id: r.dataset.auto, section: r.closest('.asec')?.dataset.section, unseen: !!r.querySelector('[data-unseen]'), name: r.querySelector('.an b')?.textContent, fact: r.querySelector('.afact')?.dataset.fact, text: r.querySelector('.afact')?.textContent?.trim(), bad: !!r.querySelector('.afact.bad'), spin: !!r.querySelector('.afact .spin, .afact svg.fspin, .afact [role="img"]'), dot: !!r.querySelector('.afact .adot') })));
  const byAuto = Object.fromEntries(rows.map((r) => [r.id, r]));
  check(sameSet(rows.map((r) => r.id), AUTO_IDS), `${tag} one row per automation: ${rows.map((r) => r.id)}`);
  const inSec = (id) => rows.filter((r) => r.section === id).length;
  check((await page.locator('[data-autos="index"] .ash').allTextContents()).join('|') === [`${tr('Te necesitan')} · ${inSec('need')}`, `${tr('Activas')} · ${inSec('active')}`, ...(inSec('paused') ? [`${tr('En pausa')} · ${inSec('paused')}`] : [])].join('|'), `${tag} Te necesitan first, then Activas and En pausa: ${await page.locator('[data-autos="index"] .ash').allTextContents()}`);
  check(sameSet(rows.filter((r) => r.section === 'need').map((r) => r.id), needAuto.map((x) => x.id)) && needAuto.every((x) => byAuto[x.id].fact === 'question' && byAuto[x.id].text === L.auto.question), `${tag} each one that needs him has a question: ${JSON.stringify(rows.filter((r) => r.section === 'need'))}`);
  check(autosNow.filter((x) => !asksHim(x)).every((x) => byAuto[x.id].section === (x.enabled ? 'active' : 'paused') && byAuto[x.id].unseen === !!cardOf(x)?.dot) && !rows.some((r) => r.bad), `${tag} every other one is in its own section, a dot when its result waits unseen, nothing red: ${JSON.stringify(rows)}`);
  check(byAuto.review?.section === 'need' && byAuto.changes?.section === 'active' && byAuto.changes.unseen && byAuto.changes.fact === 'next' && byAuto.checks?.section === 'active' && (!desk || byAuto.checks.text.startsWith(L.auto.failed)), `${tag} an unseen result keeps its next run; a failed run says so in gray: ${JSON.stringify([byAuto.changes, byAuto.checks])}`);
  check(byAuto.cleanup?.section === 'paused' && byAuto.cleanup.text === L.auto.pausedFailures, `${tag} paused after failures: under En pausa, Forge is on it: ${JSON.stringify(byAuto.cleanup)}`);
  check(needAuto.length === inSec('need') && (await badge.textContent()) === String(inSec('need')), `${tag} the badge is the group's size`);
  check(byAuto.artifacts?.fact === 'manual', `${tag} a manual one says Manual: ${JSON.stringify(byAuto.artifacts)}`);
  check((await page.locator('[data-autos="index"] .oh a[data-act="new-automation"]').count()) === 1, `${tag} + Nueva`);
  if (desk) check((await page.locator('.navrow[data-nav="automations"][aria-current="page"]').count()) === 1, `${tag} the entry is marked`);
  else check((await page.locator('[data-autos="index"] .oh a.back[href="#/"]').count()) === 1, `${tag} a phone: the screen with a back arrow to the list`);
  await noOverflow('automatizaciones screen');
  await shot('01b-pantalla');
  // the screen's first group (the list no longer has an automations section)
  await page.goto(`${WEB}/#/automatizaciones`);
  await page.waitForSelector('[data-autos="index"] .asec[data-section="need"]');
  await shot('01c-te-necesitan');

  // ---- 2. an automation's page
  await page.goto(`${WEB}/#/automatizaciones`);
  // a row whose result waits unseen opens its thread; a failed one its page
  check((await page.locator('[data-autos="index"] a[data-auto="changes"]').getAttribute('href')).startsWith('#/card/') && (await page.locator('[data-autos="index"] a[data-auto="checks"]').getAttribute('href')) === '#/automatizacion/checks', `${tag} an unseen result opens its thread, a failure its page`);
  await page.goto(`${WEB}/#/automatizacion/changes`);
  await page.waitForSelector('[data-auto-page="changes"] .ahist li');
  check(page.url().endsWith('#/automatizacion/changes'), `${tag} its address: ${page.url()}`);
  if (desk) check(await page.locator('.navrow[data-nav="automations"][aria-current="page"]').count() === 1, `${tag} the entry stays marked`);
  else check(await page.locator('.autov .oh a.back[href="#/automatizaciones"]').count() === 1 && !(await page.locator('.side').isVisible()), `${tag} a phone shows the page alone with a back arrow to the list`);
  check((await page.locator('.ahead .aname').textContent()) === tr('Cambios del día'), `${tag} the name in the header`);
  check((await page.locator('.aswitch').getAttribute('aria-checked')) === 'true' && (await page.locator('.aswitch .lbl').textContent()) === tr('Activa'), `${tag} Activa`);
  check((await page.locator('[data-act="run-now"]').textContent()) === tr('Ejecutar ahora'), `${tag} Ejecutar ahora`);
  const when = await page.locator('.awhen .ws').textContent();
  check(byLang(/^Todos los días a las 9:00 · .+/, /^Every day at 9:00 AM · .+/).test(when ?? ''), `${tag} Cuándo reads as words: ${when}`);
  check(byLang(/^Próxima: (hoy|mañana) 9:00$/, /^Next: (today|tomorrow) 9:00 AM$/).test((await page.locator('.anext').textContent()) ?? ''), `${tag} the next run under it: ${await page.locator('.anext').textContent()}`);
  check(!(await page.getByText('0 9 * * *').count()), `${tag} no cron text for a preset`);
  check((await page.locator('.ains').inputValue()).startsWith(tr('# Cambios del día')), `${tag} Instrucciones holds the file`);
  check(await page.locator('.aopt[data-mode="same"][aria-checked="true"]').count() === 1, `${tag} La misma sesión cada vez`);
  check((await page.locator('.amodel .cchip .v').textContent()) === 'Opus 5.5', `${tag} the agent and model picker`);
  check((await page.locator('[data-act="open-session"]').getAttribute('href'))?.startsWith('#/card/'), `${tag} Abrir su sesión goes to its thread`);
  check((await page.locator('.anotes').textContent())?.startsWith(tr('Último corte')), `${tag} its notes, read only`);
  const hist = () => page.locator('.ahist li').evaluateAll((ls) => ls.map((l) => ({ n: Number(l.dataset.n), status: l.dataset.status, line: l.querySelector('.hl')?.textContent, word: l.querySelector('.hl .st')?.textContent, result: !!l.querySelector('[data-act="result"]') })));
  let h = await hist();
  check(h.length === 20 && h[0].n === 26 && h[0].word === tr('Bien') && h[0].result, `${tag} Historial: newest first, 20 at a time: ${JSON.stringify(h.slice(0, 2))}`);
  check(h.find((r) => r.n === 23)?.word === tr('Te necesita') && h.find((r) => r.n === 20)?.word === tr('Falló'), `${tag} the words of each state`);
  await noOverflow('automation page');
  await hitTargets('automation page');
  await shot('02-pagina');
  await page.locator('[data-act="more-runs"]').click();
  await until(async () => (await hist()).length === 26, `${tag} Ver más pages the older runs`);
  check(!(await page.locator('[data-act="more-runs"]').count()), `${tag} no Ver más at the first run`);
  // a run's result opens in the panel: a board page inside it
  await page.locator('.ahist li[data-n="26"] [data-act="result"]').click();
  await page.waitForSelector('.dp[data-doc="run"] iframe.aframe[src="/pages/walk-changes"]');
  check((await page.locator('.dp[data-doc="run"] .arund .st').textContent()) === tr('Bien'), `${tag} the panel names the run's state`);
  await shot('03-resultado');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dp', { state: 'detached' });
  // a link result: one line that opens it in a new tab
  await page.locator('.ahist li[data-n="25"] [data-act="result"]').click();
  check((await page.locator('.dp [data-act="open-result"]').getAttribute('href')) === 'https://example.com/result/changes' && (await page.locator('.dp [data-act="open-result"]').getAttribute('target')) === '_blank', `${tag} a link result opens in a new tab`);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dp', { state: 'detached' });

  if (full) {
    // Cuándo: the editor from the presets; Esc closes it unchanged, Guardar saves the new schedule
    let at = (await log()).length;
    await page.locator('[data-act="when"]').click();
    await page.waitForSelector('.aed .achip[data-kind="daily"][aria-checked="true"]');
    const kinds = await page.locator('.aed .achip').evaluateAll((cs) => cs.map((c) => c.textContent));
    check(kinds.join('|') === tr('Cada N minutos|Cada hora|Cada día|Lunes a viernes|Días elegidos|Dos veces al día|Una sola vez|Solo manual'), `${tag} the presets: ${kinds}`);
    await hitTargets('Cuándo editor');
    await shot('04-cuando');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.aed', { state: 'detached' });
    await page.locator('[data-act="when"]').click();
    await page.locator('.aed .achip[data-kind="days"]').click();
    await page.locator('.aed .aday[data-day="3"]').click();
    await page.locator('.aed [data-field="time"]').fill('08:30');
    check((await page.locator('.aed .aedf .prev').textContent())?.startsWith(byLang('Lunes y viernes a las 8:30', 'Monday and Friday at 8:30 AM')), `${tag} the editor says what it will save: ${await page.locator('.aed .aedf .prev').textContent()}`);
    await page.locator('[data-act="save-when"]').click();
    await until(async () => (await writes(at)).some((e) => e.method === 'PATCH' && e.body.schedule?.cron === '30 8 * * 1,5'), `${tag} Guardar sends the schedule`);
    await until(async () => (await page.locator('.awhen .ws').textContent())?.startsWith(byLang('Lunes y viernes a las 8:30', 'Monday and Friday at 8:30 AM')), `${tag} the sentence follows`);
    // Instrucciones: saved 1 s after typing, a refusal keeps the text and offers Reintentar
    at = (await log()).length;
    await page.locator('.ains').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\n4. Avisa a Ada Demo si hay más de cinco fallos.');
    await page.waitForSelector('.amark.saved');
    check((await writes(at)).filter((e) => e.method === 'PATCH' && e.body.instructions?.endsWith(tr('Avisa a Ada Demo si hay más de cinco fallos.'))).length === 1, `${tag} one save after the pause`);
    check((await autoApi('/changes')).instructions.endsWith(tr('Avisa a Ada Demo si hay más de cinco fallos.')), `${tag} the server has the text`);
    page.expectedStatus = 500;
    await page.route('**/api/automations/changes', (r) => (r.request().method() === 'PATCH' ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }) : r.continue()));
    await page.keyboard.type(' Nada más.');
    await page.waitForSelector('.amark.failed');
    check((await page.locator('.ains').inputValue()).endsWith(tr('Nada más.')), `${tag} a failed save keeps the text`);
    await shot('05-no-se-guardo');
    await page.unroute('**/api/automations/changes');
    page.expectedStatus = undefined;
    await page.locator('.amark.failed button').click();
    await page.waitForSelector('.amark.saved');
    check((await autoApi('/changes')).instructions.endsWith(tr('Nada más.')), `${tag} Reintentar saves it`);
    // Sesión: a new session each time, another agent and model
    at = (await log()).length;
    await page.locator('.aopt[data-mode="new"]').click();
    await page.locator('.amodel .cchip').click();
    await page.locator('.cpop [data-model="codex:gpt-6-sol"]').click();
    await until(async () => { const w = await writes(at); return w.some((e) => e.body.threadMode === 'new') && w.some((e) => e.body.agent === 'codex' && e.body.model === 'gpt-6-sol'); }, `${tag} Sesión saves threadMode, agent and model`);
    check(!(await page.locator('.cpop [data-act="account"]').count()), `${tag} no account choice for an automation`);
    // renaming in place
    at = (await log()).length;
    await page.locator('.aname').click();
    await page.locator('.ahead input.rename').fill('Cambios de la mañana');
    await page.keyboard.press('Enter');
    await until(async () => (await writes(at)).some((e) => e.body.name === tr('Cambios de la mañana')), `${tag} renaming saves the name`);
    // Activa / Pausada, then Ejecutar ahora: the run shows in Historial while it runs and when it ends
    await page.locator('.aswitch').click();
    await until(async () => (await autoApi('/changes')).enabled === false, `${tag} Pausada pauses it`);
    // (the server answers before the page draws the answer: wait for the line rather than read it once)
    await until(async () => (await page.locator('.anext').textContent())?.startsWith(tr('En pausa')), `${tag} paused: no next run`);
    await page.locator('.aswitch').click();
    await until(async () => (await autoApi('/changes')).enabled === true, `${tag} Activa resumes it`);
    await page.locator('[data-act="run-now"]').click();
    await page.waitForSelector('[data-act="run-now"][disabled] .fspin');
    await page.waitForSelector('.ahist li[data-n="27"][data-status="running"]');
    await shot('06-ejecutando');
    await page.waitForSelector('.ahist li[data-n="27"][data-status="ok"]', { timeout: 10000 });
    check(!(await page.locator('[data-act="run-now"][disabled]').count()), `${tag} Ejecutar ahora comes back`);
  }

  // ---- paused by three failures: the banner and Reanudar; a schedule no preset reads is Personalizado
  await page.goto(`${WEB}/#/automatizacion/cleanup`);
  await page.waitForSelector('.abanner');
  check((await page.locator('.abanner p').textContent()) === tr('En pausa tras 3 fallos seguidos. Forge lo está revisando.'), `${tag} the banner`);
  check(byLang(/^Personalizado · /, /^Custom · /).test((await page.locator('.awhen .ws').textContent()) ?? ''), `${tag} a schedule no preset reads: Personalizado`);
  await page.locator('[data-act="when"]').click();
  check((await page.locator('.aed .aadv .acron').inputValue()) === '15 */6 * * *', `${tag} its cron under Avanzado`);
  if (!desk) check(await page.locator('.ahead .aname').evaluate((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'), `${tag} a long name ends in an ellipsis`);
  await noOverflow('paused page');
  await shot('07-pausada-fallos');
  await page.keyboard.press('Escape');
  if (full) {
    await page.locator('.abanner .b').click();
    await page.waitForSelector('.abanner', { state: 'detached' });
    check((await autoApi('/cleanup')).enabled === true, `${tag} Reanudar resumes it`);
  }
  // an automation with no notes hides the section; one never run says so
  await page.goto(`${WEB}/#/automatizacion/releases`);
  await page.waitForSelector('[data-auto-page="releases"] .asec');
  check(!(await page.locator('.anotes').count()) && (await page.getByText(tr('Todavía no se ha ejecutado.')).count()) === 1, `${tag} no notes section, an empty Historial`);
  check(byLang(/^Lunes, miércoles y viernes a las 10:00 · /, /^Monday, Wednesday, and Friday at 10:00 AM · /).test((await page.locator('.awhen .ws').textContent()) ?? ''), `${tag} chosen days in words: ${await page.locator('.awhen .ws').textContent()}`);
  await shot('08-nunca');
  if (full) {
    // Eliminar, with one confirmation
    const at = (await log()).length;
    await page.locator('[data-act="delete-automation"]').click();
    await page.waitForSelector('.cdlg');
    await page.locator('.cdlg .btn.danger').click();
    await until(async () => (await writes(at)).some((e) => e.method === 'DELETE' && e.path === '/api/automations/releases'), `${tag} Eliminar deletes it`);
    await page.waitForSelector('.alist');
    check(page.url().endsWith('#/automatizaciones') && !(await page.locator('[data-auto="releases"]').count()), `${tag} back on the list without it`);
  }

  // ---- 3. a new one: the same page as a draft; "créala hablando" prefills a new session without sending it
  await page.goto(`${WEB}/#/automatizaciones/nueva`);
  await page.waitForSelector('[data-auto-page="new"] .aed.live');
  check((await page.locator('.atalk span').textContent()) === tr('O créala hablando: describe qué quieres y cada cuándo'), `${tag} the alternative, one quiet line`);
  await noOverflow('new automation');
  await hitTargets('new automation');
  await shot('09-nueva');
  if (full) {
    let at = (await log()).length;
    await page.locator('[data-act="talk"]').click();
    await page.waitForSelector('.newv .ccb textarea');
    check(page.url().endsWith('#/new/programas'), `${tag} a new session in Programas: ${page.url()}`);
    check((await page.locator('.newv .ccb textarea').inputValue()).startsWith(L.auto.talkPrompt.slice(0, 40)), `${tag} its composer holds the request`);
    check(!(await log()).slice(at).some((e) => e.path === '/api/sessions'), `${tag} nothing is sent`);
    await shot('10-hablando');
    await page.locator('.newv .ccb textarea').fill('');
    await page.goto(`${WEB}/#/automatizaciones/nueva`);
    await page.waitForSelector('[data-auto-page="new"] [data-field="name"]');
    check(await page.locator('[data-act="create"]').first().isDisabled(), `${tag} Crear waits for a name`);
    await page.locator('[data-field="name"]').fill('Build semanal');
    await page.locator('.aed .achip[data-kind="twice"]').click();
    await page.locator('.aed [data-field="time"]').fill('09:15');
    await page.locator('.aed [data-field="time2"]').selectOption('18');
    await page.locator('[data-field="instructions"]').fill('Revisa las compilaciones pendientes y prepara los recordatorios.');
    check((await page.locator('.awhen.static .ws').textContent())?.startsWith(tr('Todos los días a las 9:15 y a las 18:15')), `${tag} the draft's sentence follows the editor`);
    at = (await log()).length;
    await page.locator('[data-act="create"]').last().click();
    await page.waitForSelector('[data-auto-page="build-semanal"]');
    const made = (await log()).slice(at).find((e) => e.method === 'POST' && e.path === '/api/automations');
    check(made?.body.name === 'Build semanal' && made.body.schedule.cron === '15 9,18 * * *' && made.body.instructions.startsWith(tr('Revisa las compilaciones')) && made.body.threadMode === 'same', `${tag} Crear posts the form: ${JSON.stringify(made?.body)}`);
  }

  // ---- 4. Para ti: an automation's result keeps its notice, named as the automation; Abrir goes to its page
  await mock('/__mock/scenario', { patch: { id: 'routine-changes', seenAt: null } });
  await page.goto(`${WEB}/#/inbox`);
  await openFinished(page);
  await page.waitForSelector('.ntc[data-id="c:routine-changes"]');
  check((await page.locator('.ntc[data-id="c:routine-changes"] .nh a').textContent()) === ((await apiState()).cards.find((c) => c.id === 'routine-changes').title), `${tag} the notice carries the automation's name`);
  check((await page.locator('.ntc[data-id="c:routine-changes"] a.b', { hasText: tr('Abrir') }).getAttribute('href')) === '#/automatizacion/changes', `${tag} Abrir goes to the automation's page`);
  await page.locator('.ntc[data-id="c:routine-changes"]').scrollIntoViewIfNeeded();
  await shot('11-para-ti');

  // ---- 5. Configuración: one line that leads to the list page
  await page.goto(`${WEB}/#/config/automatizaciones`);
  await page.waitForSelector('.cfgb [data-cfg-link="automatizaciones"]');
  check((await page.locator('.cfgn [data-cfg="automatizaciones"]').textContent()) === tr('Automatizaciones') && !(await page.locator('.cfgn [data-cfg="rutinas"]').count()), `${tag} the section is Automatizaciones`);
  check((await page.locator('.cfgb .setr').count()) === 1, `${tag} one line`);
  await shot('12-configuracion');
  await page.locator('.cfgb [data-cfg-link="automatizaciones"]').click();
  await page.waitForSelector('.alist li');
  check((await page.locator('.alist li').count()) === (await autoApi('')).automations.length, `${tag} the list page lists every automation`);
  await noOverflow('list page');
  await shot('13-indice');

  // ---- a service identity reads, never writes: the controls show disabled, nothing errors
  await mock('/__mock/automations', { service: true });
  await page.goto('about:blank');
  await page.goto(`${WEB}/#/automatizacion/checks`);
  await page.waitForSelector('[data-auto-page="checks"] .aro');
  check((await page.locator('.aswitch').isDisabled()) && (await page.locator('[data-act="run-now"]').isDisabled()) && (await page.locator('.ains').isDisabled()) && (await page.locator('[data-act="when"]').isDisabled()) && (await page.locator('[data-act="delete-automation"]').isDisabled()), `${tag} read only: every control disabled`);
  await shot('14-solo-lectura');
  await mock('/__mock/automations', { service: false });

  // A blocked scheduled start stays visibly pending in the list, run history and routine card.
  const scheduledAt = new Date(Date.now() - 60_000).toISOString();
  const row = { n: 4, trigger: 'schedule', scheduledAt, startedAt: scheduledAt, finishedAt: null, status: 'waiting', summary: 'Esperando a que la sesión esté libre', result: '', threadId: null };
  await mock('/__mock/automations', { run: { id: 'checks', row } });
  await mock('/__mock/scenario', { patch: { id: 'routine-checks', waitingSince: scheduledAt, runningSince: null, lastStatus: null, lastSummary: row.summary, need: null, needReason: '', why: 'rest' } });
  await page.goto(`${WEB}/#/automatizaciones`);
  await page.locator('[data-auto="checks"] [data-fact="waiting"]').waitFor();
  check((await page.locator('[data-auto="checks"] [data-fact="waiting"]').textContent()) === L.auto.waiting, `${tag} the list says the session is pending`);
  await shot('15-esperando-lista');
  await page.goto(`${WEB}/#/automatizacion/checks`);
  await page.locator('.ahist li[data-status="waiting"]').waitFor();
  check((await page.locator('.ahist li[data-status="waiting"] .st').textContent()) === L.auto.status.waiting && (await page.locator('.ahist li[data-status="waiting"] p').textContent()) === row.summary, `${tag} the run row shows waiting`);
  await shot('15-esperando-historial');
  await page.goto(`${WEB}/#/card/routine-checks`);
  await page.locator('.rline').waitFor();
  check((await page.locator('.rline').textContent()) === L.auto.waiting, `${tag} the routine card shows waiting`);
  await shot('15-esperando-tarjeta');
  await s.close();
}

// ---- the 10 points (owner's GO 2026-11-13, the Codex comparison page) ----
// 9: what the spinner means. The ring only while a turn runs (`activity.state === 'turn'`); a session that only waits on
// its own background job shows a clock, and its row's title and the thread's header say "Esperando a <label> · 3 h"
// ("· sin salida hace N min" past 30 quiet minutes); a job gone without a result is Forge's to solve: no mark; what
// needs him outranks all; a folder's counter counts turns only; Detener only in a turn.
async function tenActivity(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} 10·9 indicador]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const H = 3600000;
  // a Codex session at rest whose test run still goes (quiet for 45 min), one whose lane died, and one that asks while it waits
  await mock('/__mock/scenario', { patch: { id: 'prog-compare', activity: { state: 'background', job: { label: 'npm test -- compilaciones', since: ago(3 * H + 60000), kind: 'shell', alive: true, quietMs: 45 * 60000 } } } });
  await mock('/__mock/scenario', { patch: { id: 'prog-limite', activity: { state: 'background', job: { label: 'compare-results', since: ago(2 * H), kind: 'lane', alive: false, quietMs: null } } } });
  await mock('/__mock/scenario', { patch: { id: 'prog-theme', activity: { state: 'background', job: { label: 'npm run build', since: ago(5 * 60000), kind: 'shell', alive: true, quietMs: 0 } } } });
  await page.goto(`${WEB}/${view === 'desk' ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id="prog-compare"]');
  const row = (id) => page.locator(`.side .row[data-id="${id}"]`);
  const marks = async (id) => row(id).evaluate((r) => ({ clock: !!r.querySelector('.g .fclock'), warn: !!r.querySelector('.g .fwarn'), ring: !!r.querySelector('.g .fspin'), ask: !!r.querySelector('.g .fq'), status: r.dataset.status }));
  const waiting = await marks('prog-compare');
  check(waiting.clock && !waiting.ring && waiting.status === 'wait', `${tag} waiting on its own job: a clock, no ring: ${JSON.stringify(waiting)}`);
  // (at rest, it may be behind "Mostrar N más")
  const more = page.locator('.fold[data-folder="programas"] .more:not([data-archived])');
  if (!(await row('prog-limite').count()) && (await more.count())) await more.click();
  const lost = await marks('prog-limite');
  const limite = statusOfCard((await apiState()).cards.find((c) => c.id === 'prog-limite'));
  check(!lost.warn && !lost.clock && !lost.ring && ['rest', 'done', 'sleep'].includes(limite) && lost.status === limite, `${tag} its job gone: no warning, no clock, no ring: ${JSON.stringify(lost)}`);
  const asks = await marks('prog-theme');
  check(asks.ask && !asks.clock && asks.status === 'ask', `${tag} needs him outranks waiting: ${JSON.stringify(asks)}`);
  const turn = await marks('prog-tablero');
  check(turn.ring && turn.status === 'work', `${tag} a turn keeps the ring: ${JSON.stringify(turn)}`);
  // the folder's counter: only the threads in a turn
  const st = await apiState();
  const inFolder = st.cards.filter((c) => c.board === 'programas' && c.kind !== 'note' && !c.closedAt && !(c.pinned && !archivedCard(st, c)) && statusOfCard(c) === 'work').length;
  const counter = await page.locator('.fold[data-folder="programas"] .sec .nw').textContent().catch(() => '');
  check(counter === String(inFolder), `${tag} the folder counts turns only: ${counter} vs ${inFolder}`);
  if (view === 'desk') {
    await row('prog-compare').locator('a.t').hover();
    const title = await row('prog-compare').locator('a.t').getAttribute('title');
    const n1 = await row('prog-compare').locator('.tn').textContent();
    check(title === tr(`${n1} · Esperando a npm test -- compilaciones · 3 h · sin salida hace 45 min`), `${tag} the row's title says on what and for how long: ${title}`);
  }
  await s.shot(`${scheme}-ten-9-lista`);
  // the thread's header says it, and there is no Detener
  await page.goto(`${WEB}/#/card/prog-compare`);
  await page.waitForSelector('.thead .hst');
  const head = await page.locator('.thead .hst').textContent();
  check(head === tr('Esperando a npm test -- compilaciones · 3 h · sin salida hace 45 min'), `${tag} the header says what it waits on: ${head}`);
  check(!(await page.locator('.thead .hg .fspin').count()) && !!(await page.locator('.thead .hg .fclock').count()), `${tag} the header's glyph is the clock`);
  check(!(await page.locator('.cstop').count()), `${tag} no Detener while it only waits`);
  await noOverflow('a waiting thread');
  await s.shot(`${scheme}-ten-9-hilo-esperando`);
  await page.goto(`${WEB}/#/card/prog-limite`);
  await page.waitForSelector('.thead[data-id="prog-limite"]');
  check(!(await page.locator('.thead .hst, .thead .hg .fclock, .thead .hg .fspin, .k-wait').count()), `${tag} a dead job: nothing in the header nor under the last turn`);
  await s.shot(`${scheme}-ten-9-hilo-se-cayo`);
  await s.close();
}

// 3: a message he sends while it works shows at once as his bubble inside the running turn (after what is there, before
// the status line), marked "la lee en su siguiente paso", with Enviar ya; nothing above moves; it survives a reload and
// shows on a second device; when the session reads it (a Claude CLI reads its queue between steps: the transcript has it
// in the middle of the turn) the mark goes and it stays his bubble in the turn; it is delivered once; when the turn ends
// it folds with the rest and comes back in order when the head is opened. The box has no queue row.
async function tenMidTurn(view) {
  await mock('/__mock/reset');
  const tag = `[${view} 10·3 mensaje a medio turno]`;
  const scheme = view === 'desk' ? 'dark' : 'light';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page } = s;
  const card = 'prog-tablero';
  const conv = (body) => mock('/__mock/conversation', { card, ...body });
  const at = () => new Date().toISOString();
  await conv({ append: [{ id: 'm3:end0', k: 'turn', ms: 60000 }], status: { working: null, screen: { kind: 'composer' } } });
  await page.goto(`${WEB}/#/card/${card}`);
  await page.waitForSelector('.chatv .cbk.k-text');
  const started = Date.now();
  await conv({ append: [{ id: 'm3:u', k: 'user', text: 'Revisa los permisos de la API.', at: at() }], status: { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, screen: { kind: 'running' } } });
  await page.locator('.cbk.k-work[data-running="1"]').last().waitFor();
  await conv({ append: [{ id: 'm3:c1', k: 'tool', kind: 'read', name: 'Read', label: 'permisos.ts', status: 'done', ms: 300, at: at() }, { id: 'm3:t1', k: 'text', md: 'Leí los permisos; ahora reviso las rutas.', at: at() }, { id: 'm3:c2', k: 'tool', kind: 'bash', name: 'Bash', label: 'npm test -- api', status: 'running', at: at() }] });
  await page.locator('.cbk.k-text', { hasText: tr('ahora reviso las rutas') }).waitFor();
  await page.waitForTimeout(900);
  const tops = () => page.evaluate(() => { const c = document.querySelector('.ccol').getBoundingClientRect().top; return [...document.querySelectorAll('.ccol > .cbk')].map((b) => Math.round((b.getBoundingClientRect().top - c) * 10) / 10); });
  const before = await tops();
  const box = page.locator('.ccb textarea');
  await box.fill('Y también las de borrar.');
  const asked = Date.now();
  await submit(page, box);
  const bubble = (p) => p.locator('.ccol > .cbk.pend[data-state="queued"]', { hasText: tr('Y también las de borrar.') });
  await bubble(page).waitFor({ timeout: 3000 });
  const shownIn = Date.now() - asked;
  const after = await tops();
  check(shownIn < 1000 && before.every((t, i) => Math.abs(t - after[i]) <= 0.5), `${tag} at once (${shownIn} ms), and nothing already on screen moved: ${JSON.stringify({ before: before.slice(-4), after: after.slice(-5) })}`);
  const place = async (p) => bubble(p).evaluate((b) => ({ prev: b.previousElementSibling?.className, next: b.nextElementSibling?.className, mark: b.querySelector('.cus')?.firstChild?.textContent, now: !!b.querySelector('[data-act="send-now"]') }));
  const here = await place(page);
  // (the steps contract: the status line ends the running turn; what waits in its queue comes after it)
  check(/k-foot/.test(here.prev) && !here.next && here.mark === tr('la lee en su siguiente paso') && here.now, `${tag} his bubble in the running turn, after what is there and its status line, marked, with Enviar ya: ${JSON.stringify(here)}`);
  check(!(await page.locator('.cqd').count()), `${tag} no queue row in the box`);
  await s.shot(`${scheme}-ten-3-a-medio-turno`);
  // a reload, and a second device
  await page.reload();
  await page.waitForSelector('.chatv .cbk.k-text');
  await bubble(page).waitFor({ timeout: 8000 }).catch(() => {});
  const reloaded = await place(page).catch(() => null);
  check(reloaded?.mark === tr('la lee en su siguiente paso') && reloaded.now && !reloaded.next, `${tag} after a reload it is still there, marked, with Enviar ya: ${JSON.stringify(reloaded)}`);
  const other = await session(view, { context: { colorScheme: scheme } });
  await other.page.goto(`${WEB}/#/card/${card}`);
  await bubble(other.page).waitFor({ timeout: 8000 }).catch(() => {});
  const there = await place(other.page).catch(() => null);
  check(there?.mark === tr('la lee en su siguiente paso') && there.now, `${tag} a second device shows the same bubble: ${JSON.stringify(there)}`);
  // the session reads it at its next step: the transcript has it in the middle of the turn, and it says so on both
  await conv({ append: [{ id: 'm3:c2', k: 'tool', kind: 'bash', name: 'Bash', label: 'npm test -- api', status: 'done', ms: 2100, at: at() }, { id: 'm3:u2', k: 'user', text: 'Y también las de borrar.', at: at() }, { id: 'm3:c3', k: 'tool', kind: 'read', name: 'Read', label: 'borrar.ts', status: 'running', at: at() }], status: { queued: [], queuedCount: 0 } });
  for (const p of [page, other.page]) {
    await p.locator('.ccol > .cbk.k-user:not(.pend)', { hasText: tr('Y también las de borrar.') }).waitFor();
    const inTurn = await p.evaluate(() => {
      const all = [...document.querySelectorAll('.ccol > .cbk')];
      const head = all.findLastIndex((b) => b.matches('.k-work[data-running="1"]'));
      const u = all.findIndex((b) => b.matches('.k-user:not(.pend)') && b.textContent.includes('Y también las de borrar.'));
      const foot = all.findLastIndex((b) => b.matches('.k-foot'));
      return { head, u, foot, waiting: all.filter((b) => b.matches('.pend[data-state="queued"]')).length };
    });
    check(inTurn.head >= 0 && inTurn.head < inTurn.u && inTurn.u < inTurn.foot && inTurn.waiting === 0, `${tag} read: the mark goes and it stays his bubble inside the running turn, in its place among the steps: ${JSON.stringify(inTurn)}`);
  }
  await other.close();
  check((await log()).filter((e) => e.path === `/api/cards/${card}/send` && e.body.text === tr('Y también las de borrar.')).length === 1, `${tag} delivered exactly once`);
  await s.shot(`${scheme}-ten-3-leido`);
  // the turn ends: his message folds with the rest, and opening the head brings it back in order
  await conv({ append: [{ id: 'm3:c3', k: 'tool', kind: 'read', name: 'Read', label: 'borrar.ts', status: 'done', ms: 200, at: at() }, { id: 'm3:t2', k: 'text', md: 'Listo: ambas rutas piden el permiso correcto.', at: at() }, { id: 'm3:r', k: 'turn', ms: Date.now() - started }], status: { working: null, screen: { kind: 'composer' } } });
  await page.locator('.cbk.k-work[data-running="0"]').last().waitFor();
  await page.waitForTimeout(800);
  check(!(await page.locator('.ccol > .cbk.k-user', { hasText: tr('Y también las de borrar.') }).count()) && (await page.locator('.ccol > .cbk.k-user', { hasText: tr('Revisa los permisos de la API.') }).count()) === 1 && (await page.locator('.cbk.k-text', { hasText: 'ambas rutas piden' }).count()) === 1, `${tag} folded: his first message and the answer stay, his message during the turn is in the fold`);
  await s.shot(`${scheme}-ten-3-plegado`);
  await page.locator('.cbk.k-work').last().locator('button.cworkb').click();
  const order = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.ccol > .cbk')];
    const i = (re) => all.findIndex((b) => re.test(b.textContent));
    return [i(/Leí los permisos/), i(/Y también las de borrar/), i(/ambas rutas piden/)];
  });
  check(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], `${tag} opened, in order: text, his message, the answer: ${order}`);
  await s.shot(`${scheme}-ten-3-abierto`);
  await s.close();
}

// 4: Detener: the turn's head says "Lo detuviste" (the conversation's `stopped` notice), with no invented answer (what
// there is stays open); a background command of that turn still alive says so ("Sigue corriendo: npm run dev · 2 min")
// with Terminarlo: one click, no confirmation, then "Terminado"; when it had already ended, "Ya había terminado".
// Enviar ya is not a stop.
async function tenStop(view) {
  await mock('/__mock/reset');
  const tag = `[${view} 10·4 detener]`;
  const scheme = view === 'desk' ? 'light' : 'dark';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page } = s;
  const card = 'prog-tablero';
  const conv = (body) => mock('/__mock/conversation', { card, ...body });
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  await conv({ append: [{ id: 's4:end0', k: 'turn', ms: 60000, at: ago(900000) }], status: { working: null, screen: { kind: 'composer' } } });
  await page.goto(`${WEB}/#/card/${card}`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await conv({ append: [{ id: 's4:u', k: 'user', text: 'Levanta el servidor y revisa la página de temas.', at: ago(130000) }], status: { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, screen: { kind: 'running' } } });
  await conv({
    append: [
      { id: 's4:bg', k: 'tool', kind: 'bash', name: 'Bash', label: 'npm run dev', bg: true, status: 'done', ms: 300, at: ago(125000) },
      { id: 's4:mon', k: 'tool', kind: 'wait', name: tr('Monitor'), label: 'Vigilar el registro', bg: true, status: 'done', ms: 200, at: ago(124000) },
      { id: 's4:t1', k: 'text', md: 'Arranqué el servidor de pruebas; ahora reviso la página.', at: ago(120000) },
      { id: 's4:c2', k: 'tool', kind: 'bash', name: 'Bash', label: 'npx playwright test temas', status: 'running', at: ago(1000) },
    ],
    tasks: [
      { id: 'b9', kind: 'shell', toolEventId: 's4:bg', label: 'npm run dev', status: 'running', startedAt: ago(125000), endedAt: null, durationMs: null, elapsedMs: 125000, outputBytes: 120, childId: null },
      { id: 'b10', kind: 'monitor', toolEventId: 's4:mon', label: 'Vigilar el registro', status: 'running', startedAt: ago(124000), endedAt: null, durationMs: null, elapsedMs: 124000, outputBytes: 40, childId: null },
    ],
  });
  await page.locator('.cbk.k-text', { hasText: tr('ahora reviso la página') }).waitFor();
  await page.locator('.cstop').waitFor();
  const before = (await log()).length;
  await page.locator('.cstop').click();
  await until(async () => (await log()).slice(before).some((e) => e.path === `/api/cards/${card}/conversation/control` && e.body.op === 'interrupt' && !e.body.sendNow), `${tag} Detener interrupts, and is not Enviar ya`);
  await page.locator('.cbk.k-work[data-stopped="1"]').waitFor();
  await page.waitForTimeout(600);
  const stopped = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.ccol > .cbk')];
    const h = all.findLastIndex((b) => b.matches('.k-work'));
    const rest = all.slice(h + 1);
    return { head: all[h]?.textContent, open: all[h]?.querySelector('button')?.getAttribute('aria-expanded'), text: rest.some((b) => b.textContent.includes('Arranqué el servidor')), copy: rest.some((b) => b.matches('.k-copy')), alive: [...document.querySelectorAll('.calive')].map((x) => x.textContent) };
  });
  check(stopped.head === tr('Lo detuviste') && stopped.open === 'true' && stopped.text && !stopped.copy, `${tag} "Lo detuviste", what there is stays, no invented answer: ${JSON.stringify(stopped)}`);
  check(stopped.alive.length === 2 && stopped.alive[0].startsWith(tr('Sigue corriendo: npm run dev · 2 min')) && stopped.alive[0].endsWith(tr('Terminarlo')), `${tag} the command still alive says so, with Terminarlo: ${JSON.stringify(stopped.alive)}`);
  await s.shot(`${scheme}-ten-4-lo-detuviste`);
  // Terminarlo: one click, no confirmation, then Terminado
  const mark = (await log()).length;
  await page.locator('.calive[data-task="b9"] [data-act="end-task"]').click();
  await page.locator('.calive[data-task="b9"] .r', { hasText: L.chat.ended }).waitFor();
  check((await log()).slice(mark).filter((e) => e.path === `/api/cards/${card}/conversation/tasks/b9/stop`).length === 1 && !(await page.locator('.cdlg').count()), `${tag} Terminarlo is one request, no confirmation`);
  // a command that already ended on the server: "Ya había terminado"
  page.expectedStatus = 409;
  await page.route(`**/api/cards/${card}/conversation/tasks/b10/stop`, (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'not running' }) }));
  await page.locator('.calive[data-task="b10"] [data-act="end-task"]').click();
  await page.locator('.calive[data-task="b10"] .r', { hasText: tr('Ya había terminado') }).waitFor();
  page.expectedStatus = undefined;
  await page.unroute(`**/api/cards/${card}/conversation/tasks/b10/stop`);
  await page.waitForTimeout(400);
  check((await page.locator('.calive[data-task="b9"] .r').textContent()) === L.chat.ended, `${tag} the line keeps its answer after the command left the running list`);
  await s.shot(`${scheme}-ten-4-terminado`);
  // Enviar ya is not a stop: the turn it ends is not "Lo detuviste"
  await conv({ append: [{ id: 's4:u2', k: 'user', text: 'Ahora corre las pruebas de resultados.', at: new Date().toISOString() }], status: { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, screen: { kind: 'running' } } });
  await conv({ append: [{ id: 's4:c3', k: 'tool', kind: 'bash', name: 'Bash', label: 'npm test -- resultados', status: 'running', at: new Date().toISOString() }] });
  await page.locator('.cstop').waitFor();
  await page.locator('.ccb textarea').fill('Y dime cuánto tardan.');
  await submit(page, page.locator('.ccb textarea'));
  await page.locator('.ccol > .cbk.pend [data-act="send-now"]').click();
  await until(async () => (await log()).some((e) => e.path === `/api/cards/${card}/conversation/control` && e.body.sendNow === true), `${tag} Enviar ya says it is a send-now`);
  await page.locator('.cbk.k-user:not(.pend)', { hasText: tr('Y dime cuánto tardan.') }).waitFor({ timeout: 8000 });
  check((await page.locator('.cbk.k-work[data-stopped="1"]').count()) === 1, `${tag} Enviar ya is not a stop: still one "Lo detuviste"`);
  await s.close();
}

// 6: subagents and background work. Subagents started together are ONE line in the turn ("Revisar diseño, Probar resultados
// y Buscar tests empezaron a trabajar") with a mark each (ring / check / mark), never a big card per subagent; the line
// and the composer's pill open "En segundo plano" in the side panel (a full-screen sheet on a phone): "En curso · N"
// then "Terminados · N", subagents, commands, monitors and Codex agents together, each with its name, kind and state
// and its time; a row opens its live text in the same panel, with a back arrow to the list.
async function tenAgents(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} 10·6 subagentes]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const card = 'prog-tablero';
  const conv = (body) => mock('/__mock/conversation', { card, ...body });
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  await conv({ append: [{ id: 'g6:end0', k: 'turn', ms: 60000, at: ago(900000) }], status: { working: null, screen: { kind: 'composer' } } });
  await page.goto(`${WEB}/#/card/${card}`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await conv({ append: [{ id: 'g6:u', k: 'user', text: 'Reparte esto en tres subagentes: diseño, resultados y pruebas.', at: ago(60000) }], status: { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, screen: { kind: 'running' } } });
  const agent = (id, description, status, minutes) => ({ id, k: 'agent', description, subagent: 'general-purpose', background: true, status, prompt: `${description}: revisa y dime qué encontraste.`, at: ago(minutes * 60000) });
  await conv({
    append: [
      { id: 'g6:t0', k: 'text', md: 'Lo reparto en tres subagentes y sigo con el servidor mientras trabajan.', at: ago(58000) },
      agent('g6:a1', 'Revisar diseño', 'running', 0.9),
      agent('g6:a2', 'Probar resultados', 'done', 0.85),
      agent('g6:a3', 'Buscar tests', 'failed', 0.8),
      { id: 'g6:c1', k: 'tool', kind: 'bash', name: 'Bash', label: 'npm run dev', bg: true, status: 'done', ms: 300, at: ago(40000) },
      { id: 'g6:c2', k: 'tool', kind: 'read', name: 'Read', label: 'server.ts', status: 'running', at: ago(2000) },
    ],
    tasks: [
      { id: 'g1', kind: 'agent', toolEventId: 'g6:a1', label: 'Revisar diseño', status: 'running', startedAt: ago(54000), endedAt: null, durationMs: null, elapsedMs: null, outputBytes: null, childId: 'g1' },
      { id: 'g4', kind: 'shell', toolEventId: 'g6:c1', label: 'npm run dev', status: 'running', startedAt: ago(40000), endedAt: null, durationMs: null, elapsedMs: null, outputBytes: 100, childId: null },
      { id: 'cx-tablero-9a1b', kind: 'lane', toolEventId: null, label: 'cx-tablero-9a1b · revisar-estilos', status: 'running', startedAt: ago(30000), endedAt: null, durationMs: null, elapsedMs: null, outputBytes: null, childId: null },
      { id: 'g2', kind: 'agent', toolEventId: 'g6:a2', label: 'Probar resultados', status: 'done', startedAt: ago(51000), endedAt: ago(20000), durationMs: 31000, elapsedMs: 31000, outputBytes: 900, childId: 'g2' },
      { id: 'g3', kind: 'agent', toolEventId: 'g6:a3', label: 'Buscar tests', status: 'failed', startedAt: ago(48000), endedAt: ago(130000 - 60000), durationMs: 9000, elapsedMs: 9000, outputBytes: null, childId: 'g3' },
      { id: 'g5', kind: 'monitor', toolEventId: null, label: 'Esperar el despliegue', status: 'done', startedAt: ago(900000), endedAt: ago(600000), durationMs: 300000, elapsedMs: 300000, outputBytes: 20, childId: null },
    ],
  });
  const line = page.locator('.ccol .cag[data-agents="3"]');
  await line.waitFor();
  const seen = await line.evaluate((b) => ({ text: b.querySelector('.l')?.textContent, marks: [...b.querySelectorAll('.dots .tdot')].map((x) => ['run', 'ok', 'bad'].find((k) => x.classList.contains(k))) }));
  check(seen.text === `${new Intl.ListFormat(L.locale, { type: 'conjunction' }).format(['Revisar diseño', 'Probar resultados', 'Buscar tests'])} ${L.chat.agentsStarted}` && seen.marks.join('|') === 'run|ok|bad', `${tag} one line for the group, a mark each: ${JSON.stringify(seen)}`);
  check((await page.locator('.ccol .cag[data-agents="3"]').count()) === 1 && !(await page.locator('.cg, .cgh').count()), `${tag} one line, no big card per subagent`);
  await noOverflow('the subagents line');
  await s.shot(`${scheme}-ten-6-linea`);
  // the line opens En segundo plano
  await line.click();
  await page.locator('.dp .cbg').waitFor();
  const panel = await page.evaluate(() => ({
    heads: [...document.querySelectorAll('.cbg h3')].map((h) => h.textContent),
    running: [...document.querySelectorAll('.cbg h3[data-section="running"] + ul li button')].map((b) => `${b.dataset.kind}:${b.querySelector('.n').textContent}:${b.querySelector('.k').textContent}`),
    done: [...document.querySelectorAll('.cbg h3[data-section="done"] + ul li button')].map((b) => `${b.dataset.kind}:${b.querySelector('.n').textContent}:${b.querySelector('.cts').textContent}`),
    sheet: (() => { const r = document.querySelector('.dp').getBoundingClientRect(); return r.width >= innerWidth - 1; })(),
  }));
  check(panel.heads.join('|') === tr('En curso · 3|Terminados · 3'), `${tag} En curso and Terminados: ${panel.heads}`);
  check(panel.running.join('|') === ((k) => `agent:Revisar diseño:${L.chat.bgWorking(k.agent)}|shell:npm run dev:${L.chat.bgWorking(k.shell)}|lane:revisar-estilos:${L.chat.bgWorking(k.lane)}`)(L.chat.taskKind), `${tag} what runs, oldest first, together: ${panel.running.join(' / ')}`);
  check(panel.done.length === 3 && panel.done.every((x) => byLang(/:(hace \d+ min|ahora)$/, /:(\d+m ago|now)$/).test(x)), `${tag} what finished says when ("hace N min"): ${panel.done.join(' / ')}`);
  check(view === 'phone' ? panel.sheet : !panel.sheet, `${tag} ${view === 'phone' ? 'a full-screen sheet on the phone' : 'a side panel beside the conversation'}`);
  await noOverflow('the background panel');
  await s.shot(`${scheme}-ten-6-panel`);
  // a row opens its live text in the same panel, with a back arrow
  await page.locator('.cbg button[data-task="g1"]').click();
  const drawer = page.locator('.dp .cdraw.child');
  await drawer.locator('.chask').waitFor();
  check((await drawer.locator('[data-act="back-to-background"]').count()) === 1, `${tag} the subagent's detail has a back arrow`);
  await drawer.locator('.cbk[data-id]').first().waitFor({ timeout: 8000 });
  await s.shot(`${scheme}-ten-6-detalle`);
  await drawer.locator('[data-act="back-to-background"]').click();
  await page.locator('.dp .cbg').waitFor();
  // the composer's pill opens and closes the same panel
  await page.locator(view === 'phone' ? '.cbg .cdh .cmc.back' : '.cbg .cdh .cmc').click();
  await page.locator('.dp').waitFor({ state: 'detached' });
  await page.locator('[data-slot="tasks"]').click();
  await page.locator('.dp .cbg').waitFor();
  check((await page.locator('[data-slot="tasks"]').getAttribute('aria-expanded')) === 'true', `${tag} the pill opens it`);
  if (view !== 'phone') {
    await page.locator('[data-slot="tasks"]').click();
    await page.locator('.dp').waitFor({ state: 'detached' });
  }
  check(!(await page.locator('.ctasks').count()), `${tag} no popover over the composer`);
  await s.close();
}

// 5: when a session needs him. The pinned question card stays; its buttons show their keys on a desk (S, N, Esc for
// "Ya no aplica"), which answer it while the composer is not focused or is empty; on the phone no keys. The list row
// says "Te necesita" beside the name, and keeps its ? ring.
async function tenNeeds(view) {
  await mock('/__mock/reset');
  const tag = `[${view} 10·5 te necesita]`;
  const scheme = view === 'desk' ? 'light' : 'dark';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  await page.goto(`${WEB}/${view === 'desk' ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id="prog-theme"]');
  const rows = await page.evaluate(() => [...document.querySelectorAll('.side .row[data-status="ask"]')].map((r) => ({ id: r.dataset.id, need: r.querySelector('a.t .need')?.textContent ?? null, ring: !!r.querySelector('.g .fq') })));
  check(rows.length >= 3 && rows.every((r) => r.need === tr('Te necesita') && r.ring), `${tag} every row that needs him says "Te necesita" and keeps its ring: ${JSON.stringify(rows)}`);
  const other = await page.evaluate(() => [...document.querySelectorAll('.side .row:not([data-status="ask"]) .need')].length);
  check(other === 0, `${tag} no other row says it`);
  await noOverflow('the list with Te necesita');
  await s.shot(`${scheme}-ten-5-lista`);
  await page.goto(`${WEB}/#/card/prog-theme`);
  await page.waitForSelector('.chatv .cc .qp');
  const keys = await page.evaluate(() => [...document.querySelectorAll('.qp .btns button')].map((b) => `${b.textContent}|${b.getAttribute('aria-keyshortcuts') ?? ''}`));
  if (view === 'phone') {
    check(!(await page.locator('.qp kbd').count()), `${tag} no keys on the phone: ${keys}`);
    await s.shot(`${scheme}-ten-5-pregunta`);
    await s.close();
    return;
  }
  check(keys.includes(`${L.yes}${L.yesKey}|${L.yesKey}`) && keys.includes(`${L.no}${L.noKey}|${L.noKey}`) && keys.includes(`${L.notApplicable}Esc|Escape`), `${tag} the buttons show their keys: ${keys.join(' / ')}`);
  await s.shot(`${scheme}-ten-5-pregunta`);
  const answered = (text) => log().then((l) => l.filter((e) => e.path === '/api/cards/prog-theme/answer' && e.body.text === text).map((e) => e.body.questionId));
  const box = page.locator('.ccb textarea');
  // with something written in the composer, S and N are letters
  await box.fill('hola ');
  await box.press('n');
  check((await box.inputValue()) === 'hola n' && !(await answered('No')).length, `${tag} with text in the composer, N is a letter`);
  await box.fill('');
  // a focused composer keeps its keys even when empty: a message that starts with S is never an answer
  const first = await page.locator('.qp').getAttribute('data-q');
  await box.focus();
  await page.keyboard.press(L.yesKey.toLowerCase());
  check((await box.inputValue()) === L.yesKey.toLowerCase() && !(await answered(tr('Sí'))).length, `${tag} in the focused empty composer, S is a letter`);
  await box.fill('');
  // S with the focus nowhere answers Sí
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  await page.keyboard.press(L.yesKey.toLowerCase());
  await until(async () => (await answered(tr('Sí'))).includes(first), `${tag} S answers Sí`);
  check((await box.inputValue()) === '', `${tag} the S did not land in the composer`);
  await page.locator(`.qp[data-q="${first}"]`).waitFor({ state: 'detached' });
  // N with the focus nowhere answers No
  const second = await page.locator('.qp').getAttribute('data-q');
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  await page.keyboard.press('n');
  await until(async () => (await answered('No')).includes(second), `${tag} N answers No`);
  await page.locator(`.qp[data-q="${second}"]`).waitFor({ state: 'detached' });
  // Esc: Ya no aplica
  const third = await page.locator('.qp').getAttribute('data-q');
  await page.keyboard.press('Escape');
  await until(async () => (await log()).some((e) => e.path.endsWith('/dismiss') && e.path.includes(third)), `${tag} Esc is Ya no aplica`);
  await s.close();
}

// 7: the session list. Its indentation stays; each folder header has a folder icon (open or closed; Fijados a pin);
// pin and archive appear on row hover next to "…" (desk); a right-click on a row opens the same menu at the pointer
// (desk; on touch the long press stays the drag and the menu is the thread's own).
async function tenList(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} 10·7 lista]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  await page.goto(`${WEB}/${view === 'desk' ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .fold[data-folder="programas"] .sec');
  const icons = await page.evaluate(() => [...document.querySelectorAll('.side .fold')].map((f) => `${f.dataset.folder}:${f.querySelector('.sec .fic')?.getAttribute('class')?.match(/lucide-(pin|folder-open|calendar-clock|folder)\b/)?.[1] ?? 'none'}`));
  check(icons.length >= 3 && icons.every((x) => (x.startsWith('pin:') ? x === 'pin:pin' : x.startsWith('autos:') ? x === 'autos:calendar-clock' : /:(folder-open|folder)$/.test(x))), `${tag} a folder icon on every folder header (a pin for Fijados): ${icons.join(' ')}`);
  // closed, the folder icon is closed
  await page.locator('.fold[data-folder="clientes"] .sec').click();
  check(/lucide-folder\b/.test(await page.locator('.fold[data-folder="clientes"] .sec .fic').getAttribute('class')), `${tag} a closed folder shows a closed folder`);
  await page.locator('.fold[data-folder="clientes"] .sec').click();
  // the indentation stays: a row's title starts right of its folder's label
  const ind = await page.evaluate(() => { const f = document.querySelector('.fold[data-folder="programas"]'); return Math.round(f.querySelector('.row[data-id] .tn').getBoundingClientRect().left - f.querySelector('.sec .sl').getBoundingClientRect().left); });
  check(ind >= 0, `${tag} rows stay indented under their folder: ${ind} px`);
  await noOverflow('the list with folder icons');
  if (view === 'phone') {
    await s.shot(`${scheme}-ten-7-lista`);
    await s.close();
    return;
  }
  const row = page.locator('.side .row[data-id="prog-reporte"]');
  await row.hover();
  const acts = await row.evaluate((r) => [...r.querySelectorAll('.acts > *')].filter((x) => x.offsetParent).map((x) => x.dataset.act ?? (x.classList.contains('cmenu') ? 'more' : x.className)));
  check(acts.join('|') === 'pin|archive|more', `${tag} on hover: pin, archive, then …: ${acts.join('|')}`);
  await s.shot(`${scheme}-ten-7-hover`);
  // right-click: the same menu, at the pointer
  const box = await row.boundingBox();
  const x = box.x + 40, y = box.y + box.height / 2;
  await page.mouse.click(x, y, { button: 'right' });
  await page.locator('.cmpop').waitFor();
  const menu = await page.evaluate(() => { const r = document.querySelector('.cmpop').getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), bottom: Math.round(r.bottom), items: [...document.querySelectorAll('.cmpop [role="menuitem"]')].map((b) => b.dataset.act) }; });
  // (below the pointer, or above it when there is more room there, like a native menu)
  // (below the pointer, above it, or moved up just enough to stay on the screen: the pointer is at its edge or on it)
  check(Math.abs(menu.left - x) <= 2 && menu.top <= y + 8 && menu.bottom >= y - 8, `${tag} the menu opens at the pointer: ${JSON.stringify({ x, y, ...menu })}`);
  check(['pin', 'rename', 'archive', 'terminal', 'copy', 'delete'].every((a) => menu.items.includes(a)), `${tag} the same items as …: ${menu.items}`);
  check(!(await page.evaluate(() => location.hash.includes('prog-reporte'))), `${tag} a right-click does not open the thread`);
  await s.shot(`${scheme}-ten-7-menu-clic-derecho`);
  await page.keyboard.press('Escape');
  await page.locator('.cmpop').waitFor({ state: 'detached' });
  // from it, Fijar works like from …
  await page.mouse.click(x, y, { button: 'right' });
  await page.locator('.cmpop [data-act="pin"]').click();
  await page.locator('.fold[data-folder="pin"] .row[data-id="prog-reporte"]').waitFor();
  await s.close();
}

// ---- (owner 2026-11-13) every setting of the composer strip, at ANY time: model, effort, permission mode and "Cambiar
// este hilo a …" are never disabled and never explain why not, for a Claude and a Codex card, on the terminal and the
// protocol, idle, working, a dialog open, asleep or closed; the new value shows at once; when the server applies it
// later one quiet line says when; no error
// ---- until the server that switches and changes settings at any time is live (the published one): no preflight route
// (404 once, then the plain confirm, never asked again), a switch or a setting refused for the session's state says so
// plainly ("El servidor aún no admite cambiar en este estado"), the value goes back, nothing breaks, no error shown
async function oldServer(view) {
  await mock('/__mock/reset');
  await mock('/__mock/scenario', { oldServer: true });
  const tag = `[${view} servidor anterior]`;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page } = s;
  const card = 'prog-tablero';
  await page.goto(`${WEB}/#/card/${card}`);
  await page.waitForSelector('.chatv .ccb');
  // a running turn: the old server refuses both
  await mock('/__mock/conversation', { card, status: { working: { verb: 'Thinking', elapsedMs: 1000, tokens: 0 }, phase: 'running', screen: { kind: 'running' } } });
  await page.waitForTimeout(700);
  let asked = 0;
  page.on('request', (r) => /\/switch\/preflight/.test(r.url()) && asked++);
  const before = 0;
  const preflights = async () => ({ length: asked });
  page.expectedStatus = 404;
  const was = await page.locator('[data-slot="model"] .v').textContent();
  await page.locator('[data-slot="model"]').click();
  await page.locator('.cpop [data-switch]').first().click();
  await page.waitForSelector('.cdlg');
  const dlg = await page.locator('.cdlg').innerText();
  check(!dlg.includes(L.forge.harness.interrupts('\u0001').split('\u0001')[0].trim()), `${tag} no preflight: the plain confirm: ${dlg}`);
  page.expectedStatus = 409;
  await page.locator('.cdlg .btn.p').click();
  await page.waitForFunction((want) => document.querySelector('.toast.show')?.textContent === want, L.serverNotYet);
  check(!(await page.locator('.thead .sw').count()), `${tag} a refused switch leaves no "Cambiando a…"`);
  await page.waitForSelector('.toast.show', { state: 'detached' });
  // asked again: the preflight route is not asked a second time
  page.expectedStatus = 409;
  await page.locator('[data-slot="model"]').click();
  await page.locator('.cpop [data-switch]').first().click();
  await page.waitForSelector('.cdlg');
  await page.keyboard.press('Escape');
  check((await preflights()).length - before === 1, `${tag} the missing preflight is asked once: ${(await preflights()).length - before}`);
  // a setting while it works: refused for the state, said plainly, the value goes back
  await page.waitForSelector('.cdlg', { state: 'detached' });
  await page.locator('[data-slot="model"]').click();
  const other = await page.locator('.cpop > button[role="menuitemradio"][aria-checked="false"]').first();
  await other.click();
  await page.waitForFunction((want) => document.querySelector('.toast.show')?.textContent === want, L.serverNotYet);
  await until(async () => (await page.locator('[data-slot="model"] .v').textContent()) === was, `${tag} the model goes back to ${was}`);
  // idle: the same setting goes through on the old server
  page.expectedStatus = undefined;
  await page.waitForSelector('.toast.show', { state: 'detached' });
  await mock('/__mock/conversation', { card, status: { working: null, phase: 'idle', screen: { kind: 'composer' } } });
  await page.waitForTimeout(700);
  await page.locator('[data-slot="model"]').click();
  const idleTo = (await page.locator('.cpop > button[role="menuitemradio"][aria-checked="false"]').first().textContent()).trim();
  await page.locator('.cpop > button[role="menuitemradio"][aria-checked="false"]').first().click();
  await page.waitForFunction((want) => document.querySelector('.toast.show')?.textContent === want, L.chat.modelSent(idleTo));
  await s.shot('light-00-servidor-anterior');
  await s.close();
}

async function anytimeSettings(view) {
  const STATES = {
    idle: { status: { working: null, phase: 'idle', screen: { kind: 'composer' } }, applied: null },
    working: { status: { working: { verb: 'Thinking', elapsedMs: 1000, tokens: 0 }, phase: 'running', screen: { kind: 'running' } }, applied: 'next-turn' },
    dialog: { status: { working: null, screen: { kind: 'permission' } }, applied: 'next-turn' },
    asleep: { patch: { session: null, asleep: true, canWake: true, agentState: 'idle', turn: 'rest' }, applied: 'on-wake' },
    closed: { patch: { session: null, closedAt: new Date(Date.now() - 3600000).toISOString(), canWake: true, agentState: 'idle', turn: 'rest' }, applied: 'on-wake' },
  };
  const CARDS = { 'claude-terminal': ['prog-tablero', null], 'codex-terminal': ['prog-compare', null], 'claude-protocol': ['prog-tablero', 'protocol'], 'codex-protocol': ['prog-compare', 'protocol'] };
  for (const [shape, [card, transport]] of Object.entries(CARDS)) {
    for (const [state, st] of Object.entries(STATES)) {
      await mock('/__mock/reset');
      const tag = `[${view} cuando sea · ${shape} · ${state}]`;
      const s = await session(view, { context: { colorScheme: state === 'asleep' ? 'dark' : 'light' } });
      const { page } = s;
      if (transport) await mock('/__mock/scenario', { patch: { id: card, transport } });
      await page.goto(`${WEB}/#/card/${card}`);
      await page.waitForSelector('.chatv .ccb');
      if (st.status) await mock('/__mock/conversation', { card, status: st.status });
      if (st.patch) await mock('/__mock/scenario', { patch: { id: card, ...st.patch } });
      await page.waitForTimeout(700);
      const toasts = [];
      const watch = setInterval(async () => { const t = await page.locator('.toast.show').textContent().catch(() => null); if (t && toasts.at(-1) !== t) toasts.push(t); }, 100);
      // the model menu: every model and every switch enabled, no "no se puede" line
      await page.locator('[data-slot="model"]').click();
      await page.locator('.cpop').waitFor();
      const menu = await page.evaluate(() => ({ off: [...document.querySelectorAll('.cpop button')].filter((b) => b.disabled).map((b) => b.textContent), notes: [...document.querySelectorAll('.cpop .cpnote')].map((n) => n.dataset.note ?? 'last').filter((x) => x !== 'last'), models: [...document.querySelectorAll('.cpop > button[role="menuitemradio"]')].map((b) => ({ t: b.textContent, on: b.getAttribute('aria-checked') === 'true' })), switches: document.querySelectorAll('.cpop .csw button').length, slider: document.querySelector('.cpop .ctrack')?.getAttribute('aria-disabled') ?? null }));
      check(!menu.off.length && !menu.notes.length && menu.switches > 0 && menu.slider === null, `${tag} the model menu: everything enabled, no explanations: ${JSON.stringify(menu)}`);
      const other = menu.models.find((x) => !x.on);
      await page.locator('.cpop > button[role="menuitemradio"]', { hasText: other.t }).click();
      await until(async () => (await page.locator('[data-slot="model"] .v').textContent()) === other.t, `${tag} the new model shows at once (${other.t})`);
      const want = st.applied ? L.chat.applied[st.applied] : L.chat.modelSent(other.t);
      await until(async () => toasts.includes(want), `${tag} the model change says ${JSON.stringify(want)}: ${JSON.stringify(toasts)}`);
      // the quiet line stays under the menu's title while it applies later
      if (st.applied) {
        await page.locator('[data-slot="model"]').click();
        check((await page.locator('.cpop .cpnote[data-note="applies"]').textContent().catch(() => null)) === L.chat.applied[st.applied], `${tag} the menu says when it applies`);
        // effort: the slider moves and says the same
        await page.locator('.cpop .ctrack').focus();
        await page.keyboard.press('Home');
        await until(async () => toasts.filter((x) => x === L.chat.applied[st.applied]).length >= 2 || (await page.locator('.cpop .ctrack').getAttribute('data-effort')) === 'low', `${tag} the effort changes too`);
        await page.keyboard.press('Escape');
      }
      // the permission mode (Claude on the terminal)
      if (shape === 'claude-terminal') {
        await page.locator('[data-slot="permission-mode"]').click();
        const modes = await page.evaluate(() => ({ off: [...document.querySelectorAll('.cpop button')].filter((b) => b.disabled).length, pick: [...document.querySelectorAll('.cpop button[data-mode]')].find((b) => b.getAttribute('aria-checked') !== 'true' && b.dataset.mode !== 'bypassPermissions')?.dataset.mode }));
        check(!modes.off && !!modes.pick, `${tag} the permission menu: everything enabled: ${JSON.stringify(modes)}`);
        await page.locator(`.cpop button[data-mode="${modes.pick}"]`).click();
        await until(async () => (await page.locator('[data-slot="permission-mode"]').getAttribute('class'))?.length > 0 && (await page.locator('[data-slot="permission-mode"] .v').textContent()) === L.chat.modes[modes.pick], `${tag} the new mode shows at once`);
      }
      // "Cambiar este hilo a …": the same confirm in every state (nothing is interrupted when it sleeps)
      await page.locator('[data-slot="model"]').click();
      await page.locator('.cpop .csw button').first().click();
      await page.waitForSelector('.cdlg');
      const body = await page.locator('.cdlg p').textContent();
      check(state === 'working' ? body !== L.forge.harness.confirmBody : body === L.forge.harness.confirmBody, `${tag} the switch asks once: ${body}`);
      await page.locator('.cdlg button', { hasText: L.cancel }).click();
      clearInterval(watch);
      const errors = toasts.filter((x) => [L.chat.controlFailed, L.chat.controlRefused, L.chat.controlRefusedLog, L.chat.controlStale, L.chat.controlStaleLog, L.forge.harness.failed, L.serverNotYet].includes(x));
      check(!errors.length, `${tag} no error: ${JSON.stringify(toasts)}`);
      if (shape === 'claude-terminal' && (state === 'asleep' || state === 'working')) await s.shot(`17-cuando-sea-${state}`);
      await s.close();
    }
  }
}


// ---- a server mark that a session does not go on (a job died, or finished with the session idle) is Forge's to solve: no
// warning, count or button in Para ti, the list or the thread; the row keeps the mark it would have without it, and
// every row's mark says why on hover (its title) and on a tap (a toast). Salud → Atorados keeps the numbers.
// Reading above while the agent streams (owner 2026-11-18): at the end and untouched, the view follows the stream; the
// moment he scrolls up (wheel, trackpad, a touch drag) it stops following and what he reads does not move a pixel while
// text keeps streaming below, the streamed block included; following resumes only when he brings the view back to the
// end himself, presses Ir a lo último, or sends.
const SCROLL_SHOTS = '/tmp/claude-1000/forge-build/shots/scroll';
async function readAbove(view) {
  await mock('/__mock/reset');
  const tag = `[${view} leer arriba]`;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page } = s;
  mkdirSync(SCROLL_SHOTS, { recursive: true });
  const made = await (await fetch(`${MOCK}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'prog-lectura', task: 'Explica el plan', agent: 'claude', board: 'programas', transport: 'protocol' }) })).json();
  const id = made.id ?? made.card?.id ?? 'prog-lectura';
  // a thread longer than the screen: earlier questions and long answers above
  const filler = 'Una línea de contexto para que el hilo sea más alto que la pantalla y haya algo que leer arriba. ';
  await mock('/__mock/conversation', { card: id, append: Array.from({ length: 14 }, (_, i) => [{ k: 'user', text: `Pregunta anterior ${i + 1}` }, { k: 'text', md: `Respuesta anterior ${i + 1}. ${filler.repeat(5)}` }]).flat() });
  await page.goto(`${WEB}/#/card/${id}`);
  await page.locator('.chatv .cbk.k-text', { hasText: 'Respuesta anterior 14' }).waitFor();
  await mock('/__mock/conversation', { card: id, status: { working: { verb: null, elapsedMs: 0, tokens: 0 }, phase: 'working', screen: { kind: 'running' } } });
  await page.locator('.cstop').waitFor();
  const gap = () => page.evaluate(() => { const el = document.querySelector('.cscroll'); return el.scrollHeight - el.scrollTop - el.clientHeight; });
  check((await gap()) <= 1, `${tag} the thread opens at its end`);
  // an answer streamed in small deltas (about 40 words a second, as a fast model writes) that keeps going until the
  // scenario finishes it, however slow the machine is: every phase below measures while text really arrives
  const arm = () => mock('/__mock/conversation', { card: id, stream: { text: 'Te explico el plan por partes. ', ms: 50, words: 2, endless: true } });
  await arm();
  await page.locator('.cbk.k-text .md.streaming').waitFor();
  // Under load the preview proxy can leave the page's conversation stream silent while the mock still writes (seen
  // 2026-11-19: 40 deltas in 2 s straight from the mock, none on the page; the page only gives up a silent stream after
  // 45 s). A phase measures only while text really arrives: a stalled page reopens its stream the way the product does
  // when the device is back online, and an answer that ended is started again; the run says each time.
  const textLen = () => page.evaluate(() => [...document.querySelectorAll('.cbk.k-text .md.streaming')].at(-1)?.textContent.length ?? -1);
  const flowing = async (when) => {
    for (let tries = 0; tries < 3; tries++) {
      const a = await textLen();
      for (let end = Date.now() + 6000; Date.now() < end; ) {
        await page.waitForTimeout(200);
        if (a >= 0 && (await textLen()) > a) return;
      }
      if (tries === 0) {
        console.log(`${tag} no text reached the page for 6 s ${when}: its conversation stream reopened`);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        continue;
      }
      const status = await (await fetch(`${MOCK}/api/cards/${id}/conversation/status`)).json().catch(() => null);
      console.log(`${tag} still no text ${when} (mock status ${JSON.stringify({ working: status?.working, screen: status?.screen?.kind, queued: status?.queued })}): re-armed`);
      await mock('/__mock/conversation', { card: id, finish: true });
      await arm();
      await page.locator('.cbk.k-text .md.streaming').last().waitFor();
    }
  };
  // every frame for `ms`: the end's distance (following) or the first block in view and how far its top moved (reading)
  const watch = (ms) =>
    page.evaluate(async (ms) => {
      const sc = document.querySelector('.cscroll');
      const v = () => sc.getBoundingClientRect().top;
      const first = [...sc.querySelectorAll('.cbk[data-id]')].find((b) => b.getBoundingClientRect().bottom > v());
      const id = first?.dataset.id ?? null;
      const top0 = first ? first.getBoundingClientRect().top - v() : 0;
      const h0 = sc.scrollHeight;
      const r = { id, streamed: !!first?.querySelector('.md.streaming'), moved: 0, gapMax: 0, frames: 0, gone: false, grew: 0 };
      const end = performance.now() + ms;
      await new Promise((done) => {
        const frame = () => {
          const n = id ? sc.querySelector(`.cbk[data-id="${CSS.escape(id)}"]`) : null;
          if (!n) r.gone = true;
          else r.moved = Math.max(r.moved, Math.abs(n.getBoundingClientRect().top - v() - top0));
          r.gapMax = Math.max(r.gapMax, sc.scrollHeight - sc.scrollTop - sc.clientHeight);
          r.frames++;
          if (performance.now() < end) requestAnimationFrame(frame);
          else done();
        };
        requestAnimationFrame(frame);
      });
      r.grew = sc.scrollHeight - h0;
      return r;
    }, ms);
  // one phase's window, taken while text arrives; a window in which none arrived (the stream was reopening) is said
  // and taken again, at most three times; the last one is judged
  const measure = async (ms, when) => {
    let r;
    for (let i = 0; i < 3; i++) {
      await flowing(when);
      r = await watch(ms);
      if (r.grew > 0) return r;
      console.log(`${tag} no text arrived during ${when}: measured again`);
    }
    return r;
  };
  const box = await page.locator('.cscroll').boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const cdp = view === 'phone' ? await page.context().newCDPSession(page) : null;
  // a finger on the text, dragged by `dy` (down: the view goes up) in small steps, then lifted without a fling
  // (`fling`: lifted while it moves fast, so the view keeps going)
  const drag = async (y, dy, fling = false) => {
    const at = (yy) => [{ x: Math.round(cx), y: Math.round(yy), id: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(y) });
    const steps = fling ? 8 : Math.max(4, Math.ceil(Math.abs(dy) / 10));
    for (let i = 1; i <= steps; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(y + (dy * i) / steps) });
      await page.waitForTimeout(16);
    }
    if (!fling) await page.waitForTimeout(100);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  // up by `px`: the wheel on a desk, a finger dragging the text down on a phone (positive yDistance scrolls up)
  const up = async (px) => {
    if (cdp) await drag(cy - 120, px);
    else {
      await page.mouse.move(cx, cy);
      await page.mouse.wheel(0, -px);
    }
    await page.waitForTimeout(150);
  };
  // back to the end by his own scroll
  const down = async () => {
    for (let i = 0; i < 60 && (await gap()) > 1; i++) {
      if (cdp) await drag(cy + 250, -500, true);
      else await page.mouse.wheel(0, 100000);
      await page.waitForTimeout(cdp ? 120 : 150);
    }
    check((await gap()) <= 1, `${tag} back at the end by his own scroll`);
  };
  const following = (r, what) => check(r.grew > 0 && r.gapMax <= 1, `${tag} ${what}: the end stays in view while the stream grows: ${JSON.stringify(r)}`);
  const still = (r, what) => check(r.grew > 0 && r.id && !r.gone && r.moved <= 1, `${tag} ${what}: what he reads stays put (≤ 1 px) while the stream grows below: ${JSON.stringify(r)}`);

  // (a) at the end, untouched: the view follows the stream
  following(await measure(2000, 'at the end'), 'at the end');
  // (b) a small move up, then a bigger one: following stops at once, nothing under his eyes moves for 3 s
  await up(view === 'phone' ? 40 : 30);
  const small = await measure(3200, 'the small move up');
  still(small, view === 'phone' ? 'a 40 px touch drag up' : 'a 30 px wheel up');
  check(await page.locator('.cjump').isVisible(), `${tag} reading above while it streams: Ir a lo último offers the end`);
  await up(300);
  still(await measure(3200, 'the 300 px move up'), view === 'phone' ? 'a 300 px touch drag up' : 'a 300 px wheel up');
  // (c) back at the end by his own scroll: it follows again
  await down();
  following(await measure(1500, 'back at the end'), 'back at the end by his own scroll');
  // reading inside the block that streams (it is taller than the screen now): still nothing moves
  await until(async () => page.evaluate(() => { const b = document.querySelector('.cbk.k-text .md.streaming'); const sc = document.querySelector('.cscroll'); return !!b && b.getBoundingClientRect().height > sc.clientHeight + 450; }), `${tag} the streamed block grows taller than the screen`, 20000);
  await up(300);
  const inside = await measure(3200, 'reading inside the streamed block');
  still(inside, 'reading inside the block that streams');
  check(inside.streamed, `${tag} the block in view is the one that streams: ${JSON.stringify(inside)}`);
  await page.screenshot({ path: path.join(SCROLL_SHOTS, `${view}-leyendo-arriba.png`) });
  await s.shot('leer-arriba-durante-stream');
  // (d) Ir a lo último: back to the end and following
  await page.locator('.cjump').click();
  await page.waitForTimeout(900);
  following(await measure(1500, 'after Ir a lo último'), 'after Ir a lo último');
  // (e) up again, then he sends: back to the end and following
  await up(300);
  still(await measure(1200, 'up again before sending'), 'up again before sending');
  const cbox = page.locator('.ccb textarea');
  await cbox.fill('Sigue, te leo');
  await submit(page, cbox);
  await page.waitForTimeout(400);
  // (his message is queued behind the turn that runs; the answer keeps streaming)
  following(await measure(1500, 'after the send'), 'after he sends');
  await page.screenshot({ path: path.join(SCROLL_SHOTS, `${view}-siguiendo-tras-enviar.png`) });
  await mock('/__mock/conversation', { card: id, finish: true });
  await s.close();
}

async function stuckMarks(view) {
  await mock('/__mock/reset');
  const tag = `[${view} atorados]`;
  const s = await session(view, { context: { colorScheme: view === 'desk' ? 'light' : 'dark' } });
  const { page } = s;
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const marks = {
    // told by Forge 8 min ago and nothing moved
    'prog-reporte': { code: 'job-died', label: 'npm test', since: ago(20), nudgedAt: ago(8), nudgedBy: 'auto', showAt: ago(3) },
    'prog-queue': { code: 'job-finished-idle', label: 'vite build', since: ago(12) },
    // told a minute ago: held, not counted
    'prog-export': { code: 'job-died', label: 'npm run e2e', since: ago(3), nudgedAt: ago(1), nudgedBy: 'auto', showAt: ago(-4) },
    'prog-theme': { code: 'job-died', label: 'npm run lint', since: ago(40) },
  };
  for (const [id, stuck] of Object.entries(marks)) await mock('/__mock/scenario', { patch: { id, stuck } });
  const counted = await apiState();
  check(counted.stuck === counted.cards.filter((c) => c.stuck).length - 1, `${tag} a held mark is not counted: ${counted.stuck}`);
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.ptv .dec');
  check(!(await page.locator('.g-stuck, [data-act="nudge"], .fwarn').count()), `${tag} Para ti shows no stuck session and nothing to nudge`);
  await s.shot('07-sin-atorados');
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await page.waitForSelector('.thead[data-id="prog-reporte"]');
  check(!(await page.locator('.thead .hst, .fwarn').count()), `${tag} the thread's header does not warn`);
  if (view === 'phone') await page.goto(`${WEB}/#/`);
  await page.waitForSelector('.side .row[data-id="prog-export"]');
  const now = await apiState();
  const glyphs = await page.evaluate(() => ({
    status: Object.fromEntries([...document.querySelectorAll('.side .row[data-id]')].map((r) => [r.dataset.id, r.dataset.status])),
    warn: document.querySelectorAll('.side .fwarn').length,
    every: [...document.querySelectorAll('.side .row[data-id] > .g, .side .row[data-id] > .ago')].filter((el) => el.textContent?.trim() !== '' || el.querySelector('svg, span')).every((el) => !!el.getAttribute('title')),
  }));
  check(!glyphs.warn && Object.keys(marks).every((id) => glyphs.status[id] === statusOfCard(now.cards.find((c) => c.id === id))), `${tag} each row keeps its own mark: ${JSON.stringify(Object.keys(marks).map((id) => [id, glyphs.status[id]]))}`);
  check(glyphs.status['prog-theme'] === 'ask', `${tag} a question still says "Te necesita"`);
  check(glyphs.every, `${tag} every row's mark says why on hover`);
  if (view === 'phone') {
    const mark = page.locator('.side .row[data-id="prog-theme"] > .g');
    const why = await mark.getAttribute('title');
    await mark.tap();
    await until(async () => !!why && (await page.locator('.toast.show').textContent().catch(() => '')) === why, `${tag} a tap on the mark says why: ${why}`);
    check(page.url().endsWith('#/'), `${tag} the tap did not open the thread: ${page.url()}`);
  }
  await s.shot('07-lista-sin-avisos');
  // nothing to decide: no number anywhere and a calm line; what finished stays folded under it
  const all = (await apiState()).inbox;
  for (const i of all.filter((x) => x.cardId && x.priority !== 'notice')) await mock('/__mock/scenario', { patch: { id: i.cardId, questions: [], ...(i.priority === 'customer' ? { closedAt: new Date().toISOString() } : {}) } });
  for (const i of all.filter((x) => !x.cardId)) await fetch(`${MOCK}/api/inbox/${i.id}/dismiss`, { method: 'POST' });
  await page.goto('about:blank');
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.ptnone');
  const left = (await apiState()).inbox.filter((i) => i.priority !== 'notice').map((i) => i.id);
  check(!left.length && (await page.locator('.ptnone').innerText()).replace(/\s+/g, ' ') === `${L.inboxEmpty} ${L.forge.nothingForYou}` && !(await page.locator('.nav [data-nav="inbox"] .cnt, .tabbar .cnt, .ptv .oh .st').count()) && (await page.title()) === 'Forge', `${tag} nothing pending, no number: ${left} ${await page.title()}`);
  await s.shot('07-nada-pendiente');
  // Salud → Atorados: today's numbers (Forge's own nudges apart), the last 7 days; and the empty day
  await mock('/__mock/scenario', { healthStuck: { today: { entered: 3, cleared: 2, nudges: 1, autoNudges: 2, autoCleared: 1, medianDetectMs: 95000 }, last7: Array.from({ length: 7 }, (_, i) => ({ day: new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10), entered: [1, 0, 2, 4, 1, 0, 3][i], nudges: [1, 0, 1, 3, 0, 0, 2][i] })) } });
  await page.goto(`${WEB}/#/config/salud`);
  await page.waitForSelector('[data-stuck] .stb');
  const h = await page.evaluate(() => ({ nums: ['entered', 'cleared', 'nudges', 'autoNudges'].map((k) => document.querySelector(`[data-metric="stuck-${k}"] b`)?.textContent).join(), label: document.querySelector('[data-metric="stuck-autoNudges"] small')?.textContent, bars: document.querySelectorAll('[data-stuck] .stb').length, title: document.querySelector('[data-stuck] h3')?.textContent }));
  check(h.nums === '3,2,1,2' && h.label === tr('Avisos de Forge') && h.bars === 7 && h.title === tr('Atorados'), `${tag} Salud → Atorados: ${JSON.stringify(h)}`);
  await s.shot('08-salud-atorados');
  await mock('/__mock/scenario', { healthStuck: { today: { entered: 0, cleared: 0, nudges: 0, medianDetectMs: null }, last7: Array.from({ length: 7 }, (_, i) => ({ day: new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10), entered: 0, nudges: 0 })) } });
  await page.reload();
  await page.waitForSelector('[data-stuck] [data-empty]');
  check((await page.locator('[data-stuck] [data-empty]').textContent()) === tr('Nada se atoró hoy'), `${tag} an empty day says so`);
  await s.shot('08-salud-vacio');
  await s.noOverflow('salud');
  await s.close();
}


// ---- Forge's mark (owner 2026-11-13): the anvil alone in the text's colour beside the wordmark (no tile), on the
// signed-out screen too; the favicon follows the system's mode; the app icons and the og image are the anvil's
async function brandMark(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} marca]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page } = s;
  await page.goto(`${WEB}/#/`);
  await page.waitForSelector('.side .brand .flogo');
  const mark = await page.evaluate(() => {
    const svg = document.querySelector('.side .brand .flogo');
    const st = getComputedStyle(svg);
    const tx = getComputedStyle(document.documentElement).getPropertyValue('--tx').trim();
    return { tag: svg.tagName.toLowerCase(), paths: svg.querySelectorAll('path').length, fill: svg.querySelector('path')?.getAttribute('fill'), color: st.color, bg: st.backgroundImage + st.backgroundColor, word: document.querySelector('.side .brand b')?.textContent, tx, w: Math.round(svg.getBoundingClientRect().width) };
  });
  const rgb = (hex) => { const n = parseInt(hex.replace('#', ''), 16); return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`; };
  check(mark.tag === 'svg' && mark.paths === 1 && mark.fill === 'currentColor' && mark.color === rgb(mark.tx) && /none.*rgba\(0, 0, 0, 0\)/.test(mark.bg) && mark.word === 'Forge' && mark.w === 22, `${tag} the anvil in the text's colour beside "Forge", no tile: ${JSON.stringify(mark)}`);
  const head = await page.evaluate(() => ({ icons: [...document.querySelectorAll('link[rel="icon"]')].map((l) => l.getAttribute('href')).join(), touch: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href'), og: document.querySelector('meta[property="og:image"]')?.getAttribute('content') }));
  check(head.icons === '/favicon.svg,/favicon-32.png' && head.touch === '/apple-touch-icon.png' && head.og === '/og.png', `${tag} favicon, touch icon, og image: ${JSON.stringify(head)}`);
  if (view === 'desk' && scheme === 'light') {
    const manifest = await (await fetch(`${WEB}/manifest.webmanifest`)).json();
    const sizes = {};
    for (const f of ['favicon.svg', 'favicon-32.png', 'app-icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'badge-96.png', 'og.png']) {
      const r = await fetch(`${WEB}/${f}`);
      sizes[f] = r.status;
    }
    check(manifest.name === 'Forge' && manifest.icons.map((i) => i.src).join() === '/icon-192.png,/icon-512.png,/icon-maskable-512.png,/app-icon.svg' && Object.values(sizes).every((x) => x === 200) && !(await (await fetch(`${WEB}/icon.svg`)).text()).startsWith('<svg'), `${tag} the manifest and every brand file: ${JSON.stringify({ name: manifest.name, sizes })}`);
    const fav = await (await fetch(`${WEB}/favicon.svg`)).text();
    check(/prefers-color-scheme:\s*dark/.test(fav), `${tag} the favicon follows the system's mode`);
  }
  await s.shot(`${scheme}-16-marca`);
  await s.close();
  if (scheme === 'light') {
    // signed out: the mark and the wordmark above the message
    await mock('/__mock/scenario', { unauth: true });
    const o = await session(view, { expect401: true });
    await o.page.goto(`${WEB}/#/`);
    await o.page.waitForSelector('.full .bx .fbrand .flogo');
    check((await o.page.locator('.full .bx .fbrand b').textContent()) === 'Forge', `${tag} the signed-out screen shows the mark`);
    await o.shot('16-marca-sesion-expirada');
    await o.close();
    await mock('/__mock/scenario', { unauth: false });
  }
}


// ---- the two languages (owner 2026-11-13): English by default, never guessed from the browser; Configuración →
// Apariencia → "Language · Idioma" switches this device at once (no reload), and stays after a reload; the page's
// lang, the words, the relative times and the dates follow it
async function languageSwitch(view) {
  await mock('/__mock/reset');
  const tag = `[${view} idioma]`;
  // a browser that asks for Spanish still gets English: the owner chose English for everything by default
  const s = await session(view, { context: { locale: tr('es-MX') } });
  const { page } = s;
  await page.goto(`${WEB}/#/config/apariencia`);
  const row = page.locator('.setr[data-row="language"]');
  await row.waitFor();
  const read = () => page.evaluate(() => ({ lang: document.documentElement.lang, stored: localStorage.getItem('forge.lang'), label: document.querySelector('.setr[data-row="language"] > div')?.firstChild?.textContent?.trim(), on: document.querySelector('.setr[data-row="language"] [aria-checked="true"]')?.textContent, side: document.querySelector('[data-nav="automations"]')?.textContent?.replace(/\d+/g, '').trim(), title: document.querySelector('.main .oh')?.textContent }));
  if (LANG === 'es') {
    check((await read()).on === 'Español', `${tag} this run's device chose Español`);
    await s.close();
    return;
  }
  const en = await read();
  check(en.lang === 'en-US' && en.stored === null && en.label === 'Language · Idioma' && en.on === 'English' && en.side === 'Automations', `${tag} English by default, also for a Spanish browser: ${JSON.stringify(en)}`);
  await page.evaluate(() => (window.__sameDocument = true));
  await row.locator('[role="radio"]', { hasText: 'Español' }).click();
  await page.waitForFunction(() => document.documentElement.lang === 'es-MX');
  const es = await read();
  check(es.stored === 'es' && es.label === 'Idioma · Language' && es.on === 'Español' && es.side === 'Automatizaciones' && (await page.evaluate(() => window.__sameDocument === true)), `${tag} Español at once, without a reload: ${JSON.stringify(es)}`);
  await s.shot('15-idioma-espanol');
  // the times and dates speak Spanish too
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await page.waitForSelector('.thead');
  await page.reload();
  await page.waitForSelector('.thead');
  check((await page.evaluate(() => document.documentElement.lang)) === 'es-MX' && (await page.locator('[data-nav="automations"]').textContent()).includes('Automatizaciones'), `${tag} Español stays after a reload`);
  await page.goto(`${WEB}/#/config/apariencia`);
  await row.locator('[role="radio"]', { hasText: 'English' }).click();
  await page.waitForFunction(() => document.documentElement.lang === 'en-US');
  // (the app remounts in the new language: its words are read once it has)
  await until(async () => { const r = await read(); return r.stored === null && r.side === 'Automations'; }, `${tag} back to English`);
  await s.shot('15-idioma-ingles');
  await s.close();
}

async function devicesSettings(view) {
  await mock('/__mock/reset');
  const c = L.forge.config.devices;
  const s = await session(view, { context: { permissions: ['clipboard-read', 'clipboard-write'] }, initScript: () => {
    window.__forgeBridge = [];
    window.webkit = { messageHandlers: { forge: { postMessage: value => window.__forgeBridge.push(value) } } };
  } });
  const { page } = s;
  await page.goto(`${WEB}/#/config/dispositivos`);
  await page.locator('[data-section="dispositivos"] .device-list [data-device]').waitFor();
  check(await page.locator('[data-cfg="dispositivos"]').textContent() === L.forge.config.sections.dispositivos, `[${view}] Devices navigation is translated`);
  check(await page.locator('.device-list [data-device]').count() === 1, `[${view}] paired device appears`);
  check((await page.locator('.device-list').innerText()).includes(c.pushOn), `[${view}] push status appears`);
  await page.getByRole('button', { name: c.add }).click();
  await page.locator('[data-pair] img').waitFor();
  check((await page.locator('[data-pair] img').getAttribute('src'))?.startsWith('data:image/png;base64,'), `[${view}] pairing QR rendered`);
  check((await page.locator('[data-pair] code').textContent())?.startsWith('forge://pair?host='), `[${view}] pairing link shown`);
  check((await page.locator('[data-pair]').innerText()).includes(c.expires), `[${view}] expiry countdown shown`);
  await s.noOverflow('Devices pairing');
  await s.shot('devices-pair');
  await page.getByRole('button', { name: c.copy }).click();
  check(await page.evaluate(() => navigator.clipboard.readText()) === await page.locator('[data-pair] code').textContent(), `[${view}] pairing link copied`);
  await page.getByRole('button', { name: c.revoke }).click();
  await page.locator('.device-list [data-device]').waitFor({ state: 'detached' });
  await page.reload();
  await page.locator('[data-section="dispositivos"]').waitFor();
  check(await page.locator('.device-list [data-device]').count() === 0, `[${view}] revocation survives reload`);
  await s.shot('devices-revoked');
  const messages = await page.evaluate(() => window.__forgeBridge);
  check(messages.some(value => value.type === 'needs' && Number.isInteger(value.count)), `[${view}] native needs message`);
  const before = messages.findLast(value => value.type === 'needs')?.count;
  const decision = (await apiState()).inbox.find(item => item.cardId && item.priority === 'decision');
  if (decision) {
    await mock('/__mock/scenario', { patch: { id: decision.cardId, questions: [] } });
    await until(async () => (await page.evaluate(() => window.__forgeBridge.findLast(value => value.type === 'needs')?.count)) < before, `[${view}] native needs count changes with Para ti`);
  }
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.locator('.thead').waitFor();
  const thread = await page.evaluate(() => window.__forgeBridge.findLast(value => value.type === 'thread'));
  check(thread?.id === 'prog-tablero' && typeof thread.title === 'string', `[${view}] native thread message`);
  await page.goto(`${WEB}/#/config/dispositivos`);
  const cleared = await page.evaluate(() => window.__forgeBridge.findLast(value => value.type === 'thread'));
  check(cleared?.id === null, `[${view}] native thread clear message`);
  await s.close();
}


// ---- the "/" menu lists the session's real skills (owner 2026-11-13, like the Codex app): "/" at the start or after
// a space opens it (never inside a URL or a path); Skills first, then Comandos (only for a message that is just the
// command); typing filters and marks the letters; the arrows wrap and keep the row in view; Enter/Tab put the skill's
// own `insert` in place of the token and keep the rest; Esc closes and Enter then sends; leadingOnly; a Codex card
// gets its own form; 200 skills stay smooth; a failed read leaves only the commands; the phone
async function skillsMenu(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} skills]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page } = s;
  const box = page.locator('.ccb textarea');
  const menu = () => page.evaluate(() => {
    const ul = document.querySelector('.cslash');
    if (!ul) return null;
    const rows = [...ul.querySelectorAll('[role="option"]')];
    const sel = rows.findIndex((r) => r.getAttribute('aria-selected') === 'true');
    const box = document.querySelector('.ccb textarea');
    const view = ul.getBoundingClientRect();
    const r = rows[sel]?.getBoundingClientRect();
    return {
      secs: [...ul.querySelectorAll('.sec')].map((x) => x.textContent),
      skills: rows.filter((x) => x.dataset.kind === 'skill').map((x) => x.querySelector('.n').textContent),
      cmds: rows.filter((x) => x.dataset.kind === 'cmd').map((x) => x.querySelector('.c').textContent),
      marks: [...ul.querySelectorAll('mark')].map((x) => x.textContent),
      origins: rows.filter((x) => x.dataset.kind === 'skill').map((x) => x.querySelector('.o').textContent),
      sel,
      inView: !!r && r.top >= view.top - 1 && r.bottom <= view.bottom + 1,
      active: box.getAttribute('aria-activedescendant') === rows[sel]?.id && box.getAttribute('aria-expanded') === 'true' && box.getAttribute('aria-controls') === ul.id,
      rowH: Math.round(rows[0]?.getBoundingClientRect().height ?? 0),
    };
  });
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.waitForTimeout(400);
  const still = () => page.evaluate(() => ({ box: Math.round(document.querySelector('.ccb').getBoundingClientRect().top), top: Math.round(document.querySelector('.cscroll').scrollTop) }));
  const before = await still();
  await box.fill('/');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  const all = await menu();
  const sorted = [...all.skills].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  check(all.secs.join('|') === tr('Skills|Comandos') && all.skills.join() === sorted.join() && all.skills.length === 9 && all.cmds[0] === '/model' && all.sel === 0 && all.active, `${tag} "/" at the start: Skills (alphabetical) then Comandos, the box points at the selected row: ${JSON.stringify({ ...all, skills: all.skills.length })}`);
  check(all.origins.includes('Project') && all.origins.includes('Personal') && all.origins.includes(tr('Personal · De code-simplifier')), `${tag} each skill says where it comes from: ${[...new Set(all.origins)]}`);
  check(JSON.stringify(await still()) === JSON.stringify(before), `${tag} opening the menu moves neither the composer nor the conversation`);
  if (view === 'phone') {
    const lay = await page.evaluate(() => { const r = document.querySelector('.cslash [data-kind="skill"]'); const b = (q) => r.querySelector(q).getBoundingClientRect(); return { h: r.getBoundingClientRect().height, under: b('.o').top >= b('.d').bottom - 1, w: Math.round(document.querySelector('.cslash').getBoundingClientRect().width), cw: Math.round(document.querySelector('.ccb').getBoundingClientRect().width) }; });
    check(lay.h >= 44 && lay.under && Math.abs(lay.w - lay.cw) <= 2, `${tag} phone: rows at least 44 px, the origin under the description, the panel as wide as the box: ${JSON.stringify(lay)}`);
  }
  await s.shot(`${scheme}-13-skills-vacio`);
  // mid-sentence, filtered, the letters marked; no Comandos there
  await box.fill('I like this /yo');
  await page.waitForFunction(() => document.querySelector('.cslash [data-kind="skill"] .n')?.textContent === 'yolo');
  const yo = await menu();
  check(yo.skills[0] === 'yolo' && yo.marks[0] === 'yo' && !yo.cmds.length && yo.secs.join() === 'Skills', `${tag} "/yo" mid-sentence: yolo first, "yo" marked, no commands: ${JSON.stringify(yo)}`);
  await s.shot(`${scheme}-13-skills-yo`);
  if (view === 'phone') {
    await box.fill('');
    await s.close();
    return;
  }
  // never inside a path or a URL
  for (const t of ['mira a/b', 'abre http://x.com/y']) {
    await box.fill(t);
    await page.waitForTimeout(150);
    check(!(await page.locator('.cslash').count()), `${tag} "${t}" opens nothing`);
  }
  // the arrows wrap and keep the selected row in view
  await box.fill('/');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  await box.press('ArrowUp');
  const last = await menu();
  check(last.sel === last.skills.length + last.cmds.length - 1 && last.inView && last.active, `${tag} ↑ from the first row goes to the last one, scrolled into view: ${JSON.stringify({ sel: last.sel, inView: last.inView })}`);
  await box.press('ArrowDown');
  check((await menu()).sel === 0, `${tag} ↓ from the last row goes back to the first`);
  // Enter puts the skill's own text in place of the token, keeps the rest, the caret after the space
  await box.fill('Corre /yo y dime');
  await box.press('End');
  for (let i = 0; i < 7; i++) await box.press('ArrowLeft');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  await box.press('Enter');
  const put = await box.evaluate((b) => ({ v: b.value, at: b.selectionStart }));
  check(put.v === 'Corre /yolo y dime' && put.at === 'Corre /yolo '.length && !(await page.locator('.cslash').count()), `${tag} Enter inserts "/yolo " and keeps the rest: ${JSON.stringify(put)}`);
  // Tab picks too
  await box.fill('/fix');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  await box.press('Tab');
  check((await box.inputValue()) === '/fix-bug ', `${tag} Tab picks the selected skill`);
  // Esc closes; Enter then sends what is written
  await box.fill('/yo');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  await box.press('Escape');
  check(!(await page.locator('.cslash').count()), `${tag} Esc closes the menu`);
  await box.press('Enter');
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-tablero/send' && e.body.text === '/yo'), `${tag} after Esc, Enter sends "/yo"`);
  // every skill shows mid-sentence too (the server marks Claude's leadingOnly; the model runs "/name" anywhere)
  await box.fill('hola /in');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  check((await menu()).skills.includes('init'), `${tag} a leadingOnly skill shows mid-sentence too`);
  // "$" is Codex's own form: it opens nothing on a Claude thread
  await box.fill('$yo');
  await page.waitForTimeout(150);
  check(!(await page.locator('.cslash').count()), `${tag} "$" opens nothing on a Claude thread`);
  await box.fill('');
  // a Codex thread: its own form ("$yolo"), no Claude commands
  await page.goto(`${WEB}/#/card/prog-compare`);
  await page.locator('.ccb textarea').waitFor();
  await box.fill('/yo');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  check(!(await page.locator('.cslash [data-kind="cmd"]').count()), `${tag} a Codex thread lists skills and no Claude commands`);
  await box.press('Enter');
  check((await box.inputValue()) === '$yolo ', `${tag} a Codex thread inserts its own form: ${await box.inputValue()}`);
  // and "$" opens it there too, mid-sentence as well
  await box.fill('usa $fi');
  await page.waitForSelector('.cslash [data-kind="skill"]');
  await box.press('Enter');
  check((await box.inputValue()) === 'usa $fix-bug ', `${tag} "$" opens it on a Codex thread: ${await box.inputValue()}`);
  await box.fill('');
  // 200 more skills: typing stays smooth, the arrows keep up
  await mock('/__mock/scenario', { skills: { count: 200 } });
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.evaluate(() => { window.__long = []; new PerformanceObserver((l) => window.__long.push(...l.getEntries().map((e) => e.duration))).observe({ type: 'longtask', buffered: false }); });
  await box.fill('/');
  await page.waitForFunction(() => document.querySelectorAll('.cslash [data-kind="skill"]').length >= 209);
  await box.pressSequentially('skill-0', { delay: 30 });
  await page.waitForFunction(() => document.querySelector('.cslash [data-kind="skill"] .n')?.textContent === 'skill-001');
  for (let i = 0; i < 25; i++) await box.press('ArrowDown');
  const big = await menu();
  const longest = Math.max(0, ...(await page.evaluate(() => window.__long)));
  check(big.sel === 25 && big.inView && longest < 200, `${tag} 209 skills: filtering and 25 arrows keep up (longest task ${Math.round(longest)} ms)`);
  await box.fill('');
  // the list cannot be read: only the built-in commands
  await mock('/__mock/scenario', { skills: { count: 0, fail: true } });
  page.expectedStatus = 500;
  await page.reload();
  await page.waitForSelector('.chatv .cbk.k-text');
  await box.fill('/');
  await page.waitForSelector('.cslash [data-kind="cmd"]');
  await page.waitForTimeout(300);
  const off = await menu();
  check(!off.skills.length && !off.secs.length && off.cmds[0] === '/model', `${tag} without the skills list only the commands show: ${JSON.stringify(off.secs)}`);
  page.expectedStatus = undefined;
  await box.fill('');
  await s.close();
}


// ---- the dividers (owner 2026-11-13, like the Codex app): drag the border between the conversation and a right-hand
// panel (or the sidebar) with the mouse, over a page's frame too; limits (conversation ≥ 360, panel ≥ 320); double
// click resets; the keyboard moves it; it stays after a reload; a smaller window clamps it; what he reads stays put;
// the terminal asks for its new size once, when the drag ends; nothing on the phone
// ---- owner 2026-11-14 ("ese espacio negro en medio es innecesario"): on the Terminal tab the terminal fills the whole
// pane between the sidebar (or the left edge) and the divider, whatever width changes: the sidebar, the page or
// background panel and its divider, the window, a reload with a persisted width. Only a question card the pane has room
// for (>= 1100 px) sits beside it; the terminal takes the rest. Measured: what the pane leaves the terminal minus the
// xterm surface is under one cell plus the normal padding, and the columns the terminal asked for fit that width.
async function terminalFill(scheme) {
  await mock('/__mock/reset');
  const tag = `[desk ${scheme} terminal ancho]`;
  // his window: 3456 × 2024 device px at 2× (a 1728 px wide desk)
  const s = await session('desk', { context: { colorScheme: scheme, viewport: { width: 1728, height: 1012 } } });
  const { page } = s;
  const fill = async (label) => {
    // the size is re-requested once the change settles (refitSoon); give it that beat
    await page.waitForTimeout(700);
    await page.waitForFunction(() => /\d+x\d+/.test(document.querySelector('.termbox:not([hidden]) .xterm-rows')?.textContent ?? ''), null, { timeout: 8000 });
    const g = await page.evaluate(() => {
      const r = (el) => el?.getBoundingClientRect() ?? null;
      const box = document.querySelector('.termbox:not([hidden])');
      const term = box.querySelector('.term');
      const screen = box.querySelector('.xterm-screen');
      const body = box.closest('.tbody');
      const tq = body.querySelector(':scope > .tq.beside');
      const size = /(\d+)x(\d+)/.exec(box.querySelector('.xterm-rows').textContent);
      const cs = getComputedStyle(term);
      const tbs = getComputedStyle(box);
      return {
        pane: Math.round(r(body).width),
        card: tq ? Math.round(r(tq).width + parseFloat(getComputedStyle(tq).marginLeft) + parseFloat(getComputedStyle(tq).marginRight)) : 0,
        // painted, not only laid out: visible, and what is at its middle belongs to it
        cardShown: tq ? r(tq).width >= 300 && r(tq).height >= 30 && getComputedStyle(tq).visibility === 'visible' && tq.contains(document.elementFromPoint(r(tq).left + r(tq).width / 2, r(tq).top + 18)) : null,
        boxOuter: r(box).width + parseFloat(tbs.marginLeft) + parseFloat(tbs.marginRight),
        inner: term.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
        pad: parseFloat(tbs.marginLeft) + parseFloat(tbs.marginRight) + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight),
        screen: r(screen).width,
        cols: Number(size[1]),
        dp: document.querySelector('.dp') ? Math.round(r(document.querySelector('.dp')).width) : 0,
        side: document.querySelector('.shell')?.classList.contains('noside') ? 'closed' : 'open',
      };
    });
    const cell = g.screen / g.cols;
    const given = g.pane - g.card;
    check(g.card === 0 || g.cardShown, `${tag} ${label}: a column beside the terminal only for a card that shows: ${JSON.stringify(g)}`);
    check(g.card === 0 || g.pane >= 1100, `${tag} ${label}: the card goes beside only when the pane is wide (>= 1100): ${JSON.stringify(g)}`);
    check(Math.abs(given - g.boxOuter) <= 1, `${tag} ${label}: the terminal box fills what the pane gives it: ${JSON.stringify(g)}`);
    // (below 40 columns of room the terminal keeps its 40-column floor and scrolls sideways: TerminalView MIN_COLS)
    const floor = g.cols === 40 && g.inner < 40 * cell;
    check(floor || given - g.screen < cell + g.pad + 1, `${tag} ${label}: pane − terminal surface < one cell + padding (${(given - g.screen).toFixed(1)} < ${(cell + g.pad).toFixed(1)}): ${JSON.stringify(g)}`);
    check(floor || (g.inner - g.screen >= -1 && g.inner - g.screen < cell + 1), `${tag} ${label}: the columns match the width (${g.cols} cols of ${cell.toFixed(2)} px in ${g.inner} px): ${JSON.stringify(g)}`);
    return g;
  };
  // his geometry: a page open beside the Terminal tab, the sidebar open, then collapsed
  await page.goto(`${WEB}/#/card/routine-review`);
  await page.waitForSelector('.qp[data-q="q4"] [data-page]');
  await page.locator('.qp [data-page]').click();
  await page.waitForSelector('.dp[data-doc="page"] .pg iframe');
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(page);
  await fill('page panel, sidebar open');
  await s.shot(`${scheme}-00-terminal-ancho-panel`);
  await page.locator('.sidetog').click();
  await page.waitForFunction(() => document.querySelector('.shell')?.classList.contains('noside'));
  const his = await fill('page panel, sidebar collapsed (his)');
  check(his.card === 0, `${tag} at his geometry the card sits under the terminal, no column: ${JSON.stringify(his)}`);
  await s.shot(`${scheme}-00-terminal-ancho-suyo`);
  // the panel wide and narrow (the divider's keys), then dragged
  const handle = page.locator('.dp > .sdiv-doc');
  await handle.focus();
  await page.keyboard.press('Home');
  await fill('panel at its widest');
  await page.keyboard.press('End');
  const narrow = await fill('panel at its narrowest');
  await s.shot(`${scheme}-00-terminal-ancho-panel-angosto`);
  const b = await handle.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 - 260, b.y + b.height / 2, { steps: 12 });
  await page.mouse.up();
  const dragged = await fill('after dragging the divider');
  check(dragged.dp > narrow.dp + 200, `${tag} the drag widened the panel: ${narrow.dp} → ${dragged.dp}`);
  // the window changes, then a reload keeps the persisted width
  await page.setViewportSize({ width: 1500, height: 1000 });
  await fill('after a window resize');
  await page.setViewportSize({ width: 2000, height: 1170 });
  await fill('a 2000 px window');
  await page.setViewportSize({ width: 1728, height: 1012 });
  await fill('the window back');
  await page.reload();
  await page.waitForSelector('.termbox:not([hidden]) .xterm-screen');
  await termUp(page);
  if (await page.locator('.dp').count()) await fill('after a reload with the persisted width');
  // no panel: the whole window; the card beside it (the pane is wide), then the sidebar back
  if (await page.locator('.dp').count()) {
    await page.keyboard.press('Escape');
    await page.waitForSelector('.dp', { state: 'detached' });
  }
  const full = await fill('no panel, sidebar collapsed');
  check(full.card > 0, `${tag} a wide pane keeps the card beside the terminal: ${JSON.stringify(full)}`);
  await s.shot(`${scheme}-00-terminal-ancho-sin-panel`);
  await page.locator('.sidetog').click();
  await page.waitForFunction(() => !document.querySelector('.shell')?.classList.contains('noside'));
  await fill('no panel, sidebar open');
  // no question: the background panel beside the Terminal tab
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.locator('[data-slot="tasks"]').first().click();
  await page.waitForSelector('.dp[data-doc="background"]');
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await page.waitForSelector('.termbox:not([hidden]) .xterm-screen');
  const bg = await fill('background panel, no question');
  check(bg.card === 0, `${tag} no question, no column: ${JSON.stringify(bg)}`);
  await s.shot(`${scheme}-00-terminal-ancho-segundo-plano`);
  await s.close();
}

async function dividers(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} divisor]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const openPage = async () => {
    await page.goto(`${WEB}/#/card/routine-review`);
    await page.waitForSelector('.qp[data-q="q4"] [data-page]');
    await page.locator('.qp [data-page]').click();
    await page.waitForSelector('.dp[data-doc="page"] .pg iframe');
  };
  await openPage();
  if (view === 'phone') {
    check(!(await page.locator('.sdiv').count()), `${tag} no divider on the phone (the panel is a full-screen sheet)`);
    await s.shot(`${scheme}-12-divisor-telefono`);
    await s.close();
    return;
  }
  const W = () => page.evaluate(() => ({ dp: Math.round(document.querySelector('.dp').getBoundingClientRect().width), main: Math.round(document.querySelector('.main').getBoundingClientRect().width), side: Math.round(document.querySelector('.side').getBoundingClientRect().width), sw: document.documentElement.scrollWidth, iw: innerWidth }));
  const handle = page.locator('.dp > .sdiv-doc');
  const attrs = await handle.evaluate((h) => ({ role: h.getAttribute('role'), o: h.getAttribute('aria-orientation'), name: h.getAttribute('aria-label'), now: +h.getAttribute('aria-valuenow'), min: +h.getAttribute('aria-valuemin'), max: +h.getAttribute('aria-valuemax'), tab: h.tabIndex, cursor: getComputedStyle(h).cursor, w: h.getBoundingClientRect().width }));
  const w0 = (await W()).dp;
  check(attrs.role === 'separator' && attrs.o === 'vertical' && attrs.name === tr('Ancho del panel') && attrs.now === w0 && attrs.min === 320 && attrs.max > 320 && attrs.tab === 0 && attrs.cursor === 'col-resize' && attrs.w === 8, `${tag} the handle: ${JSON.stringify(attrs)}`);
  await page.mouse.move(10, 10);
  await s.shot(`${scheme}-12-divisor-normal`);
  const drag = async (dx, { pause = 0, steps = 12 } = {}) => {
    const b = await handle.boundingBox();
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    if (pause) for (let i = 1; i <= 4; i++) { await page.mouse.move(x + (dx * i) / 4, y, { steps: 3 }); await page.waitForTimeout(pause); }
    else await page.mouse.move(x + dx, y, { steps });
    const during = await page.evaluate(() => ({ cls: document.documentElement.classList.contains('resizing'), frames: [...document.querySelectorAll('iframe')].every((f) => getComputedStyle(f).pointerEvents === 'none'), line: getComputedStyle(document.querySelector('.sdiv.on'), '::after').backgroundColor }));
    await page.mouse.up();
    await page.waitForTimeout(250);
    return during;
  };
  // wider
  const during = await drag(-120);
  const wide = await W();
  check(Math.abs(wide.dp - (w0 + 120)) <= 2 && during.cls && during.frames && during.line !== 'rgba(0, 0, 0, 0)', `${tag} dragged 120 px left: the panel grows by 120 (frames ignore the pointer while dragging, the line takes the accent): ${JSON.stringify({ w0, wide, during })}`);
  check(!(await page.evaluate(() => getSelection().toString())), `${tag} no text selected by the drag`);
  await page.mouse.move(10, 10);
  await s.shot(`${scheme}-12-divisor-ancho`);
  // narrower, the pointer crossing the page's frame: it stops at 320
  await drag(900);
  const narrow = await W();
  check(narrow.dp === 320, `${tag} narrower over the frame: it stops at 320 px: ${JSON.stringify(narrow)}`);
  await page.mouse.move(10, 10);
  await s.shot(`${scheme}-12-divisor-angosto`);
  // as wide as it goes: the conversation keeps 360
  await drag(-2000);
  const max = await W();
  check(Math.abs(max.main - 360) <= 1 && max.sw <= max.iw, `${tag} as wide as it goes: the conversation keeps 360 px: ${JSON.stringify(max)}`);
  // double click resets
  await handle.dblclick();
  await page.waitForTimeout(200);
  check(Math.abs((await W()).dp - w0) <= 1, `${tag} a double click goes back to the default width`);
  // the keyboard
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  const k1 = (await W()).dp;
  await page.keyboard.press('Shift+ArrowLeft');
  const k2 = (await W()).dp;
  await page.keyboard.press('ArrowRight');
  const k3 = (await W()).dp;
  await page.keyboard.press('End');
  const kEnd = (await W()).dp;
  await page.keyboard.press('Home');
  const kHome = await W();
  await page.keyboard.press('Enter');
  const kReset = (await W()).dp;
  const now = +(await handle.getAttribute('aria-valuenow'));
  check(k1 === w0 + 16 && k2 === w0 + 80 && k3 === w0 + 64 && kEnd === 320 && Math.abs(kHome.main - 360) <= 1 && Math.abs(kReset - w0) <= 1 && Math.abs(now - kReset) <= 1, `${tag} ← 16, Shift+← 64, → 16, End and Home the limits, Enter resets: ${JSON.stringify({ w0, k1, k2, k3, kEnd, kHome: kHome.main, kReset, now })}`);
  // it stays after a reload
  await drag(-120);
  const kept = (await W()).dp;
  await page.reload();
  await openPage();
  check(Math.abs((await W()).dp - kept) <= 1, `${tag} the width stays after a reload (${kept} px)`);
  // a smaller window clamps it: nothing overflows, the conversation keeps 360
  await drag(-2000);
  await page.setViewportSize({ width: 1060, height: 900 });
  await page.waitForTimeout(300);
  const small = await W();
  check(small.sw <= small.iw && small.main >= 359 && small.dp >= 320, `${tag} a smaller window clamps it: ${JSON.stringify(small)}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await handle.dblclick();
  // the sidebar's own divider, and the toggle: closed hides it, reopening keeps the width
  const sh = page.locator('.side > .sdiv-side');
  check((await sh.getAttribute('aria-label')) === tr('Ancho de la barra lateral'), `${tag} the sidebar's divider has its name`);
  const sb = await sh.boundingBox();
  await page.mouse.move(sb.x + 4, sb.y + 300);
  await page.mouse.down();
  await page.mouse.move(sb.x + 104, sb.y + 300, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(250);
  const side1 = (await W()).side;
  await page.keyboard.press('Control+Shift+KeyS');
  await page.waitForTimeout(400);
  const side0 = (await W()).side;
  await page.keyboard.press('Control+Shift+KeyS');
  await page.waitForTimeout(400);
  const side2 = (await W()).side;
  check(Math.abs(side1 - 392) <= 2 && side0 <= 1 && side2 === side1, `${tag} the sidebar is 100 px wider, closes to nothing and reopens at that width: ${JSON.stringify({ side1, side0, side2 })}`);
  await sh.dblclick();
  await page.waitForTimeout(200);
  check((await W()).side === 292, `${tag} a double click gives the sidebar its default width`);
  await noOverflow('dividers');
  // the conversation beside En segundo plano: what he reads stays put while dragging; the terminal asks once at the end
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.locator('[data-slot="tasks"]').click();
  await page.waitForSelector('.dp[data-doc="background"] > .sdiv-doc');
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await page.waitForTimeout(300);
  // the block the view holds (ChatView record/firstInView, docs/ref-api.md "Reading above"): the first one whose bottom is
  // inside the view, also a sliver of it; a probe 40 px lower picked the next block when the top was a 23 px sliver of
  // his bubble, whose own reflow then moved it (2026-11-30)
  const at = () => page.evaluate(() => { const el = document.querySelector('.cscroll'); const v = el.getBoundingClientRect(); const n = [...el.querySelectorAll('.cbk[data-id]')].find((b) => b.getBoundingClientRect().bottom > v.top); return { id: n?.dataset.id, off: Math.round(n.getBoundingClientRect().top - v.top) }; });
  const before = await at();
  await drag(-180, { pause: 120 });
  const after = await at();
  check(after.id === before.id && Math.abs(after.off - before.off) <= 2, `${tag} what he reads stays where it was through the drag: ${JSON.stringify([before, after])}`);
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await page.waitForTimeout(300);
  await drag(120);
  const end = await page.locator('.cscroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  check(end <= 2, `${tag} at the end it stays at the end (${end} px from it)`);
  const frames = [];
  page.on('websocket', (ws) => ws.on('framesent', (f) => { try { const x = JSON.parse(f.payload); if (x.type === 'resize') frames.push({ cols: x.cols, at: Date.now() }); } catch { /* binary */ } }));
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(page);
  await page.waitForTimeout(600);
  const tw0 = await page.locator('.xterm-screen').evaluate((x) => x.getBoundingClientRect().width);
  frames.length = 0;
  const b = await handle.boundingBox();
  await page.mouse.move(b.x + 4, b.y + 300);
  await page.mouse.down();
  for (let i = 1; i <= 4; i++) { await page.mouse.move(b.x + 4 - 25 * i, b.y + 300, { steps: 3 }); await page.waitForTimeout(250); }
  const mid = frames.length;
  await page.mouse.up();
  await page.waitForTimeout(900);
  const tw1 = await page.locator('.xterm-screen').evaluate((x) => x.getBoundingClientRect().width);
  check(mid === 0 && frames.length === 1 && tw1 < tw0 - 80, `${tag} the terminal asks for its size once, after the drag (${Math.round(tw0)} → ${Math.round(tw1)} px): ${JSON.stringify({ during: mid, frames })}`);
  await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
  await page.evaluate(() => { try { localStorage.removeItem('forja.conv.tab.prog-tablero'); } catch { /* no storage */ } });
  await s.close();
}


// ---- the sidebar toggle (owner 2026-11-13, like the Codex app): one panel-left button at the top left, in the
// sidebar's header row while it shows and in the same screen spot when it is closed; ⇧⌘S / Ctrl+Shift+S from
// anywhere (the composer and the terminal never get the key), never while ⌘K is open; it stays as left after a
// reload; the conversation keeps what he reads; the terminal grows its columns, refitted once; nothing on the phone
async function sidebarToggle(view, scheme) {
  await mock('/__mock/reset');
  const tag = `[${view} ${scheme} barra lateral]`;
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const keys = 'Control+Shift+KeyS';
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cbk.k-text');
  if (view === 'phone') {
    check(!(await page.locator('.sidetog').count()), `${tag} no toggle on the phone`);
    await page.goto(`${WEB}/#/`);
    await page.waitForSelector('.side .row[data-id]');
    await page.keyboard.press(keys);
    await page.waitForTimeout(300);
    check(!(await page.locator('.shell.noside').count()) && (await page.locator('.side').isVisible()), `${tag} the shortcut does nothing on the phone: the list stays`);
    const pe = await page.evaluate(() => ({ first: document.querySelector('.side .nav > *')?.dataset.nav, h: [...document.querySelectorAll('.side .navrow:is([data-nav="new"],[data-nav="automations"])')].map((x) => Math.round(x.getBoundingClientRect().height)), pencil: !!document.querySelector('.side .brand a[href="#/new"]') }));
    check(pe.first === 'new' && pe.h.every((h) => h >= 44) && !pe.pencil, `${tag} phone: New chat is the first entry, every entry at least 44 px, no pencil in the header: ${JSON.stringify(pe)}`);
    await s.shot(`${scheme}-11-sidebar-telefono`);
    await s.close();
    return;
  }
  // owner 2026-11-13, like the Codex app: New chat first, then Para ti, Automatizaciones and Buscar, each as compact
  // as a thread row (its height and type size)
  const ent = await page.evaluate(() => {
    const row = document.querySelector('.side .row[data-id]');
    const r = row ? { h: Math.round(row.getBoundingClientRect().height), f: getComputedStyle(row).fontSize } : null;
    return { order: [...document.querySelectorAll('.side .nav > *')].map((x) => x.dataset.nav).join(), row: r, entries: [...document.querySelectorAll('.side .navrow:is([data-nav="new"],[data-nav="inbox"],[data-nav="automations"],[data-nav="search"])')].map((x) => ({ h: Math.round(x.getBoundingClientRect().height), f: getComputedStyle(x).fontSize, icon: Math.round(x.querySelector('svg')?.getBoundingClientRect().width ?? 0) })), href: document.querySelector('.side .navrow[data-nav="new"]')?.getAttribute('href'), label: document.querySelector('.side .navrow[data-nav="new"]')?.textContent };
  });
  check(ent.order === 'new,inbox,automations,search' && ent.href === '#/new' && ent.label.startsWith(tr('Nueva conversación')) && /(⌘N|Ctrl\+N)$/.test(ent.label) && ent.entries.every((e) => e.h === ent.row.h && e.f === ent.row.f && e.icon === 15), `${tag} the entries: New chat first, each as compact as a thread row: ${JSON.stringify(ent)}`);
  const btn = page.locator('.sidetog');
  const box0 = await btn.boundingBox();
  check((await btn.getAttribute('aria-expanded')) === 'true' && (await btn.getAttribute('aria-controls')) === 'forge-sidebar' && (await btn.getAttribute('aria-label')) === tr('Mostrar u ocultar la barra lateral'), `${tag} the button: its name, aria-expanded, aria-controls`);
  await btn.hover();
  await page.waitForTimeout(600);
  check((await btn.locator('.tip').textContent()) === `${L.forge.sidebarToggle} Ctrl+Shift+S` && (await btn.locator('.tip').evaluate((t) => getComputedStyle(t).opacity)) === '1', `${tag} its tooltip says the label and the shortcut`);
  const mid = await page.evaluate(() => { const r = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return b.top + b.height / 2; }; return { button: r('.sidetog'), mark: r('.side .brand b'), header: r('.main .oh h1') }; });
  check(Math.abs(mid.button - mid.mark) <= 2 && Math.abs(mid.button - mid.header) <= 2, `${tag} the button sits on the sidebar's header row and the content header's line: ${JSON.stringify(mid)}`);
  await s.shot(`${scheme}-11-sidebar-abierta`);
  // reading above: what he reads stays where it is when the width changes
  const scroller = page.locator('.cscroll');
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await page.waitForTimeout(300);
  // the block the view holds (ChatView record/firstInView, docs/ref-api.md "Reading above"): the first one whose bottom is
  // inside the view, also a sliver of it; a probe 40 px lower picked the next block when the top was a 23 px sliver of
  // his bubble, whose own reflow then moved it (2026-11-30)
  const at = () => page.evaluate(() => { const el = document.querySelector('.cscroll'); const v = el.getBoundingClientRect(); const n = [...el.querySelectorAll('.cbk[data-id]')].find((b) => b.getBoundingClientRect().bottom > v.top); return { id: n?.dataset.id, off: Math.round(n.getBoundingClientRect().top - v.top) }; });
  const before = await at();
  const mainW0 = await page.locator('.main').evaluate((m) => m.getBoundingClientRect().width);
  await btn.click();
  await page.waitForTimeout(450);
  const box1 = await btn.boundingBox();
  const closed = await page.evaluate(() => ({ cls: !!document.querySelector('.shell.noside'), side: document.querySelector('.side').getBoundingClientRect().width, hidden: getComputedStyle(document.querySelector('.side')).visibility, main: document.querySelector('.main').getBoundingClientRect().width, w: innerWidth, exp: document.querySelector('.sidetog').getAttribute('aria-expanded') }));
  check(closed.cls && closed.side <= 1 && closed.hidden === 'hidden' && closed.exp === 'false' && Math.abs(closed.main - closed.w) <= 1 && closed.main > mainW0, `${tag} closed: nothing of the sidebar remains, the content takes the width: ${JSON.stringify(closed)}`);
  // owner 2026-11-13 (like the Codex app): open, it sits at the right end of the sidebar's header, where the new-chat
  // pencil was; closed, at the top left of the content's header; the same row either way
  const sideW = 292;
  check(Math.abs(box0.x + box0.width - (sideW - 12)) <= 2 && Math.abs(box1.x - 10) <= 1 && Math.abs(box1.y - box0.y) <= 1 && !(await page.locator('.side .brand a[href="#/new"]').count()), `${tag} the toggle: right of the sidebar's header when open, top left when closed: ${JSON.stringify([box0, box1])}`);
  const after = await at();
  check(after.id === before.id && Math.abs(after.off - before.off) <= 2, `${tag} what he reads stays where it was: ${JSON.stringify([before, after])}`);
  await noOverflow('sidebar closed');
  await page.mouse.move(700, 400);
  await s.shot(`${scheme}-11-sidebar-cerrada`);
  // it stays closed after a reload, and a deep link or ⌘K navigation does not open it
  await page.reload();
  await page.waitForSelector('.chatv .cbk.k-text');
  check(!!(await page.locator('.shell.noside').count()), `${tag} closed after a reload`);
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await page.waitForSelector('.thead');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal input');
  await page.keyboard.type('Tablero');
  await page.locator('.pal .pi', { hasText: 'Tablero' }).first().click();
  await page.waitForSelector('.chatv .cbk.k-text');
  check(!!(await page.locator('.shell.noside').count()), `${tag} a deep link and a ⌘K jump keep it closed`);
  // ⌘K: the shortcut does nothing while it is open; it has its own entry
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal input');
  await page.keyboard.press(keys);
  await page.waitForTimeout(250);
  check(!!(await page.locator('.shell.noside').count()), `${tag} the shortcut does nothing while ⌘K is open`);
  await page.keyboard.type(byLang('barra', 'sidebar'));
  const entry = page.locator('.pal .pi[data-key="a:sidebar"]');
  check((await entry.count()) === 1 && (await entry.textContent()).includes(tr('Mostrar la barra lateral')), `${tag} ⌘K has the entry: ${await entry.textContent().catch(() => '')}`);
  await entry.click();
  await page.waitForTimeout(300);
  check(!(await page.locator('.shell.noside').count()), `${tag} the ⌘K entry opens it`);
  // the shortcut from a focused composer with text: it toggles and types nothing
  const box = page.locator('.ccb textarea');
  await box.fill('borrador');
  await box.focus();
  await page.keyboard.press(keys);
  await page.waitForTimeout(300);
  check(!!(await page.locator('.shell.noside').count()) && (await box.inputValue()) === 'borrador', `${tag} from the composer: it toggles, the box keeps its text`);
  await box.fill('');
  // the terminal tab: the shortcut never reaches the pane; closing gives it more columns, refitted once
  await page.keyboard.press(keys);
  await page.waitForTimeout(300);
  const frames = [];
  page.on('websocket', (ws) => ws.on('framesent', (f) => { try { const x = JSON.parse(f.payload); if (x.type) frames.push({ type: x.type, cols: x.cols, data: x.data, at: Date.now() }); } catch { /* binary */ } }));
  await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
  await termUp(page);
  await page.waitForTimeout(600);
  const width0 = await page.locator('.xterm-screen').evaluate((x) => x.getBoundingClientRect().width);
  await page.locator('.xterm-screen').click();
  const t0 = Date.now();
  await page.keyboard.press(keys);
  await page.waitForTimeout(900);
  const width1 = await page.locator('.xterm-screen').evaluate((x) => x.getBoundingClientRect().width);
  const room = await page.evaluate(() => { const scr = document.querySelector('.xterm-screen').getBoundingClientRect(); const wrap = document.querySelector('.xterm').parentElement.getBoundingClientRect(); return Math.round(wrap.right - scr.right); });
  const resizes = frames.filter((f) => f.type === 'resize' && f.at >= t0);
  const typed = frames.filter((f) => f.type === 'input' && f.at >= t0);
  check(!!(await page.locator('.shell.noside').count()) && width1 > width0 + 150, `${tag} from the terminal: it toggles and the terminal grows (${Math.round(width0)} → ${Math.round(width1)} px)`);
  check(resizes.length === 1 && resizes[0].cols > 0 && !typed.length, `${tag} the terminal refits once at the end and gets no key: ${JSON.stringify({ resizes, typed })}`);
  check(room < 40, `${tag} no blank columns at the terminal's right (${room} px)`);
  await s.shot(`${scheme}-11-sidebar-terminal-cerrada`);
  await page.keyboard.press(keys);
  await page.waitForTimeout(300);
  await s.close();
}


// 10: a session's name. When the server names it by itself (`nameSource: 'auto'`) the name changes in place in the list
// and in the header with a 150 ms cross-fade and no layout jump; the owner's rename works as before, at once.
async function tenName(view) {
  await mock('/__mock/reset');
  const tag = `[${view} 10·10 nombre]`;
  const scheme = view === 'desk' ? 'dark' : 'light';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page } = s;
  const id = 'prog-queue';
  await page.goto(`${WEB}/#/card/${id}`);
  await page.waitForSelector('.thead h1');
  const before = await page.locator('.thead h1').textContent();
  await page.evaluate((id) => {
    const S = (window.__name = { frames: 0, fades: 0, jumps: [], seen: [] });
    const box = (el) => { const r = el?.getBoundingClientRect(); return r ? `${Math.round(r.top)}:${Math.round(r.height)}` : ''; };
    const head = () => document.querySelector('.thead h1');
    const row = () => document.querySelector(`.side .row[data-id="${id}"]`);
    const start = { head: box(head()), row: box(row()) };
    const tick = () => {
      S.frames++;
      if (document.querySelector('.thead h1.xfw .xo, .side .row .xfw .xo')) S.fades++;
      const now = { head: box(head()), row: box(row()) };
      if (now.head !== start.head || (row() && now.row !== start.row)) S.jumps.push(now);
      const t = head()?.querySelector('.xi')?.textContent ?? head()?.textContent;
      if (S.seen.at(-1) !== t) S.seen.push(t);
      if (S.frames < 600) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, id);
  await mock('/__mock/scenario', { patch: { id, name: tr('Cola nocturna sin frenar'), nameSource: 'auto' } });
  await page.locator('.thead h1', { hasText: tr('Cola nocturna sin frenar') }).waitFor();
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => window.__name);
  check(r.fades > 0 && r.fades < 30, `${tag} the new name cross-fades in (${r.fades} frames with both names)`);
  check(!r.jumps.length, `${tag} no layout jump: ${JSON.stringify(r.jumps.slice(0, 3))}`);
  check((await page.locator('.thead h1').textContent()) === tr('Cola nocturna sin frenar') && !(await page.locator('.xfw').count()), `${tag} the header has the new name (it was ${before})`);
  if (view === 'desk') check((await page.locator(`.side .row[data-id="${id}"] .tn`).textContent()) === tr('Cola nocturna sin frenar'), `${tag} so does its row`);
  await s.shot(`${scheme}-ten-10-nombre-nuevo`);
  // the owner renames it: at once, as today, and it stays his (no fade)
  await page.locator('.thead h1').dblclick();
  await page.locator('.thead input.rename').fill('Cola de noche');
  await page.evaluate(() => { window.__fade = 0; const o = new MutationObserver(() => { if (document.querySelector('.xfw')) window.__fade++; }); o.observe(document.body, { subtree: true, childList: true }); });
  await page.keyboard.press('Enter');
  await page.locator('.thead h1', { hasText: tr('Cola de noche') }).waitFor();
  await page.waitForTimeout(400);
  const renamed = { fades: await page.evaluate(() => window.__fade), source: (await apiState()).cards.find((c) => c.id === id).nameSource, seen: await page.evaluate(() => window.__name?.seen?.slice(-4)) };
  check(!renamed.fades && renamed.source === 'owner', `${tag} the owner's rename changes it at once and makes it his: ${JSON.stringify(renamed)}`);
  // P05: a new session's first words are only its provisional title (PATCH {name, provisional: true}); after its first
  // answer the automatic name replaces it with the cross-fade
  await mock('/__mock/scenario', { autoNameMs: 2500 });
  const fresh = async (task) => {
    await page.goto(`${WEB}/#/new`);
    await page.locator('.newv .ccb textarea').fill(task);
    await submit(page, page.locator('.newv .ccb textarea'));
    let c = null;
    await until(async () => !!(c = (await apiState()).cards.find((k) => k.work === task)), `${tag} the session for "${task}"`, 15000);
    await page.waitForSelector(`.thread[data-card="${c.id}"] .thead h1`);
    return c.id;
  };
  const n1 = await fresh('Revisa las cifras de pruebas de octubre por canal');
  await until(async () => (await log()).some((e) => e.method === 'PATCH' && e.path === `/api/cards/${n1}` && e.body.provisional === true), `${tag} P05: the first words go as a provisional title`);
  await page.evaluate(() => { window.__fade2 = 0; new MutationObserver(() => { if (document.querySelector('.thead h1.xfw .xo')) window.__fade2++; }).observe(document.body, { subtree: true, childList: true }); });
  await page.locator('.thead h1', { hasText: 'Octubre por canal' }).waitFor({ timeout: 10000 });
  check((await apiState()).cards.find((c) => c.id === n1).nameSource === 'auto' && (await page.evaluate(() => window.__fade2)) > 0, `${tag} P05: the automatic name replaces the provisional title, with the cross-fade`);
  // P04: renamed by him during its first turn: his name stays (no late provisional patch, no automatic name)
  await mock('/__mock/scenario', { autoNameMs: 3500 });
  const n2 = await fresh('Prepara el resumen semanal para el equipo');
  await page.locator('.thead h1').dblclick();
  await page.locator('.thead input.rename').fill('Mi nombre elegido');
  await page.keyboard.press('Enter');
  await page.locator('.thead h1', { hasText: 'Mi nombre elegido' }).waitFor();
  await page.waitForTimeout(4500);
  const kept = (await apiState()).cards.find((c) => c.id === n2);
  check((await page.locator('.thead h1').textContent()) === 'Mi nombre elegido' && kept.name === 'Mi nombre elegido' && kept.nameSource === 'owner', `${tag} P04: his rename during the first turn stays: ${JSON.stringify({ name: kept.name, source: kept.nameSource })}`);
  await s.shot(`${scheme}-ten-10-nombre-propio`);
  await s.close();
}

// ---- the steps contract (owner 2026-11-30: "why don't I see ALL the agent is doing, just like in the Codex app?"):
// while a turn runs every step is its own row, in transcript order, live (parallel web searches each with its ring), and
// each opens to its detail (a command and its output, a search's query and links, a page's address, a read's path, an
// edit's diff, a subagent's prompt and result); consecutive reads and searches are one "Explorado" row; when it ends the
// steps fold into "Trabajó X" with the answer visible and open again in the same order. Lifecycle notices are compact
// cards on the session's side: never his bubble, never "Texto pegado", never "[correo]" ----
async function stepsConversation(view) {
  await mock('/__mock/reset');
  const tag = `[${view} pasos en vivo]`;
  const scheme = view === 'desk' ? 'light' : 'dark';
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const card = 'prog-tablero';
  const conv = (body) => mock('/__mock/conversation', { card, ...body });
  const at = () => new Date().toISOString();
  await conv({ append: [{ id: 'sp:end0', k: 'turn', ms: 60000 }], status: { working: null, screen: { kind: 'composer' } } });
  await page.goto(`${WEB}/#/card/${card}`);
  await page.waitForSelector('.chatv .cbk.k-text');
  await page.locator('.cstop').waitFor({ state: 'detached' });
  const started = Date.now();
  await conv({ append: [{ id: 'sp:u', k: 'user', text: 'Mira cómo otras apps muestran cada paso del agente y hazlo igual aquí.', at: at() }], status: { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, screen: { kind: 'running' } } });
  await page.locator('.cbk.k-work[data-running="1"]').last().waitFor();
  /** The running (or opened) turn's rows after its head, in order: each step row by its label, a text by its first words. */
  const rowsAfterHead = () => page.evaluate(() => {
    const all = [...document.querySelectorAll('.ccol > .cbk')];
    const head = all.findLastIndex((b) => b.matches('.k-work'));
    const out = [];
    for (const b of all.slice(head + 1)) {
      if (b.matches('.k-act')) for (const li of b.querySelectorAll(':scope > .cal.steps > .cai')) out.push(`${li.dataset.kind}:${li.querySelector(':scope > .caib .l')?.textContent}`);
      else if (b.matches('.k-text')) out.push(`text:${b.textContent.slice(0, 20)}`);
      else if (b.matches('.k-edit')) out.push(`edit:${b.querySelector('.cat')?.textContent}`);
      else if (b.matches('.k-agents')) out.push(`agents:${b.querySelector('.cag')?.dataset.agents}`);
      else if (b.matches('.k-foot')) out.push('foot');
      else out.push(b.className);
    }
    return out;
  });
  const phases = stepsTurn();
  const seen = [];
  for (const [i, phase] of phases.entries()) {
    await conv({ append: phase.map((e) => ({ at: at(), ...e })) });
    // each phase's newest step shows at once, as its own row
    const last = phase.at(-1);
    const sel = last.k === 'edit' ? '.cbk.k-edit' : last.k === 'agent' ? '.cbk.k-agents' : last.k === 'thinking' || last.k === 'text' ? '.cbk.k-text' : `.cai[data-kind="${last.kind}"][data-status="${last.status}"]`;
    await page.locator(`.ccol ${sel}`, last.label ? { hasText: last.label } : undefined).last().waitFor({ timeout: 4000 });
    if (i === 1) {
      // three web searches at once: three rows, each with its own ring, in the order they started
      const par = await page.evaluate(() => [...document.querySelectorAll('.ccol .cai[data-kind="web"]')].map((li) => `${li.dataset.status}:${!!li.querySelector('.caib .fspin')}:${li.querySelector('.l').textContent}`));
      check(par.length === 3 && par.every((x) => x.startsWith('running:true:')), `${tag} parallel web searches: each its own row with its ring: ${JSON.stringify(par)}`);
      await noOverflow('parallel web searches');
      await s.shot(`${scheme}-pasos-1-busquedas-en-paralelo`);
    }
    seen.push(await rowsAfterHead());
  }
  // every step visible while it runs, in transcript order, the status line last
  const running = seen.at(-1);
  const want = [
    `thinking:${L.chat.thought(L.dur.s(3))}`,
    'text:Busco cómo muestran ',
    'web:how the Codex app shows agent steps',
    'web:web search results inline chat UI',
    'web:fold finished agent work in a thread',
    'bash:Medir el ancho de la conversación a 390 px',
    `explore:${L.chat.explored(`${L.chat.nFiles(2)}, ${L.chat.nSearches(1)}`)}`,
    `edit:${L.chat.edited('ChatView.tsx')}`,
    'agents:1',
    'web:https://example.com/codex/activity',
    'foot',
  ];
  check(running.join('\n') === want.join('\n'), `${tag} every step visible while it runs, in order, the status line last: ${JSON.stringify(running)}`);
  // (a row keeps its place: only an Explorado row's count and a step's state change in it)
  check(seen.every((rows, i) => i === 0 || seen[i - 1].slice(0, -1).every((r, j) => rows[j] === r || rows[j]?.split(':')[0] === r.split(':')[0])), `${tag} rows only grow at the end (a row never jumps): ${JSON.stringify(seen)}`);
  check(!(await page.locator('.csteps, .cstb').count()), `${tag} no "N pasos" fold while it works`);
  // the reads and the search are one Explorado row that lists them
  const explore = page.locator('.ccol .cai.cexp').last();
  const listed = await explore.locator(':scope > .cal > .cai .l').allTextContents();
  check(listed.join('|') === 'ChatView.tsx|buildBlocks · web/src|chat.css', `${tag} Explorado lists its reads and searches: ${listed}`);
  // each row opens to its detail
  const row = (kind, label) => page.locator(`.ccol .cai[data-kind="${kind}"]`, { hasText: label }).last();
  await row('web', 'how the Codex app shows agent steps').locator(':scope > .caib').click();
  const links = await row('web', 'how the Codex app shows agent steps').evaluate((li) => ({ q: li.querySelector('.caio pre.cmd')?.textContent, a: [...li.querySelectorAll('.caio .clinks a')].map((a) => `${a.getAttribute('href')}|${a.getAttribute('target')}|${a.querySelector('.tt').textContent}`) }));
  check(links.q === 'how the Codex app shows agent steps' && links.a.length === 3 && links.a[0] === 'https://example.com/codex/activity|_blank|Codex app: review what the agent did', `${tag} a web search opens to its query and its result links: ${JSON.stringify(links)}`);
  await s.shot(`${scheme}-pasos-2-busqueda-abierta`);
  const bash = row('bash', 'Medir el ancho');
  await bash.locator(':scope > .caib').click();
  await bash.locator('.caio pre.out', { hasText: 'rows over the edge: 0' }).waitFor();
  check((await bash.locator('.caio pre.cmd').textContent()) === 'node scripts/measure.mjs --width 390 --view conversation', `${tag} a command opens to what it ran and its output`);
  const read = explore.locator('.cai[data-kind="read"]', { hasText: 'ChatView.tsx' });
  await read.locator('.caib').click();
  await read.locator('.caio pre.cmd', { hasText: 'web/src/chat/ChatView.tsx' }).waitFor();
  const grep = explore.locator('.cai[data-kind="search"]');
  await grep.locator('.caib').click();
  await grep.locator('.caio pre.out', { hasText: 'function buildBlocks(' }).waitFor();
  await page.locator('.ccol .ce .cah', { hasText: L.chat.edited('ChatView.tsx') }).last().click();
  await page.locator('.ccol .ce.open .df tr.a').first().waitFor();
  const fetched = row('web', 'https://example.com/codex/activity');
  await fetched.locator(':scope > .caib').click();
  check((await fetched.locator('.caio a.curl').getAttribute('href')) === 'https://example.com/codex/activity' && (await fetched.locator('.caio pre.out').textContent()).startsWith('Codex: review what the agent did.'), `${tag} a fetched page opens to its address and the start of the page`);
  await noOverflow('the running turn, rows open');
  await s.shot(`${scheme}-pasos-3-en-vivo-abiertos`);
  // the subagent's row opens its detail: what it was asked and its result
  await conv({ tasks: [{ id: 'sp-a1', kind: 'agent', toolEventId: 'sp:a1', label: 'Revisar la vista en el teléfono', status: 'done', startedAt: new Date(started).toISOString(), elapsedMs: 41000, durationMs: 41000, endedAt: at(), outputBytes: null, childId: 'sp-a1', prompt: 'Abre la Conversación a 390 px y dime si algún paso se corta o se desborda.', result: 'A 390 px ningún paso se corta ni se desborda.' }] });
  await page.locator('.ccol .cag', { hasText: 'Revisar la vista en el teléfono' }).click();
  const drawer = page.locator('.cdraw');
  await drawer.locator('.chq', { hasText: 'Abre la Conversación a 390 px' }).waitFor();
  await drawer.locator('.cres', { hasText: 'ningún paso se corta' }).waitFor();
  check(true, `${tag} the subagent opens to its prompt and its result`);
  await drawer.locator('.cdh .cmc:not(.back)').click();
  await drawer.waitFor({ state: 'detached' });
  // closed again for the picture of the turn as it runs
  for (const r of [row('web', 'how the Codex app shows agent steps'), bash, fetched]) await r.locator(':scope > .caib').click();
  await read.locator('.caib').click();
  await grep.locator('.caib').click();
  await page.locator('.ccol .ce .cah', { hasText: L.chat.edited('ChatView.tsx') }).last().click();
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await s.shot(`${scheme}-pasos-4-turno-corriendo`);

  // the turn ends: everything folds into "Trabajó X" with the answer visible; opened, the same rows in the same order
  await conv({ append: [{ id: 'sp:t9', k: 'text', md: STEPS_ANSWER, at: at() }, { id: 'sp:r', k: 'turn', ms: 92000, at: at() }], status: { working: null, screen: { kind: 'composer' } } });
  await page.locator('.cbk.k-work[data-running="0"]').last().waitFor();
  await page.waitForTimeout(500);
  const head = page.locator('.cbk.k-work').last().locator('button.cworkb');
  const folded = await page.evaluate((answer) => {
    const all = [...document.querySelectorAll('.ccol > .cbk')];
    const h = all.findLastIndex((b) => b.matches('.k-work'));
    return { after: all.slice(h + 1).map((b) => b.className), answer: all.slice(h + 1).some((b) => b.matches('.k-text') && b.textContent.includes(answer.slice(0, 30))) };
  }, STEPS_ANSWER);
  check((await head.textContent()) === tr('Trabajó 1 min 32 s') && (await head.getAttribute('aria-expanded')) === 'false', `${tag} it folds into "Trabajó 1 min 32 s": ${await head.textContent()}`);
  check(folded.answer && !folded.after.some((c) => /k-act|k-edit|k-agents|mid/.test(c)), `${tag} folded: only the answer and Copiar under the head: ${JSON.stringify(folded)}`);
  await s.shot(`${scheme}-pasos-5-terminado`);
  await head.click();
  const reopened = await rowsAfterHead();
  const sameOrder = want.slice(0, -1);
  check(reopened.slice(0, sameOrder.length).join('\n') === sameOrder.join('\n') && reopened[sameOrder.length]?.startsWith('text:Listo: cada paso'), `${tag} opened, the same rows in the same order, then the answer: ${JSON.stringify(reopened)}`);
  check(!(await page.locator('.ccol .cai .fspin').count()), `${tag} nothing spins once the turn ended`);
  await noOverflow('the ended turn, opened');
  await s.shot(`${scheme}-pasos-6-terminado-abierto`);
  await head.click();

  // lifecycle notices: compact cards on the session's side, the tag as a label, who · what on one line, Mostrar todo
  const events = lifecycleEvents();
  await conv({ append: events.map((e) => ({ at: at(), ...e })) });
  await page.locator('.ccol .cbk.k-event .cev[data-tag="FOLLOW-UP"]').waitFor();
  const cards = await page.evaluate(() => [...document.querySelectorAll('.ccol .cbk.k-event .cev')].map((c) => ({ tag: c.dataset.tag, label: c.querySelector('.cevk')?.textContent, line: c.querySelector('.cevl')?.textContent, time: !!c.querySelector('.cevt')?.textContent, more: !!c.querySelector('[data-act="event-all"]'), inBubble: !!c.closest('.cu, .k-user') })));
  check(cards.length === 3 && cards.every((c, i) => c.tag === events[i].tag && c.label === L.chat.eventTag[events[i].tag] && c.line === [events[i].who, events[i].body].filter(Boolean).join(' · ') && c.time && c.more && !c.inBubble), `${tag} three event cards, labelled, one line each, never his bubble: ${JSON.stringify(cards)}`);
  const text = await page.locator('.ccol').innerText();
  check(!text.includes(L.chat.pasted(1).split(' · ')[0]) && !text.includes('[correo]') && !/FROM WAITING|DE WAITING/i.test(text), `${tag} no "${L.chat.pasted(1).split(' · ')[0]}", no [correo], no "From WAITING"`);
  const lead = page.locator('.ccol .cev[data-tag="NEW-REQUEST"]');
  await lead.locator('[data-act="event-all"]').click();
  check((await lead.locator('.cevx').textContent()) === events[0].text && (await lead.locator('[data-act="event-all"]').textContent()) === L.chat.eventLess, `${tag} Mostrar todo reveals the whole notice`);
  // [OWNER]: his own words relayed from WhatsApp or the board: his bubble on his side, where they came from in one
  // quiet line, without the tag; a session's own name ([king …]) stays a session-side card
  await conv({ append: [{ at: at(), ...RELAYED_OWNER }] });
  const relayed = page.locator('.ccol .cbk.k-user .cu.relayed');
  await relayed.waitFor();
  const mine = await relayed.evaluate((cu) => {
    const col = document.querySelector('.ccol').getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(document.querySelector('.ccol')).paddingRight);
    const b = cu.querySelector('.cub').getBoundingClientRect();
    return { label: cu.querySelector('.cuf')?.textContent, text: cu.querySelector('.cut')?.textContent, right: Math.abs(col.right - pad - b.right) <= 1, from: cu.classList.contains('from') };
  });
  check(mine.label === L.chat.relayed && mine.text === RELAYED_OWNER.text.replace('[OWNER] ', '') && mine.right && !mine.from, `${tag} [OWNER] is his bubble on his side, labelled, without the tag: ${JSON.stringify(mine)}`);
  check(!(await page.locator('.ccol .cu.from .cuf', { hasText: /owner/ }).count()), `${tag} never "From owner" on the session's side`);
  await noOverflow('event cards');
  await page.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await s.shot(`${scheme}-pasos-7-avisos`);
  await s.close();
}

// ---- multiple hosts (owner's GO 2026-11-30): a new chat chooses its machine, a thread says where it runs, "Mover a …"
// (steps from the board, the result, a refusal with its reason, an answer that never came) and "Mover todo a …" with one
// line per thread; with one machine nothing about machines shows
const MACHINES = [{ id: 'local', label: 'Mac', online: true }, { id: 'vps', label: 'Servidor', online: true }];
async function hostsSection(view) {
  await mock('/__mock/reset');
  const tag = `[${view} máquinas]`;
  const desk = view === 'desk';
  const H = L.forge.hosts;
  const s = await session(view, { context: { colorScheme: 'light' } });
  const { page, noOverflow } = s;
  const starts = async () => (await log()).filter((e) => e.method === 'POST' && e.path === '/api/sessions');
  const posts = async (re) => (await log()).filter((e) => e.method === 'POST' && re.test(e.path));
  const cardOf = async (id) => (await apiState()).cards.find((c) => c.id === id);
  const box = page.locator('.newv .ccb textarea');
  const chip = page.locator('.newv [data-slot="host"]');
  const step = (name) => page.locator(`.mvdlg[data-step="${name}"][data-state="running"]`).waitFor();

  // ---- one machine: nothing about machines anywhere
  const hostsRead = page.waitForResponse((r) => r.url().endsWith('/api/hosts'));
  await page.goto(`${WEB}/#/new`);
  await hostsRead;
  await box.waitFor();
  await page.locator('.newv [data-slot="model"]').waitFor();
  check((await chip.count()) === 0, `${tag} one machine: the new chat has no machine to choose`);
  await box.fill('Revisa una sola máquina');
  await submit(page, box);
  await until(async () => (await starts()).length === 1, `${tag} one machine: it starts`, 10000);
  check(!('host' in ((await starts())[0]?.body ?? { host: 1 })), `${tag} one machine: the start names no machine`);
  await page.waitForURL(/#\/card\//);
  await page.goto(`${WEB}/#/card/prog-limite`);
  await page.waitForSelector('.thead[data-id="prog-limite"]');
  check((await page.locator('.hostl').count()) === 0, `${tag} one machine: the thread names none`);
  await openThreadMenu(page);
  await page.waitForSelector('.cmpop');
  await openDetails(page);
  check((await page.locator('.cmpop [data-act="move-host"], .cmpop [data-fact="host"]').count()) === 0, `${tag} one machine: the menu has neither Mover nor Máquina`);
  await page.keyboard.press('Escape');
  await page.goto(`${WEB}/#/config/maquinas`);
  await page.waitForSelector('.cfgn [data-cfg="cuentas"]');
  check((await page.locator('[data-cfg="maquinas"], [data-machine]').count()) === 0 && (await page.locator('.cfgb').getAttribute('data-section')) === 'cuentas', `${tag} one machine: Configuración has no Máquinas`);
  await s.shot('maquinas-0-una-sola');

  // ---- two machines: the new chat starts on the last one used and can choose
  await mock('/__mock/scenario', { hosts: MACHINES, lastHost: 'vps' });
  await page.reload();
  await page.waitForSelector('.cfgn');
  await page.goto(`${WEB}/#/new`);
  await chip.waitFor();
  check((await chip.locator('.v').textContent()) === 'Servidor' && (await chip.getAttribute('aria-label')) === H.runsOn('Servidor'), `${tag} the new chat starts on the last machine used: ${await chip.textContent()}`);
  const beside = await page.evaluate(() => {
    const r = (q) => document.querySelector(`.newv .csl ${q}`)?.getBoundingClientRect();
    const a = r('[data-slot="model"]');
    const b = r('[data-slot="host"]');
    const send = document.querySelector('.newv .ccs')?.getBoundingClientRect();
    return { gap: b.left - a.right, sameLine: Math.abs(a.top - b.top) < 2, h: b.height, w: document.querySelector('.newv [data-slot="host"] .v').getBoundingClientRect().width, send: send.right <= window.innerWidth && send.left >= b.right };
  });
  check(beside.gap >= 0 && beside.gap < 12 && beside.sameLine && beside.w > 20 && beside.send && beside.h >= (desk ? 32 : 40), `${tag} its chip is beside the model's, readable: ${JSON.stringify(beside)}`);
  await chip.click();
  await page.waitForSelector('.cpop [data-host]');
  const menu = await page.evaluate(() => ({ head: document.querySelector('.cpop .cph2')?.textContent, rows: [...document.querySelectorAll('.cpop [data-host]')].map((b) => `${b.dataset.host}:${b.querySelector('span')?.textContent}:${b.getAttribute('aria-checked')}:${b.disabled}`) }));
  check(menu.head === H.choose && menu.rows.join() === 'local:Mac:false:false,vps:Servidor:true:false', `${tag} it lists the machines by their names: ${JSON.stringify(menu)}`);
  await noOverflow('machine menu');
  await s.shot('maquinas-1-nuevo-elige');
  await page.locator('.cpop [data-host="local"]').click();
  check((await chip.locator('.v').textContent()) === 'Mac', `${tag} choosing changes the chip`);
  await noOverflow('new chat with a machine');
  await s.shot('maquinas-2-nuevo-mac');
  await box.fill('Corre esto en la Mac');
  await submit(page, box);
  await until(async () => (await starts()).length === 2, `${tag} it starts with a machine`, 10000);
  check((await starts())[1]?.body.host === 'local', `${tag} the start names the chosen machine: ${JSON.stringify((await starts())[1]?.body)}`);
  await page.waitForURL(/#\/card\//);
  check((await page.locator('.thead .hostl').getAttribute('data-host')) === 'local', `${tag} the new thread says where it runs`);
  // the next new chat starts where the last one ran
  await until(async () => (await cardOf((await starts())[1].body.name))?.host === 'local', `${tag} the session runs there`);
  await page.goto(`${WEB}/#/new`);
  await chip.waitFor();
  await page.waitForFunction(() => document.querySelector('.newv [data-slot="host"] .v')?.textContent === 'Mac');
  // a machine that does not answer cannot be chosen, and the new chat falls to one that does
  await mock('/__mock/scenario', { hosts: [MACHINES[0], { ...MACHINES[1], online: false }], lastHost: 'vps' });
  await chip.click();
  await page.locator('.cpop [data-host="vps"]:disabled', { hasText: H.offline }).waitFor();
  check((await chip.locator('.v').textContent()) === 'Mac', `${tag} with the last one unreachable it starts on one that answers`);
  await page.keyboard.press('Escape');

  // (a thread is not moved there either: its menu says why)
  await page.goto(`${WEB}/#/card/prog-limite`);
  await page.waitForSelector('.thead[data-id="prog-limite"]');
  await openThreadMenu(page);
  await page.locator('.cmpop [data-act="move-host"]:disabled', { hasText: H.offline }).waitFor();
  await s.shot('maquinas-2b-sin-conexion');
  await page.keyboard.press('Escape');

  // ---- a thread says where it runs, in its header and in Técnico
  await mock('/__mock/scenario', { hosts: MACHINES, lastHost: 'local', move: { sleepMs: 900, copyMs: 900, wakeMs: 900 } });
  await page.goto(`${WEB}/#/card/prog-limite`);
  await page.waitForSelector('.thead[data-id="prog-limite"]');
  const label = await page.evaluate(() => {
    const el = document.querySelector('.thead .hostl');
    return { text: el?.textContent, title: el?.title, size: el && parseFloat(getComputedStyle(el).fontSize), inRow: !!el && Math.abs(el.getBoundingClientRect().top + el.offsetHeight / 2 - (document.querySelector('.thead h1').getBoundingClientRect().top + document.querySelector('.thead h1').offsetHeight / 2)) < 6, name: document.querySelector('.thead h1').textContent, whole: document.querySelector('.thead h1').scrollWidth <= document.querySelector('.thead h1').clientWidth };
  });
  check(label.text === 'Mac' && label.title === H.runsOn('Mac') && label.size < 14 && label.inRow && label.name && label.whole, `${tag} a small label beside the name: ${JSON.stringify(label)}`);
  await noOverflow('thread with its machine');
  await s.shot('maquinas-3-hilo');
  await openThreadMenu(page);
  // (the menu reads the machines again as it opens: the one that did not answer does now)
  await page.locator('.cmpop [data-act="move-host"]:not(:disabled)').waitFor();
  await openDetails(page);
  check((await page.locator('.cmpop [data-fact="host"]').textContent()) === `${H.machine}: Mac` && (await page.locator('.cmpop [data-act="move-host"]').allTextContents()).join() === H.moveTo('Servidor'), `${tag} the menu: Mover a Servidor…, and Máquina under Detalles`);
  await s.shot('maquinas-4-menu');

  // ---- moving: asked once, then its three steps as the board shows them, the result, and the thread follows
  await page.locator('.cmpop [data-act="move-host"]').click();
  await page.waitForSelector('.cdlg[role="alertdialog"]');
  const name = await page.locator('.thead h1').textContent();
  const asked = await page.evaluate(() => ({ t: document.querySelector('.cdlg h2')?.textContent, b: document.querySelector('.cdlg p')?.textContent, ok: document.querySelector('.cdlg .btn.p')?.textContent }));
  check(asked.t === H.confirmTitle(name, 'Servidor') && asked.b === H.confirmBody('Mac', 'Servidor') && asked.ok === H.move, `${tag} it asks once: ${JSON.stringify(asked)}`);
  await s.shot('maquinas-5-confirma');
  await page.locator('.cdlg .btn', { hasText: tr('Cancelar') }).click();
  await page.waitForSelector('.cdlg', { state: 'detached' });
  check((await posts(/\/move$/)).length === 0, `${tag} Cancelar moves nothing`);
  await page.locator('.ccb textarea').fill('lo que iba escribiendo');
  await openThreadMenu(page);
  await page.locator('.cmpop [data-act="move-host"]').click();
  await page.locator('.cdlg .btn.p').click();
  await step('sleeping');
  check((await page.locator('.mvdlg h2').textContent()) === H.moving('Servidor') && (await page.locator('.mvdlg .steps li').allTextContents()).join('|') === [H.steps.sleeping('Mac'), H.steps.copying, H.steps.waking('Servidor')].join('|'), `${tag} the steps are named: ${await page.locator('.mvdlg').innerText()}`);
  check((await page.locator('.thead .hst').textContent()) === `${H.moving('Servidor')} · ${H.phases.sleeping}` && (await page.locator('.ccb textarea').isDisabled()), `${tag} its header says so and nothing is written to it meanwhile`);
  await step('copying');
  const at2 = await page.locator('.mvdlg .steps li').evaluateAll((l) => l.map((x) => x.dataset.state).join());
  check(at2 === 'done,now,next', `${tag} copying: ${at2}`);
  await noOverflow('moving');
  await s.shot('maquinas-6-moviendo');
  await step('waking');
  await page.waitForSelector('.mvdlg[data-state="done"]');
  check((await page.locator('.mvdlg h2').textContent()) === H.done('Servidor') && (await page.locator('.mvdlg .steps li[data-state="done"]').count()) === 3, `${tag} the result: ${await page.locator('.mvdlg').innerText()}`);
  await page.waitForSelector('.thead[data-id="prog-limite-on-vps"]');
  check((await page.locator('.thead .hostl').textContent()) === 'Servidor' && (await page.locator('.mvdlg [data-act="open"]').count()) === 0, `${tag} the open thread followed its move`);
  check((await page.locator('.thead h1').textContent()) === name, `${tag} it keeps its name: ${await page.locator('.thead h1').textContent()}`);
  check((await posts(/\/move$/)).map((e) => `${e.path} ${JSON.stringify(e.body)}`).join() === '/api/cards/prog-limite/move {"host":"vps"}', `${tag} one move, to that machine`);
  await s.shot('maquinas-7-movido');
  await page.locator('.mvdlg [data-act="close"]').click();
  await page.waitForSelector('.mvdlg', { state: 'detached' });
  check((await page.locator('.ccb textarea').inputValue()) === 'lo que iba escribiendo' && !(await page.locator('.ccb textarea').isDisabled()), `${tag} what he was writing went with it`);
  await page.locator('.ccb textarea').fill('');
  // the thread it left here says where it continues and cannot be brought back here
  await page.goto(`${WEB}/#/card/prog-limite`);
  await page.waitForSelector('.lim[data-moved="prog-limite-on-vps"]');
  check((await page.locator('.lim p').textContent()) === H.movedNotice('Servidor') && (await page.locator('.ccb textarea').isDisabled()), `${tag} the old thread says where it continues: ${await page.locator('.lim').innerText()}`);
  if (!desk) {
    await openThreadMenu(page);
    check((await page.locator('.cmpop').count()) === 1 && (await page.locator('.cmpop [data-act="reopen"], .cmpop [data-act="move-host"], .cmpop [data-act="wake"]').count()) === 0, `${tag} and offers no Reabrir here`);
    await page.keyboard.press('Escape');
  }
  await s.shot('maquinas-8-quedo-aviso');
  await page.locator('.lim a.b').click();
  await page.waitForSelector('.thead[data-id="prog-limite-on-vps"]');

  // ---- refused: an agent that works says why in the menu, and one that started meanwhile says why in the dialog
  await page.goto(`${WEB}/#/card/prog-sync`);
  await page.waitForSelector('.thead[data-id="prog-sync"]');
  await openThreadMenu(page);
  const off = page.locator('.cmpop [data-act="move-host"]');
  await off.waitFor();
  check((await off.isDisabled()) && (await off.locator('small').textContent()) === H.why.working, `${tag} a working agent: Mover is off and says why: ${await off.innerText()}`);
  await s.shot('maquinas-9-trabajando');
  await page.keyboard.press('Escape');
  await page.goto(`${WEB}/#/card/prog-mixto`);
  await page.waitForSelector('.thead[data-id="prog-mixto"]');
  await openThreadMenu(page);
  await page.locator('.cmpop [data-act="move-host"]').click();
  await page.waitForSelector('.cdlg[role="alertdialog"]');
  await mock('/__mock/scenario', { patch: { id: 'prog-mixto', agentState: 'busy', workActive: true, turn: 'working', activity: { state: 'turn' } } });
  page.expectedStatus = 409;
  await page.locator('.cdlg .btn.p').click();
  await page.waitForSelector('.mvdlg[data-state="failed"]');
  check((await page.locator('.mvdlg h2').textContent()) === H.failed && (await page.locator('.mvdlg [role="alert"]').textContent()) === H.stays(H.why.working, 'Mac') && (await page.locator('.mvdlg .steps').count()) === 0, `${tag} refused by the server, with the reason: ${await page.locator('.mvdlg').innerText()}`);
  await noOverflow('refused move');
  await s.shot('maquinas-10-rechazado');
  await page.locator('.mvdlg [data-act="close"]').click();
  check((await page.locator('.thead .hostl').textContent()) === 'Mac' && (await cardOf('prog-mixto')).host === 'local' && !(await page.locator('.ccb textarea').isDisabled()), `${tag} it stays where it was, usable`);
  // a folder that is different over there: the thread comes back awake here
  await mock('/__mock/scenario', { patch: { id: 'prog-mixto', agentState: 'idle', workActive: false, turn: 'rest', activity: { state: 'none' } }, move: { sleepMs: 200, copyMs: 200, wakeMs: 400, fail: { 'prog-mixto': 'target path exists with different content' } } });
  await page.waitForFunction(() => document.querySelector('.thead .hg .fspin') === null);
  await openThreadMenu(page);
  await page.locator('.cmpop [data-act="move-host"]').click();
  await page.locator('.cdlg .btn.p').click();
  await page.waitForSelector('.mvdlg[data-state="failed"]');
  check((await page.locator('.mvdlg [role="alert"]').textContent()) === H.stays(H.why.path, 'Mac') && !!(await cardOf('prog-mixto')).session, `${tag} another folder over there: ${await page.locator('.mvdlg').innerText()}`);
  await page.locator('.mvdlg [data-act="close"]').click();
  // an answer that never came (a proxy's 504), in the background: the board says how it ended
  page.expectedStatus = 504;
  await mock('/__mock/scenario', { move: { sleepMs: 500, copyMs: 500, wakeMs: 500, fail: {}, drop: true } });
  await openThreadMenu(page);
  await page.locator('.cmpop [data-act="move-host"]').click();
  await page.locator('.cdlg .btn.p').click();
  await page.locator('.mvdlg [data-act="hide"]').click();
  await page.waitForSelector('.mvdlg', { state: 'detached' });
  check((await page.locator('.thead .hst').textContent()).startsWith(H.moving('Servidor')), `${tag} in the background its header keeps saying so`);
  await s.shot('maquinas-11-en-segundo-plano');
  await page.waitForSelector('.thead[data-id="prog-mixto-on-vps"]', { timeout: 10000 });
  await page.locator('.toast.show', { hasText: H.done('Servidor') }).waitFor();
  check((await cardOf('prog-mixto')).movedTo?.id === 'prog-mixto-on-vps', `${tag} the lost answer is settled by the board`);
  page.expectedStatus = null;

  // ---- Configuración → Máquinas: "Mover todo a …", with one line per thread
  await mock('/__mock/scenario', { move: { sleepMs: 60, copyMs: 60, wakeMs: 60, drop: false, fail: { orchestrator: 'target path exists with different content' } } });
  await page.goto(`${WEB}/#/config/maquinas`);
  await page.waitForSelector('[data-machine="vps"]');
  const st = await apiState();
  const here = st.cards.filter((c) => c.kind === 'session' && !c.movedTo && c.host === 'local');
  const busyNow = (c) => c.activity.state !== 'none' || c.workActive || ['busy', 'waiting'].includes(c.agentState) || c.background > 0 || c.questionsOpen > 0;
  const archived = here.filter((c) => c.closedAt);
  const candidates = here.filter((c) => !c.closedAt);
  const movers = candidates.filter((c) => !busyNow(c));
  const stay = candidates.filter(busyNow);
  check(archived.length > 0 && movers.length > 1, `${tag} the board has archived threads and threads that move`);
  const open = (h) => st.cards.filter((c) => c.kind === 'session' && !c.movedTo && c.host === h && !c.closedAt).length;
  const machines = await page.locator('[data-machine] .setr > div').evaluateAll((l) => l.map((x) => x.innerText.replace(/\s*\n\s*/g, ' | ')));
  check(machines.join(' / ') === `Mac | ${H.online} · ${H.threads(open('local'))} / Servidor | ${H.online} · ${H.threads(open('vps'))}`, `${tag} each machine, whether it answers and its threads: ${machines.join(' / ')}`);
  const btn = page.locator('[data-machine="local"] [data-move-all="vps"]');
  const size = await btn.boundingBox();
  check((await btn.textContent()) === H.moveAllTo('Servidor') && size.height >= (desk ? 32 : 40), `${tag} Mover todo a Servidor…, ${size.height}px`);
  await noOverflow('machines');
  await s.shot('maquinas-12-configuracion');
  await btn.click();
  await page.waitForSelector('.cdlg');
  const body = [H.allBody(movers.length), H.allStay(stay.length, 'Mac'), H.allArchived(archived.length, 'Mac')].join(' ');
  check((await page.locator('.cdlg h2').textContent()) === H.allTitle('Mac', 'Servidor') && (await page.locator('.cdlg p').textContent()) === body, `${tag} it asks once, with how many move, how many stay and that the archived ones stay: ${await page.locator('.cdlg p').textContent()} expected ${body}`);
  await noOverflow('move all confirm');
  await s.shot('maquinas-13-mover-todo');
  await page.locator('.cdlg .btn.p').click();
  await page.waitForSelector('.mvall[data-state="running"] li[data-state="moving"]');
  await page.waitForSelector('.mvall[data-state="running"] li[data-state="moved"]');
  check((await page.locator('.mvall .mvh b').textContent()) === H.allMoving('Servidor') && (await btn.isDisabled()), `${tag} while it runs it says so, once`);
  await s.shot('maquinas-14-moviendo-todo');
  // it goes on while he looks at something else, and the list is still there
  await page.goto(`${WEB}/#/config/apariencia`);
  await page.waitForSelector('.setr[data-row="language"]');
  await page.goto(`${WEB}/#/config/maquinas`);
  await page.waitForSelector('.mvall[data-state="done"]', { timeout: 30000 });
  const rows = await page.locator('.mvall li').evaluateAll((l) => Object.fromEntries(l.map((x) => [x.dataset.row, `${x.dataset.state}:${x.querySelector('.s').textContent}`])));
  const server = (await apiState()).cards;
  const expected = Object.fromEntries(here.map((c) => {
    if (c.closedAt) return [c.id, `stayed:${H.why.archived}`];
    if (c.id === 'orchestrator') return [c.id, `stayed:${H.why.path}`];
    if (server.find((x) => x.id === c.id)?.movedTo) return [c.id, `moved:${H.row.moved}`];
    return [c.id, `stayed:${c.activity.state === 'turn' || c.workActive || c.agentState === 'busy' ? H.why.working : H.why.question}`];
  }));
  check(Object.keys(rows).length === here.length && here.every((c) => rows[c.id] === expected[c.id]), `${tag} one line per thread, with its result: ${JSON.stringify(here.filter((c) => rows[c.id] !== expected[c.id]).map((c) => [c.id, rows[c.id], expected[c.id]]))}`);
  const movedN = Object.values(rows).filter((r) => r.startsWith('moved')).length;
  check(movedN === movers.length - 1 && (await page.locator('.mvall .mvh b').textContent()) === H.allDone(movedN, candidates.length, 'Servidor'), `${tag} the total leaves the archived ones out: ${await page.locator('.mvall .mvh b').textContent()}`);
  const order = await page.locator('.mvall li').evaluateAll((l) => l.map((x) => x.dataset.row));
  check(order.slice(-archived.length).sort().join() === archived.map((c) => c.id).sort().join(), `${tag} the archived ones are at the end of the list: ${order.join()}`);
  const touched = archived.filter((c) => {
    const now = server.find((x) => x.id === c.id);
    return !now || now.movedTo || now.closedAt !== c.closedAt || now.host !== c.host || server.some((x) => x.id === `${c.id}-on-vps`);
  });
  check(!touched.length, `${tag} the archived ones stay archived where they were, with no copy: ${touched.map((c) => c.id).join()}`);
  check((await posts(/move-all$/)).map((e) => `${e.path} ${JSON.stringify(e.body)}`).join() === '/api/hosts/local/move-all {"to":"vps"}', `${tag} one request for the whole machine`);
  await noOverflow('move all results');
  await page.evaluate(() => document.querySelector('.mvall li[data-row="orchestrator"]').scrollIntoView({ block: 'center' }));
  await s.shot('maquinas-15-resultados');
  await page.locator('.mvall li').last().scrollIntoViewIfNeeded();
  await s.shot('maquinas-16-archivados-se-quedan');
  const link = await page.locator('.mvall li[data-state="moved"] a').first().getAttribute('href');
  await page.locator('.mvall [data-act="clear"]').click();
  check((await page.locator('.mvall').count()) === 0, `${tag} the list goes when he clears it`);
  await page.goto(`${WEB}/${link}`);
  await page.waitForSelector('.thead .hostl[data-host="vps"]');
  await s.close();
}

// ---- Para ti by importance (2026-12-01): every row says how important it is and why, in the order the server sent;
// the questions of one customer in a row fold into one; the owner moves a row (drag, Alt+↑/↓, "Subir arriba") and it
// stays, until he gives it back to the automatic order; the thread's pinned question says it too.
async function paraTiPriority(view, scheme) {
  await mock('/__mock/reset');
  await mock('/__mock/scenario', { priority: true });
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, shot, noOverflow } = s;
  const tag = `${view}-${scheme} [prioridad]`;
  const P = L.forge.prio;
  const D = L.dates.prio;
  const inbox = async () => (await apiState()).inbox;
  const todas = async () => {
    await page.locator('.ptv .tabs [role="tab"]', { hasText: tr('Todas') }).click();
    await page.waitForSelector('.all');
  };
  // each row's items, in the order they show
  const order = () => page.evaluate(() => [...document.querySelectorAll('.all [data-unit]')].map((u) => u.dataset.group ?? u.dataset.id ?? u.querySelector('.it').dataset.id));
  // what the server sent, its items in a row of one group as one
  const units = (items) => items.reduce((out, i) => (i.questions.length && out.at(-1) === i.group.key ? out : [...out, i.questions.length && items.filter((x) => x.group.key === i.group.key).length > 1 ? i.group.key : i.id]), []);
  const face = (sel) => page.locator(sel).first().evaluate((r) => ({ level: r.querySelector('.lvl')?.dataset.level, word: r.querySelector('.lvl')?.textContent, why: r.querySelector('.rsn')?.textContent, placed: !!r.querySelector('.plc') }));

  // one by one: the first decision is the first the server sent, with its level and why above the question
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.ptv .dec');
  const sent = await inbox();
  check((await page.locator('.dec').getAttribute('data-q')) === sent[0].questions[0].id, `${tag} one by one starts with the first the server sent`);
  check(JSON.stringify(await face('.dec .prl')) === JSON.stringify({ level: 'later', word: P.level('later'), why: P.noDeadline, placed: false }), `${tag} the decision shown says its level and why: ${JSON.stringify(await face('.dec .prl'))}`);
  await noOverflow('Una a una');
  await shot(`prio-01-una-${scheme}`);

  // a link to one item opens on it, also when the page starts there; the question shown stays the same one when the
  // order changes under it (an urgent one asked meanwhile), so S and N never answer another
  await page.goto('about:blank');
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:prog-agenda')}`);
  await page.waitForSelector('.dec[data-q="pi2"]');
  await page.goto('about:blank');
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.dec[data-q="pp1"]');
  await page.locator('.dec .skip').click();
  await page.waitForSelector('.dec[data-q="pu2"]');
  const was = await page.locator('.dec .prog span').textContent();
  await mock('/__mock/scenario', { patch: { id: 'prog-export', questions: [{ id: 'pfast', text: '¿Detengo los envíos?', askedAt: new Date().toISOString(), impact: 'production', due: new Date(Date.now() - 3600000).toISOString() }] } });
  await until(async () => (await page.locator('.dec .prog span').textContent()) !== was, `${tag} the new urgent question counts`);
  check((await page.locator('.dec').getAttribute('data-q')) === 'pu2', `${tag} the question shown did not change when the order did`);
  await mock('/__mock/scenario', { patch: { id: 'prog-export', questions: [] } });
  await until(async () => (await page.locator('.dec .prog span').textContent()) === was, `${tag} and it leaves`);

  // Todas: the server's order exactly, the customer's three questions as one row, what finished apart in Terminado
  await todas();
  const asked0 = sent.filter((i) => i.priority !== 'notice');
  check((await order()).join() === units(asked0).join(), `${tag} the order is the one the server sent: ${await order()} / ${units(asked0)}`);
  check(units(sent).join() === 'c:prog-sync,customer:acme,c:prog-login,c:prog-docs,c:prog-agenda,c:prog-reporte,c:prog-build-notes', `${tag} the scenario has every level, a group, a notice and a placed row: ${units(sent)}`);
  const want = {
    pu1: ['urgent', P.production],
    pi1: ['important', D.dueSoon(D.inTime(D.daysN(4)))],
    pi2: ['important', P.moneyImpact],
    pl1: ['later', P.noDeadline],
  };
  for (const [q, [level, why]] of Object.entries(want)) {
    const f = await face(`.ptl .it[data-q="${q}"]`);
    check(f.level === level && f.word === P.level(level) && f.why === why && !f.placed, `${tag} ${q}: ${level}, "${why}": ${JSON.stringify(f)}`);
  }
  // the level is read, not only seen: its word is in the row's accessible name, with the reason; its contrast is AA
  const name = await page.locator('.ptl .it[data-q="pi1"]').evaluate((b) => b.innerText);
  check(name.includes(P.level('important')) && name.includes(want.pi1[1]), `${tag} the row's own text says the level and the reason: ${name}`);
  const contrast = await page.evaluate(() => {
    const rgb = (c) => c.match(/[\d.]+/g).slice(0, 3).map(Number);
    const lum = (c) => rgb(c).map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((t, v, i) => t + v * [0.2126, 0.7152, 0.0722][i], 0);
    return [...document.querySelectorAll('.lvl')].map((e) => {
      const c = getComputedStyle(e);
      const [a, b] = [lum(c.color), lum(c.backgroundColor)].sort((x, y) => y - x);
      return { l: e.dataset.level, r: (a + 0.05) / (b + 0.05) };
    });
  });
  check(contrast.length > 5 && contrast.every((c) => c.r >= 4.5), `${tag} every badge is readable (AA): ${JSON.stringify(contrast.filter((c) => c.r < 4.5))}`);
  // a delivery is not a decision: no level on it
  await openFinished(page);
  check((await page.locator('.g-done .ntc[data-id="c:prog-reporte"]').count()) === 1 && (await page.locator('.ntc[data-id="c:prog-reporte"] .lvl').count()) === 0, `${tag} a delivery has no level`);

  // the group: its name, how many, the level and reason of its first; it opens and closes
  const grp = page.locator('[data-group="customer:acme"] > .unh > .grp');
  const g = await face('[data-group="customer:acme"] > .unh > .grp');
  check((await grp.locator('.itb > span').textContent()) === 'Acme' && (await grp.locator('.n').textContent()) === P.questionsN(3) && g.level === 'urgent' && g.why === D.customerFor(D.hoursN(14)), `${tag} the group: Acme, 3 questions: ${JSON.stringify(g)}`);
  check((await grp.getAttribute('aria-expanded')) === 'false' && (await page.locator('.ik').count()) === 0, `${tag} it starts folded`);
  await noOverflow('Todas por prioridad');
  await shot(`prio-02-todas-${scheme}`);
  await grp.click();
  const kids = () => page.evaluate(() => [...document.querySelectorAll('[data-group="customer:acme"] .ik .it')].map((x) => x.dataset.q));
  check((await grp.getAttribute('aria-expanded')) === 'true' && (await kids()).join() === 'pu2,pu3,pu4', `${tag} opened, its questions in the server's order: ${await kids()}`);
  const tall = await page.locator('.ik .ikb').first().locator('button').evaluateAll((bs) => Math.min(...bs.map((b) => b.getBoundingClientRect().height)));
  check(view === 'desk' || tall >= 40, `${tag} its buttons are ${tall}px`);
  await noOverflow('grupo abierto');
  await shot(`prio-03-grupo-${scheme}`);
  // each is answered or dropped by its own id, and the rest stay
  await page.locator('[data-group="customer:acme"] .ik > li', { has: page.locator('[data-q="pu3"]') }).locator('.yn.p').click();
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-metrics/answer' && e.body.questionId === 'pu3' && e.body.affirm === true), `${tag} Sí inside the group answers that question`);
  await until(async () => (await kids()).join() === 'pu2,pu4', `${tag} the other two stay open in the group`);
  await page.locator('[data-group="customer:acme"] .ik > li', { has: page.locator('[data-q="pu4"]') }).locator('button', { hasText: tr('Ya no aplica') }).click();
  await until(async () => (await log()).some((e) => e.path === '/api/cards/prog-tablero/answer' || e.path === '/api/questions/pu4/dismiss' || /dismiss$/.test(e.path) && JSON.stringify(e).includes('pu4')), `${tag} Ya no aplica inside the group drops that question`);
  // one left is an ordinary row again; its click opens it one by one
  await page.waitForSelector('.unh > .it[data-q="pu2"]');
  await page.locator('.unh > .it[data-q="pu2"]').click();
  await page.waitForSelector('.dec[data-q="pu2"]');
  check((await face('.dec .prl')).level === 'urgent', `${tag} the question opened one by one keeps its level`);

  // One by one crosses the cards: a card's later question waits for the others' urgent and important ones; Todas keeps
  // each card together, and what the owner puts at the top goes first whole
  await mock('/__mock/reset');
  await mock('/__mock/scenario', { priority: true });
  const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
  const asked = (await apiState()).cards;
  const own = (id) => asked.find((c) => c.id === id).questions[0];
  await mock('/__mock/scenario', { patch: { id: 'prog-login', questions: [own('prog-login'), { id: 'pu1b', text: '¿Cambio el color del botón?', askedAt: ago(50), impact: 'internal' }] } });
  await mock('/__mock/scenario', { patch: { id: 'prog-build-notes', questions: [own('prog-build-notes'), { id: 'pl2', text: '¿Renuevo el dominio?', askedAt: ago(1), due: ago(-5 * 24) }] } });
  await page.goto('about:blank');
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.dec[data-q="pp1"]');
  const steps = async () => {
    const total = Number((await page.locator('.dec .prog span').textContent()).match(/\d+/g).at(-1));
    const seen = [];
    for (let i = 0; i < total; i++) {
      const q = await page.locator('.dec').getAttribute('data-q');
      seen.push(`${q}:${(await face('.dec .prl')).level}`);
      await page.locator('.dec .skip').click();
      await page.waitForFunction((x) => document.querySelector('.dec')?.dataset.q !== x, q);
    }
    return seen;
  };
  check((await steps()).map((x) => x.split(':')[0]).join() === (await apiState()).inboxQuestionOrder.join(), `${tag} one by one is the question order the server sent`);
  await todas();
  if (view === 'desk') await page.locator('.it[data-q="pp1"]').hover();
  await page.locator('[data-unit]', { has: page.locator('.it[data-q="pp1"]') }).locator('[data-act="auto"]').click();
  await page.waitForSelector('.plc', { state: 'detached' });
  await page.waitForSelector('.toast.show', { state: 'detached' });
  check((await order()).join() === 'customer:acme,card:prog-login,c:prog-docs,card:prog-build-notes,c:prog-agenda,c:prog-sync', `${tag} Todas keeps each card's questions in one row: ${await order()}`);
  await page.goto('about:blank');
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.dec[data-q="pu2"]');
  const walked = await steps();
  check(walked.join() === 'pu2:urgent,pu3:urgent,pu4:urgent,pu1:urgent,pi1:important,pl2:important,pi2:important,pu1b:later,pl1:later,pp1:later', `${tag} one by one: every urgent, then every important, then later, across cards: ${walked}`);
  for (let i = 0; i < 7; i++) await page.locator('.dec .skip').click();
  await page.waitForSelector('.dec[data-q="pu1b"]');
  check((await face('.dec .prl')).level === 'later', `${tag} a card's later question shows its own level`);
  await noOverflow('Una a una entre tarjetas');
  await shot(`prio-07-una-entre-tarjetas-${scheme}`);
  await todas();
  if (view === 'desk') await page.locator('[data-group="card:prog-login"] .grp').hover();
  await page.locator('[data-group="card:prog-login"] [data-act="top"]').click();
  await until(async () => (await order())[0] === 'card:prog-login', `${tag} the card goes to the top: ${await order()}`);
  await page.waitForSelector('.toast.show', { state: 'detached' });
  await page.goto('about:blank');
  await page.goto(`${WEB}/#/inbox`);
  await page.waitForSelector('.dec[data-q="pu1"]');
  const put = (await steps()).map((x) => x.split(':')[0]);
  check(put.join() === 'pu1,pu1b,pu2,pu3,pu4,pi1,pl2,pi2,pl1,pp1', `${tag} both questions of the card he put at the top go first: ${put}`);

  // "Subir arriba": the server is asked with everything shown, the row goes first and stays after a reload
  await mock('/__mock/reset');
  await mock('/__mock/scenario', { priority: true });
  await page.reload();
  await page.waitForSelector('.ptv .dec');
  await todas();
  const shown = (await inbox()).map((i) => i.id);
  const top = page.locator('[data-unit]', { has: page.locator('.it[data-q="pl1"]') }).locator('[data-act="top"]');
  if (view === 'desk') await page.locator('.it[data-q="pl1"]').hover();
  else {
    const box = await top.boundingBox();
    check(box.height >= 40 && (await top.textContent()) === P.toTop && Number(await top.evaluate((b) => getComputedStyle(b).opacity)) === 1, `${tag} on a phone "${P.toTop}" is always there, ${box.height}px`);
  }
  await top.click();
  await until(async () => (await order())[0] === 'c:prog-build-notes', `${tag} the row goes to the top: ${await order()}`);
  const placed = (await log()).filter((e) => e.path === '/api/inbox/place');
  check(placed.length === 1 && JSON.stringify(placed[0].body) === JSON.stringify({ ids: ['c:prog-build-notes'], position: 'top', shown }), `${tag} one POST /api/inbox/place with what is shown: ${JSON.stringify(placed.map((e) => e.body))}`);
  await page.waitForSelector('.toast.show', { state: 'detached' });
  await page.reload();
  await page.waitForSelector('.ptv .dec');
  check((await page.locator('.dec').getAttribute('data-q')) === 'pl1', `${tag} after a reload it is the first one by one`);
  await todas();
  check((await order()).slice(0, 2).join() === 'c:prog-build-notes,c:prog-sync' && (await face('.it[data-q="pl1"]')).placed && (await face('.it[data-q="pl1"]')).level === 'later', `${tag} after a reload it is still first, marked as his, with its own level: ${await order()}`);
  check((await page.locator('.it[data-q="pl1"] .plc').textContent()) === P.placed, `${tag} "${P.placed}"`);
  // an urgent question asked later does not pass it
  await mock('/__mock/scenario', { patch: { id: 'prog-export', questions: [{ id: 'pnew', text: '¿Apago la búsqueda?', askedAt: new Date().toISOString(), impact: 'production' }] } });
  await page.waitForSelector('.it[data-q="pnew"]');
  check((await order()).slice(0, 2).join() === 'c:prog-build-notes,c:prog-sync', `${tag} what he put at the top stays above a newer urgent one: ${await order()}`);
  await shot(`prio-04-arriba-${scheme}`);
  // back to the automatic order
  const unit = page.locator('[data-unit]', { has: page.locator('.it[data-q="pl1"]') });
  if (view === 'desk') await page.locator('.it[data-q="pl1"]').hover();
  check((await unit.locator('[data-act="auto"]').getAttribute('aria-label')) === P.toAutoHint, `${tag} the way back says what it does`);
  await unit.locator('[data-act="auto"]').click();
  await until(async () => (await order()).at(-1) === 'c:prog-build-notes', `${tag} it goes back to its computed place: ${await order()}`);
  check(!(await face('.it[data-q="pl1"]')).placed && (await log()).filter((e) => e.path === '/api/inbox/place').at(-1).body.position === 'auto', `${tag} and is no longer marked`);
  await page.waitForSelector('.toast.show', { state: 'detached' });
  // a folded group moves as one
  if (view === 'desk') await page.locator('.grp').hover();
  await page.locator('[data-group="customer:acme"] [data-act="top"]').click();
  await until(async () => (await order())[0] === 'customer:acme', `${tag} a group goes to the top whole: ${await order()}`);
  check((await log()).filter((e) => e.path === '/api/inbox/place').at(-1).body.ids.join() === 'c:customer-001,c:prog-metrics,c:prog-tablero', `${tag} its three questions in one request`);
  await page.waitForSelector('.toast.show', { state: 'detached' });

  if (view === 'desk') {
    // dragging: a line shows where, Esc cancels, the drop asks the server; a drag opens nothing
    const at = async (sel) => page.locator(sel).first().boundingBox();
    const from = await at('.it[data-q="pi2"]');
    const to = await at('.it[data-q="pu1"]');
    const posts = async () => (await log()).filter((e) => e.path === '/api/inbox/place').length;
    const n = await posts();
    await page.mouse.move(from.x + 200, from.y + 30);
    await page.mouse.down();
    await page.mouse.move(from.x + 200, from.y + 10, { steps: 4 });
    await page.mouse.move(to.x + 200, to.y + 4, { steps: 8 });
    await page.waitForSelector('.all .dropline');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    check((await posts()) === n && (await page.locator('.dropline').count()) === 0 && (await page.locator('.all').count()) === 1, `${tag} Esc cancels the drag and nothing opens`);
    await page.mouse.move(from.x + 200, from.y + 30);
    await page.mouse.down();
    await page.mouse.move(from.x + 200, from.y + 10, { steps: 4 });
    await page.mouse.move(to.x + 200, to.y + 4, { steps: 8 });
    await page.waitForSelector('.all .dropline');
    await shot(`prio-05-arrastrando-${scheme}`);
    await page.mouse.up();
    await until(async () => { const o = await order(); return o.indexOf('c:prog-agenda') === o.indexOf('c:prog-login') - 1; }, `${tag} dropped above the row it was dragged to: ${await order()}`);
    check((await log()).filter((e) => e.path === '/api/inbox/place').at(-1).body.before === 'c:prog-login' && (await page.locator('.all').count()) === 1, `${tag} the drop asked for that place and opened nothing`);
    // the keyboard moves it too, and the row keeps the focus
    await page.locator('.it[data-q="pi2"]').focus();
    await page.keyboard.press('Alt+ArrowDown');
    await until(async () => { const o = await order(); return o.indexOf('c:prog-agenda') === o.indexOf('c:prog-login') + 1; }, `${tag} Alt+↓ moves it one down: ${await order()}`);
    await until(() => page.evaluate(() => document.activeElement?.dataset?.q === 'pi2'), `${tag} the moved row keeps the focus`);
  }
  // a move the server refuses says so and moves nothing
  const before = await order();
  page.expectedStatus = 400;
  await page.route('**/api/inbox/place', (r) => r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"inbox item not found"}' }));
  if (view === 'desk') await page.locator('.it[data-q="pl1"]').hover();
  await top.click();
  await until(async () => (await page.locator('.toast.show').textContent().catch(() => '')) === L.actionFailed, `${tag} a refused move says so`);
  check((await order()).join() === before.join(), `${tag} and nothing moved`);
  await page.unroute('**/api/inbox/place');
  page.expectedStatus = undefined;
  await page.waitForSelector('.toast.show', { state: 'detached' });

  // the thread: its pinned question says its level and why, on the Conversación and on the Terminal tab
  await page.goto(`${WEB}/#/card/prog-docs`);
  await page.waitForSelector('.qp[data-q="pi1"]');
  const pin = await face('.qp[data-q="pi1"]');
  check(pin.level === 'important' && pin.word === P.level('important') && pin.why === want.pi1[1], `${tag} the pinned question shows its level and why: ${JSON.stringify(pin)}`);
  await noOverflow('hilo con prioridad');
  await shot(`prio-06-hilo-${scheme}`);
  await page.locator('.thead .tabs [role="tab"]', { hasText: tr('Terminal') }).click();
  await page.waitForSelector('.tq');
  if (await page.locator('.tq.shut').count()) await page.locator('.tq .tqt').click();
  await page.waitForSelector('.tq[data-q="pi1"] .prl');
  const card = await face('.tq[data-q="pi1"]');
  check(card.level === 'important' && card.why === want.pi1[1], `${tag} the same on the Terminal tab: ${JSON.stringify(card)}`);
  await s.close();
}

// ---- the question card (contract §5, like the Codex app's question panel): the question on one line with its level,
// numbered answers with the recommended one marked, its own answer box (mic, Skip, Send) apart from the thread's
// composer, "Más contexto" folding the recommendation and the context, the page beside its answers; an answer from the
// card is held five seconds with "Enviado · Deshacer" and Undo gives the card back exactly as it was ----
const CARD_SHOTS = process.env.VERIFY_SHOTS_DIR || '';
async function cardShot(s, view, name, opts) {
  await s.shot(name, opts);
  if (CARD_SHOTS) {
    mkdirSync(CARD_SHOTS, { recursive: true });
    copyFileSync(path.join(out, `${view}-${name}.png`), path.join(CARD_SHOTS, `${view}-${name}.png`));
  }
}
async function questionCards(view, scheme) {
  await mock('/__mock/reset');
  await mock('/__mock/scenario', { cards: true });
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const tag = `[${view}-${scheme} ${LANG} tarjeta de pregunta]`;
  const C = L.forge.card;
  const shot = (n, o) => cardShot(s, view, `cards-${n}-${scheme}-${LANG}`, o);
  const posted = async (re) => (await log()).filter((e) => e.method === 'POST' && re.test(e.path));
  const answers = (q) => posted(new RegExp(`^/api/questions/${q}/answer$`));
  const undos = (q) => posted(new RegExp(`^/api/questions/${q}/undo$`));
  const delivered = async (q) => (await log()).filter((e) => e.method === 'DELIVER' && e.body.questionId === q);
  const open = async (q) => (await apiState()).cards.flatMap((c) => c.questions).find((x) => x.id === q);
  const blur = () => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  const checked = (root) => page.evaluate((r) => [...document.querySelectorAll(`${r} .qo`)].filter((o) => o.getAttribute('aria-checked') === 'true').map((o) => o.dataset.opt), root);
  // a key on a desk, the finger on a phone
  const pick = async (root, n) => {
    if (view === 'desk') {
      await blur();
      await page.keyboard.press(String(n));
    } else await page.locator(`${root} .qo`).nth(n - 1).tap();
  };

  // ---- Para ti one by one: three answers, one recommended
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:prog-theme')}`);
  await page.waitForSelector('.dec[data-q="qo1"] .qopts');
  const D = '.dec[data-q="qo1"]';
  const face = await page.evaluate((r) => {
    const d = document.querySelector(r);
    return {
      q: d.querySelector('.qrow .qt')?.textContent,
      level: d.querySelector('.qrow .lvl')?.dataset.level ?? null,
      why: d.querySelector('.qsub .rsn')?.textContent ?? null,
      opts: [...d.querySelectorAll('.qo')].map((o) => `${o.querySelector('.qn')?.textContent}|${o.querySelector('.qlab')?.textContent}|${o.querySelector('.qoc')?.textContent ?? ''}|${o.querySelector('.qrec')?.textContent ?? ''}|${o.getAttribute('role')}`),
      ph: d.querySelector('.qbox textarea')?.getAttribute('placeholder'),
      folded: d.querySelector('.qmorebody')?.hidden,
      send: d.querySelector('.qsend')?.disabled,
      skip: !!d.querySelector('.qbox .qskip'),
      mic: !!d.querySelector('.qbox .qmic'),
      yn: d.querySelectorAll('.yn').length,
    };
  }, D);
  check(face.q === '¿Pausamos el cobro escalonado con tarjeta?' && face.level === 'later' && face.why === L.forge.prio.noDeadline, `${tag} the question on one line, its level and why: ${JSON.stringify(face)}`);
  check(
    face.opts.join(' / ') === [`1|Pausar hasta que exista la primera|El código queda guardado; se retoma en días.|${C.recommended}|radio`, '2|Seguir partiéndolo en pasos chicos|Varios días más de trabajo.||radio', '3|Terminarlo esta semana|Se frena el resto del trabajo del tablero.||radio'].join(' / '),
    `${tag} numbered answers, the recommended one marked: ${face.opts.join(' / ')}`,
  );
  check(face.ph === C.writeOwn && face.folded === true && face.send === true && face.skip && face.mic && face.yn === 0, `${tag} its own box (mic, Skip, Send off until something is chosen), the context folded, no Sí / No: ${JSON.stringify(face)}`);
  await noOverflow('tarjeta con respuestas');
  await shot('01-una');
  // "Más contexto" unfolds the recommendation and the context, and folds them again
  await page.locator(`${D} .qmore`).click();
  const more = await page.locator(`${D} .qmorebody`).evaluate((b) => ({ shown: !b.hidden && b.getBoundingClientRect().height > 0, text: b.innerText }));
  check(more.shown && more.text.includes('Pausar: hoy no hay ninguna cuenta con tarjeta') && more.text.includes('El cambio lleva tres días'), `${tag} Más contexto shows the recommendation and the context: ${JSON.stringify(more)}`);
  check((await page.locator(`${D} .qmore`).getAttribute('aria-expanded')) === 'true', `${tag} the fold says it is open`);
  await noOverflow('más contexto');
  await shot('02-contexto');
  await page.locator(`${D} .qmore`).click();
  check(await page.locator(`${D} .qmorebody`).evaluate((b) => b.hidden), `${tag} and folds again`);
  // key 2 picks (a radio: 3 then 2 leaves only 2); Send delivers it at once (owner decision 2026-12-03: "perfectly instant",
  // which replaced the 5-second hold and its Undo)
  await pick(D, 3);
  await pick(D, 2);
  check((await checked(D)).join() === 'o2' && !(await page.locator(`${D} .qsend`).isDisabled()), `${tag} 2 picks the second answer, alone: ${await checked(D)}`);
  check(!(await answers('qo1')).length, `${tag} picking sends nothing`);
  const sentAt = Date.now();
  await page.locator(`${D} .qsend`).click();
  await until(async () => (await answers('qo1')).length === 1, `${tag} Send posts the answer`);
  check(JSON.stringify((await answers('qo1'))[0].body) === JSON.stringify({ optionIds: ['o2'] }), `${tag} with the option's id only: ${JSON.stringify((await answers('qo1'))[0]?.body)}`);
  await until(async () => (await delivered('qo1')).length === 1, `${tag} delivered at once`, 3000);
  const deliveredMs = Date.now() - sentAt;
  console.log(`${tag} answer delivered ${deliveredMs} ms after Send`);
  check(deliveredMs < 1500, `${tag} delivered with no hold: ${deliveredMs} ms`);
  await page.waitForSelector(D, { state: 'detached', timeout: 3000 });
  check(!(await page.locator('.qundo').count()) && !(await page.locator('.toast.show .tact').count()), `${tag} nothing offers an Undo`);
  await noOverflow('enviado');
  await shot('03-enviado', { withToast: true });
  await new Promise((r) => setTimeout(r, 800));
  const lines = await delivered('qo1');
  check(lines.length === 1 && lines[0].body.line === '[OWNER] Sobre «¿Pausamos el cobro escalonado con tarjeta?»: Seguir partiéndolo en pasos chicos', `${tag} exactly one line: ${JSON.stringify(lines.map((l) => l.body.line))}`);
  check(!(await open('qo1')), `${tag} and the question is closed`);

  // ---- several answers at once (`multi`): checkboxes, keys toggle (they are sent together in the thread below)
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:prog-docs')}`);
  const M = '.dec[data-q="qm1"]';
  await page.waitForSelector(`${M} .qopts`);
  const roles = await page.evaluate((r) => ({ roles: [...document.querySelectorAll(`${r} .qo`)].map((o) => o.getAttribute('role')), hint: document.querySelector(`${r} .qmulti`)?.textContent, group: document.querySelector(`${r} .qopts`)?.getAttribute('role') }), M);
  check(roles.roles.join() === 'checkbox,checkbox,checkbox,checkbox' && roles.group === 'group' && roles.hint === C.pickSeveral, `${tag} several answers are checkboxes: ${JSON.stringify(roles)}`);
  await pick(M, 1);
  await pick(M, 3);
  await pick(M, 4);
  await pick(M, 4);
  check((await checked(M)).join() === 'o1,o3', `${tag} keys toggle: ${await checked(M)}`);
  check(!(await answers('qm1')).length, `${tag} toggling sends nothing`);
  await noOverflow('varias respuestas');
  await shot('04-varias');

  // ---- no answers offered: the box alone, with Sí / No (the server marks it answerable, no page)
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:prog-agenda')}`);
  const N = '.dec[data-q="qn1"]';
  await page.waitForSelector(`${N} .qbox`);
  check(!(await page.locator(`${N} .qopts`).count()) && (await page.locator(`${N} .yn`).count()) === 2, `${tag} no answers: the box and Sí / No`);
  await noOverflow('sin respuestas');
  await shot('05-sin-opciones');
  await page.locator(`${N} .qbox textarea`).fill('Sí, pero sin los datos de pago');
  if (view === 'desk') await page.locator(`${N} .qbox textarea`).press('Enter');
  else await page.locator(`${N} .qsend`).click();
  await until(async () => (await answers('qn1')).length === 1, `${tag} words alone are an answer`);
  check(JSON.stringify((await answers('qn1'))[0].body) === JSON.stringify({ text: 'Sí, pero sin los datos de pago' }), `${tag} with the text only`);
  await until(async () => (await delivered('qn1')).length === 1, `${tag} the words are delivered at once`, 3000);
  await page.waitForSelector(N, { state: 'detached', timeout: 3000 });

  // ---- a page with answers: "Ver página ↗" opens it (it can be answered there too)
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:prog-sync')}`);
  const G = '.dec[data-q="qg1"]';
  await page.waitForSelector(`${G} .qopts`);
  check((await page.locator(`${G} .qo`).count()) === 2 && (await page.locator(`${G} .qpage`).textContent()) === L.viewPage && (await page.locator(`${G} .ql`).textContent()) === 'Diseño del panel de mensajes', `${tag} a page beside its answers`);
  await noOverflow('con página');
  await shot('06-pagina');
  await page.locator(`${G} .qpage`).click();
  await page.waitForSelector('.dp .pg iframe[src="/pages/qg1"]');
  await page.locator(view === 'phone' ? tr('.dp .dh button[aria-label="Volver"]') : tr('.dp .dh button[aria-label="Cerrar el panel"]')).click();
  await page.waitForSelector('.dp', { state: 'detached' });

  // ---- pinned in the thread: the card's own box answers; the composer writes to the session without answering
  await page.goto(`${WEB}/#/card/prog-docs`);
  await page.waitForSelector('.chatv .qp[data-q="qm1"] .qbox');
  const P = '.qp[data-q="qm1"]';
  const twoBoxes = await page.evaluate(() => ({ card: document.querySelector('.qp .qbox textarea')?.getAttribute('placeholder'), composer: document.querySelector('.ccb textarea')?.getAttribute('placeholder') }));
  check(twoBoxes.card === C.writeOwn && !!twoBoxes.composer && twoBoxes.composer !== C.writeOwn && twoBoxes.composer !== L.forge.answerPlaceholder, `${tag} the thread's card and its composer are two boxes: ${JSON.stringify(twoBoxes)}`);
  check((await checked(P)).join() === 'o1,o3', `${tag} what he chose in Para ti stays with the question in the thread: ${await checked(P)}`);
  await noOverflow('hilo con tarjeta');
  await shot('07-hilo');
  await page.locator('.ccb textarea').fill('Antes dime cuánto tarda cada uno');
  await submit(page, page.locator('.ccb textarea'));
  await until(async () => (await posted(/^\/api\/cards\/prog-docs\/send$/)).some((e) => e.body.text === 'Antes dime cuánto tarda cada uno'), `${tag} the composer writes to the session`);
  check(!(await answers('qm1')).some((e) => e.body.text === 'Antes dime cuánto tarda cada uno') && (await page.locator(P).count()) === 1 && !(await open('qm1')).pendingAnswer, `${tag} a message answers nothing and the question stays pinned`);
  // Skip on the thread's only question folds the card to one line; it opens again with what he chose
  await page.locator(`${P} .qskip`).click();
  await page.waitForSelector('.qp.folded[data-q="qm1"]');
  await noOverflow('plegada');
  await shot('09-plegada');
  await page.locator('.qp.folded .qpf').click();
  await page.waitForSelector(`${P} .qbox`);
  check((await checked(P)).join() === 'o1,o3', `${tag} folded and opened, the card keeps what he chose: ${await checked(P)}`);
  // the card's Send in the thread: the options and his words together, delivered at once, exactly once
  await pick(P, 2);
  await page.locator(`${P} .qbox textarea`).fill('Y los ejemplos con capturas');
  await page.locator(`${P} .qsend`).click();
  await until(async () => (await answers('qm1')).length === 1, `${tag} the card's Send in the thread`);
  check(JSON.stringify((await answers('qm1'))[0].body) === JSON.stringify({ optionIds: ['o1', 'o3', 'o2'], text: 'Y los ejemplos con capturas' }), `${tag} its answer, together: ${JSON.stringify((await answers('qm1'))[0]?.body)}`);
  await until(async () => (await delivered('qm1')).length === 1, `${tag} delivered at once`, 3000);
  await noOverflow('hilo enviado');
  await shot('08-hilo-enviado', { withToast: true });
  await page.waitForSelector(P, { state: 'detached', timeout: 3000 });
  check(!(await page.locator('.qundo').count()), `${tag} nothing offers an Undo in the thread`);
  await s.close();
}

// ---- what he sent stays visible (contract §4): thumbnails (up to 4, then "+N"), a file chip, an image no longer there;
// a thumbnail opens the viewer (zoom, previous / next, download, Esc or a click outside closes; on a phone pinch zooms
// and a swipe down closes) ----
async function sentFiles(view, scheme) {
  await mock('/__mock/reset');
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const tag = `[${view}-${scheme} ${LANG} adjuntos enviados]`;
  const A = L.chat.attachments;
  const shot = (n, o) => cardShot(s, view, `sent-${n}-${scheme}-${LANG}`, o);
  const img = (name) => ({ kind: 'image', name });
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await page.waitForSelector('.chatv .cc');
  await mock('/__mock/conversation', {
    card: 'prog-tablero',
    append: [
      { k: 'user', text: 'Mira esta captura del error', attachments: [img('captura-error.png')] },
      { k: 'user', text: 'Las seis pantallas del flujo', attachments: [1, 2, 3, 4, 5, 6].map((n) => img(`pantalla-${n}.png`)) },
      { k: 'user', text: 'Y el informe', attachments: [{ kind: 'file', name: 'informe-octubre.pdf' }] },
      { k: 'user', text: 'La de la semana pasada', attachments: [{ kind: 'image', name: 'vieja.png', available: false }] },
    ],
  });
  const bubble = (text) => page.locator('.cbk.k-user', { hasText: text }).last();
  await bubble('La de la semana pasada').waitFor();
  const loaded = (b) => b.locator('.cuth img').evaluateAll((xs) => xs.every((x) => x.complete && x.naturalWidth > 0));
  await until(async () => (await loaded(bubble('Mira esta captura'))) && (await loaded(bubble('Las seis pantallas'))), `${tag} the thumbnails load`, 8000);
  const one = await bubble('Mira esta captura').evaluate((b) => ({ n: b.querySelectorAll('.cuth img').length, lazy: b.querySelector('.cuth img')?.getAttribute('loading'), src: b.querySelector('.cuth img')?.getAttribute('src'), count: b.querySelector('.cuimg')?.textContent ?? null }));
  check(one.n === 1 && one.lazy === 'lazy' && /\/attachments\/[^/]+\/0\?thumb=1$/.test(one.src) && one.count === null, `${tag} one image: its thumbnail, lazy, no "1 image" line: ${JSON.stringify(one)}`);
  const six = await bubble('Las seis pantallas').evaluate((b) => ({ n: b.querySelectorAll('.cuth').length, more: b.querySelector('.cumore')?.textContent, on: b.querySelector('.cuth:nth-child(4) .cumore') !== null }));
  check(six.n === 4 && six.more === A.more(2) && six.on, `${tag} six images: four thumbnails, "+2" on the last: ${JSON.stringify(six)}`);
  const pdf = await bubble('Y el informe').evaluate((b) => ({ name: b.querySelector('.cufile span')?.textContent, href: b.querySelector('a.cufile')?.getAttribute('href'), icon: !!b.querySelector('.cufile svg') }));
  check(pdf.name === 'informe-octubre.pdf' && /\/attachments\/[^/]+\/0$/.test(pdf.href ?? '') && pdf.icon, `${tag} a file is a chip with its name and icon: ${JSON.stringify(pdf)}`);
  const gone = await bubble('La de la semana pasada').evaluate((b) => ({ text: b.querySelector('.cuth.gone span')?.textContent, img: b.querySelectorAll('img').length, button: b.querySelectorAll('button.cuth').length }));
  check(gone.text === A.gone && gone.img === 0 && gone.button === 0, `${tag} an image no longer there says so: ${JSON.stringify(gone)}`);
  await bubble('Mira esta captura').scrollIntoViewIfNeeded();
  await noOverflow('burbujas con adjuntos');
  await shot('01-burbujas');

  // the viewer: the whole screen, its position, the full picture (not the thumbnail)
  await bubble('Las seis pantallas').locator('.cuth').first().click();
  await page.waitForSelector('.aview img');
  const v = await page.evaluate(() => { const a = document.querySelector('.aview'); const r = a.getBoundingClientRect(); return { full: r.width === innerWidth && r.height === innerHeight, pos: a.querySelector('.avn b')?.textContent, src: a.querySelector('img')?.getAttribute('src'), dl: a.querySelector('a[download]')?.getAttribute('download'), focus: a.contains(document.activeElement) }; });
  check(v.full && v.pos === A.ofN(1, 6) && /\/attachments\/[^/]+\/0$/.test(v.src) && v.dl === 'pantalla-1.png' && v.focus, `${tag} the viewer: ${JSON.stringify(v)}`);
  await until(() => page.locator('.aview img').evaluate((x) => x.complete && x.naturalWidth > 0), `${tag} the full picture loads`);
  // opaque and dark in both themes: nothing of the page shows behind the picture, the counter and the bar
  const alpha = (c) => { const p = /rgba?\(([^)]+)\)/.exec(c)?.[1].split(',').map(Number) ?? []; return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 }; };
  await until(() => page.locator('.aview').evaluate((a) => getComputedStyle(a).opacity === '1'), `${tag} the viewer has faded in`);
  const bg = await page.evaluate(() => ({ view: getComputedStyle(document.querySelector('.aview')).backgroundColor, bar: getComputedStyle(document.querySelector('.avbar')).backgroundColor }));
  check(alpha(bg.view).a === 1 && alpha(bg.view).rgb.every((x) => x <= 24) && alpha(bg.bar).a === 1 && alpha(bg.bar).rgb.every((x) => x <= 24), `${tag} an opaque dark backdrop and a solid bar: ${JSON.stringify(bg)}`);
  await shot('02-visor');
  const scale = () => page.locator('.aview img').evaluate((x) => Number(/scale\(([\d.]+)\)/.exec(x.style.transform)?.[1] ?? 1));
  // zoom in and out
  await page.locator('.aview .avb', { has: page.locator('svg.lucide-zoom-in') }).click();
  check((await scale()) === 1.5 && (await page.locator('.aview .avz').textContent()) === '150%', `${tag} zoom in`);
  await page.locator('.aview .avb', { has: page.locator('svg.lucide-zoom-in') }).click();
  await shot('03-visor-zoom');
  await page.locator('.aview .avb', { has: page.locator('svg.lucide-zoom-out') }).click();
  await page.locator('.aview .avb', { has: page.locator('svg.lucide-zoom-out') }).click();
  check((await scale()) === 1, `${tag} zoom back out`);
  // next and previous (the buttons; the arrows on a desk), wrapping around
  await page.locator('.aview .avx').click();
  check((await page.locator('.aview .avn b').textContent()) === A.ofN(2, 6) && /\/1$/.test(await page.locator('.aview img').getAttribute('src')), `${tag} next`);
  await page.locator('.aview .avp').click();
  await page.locator('.aview .avp').click();
  check((await page.locator('.aview .avn b').textContent()) === A.ofN(6, 6), `${tag} previous wraps to the last`);
  if (view === 'desk') {
    await page.keyboard.press('ArrowRight');
    check((await page.locator('.aview .avn b').textContent()) === A.ofN(1, 6), `${tag} → wraps to the first`);
    await page.keyboard.press('+');
    check((await scale()) === 1.5, `${tag} + zooms`);
    await page.keyboard.press('-');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.aview', { state: 'detached' });
    check(!!(await page.locator('.cbk.k-user').count()), `${tag} Esc closes it, the thread stays`);
    // a click outside the picture closes it too
    await bubble('Mira esta captura').locator('.cuth').click();
    await page.waitForSelector('.aview img');
    check((await page.locator('.aview .avn b').count()) === 0, `${tag} one image: no position`);
    await page.mouse.click(30, 450);
    await page.waitForSelector('.aview', { state: 'detached' });
  } else {
    // pinch with two fingers zooms; a swipe down closes
    const box = await page.locator('.aview .avstage').boundingBox();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.locator('.aview .avstage').evaluate((el, [x, y]) => {
      const ev = (type, id, px) => el.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: px, clientY: y, bubbles: true, isPrimary: id === 1 }));
      ev('pointerdown', 1, x - 40);
      ev('pointerdown', 2, x + 40);
      ev('pointermove', 1, x - 80);
      ev('pointermove', 2, x + 80);
      ev('pointerup', 1, x - 80);
      ev('pointerup', 2, x + 80);
    }, [cx, cy]);
    await until(async () => (await scale()) >= 1.9, `${tag} a pinch zooms: ${await scale()}`);
    const out = page.locator('.aview .avb', { has: page.locator('svg.lucide-zoom-out') });
    for (let i = 0; i < 6 && !(await out.isDisabled()); i++) await out.click();
    check((await scale()) === 1, `${tag} back to the whole picture`);
    await page.locator('.aview .avstage').evaluate((el, [x, y]) => {
      const ev = (type, py) => el.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', clientX: x, clientY: py, bubbles: true, isPrimary: true }));
      ev('pointerdown', y);
      ev('pointermove', y + 60);
      ev('pointermove', y + 160);
      ev('pointerup', y + 200);
    }, [cx, cy]);
    await page.waitForSelector('.aview', { state: 'detached' });
  }
  const full = (await log()).filter((e) => e.method === 'GET' && /\/attachments\//.test(e.path));
  check(full.some((e) => !e.thumb) && full.some((e) => e.thumb), `${tag} thumbnails and full pictures are asked separately`);

  // an image sent from the composer is a thumbnail in his bubble once it is sent
  if (view === 'desk' && scheme === 'light') {
    // (a session that is not working: its message is a turn of its own, not queued)
    await page.goto(`${WEB}/#/card/prog-theme`);
    await page.waitForSelector('.chatv .cc .ccb textarea');
    await page.locator('.ccb input[type="file"]').setInputFiles({ name: 'desde-el-composer.png', mimeType: 'image/png', buffer: samplePng() });
    await page.locator('.ccb textarea').fill('Te mando la captura nueva');
    await submit(page, page.locator('.ccb textarea'));
    const mine = page.locator('.cbk.k-user:not(.pend)', { hasText: 'Te mando la captura nueva' });
    await mine.waitFor({ timeout: 10000 });
    await until(async () => (await mine.locator('.cuth img').count()) === 1 && (await loaded(mine)), `${tag} the image sent from the composer shows in its bubble`, 8000);
    await mine.locator('.cuth').click();
    await page.waitForSelector('.aview img');
    check((await page.locator('.aview a[download]').getAttribute('download')) === 'desde-el-composer.png', `${tag} and opens in the viewer`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.aview', { state: 'detached' });
  }
  await s.close();
}

// ---- a linked file that cannot be opened (deleted before Forge kept a copy, a folder…): the button stays where it was,
// says why and does nothing; a file that opens keeps going through the card's file endpoint (owner 2026-12-03:
// "View result" opened a window with {"error":"not found"}) ----
// A deploy reloads an open page into the new build (src/fresh.ts), and an update restarts the Mac app, only when that
// loses nothing: typed text (a thread's draft, a question's own answer) comes back after a reload and after a restart
// (a new tab of the same browser stands for it: no sessionStorage, the same localStorage), and while a file is attached
// the page says it holds something unsent (the Mac app asks before it restarts itself) and is never reloaded.
async function reloadKeepsDrafts(view) {
  await mock('/__mock/reset');
  const tag = `[${view} reload keeps drafts]`;
  const s = await session(view);
  const { page } = s;
  const unsent = (p = page) => p.evaluate(() => window.forgeUnsent?.());
  const own = (p = page) => p.getByLabel(tr('Tu respuesta a la pregunta')).first();
  // a question's own answer, half written
  await page.goto(`${WEB}/#/inbox`);
  await own().waitFor();
  await own().fill(tr('respuesta a medias'));
  check((await unsent()) === false, `${tag} typed text is not unsent: it survives a restart`);
  await page.reload();
  await own().waitFor();
  check((await own().inputValue()) === tr('respuesta a medias'), `${tag} the answer is there after a reload: «${await own().inputValue()}»`);
  // a thread's draft
  await page.goto(`${WEB}/#/card/prog-tablero`);
  const box = (p = page) => p.locator('.chatv .ccb textarea');
  await box().waitFor();
  await box().fill(tr('borrador antes de recargar'));
  await page.reload();
  await box().waitFor();
  check((await box().inputValue()) === tr('borrador antes de recargar'), `${tag} the thread draft is there after a reload`);
  // a restart: a new tab has no sessionStorage, and finds both again
  const again = await page.context().newPage();
  await again.goto(`${WEB}/#/card/prog-tablero`);
  await box(again).waitFor();
  check((await box(again).inputValue()) === tr('borrador antes de recargar'), `${tag} the thread draft is there after a restart: «${await box(again).inputValue()}»`);
  await again.goto(`${WEB}/#/inbox`);
  await own(again).waitFor();
  check((await own(again).inputValue()) === tr('respuesta a medias'), `${tag} the answer is there after a restart: «${await own(again).inputValue()}»`);
  await again.close();
  await page.goto(`${WEB}/#/inbox`);
  await own().waitFor();
  await own().fill('');
  await page.goto(`${WEB}/#/card/prog-tablero`);
  await box().waitFor();
  await box().fill('');
  check((await box().inputValue()) === '' && (await page.evaluate(() => [localStorage.getItem('forja.draft.prog-tablero'), sessionStorage.getItem('forja.draft.prog-tablero'), Object.keys(localStorage).filter((k) => k.startsWith('forja.answer.')).length])).join() === ',,0', `${tag} an emptied draft and answer are forgotten everywhere`);
  check((await unsent()) === false, `${tag} nothing attached: nothing unsent`);
  // a file attached and not sent: unsent until it is removed
  const b64 = samplePng().toString('base64');
  await page.evaluate((b64) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'capture.png', { type: 'image/png' }));
    document.querySelector('.chatv .ccb textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, b64);
  await page.locator('.chatv .ccth .th').first().waitFor();
  check((await unsent()) === true, `${tag} an attached file counts as unsent (a new build and an app update wait)`);
  await page.locator('.chatv .ccth .th button').first().click();
  await page.waitForFunction(() => window.forgeUnsent?.() === false, null, { timeout: 5000 }).catch(() => {});
  check((await unsent()) === false, `${tag} once the file is removed, nothing is unsent`);
  await s.close?.();
}

async function fileProblems(view) {
  await mock('/__mock/reset');
  const tag = `[${view} file problems]`;
  const s = await session(view, { context: { colorScheme: 'dark' } });
  const { page, noOverflow } = s;
  const shot = (name, opts) => s.shot(`dark-${name}`, opts);
  const GONE = '/srv/demo/runs/2026-11-03/calls.html';
  const FOLDER = '/srv/demo/runs/2026-11-03';
  const OK = '/srv/demo/runs/2026-11-02/calls.html';
  const at = new Date(Date.now() - 3600000).toISOString();
  await mock('/__mock/scenario', { patch: {
    id: 'prog-reporte',
    delivery: { reason: 'Llamadas del día listas', result: GONE, at },
    links: [{ title: 'calls.html', url: GONE, at }, { title: 'runs', url: FOLDER, at }, { title: 'yesterday.html', url: OK, at }],
    fileProblems: { [GONE]: 'gone', [FOLDER]: 'folder' },
  } });
  const disabled = async (locator, words, label) => {
    await locator.first().waitFor({ timeout: 5000 }).catch(() => {});
    check((await locator.count()) >= 1, `${label}: the control is shown (${await locator.count()})`);
    if (!(await locator.count())) return;
    const a = locator.first();
    check((await a.textContent())?.trim() === words && (await a.getAttribute('href')) === null && (await a.getAttribute('aria-disabled')) === 'true', `${label}: "${await a.textContent()}" href=${await a.getAttribute('href')} aria-disabled=${await a.getAttribute('aria-disabled')}`);
    const before = page.url();
    await a.click({ force: true });
    check(page.url() === before && page.context().pages().length === 1, `${label}: pressing it goes nowhere`);
  };
  // Para ti: today's notice
  await page.goto(`${WEB}/#/inbox`);
  await openFinished(page);
  await page.waitForSelector('.ntc[data-id="c:prog-reporte"]');
  await disabled(page.locator('.ntc[data-id="c:prog-reporte"] .btns a.b[data-result]'), tr('El archivo ya no existe'), `${tag} Para ti notice`);
  check((await page.locator('.ntc[data-id="c:prog-reporte"] .btns a.b', { hasText: tr('Abrir') }).count()) === 1 && (await page.locator('.ntc[data-id="c:prog-reporte"] .btns button', { hasText: tr('Visto') }).count()) === 1, `${tag} Abrir and Visto are still there`);
  await page.locator('.ntc[data-id="c:prog-reporte"]').scrollIntoViewIfNeeded();
  await noOverflow('Para ti notice with a missing file');
  await shot('80-aviso-archivo-borrado');
  // the thread: its result chip and its links panel
  await page.goto(`${WEB}/#/card/prog-reporte`);
  await disabled(page.locator('.thead [data-chip="result"]'), tr('El archivo ya no existe'), `${tag} thread result chip`);
  await fromThreadMenu(page, 'links');
  await page.waitForSelector('.dp .sec.links li');
  const rows = await page.locator('.dp .sec.links li a').evaluateAll((l) => l.map((a) => ({ t: a.querySelector('.t')?.textContent, s: a.querySelector('.s')?.textContent, href: a.getAttribute('href'), off: a.getAttribute('aria-disabled') })));
  const by = Object.fromEntries(rows.map((r) => [r.t, r]));
  check(by['calls.html']?.off === 'true' && by['calls.html'].href === null && (by['calls.html'].s ?? '').startsWith(tr('El archivo ya no existe')), `${tag} links panel: a gone file says so: ${JSON.stringify(by['calls.html'])}`);
  check(by['runs']?.off === 'true' && (by['runs'].s ?? '').startsWith(tr('Es una carpeta, no un archivo')), `${tag} links panel: a folder says so: ${JSON.stringify(by['runs'])}`);
  check(by['yesterday.html']?.off === null && by['yesterday.html'].href === `/api/cards/prog-reporte/file?path=${encodeURIComponent(OK)}`, `${tag} links panel: a file that opens still goes through the file endpoint: ${JSON.stringify(by['yesterday.html'])}`);
  await noOverflow('links panel with file problems');
  await shot('81-enlaces-con-archivo-borrado');
  await s.close();
}

// ---- a question about sending a message (owner 2026-12-07: "porque no se ve mas claro que es lo que quieres"): who gets
// it, the channel and when, their last message and ours as the chat shows them, the exact text he can edit, "Por qué",
// Enviar / No enviar; editing turns Enviar into "Enviar mi versión", which goes back byte for byte. Who waits is the truth:
// the customer's last message was answered, so the line says since when they are quiet and that the session waits.
async function messageQuestion(view, scheme) {
  await mock('/__mock/reset');
  await mock('/__mock/scenario', { cards: true });
  const s = await session(view, { context: { colorScheme: scheme } });
  const { page, noOverflow } = s;
  const tag = `[${view}-${scheme} ${LANG} pregunta de mensaje]`;
  const X = L.forge.msg;
  const shot = (n, o) => cardShot(s, view, `msg-${n}-${scheme}-${LANG}`, o);
  const answers = async () => (await log()).filter((e) => e.method === 'POST' && e.path === '/api/questions/qmsg1/answer');
  const delivered = async () => (await log()).filter((e) => e.method === 'DELIVER' && e.body.questionId === 'qmsg1');
  await page.goto(`${WEB}/#/inbox/${encodeURIComponent('c:customer-011')}`);
  const D = '.dec[data-q="qmsg1"]';
  await page.waitForSelector(`${D} .qmsg`);
  const face = await page.evaluate((r) => {
    const d = document.querySelector(r);
    const bub = (side) => d.querySelector(`.qbub[data-said="${side}"]`);
    return {
      q: d.querySelector('.qrow .qt')?.textContent,
      head: d.querySelector('.qmh')?.innerText.replace(/\s+/g, ' '),
      them: [bub('them')?.querySelector('small')?.textContent, bub('them')?.querySelector('p')?.textContent],
      us: [bub('us')?.querySelector('small')?.textContent, bub('us')?.querySelector('p')?.textContent],
      order: [...d.querySelectorAll('.qbub')].map((b) => b.dataset.said ?? 'new'),
      text: [...d.querySelectorAll('.qbub.new textarea')].map((t) => t.value),
      files: [...d.querySelectorAll('.qatt .chip')].map((c) => c.textContent),
      why: d.querySelector('.qwhy')?.textContent,
      opts: d.querySelectorAll('.qopts').length,
      waits: d.querySelector('.qsub .qw')?.textContent ?? '',
      reason: d.querySelector('.qsub .rsn')?.textContent ?? '',
      send: d.querySelector('.qmb [data-send]')?.textContent,
      ph: d.querySelector('.qbox textarea')?.getAttribute('placeholder'),
      more: !!d.querySelector('.qmore'),
    };
  }, D);
  check(face.q === '¿Le mando a Delta este seguimiento?', `${tag} the question: ${face.q}`);
  check(face.head.includes(X.to('Daniel de Módulo Delta')) && face.head.includes('WhatsApp') && face.head.includes(X.goes('hoy 13:40')), `${tag} who gets it, the channel and when: ${face.head}`);
  check(face.them[1] === 'Lo reviso con mi socio y te digo' && face.them[0].startsWith(X.theirs('Daniel de Módulo Delta')) && face.us[1] === 'Te mando la propuesta con los dos planes.' && face.us[0].startsWith(X.ours), `${tag} their last message and ours: ${JSON.stringify([face.them, face.us])}`);
  check(face.order.join() === 'us,them,new', `${tag} the last two in the order they were said, then the proposal: ${face.order}`);
  check(face.text.length === 1 && face.text[0].startsWith('Daniel, buenas tardes. Pudieron revisarlo con su socio?') && face.text[0].endsWith('se las enseño funcionando'), `${tag} the exact text, whole and editable: ${face.text}`);
  check(face.files.join() === 'Propuesta Módulo Delta.pdf', `${tag} the file that goes with it: ${face.files}`);
  check(face.why === `${X.why}: Mandarlo: es corto, trae algo nuevo y abre la llamada.`, `${tag} "Por qué" in one line, not folded: ${face.why}`);
  check(face.opts === 0 && face.send === X.send && face.ph === X.writeOther && face.more, `${tag} Enviar / No enviar instead of numbered rows; words to the session apart; the context folds: ${JSON.stringify(face)}`);
  const lastSaid = new Date(Date.now() - 9 * 86400000).toISOString().slice(0, 10);
  const quietLine = L.waits.quiet('Daniel de Módulo Delta', '');
  const sessionLine = L.waits.session('');
  check(face.waits.startsWith(quietLine) && face.waits.toLowerCase().includes(sessionLine.toLowerCase()) && !face.waits.includes(L.waits.customer('')), `${tag} who waits: they are quiet since ${lastSaid} and the session waits on him, no customer waiting: ${face.waits}`);
  check(face.reason === L.forge.prio.customerImpact, `${tag} the reason is the stated impact, not a customer waiting: ${face.reason}`);
  await noOverflow('pregunta de mensaje');
  await shot('01-propuesta');
  // editing turns Enviar into "Enviar mi versión"; "Volver al texto propuesto" gives the proposal back
  const area = page.locator(`${D} .qbub.new textarea`).first();
  await area.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Gracias!');
  check((await page.locator(`${D} .qmb .b.p`).textContent()) === X.sendMine, `${tag} an edit says it sends his version`);
  await noOverflow('mensaje editado');
  await shot('02-editada');
  await page.locator(`${D} .qrestore`).click();
  check((await area.inputValue()) === face.text[0] && (await page.locator(`${D} .qmb .b.p`).textContent()) === X.send, `${tag} back to the proposed text`);
  if (scheme === 'light') {
    // his version, with a new line and spaces, goes back exactly as he left it
    await area.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('  Saludos  ');
    const mine = await area.inputValue();
    await page.locator(`${D} .qmb [data-send="mine"]`).click();
    await until(async () => (await answers()).length === 1, `${tag} Enviar mi versión posts the answer`);
    check(JSON.stringify((await answers())[0].body) === JSON.stringify({ optionIds: ['o1'], message: [mine] }), `${tag} with his text byte for byte: ${JSON.stringify((await answers())[0].body)}`);
    await until(async () => (await delivered()).length === 1, `${tag} delivered`, 3000);
    const line = (await delivered())[0].body.line;
    check(line.includes('Enviar mi versión') && line.includes(`<<<\n${mine}\n>>>`), `${tag} the session reads his version: ${JSON.stringify(line)}`);
  } else {
    await page.locator(`${D} .qmb [data-send="no"]`).click();
    await until(async () => (await answers()).length === 1, `${tag} No enviar posts the answer`);
    check(JSON.stringify((await answers())[0].body) === JSON.stringify({ optionIds: ['o2'] }), `${tag} No enviar sends only its answer: ${JSON.stringify((await answers())[0].body)}`);
    await until(async () => (await delivered()).length === 1, `${tag} delivered`, 3000);
    check((await delivered())[0].body.line.endsWith('No enviar.'), `${tag} the session reads No enviar: ${(await delivered())[0].body.line}`);
  }
  await page.waitForSelector(D, { state: 'detached', timeout: 3000 });
  await shot('03-enviada', { withToast: true });
  await s.close();
}

let failed = false;
try {
  // VERIFY_ONLY=desk-dark,… runs only those combinations
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want(`${view}-${scheme}`) || want('list')) await forgeList(view, scheme);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want(`${view}-${scheme}`) || want('actions')) await forgeActions(view, scheme);
  for (const view of ['desk', 'phone']) if (want(`${view}-light`) || want('iteration11')) await iteration11(view, 'light');
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want(`${view}-${scheme}`) || want('conversation')) await conversation(view, scheme);
  for (const view of ['desk', 'phone']) if (want(`${view}-light`) || want('conversation') || want('parati')) await paraTiConversation(view);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('priority')) await paraTiPriority(view, scheme);
  for (const view of ['desk', 'phone']) if (want('drafts')) await walkDrafts(view);
  for (const view of ['desk', 'phone']) if (want('pages')) await boardPages(view);
  for (const view of ['desk', 'phone']) if (want('results')) await resultsWithQuestions(view);
  for (const view of ['desk', 'phone']) if (want('results') || want('files')) await fileProblems(view);
  for (const view of ['desk', 'phone']) if (want('results') || want('files') || want('reload')) await reloadKeepsDrafts(view);
  for (const view of ['desk', 'phone']) if (want('copy')) await pageCopy(view);
  for (const view of ['desk', 'phone']) if (want('attach')) await pageAttach(view);
  for (const view of ['desk', 'phone']) if (want('menu')) await menuNearBottom(view);
  for (const view of ['desk', 'phone']) if (want('waiting')) await waitingQuestions(view);
  for (const view of ['desk', 'phone']) if (want('switch')) await harnessSwitch(view);
  for (const view of ['desk', 'phone']) if (want('round4')) await roundFour(view);
  for (const view of ['desk', 'phone']) if (want('round4') || want('new')) await newSessionConversation(view);
  for (const view of ['desk', 'phone']) if (want('round4') || want('new') || want('newattach')) await newSessionAttach(view);
  for (const view of ['desk', 'phone']) if (want('round4') || want('new') || want('live')) await liveTextDefault(view);
  for (const view of ['desk', 'phone']) if (want('message')) await messageBox(view);
  for (const view of ['desk', 'phone']) if (want('message') || want('send')) await refusedSend(view);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('message') || want('send')) await lostAnswer(view, scheme);
  if (want('message') || want('send') || want('unconfirmed')) await sameMessage();
  for (const view of ['desk', 'phone']) if (want('message') || want('send') || want('tabs')) await twoTabs(view);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('switch') || want('back')) await heldLines(view, scheme);
  for (const [view, scheme] of [['desk', 'light'], ['phone', 'dark']]) if (want('message') || want('send') || want('unconfirmed')) await unconfirmedSends(view, scheme);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('life')) await threadLife(view, scheme);
  for (const [view, scheme] of [['desk', 'light'], ['phone', 'dark']]) if (want('moves')) await movesUnderHim(view, scheme);
  for (const [view, scheme] of [['desk', 'light'], ['desk', 'dark'], ['phone', 'light']]) if (want('moves')) await stillUnderHim(view, scheme);
  if (want('moves') || want('held')) await heldActions();
  if (want('moves') || want('aim')) await aimStays();
  if (want('moves') || want('aim')) await aimInbox();
  for (const view of ['desk', 'phone']) if (want('life') || want('lost')) await lostActions(view);
  for (const view of ['desk', 'phone']) if (want('life')) await unreadIsQuiet(view);
  for (const view of ['desk', 'phone']) if (want('upload')) await bigUpload(view);
  for (const view of ['desk', 'phone']) if (want('hidden')) await hiddenTabs(view);
  for (const view of ['desk', 'phone']) if (want('convtabs')) await convTabs(view);
  for (const view of ['desk', 'phone']) if (want('stable') || want('ten') || want('ten1')) await stableTurn(view);
  for (const view of ['desk', 'phone']) if (want('routine')) await routineConversation(view);
  for (const view of ['wide', 'desk', 'phone']) if (want('termq')) await termQuestions(view);
  for (const view of ['desk', 'phone']) if (want('realweb')) await realWeb(view);
  for (const view of ['desk', 'phone']) if (want('perf')) await listPerf(view);
  // Automatizaciones (2026-11-12)
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want(`${view}-${scheme}`) || want('automations')) await automationsUi(view, scheme);
  // the 10 points (2026-11-13)
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want(`${view}-${scheme}`) || want('ten') || want('ten9')) await tenActivity(view, scheme);
  for (const view of ['desk', 'phone']) if (want('ten') || want('ten3')) await tenMidTurn(view);
  for (const view of ['desk', 'phone']) if (want('ten') || want('ten4')) await tenStop(view);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('ten') || want('ten6')) await tenAgents(view, scheme);
  for (const view of ['desk', 'phone']) if (want('ten') || want('ten5')) await tenNeeds(view);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('ten') || want('ten7')) await tenList(view, scheme);
  for (const view of ['desk', 'phone']) if (want('ten') || want('ten8')) await automationsUi(view, view === 'desk' ? 'light' : 'dark');
  for (const view of ['desk', 'phone']) if (want('ten') || want('ten10')) await tenName(view);
  for (const [view, scheme] of [['desk', 'light'], ['desk', 'dark'], ['phone', 'light']]) if (want('ten') || want('sidebar')) await sidebarToggle(view, scheme);
  for (const [view, scheme] of [['desk', 'light'], ['desk', 'dark'], ['phone', 'light']]) if (want('ten') || want('divider')) await dividers(view, scheme);
  for (const scheme of ['dark', 'light']) if (want('ten') || want('termfit')) await terminalFill(scheme);
  for (const view of ['desk', 'phone']) if (want('ten') || want('oldserver')) await oldServer(view);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('ten') || want('skills')) await skillsMenu(view, scheme);
  for (const view of ['desk', 'phone']) if (want('ten') || want('language')) await languageSwitch(view);
  for (const view of ['desk', 'phone']) if (want('devices')) await devicesSettings(view);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('ten') || want('brand')) await brandMark(view, scheme);
  for (const view of ['desk', 'phone']) if (want('ten') || want('anytime')) await anytimeSettings(view);
  for (const view of ['desk', 'phone']) if (want('ten') || want('stuck')) await stuckMarks(view);
  for (const view of ['desk', 'phone']) if (want('hosts')) await hostsSection(view);
  // every step in order, live, and lifecycle notices as cards (the steps contract, owner 2026-11-30)
  for (const view of ['desk', 'phone']) if (want('steps')) await stepsConversation(view);
  // the question card and what he sent (contract §5, 2026-12-02)
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('cards')) await questionCards(view, scheme);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('cards') || want('unsure')) await unsureAnswer(view, scheme);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('sent')) await sentFiles(view, scheme);
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) if (want('cards') || want('msgq')) await messageQuestion(view, scheme);
  // reading above while it streams (owner 2026-11-18)
  for (const view of ['desk', 'phone']) if (want('scroll')) await readAbove(view);
} catch (err) {
  failed = true;
  console.error(`\nverify stopped: ${err.stack || err}`);
} finally {
  await browser.close();
  for (const child of children) child.kill();
}

console.log('\nPNGs written:');
for (const f of shots) console.log(`  ${f}`);
console.log(`\nconsole errors: ${problems.console.length}`);
for (const p of problems.console) console.log(`  ${p}`);
console.log(`failed requests: ${problems.requests.length}`);
for (const p of problems.requests) console.log(`  ${p}`);
console.log(`failed assertions: ${problems.asserts.length}`);
for (const p of problems.asserts) console.log(`  ${p}`);
if (failed || problems.console.length || problems.requests.length || problems.asserts.length) process.exit(1);
console.log('\nverify: OK');
// (a page's module loaded here can leave a timer behind)
process.exit(0);
