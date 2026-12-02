import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { tmux } from '../src/tmux.js';
import { PAGE_COPY_SHIM } from '../src/page-copy.mjs';
import { runInNewContext } from 'node:vm';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-it8-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string, config: Config, board: BoardService, http: ReturnType<typeof createHttp>, socket: Awaited<ReturnType<typeof startAgentSocket>>, base: string;
let now = new Date('2026-10-17T12:00:00Z');
let pageStatus = 200; const checked: string[] = [];
let slowPage: ((response: Response) => void)[] = [];
const tick = (ms: number) => { now = new Date(now.getTime() + ms); };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const exec = promisify(execFile);
async function until(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 50; i++) { if (await check()) return; await sleep(100); } throw new Error('condition timed out'); }
async function api(path: string, method = 'GET', data?: unknown) {
  const response = await fetch(base + path, { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
  return { status: response.status, data: await response.json() };
}
function agent(request: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(config.agentSocket!); let output = '';
    connection.on('connect', () => connection.write(JSON.stringify(request) + '\n'));
    connection.on('data', data => output += data.toString());
    connection.on('end', () => { try { resolve(JSON.parse(output)); } catch (error) { reject(error); } });
    connection.on('error', reject);
  });
}
async function script(name: string, content: string) { const path = join(dir, name); await writeFile(path, `#!/bin/sh\n${content}\n`); await chmod(path, 0o755); return path; }
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-it8-'));
  const home = join(dir, 'agent-8'); await mkdir(home);
  const fake = await script('fakeagent', 'while IFS= read -r line; do case "$line" in start) printf "✻ Working… (3s · esc to interrupt)\\n";; quiet) printf "\\033[2J\\033[H";; stop) printf "\\033[2J\\033[H● Session replied.\\n";; fast) printf "\\033[2J\\033[H● Fast reply.\\n";; same) printf "\\033[2J\\033[H● Sí.\\n";; *) printf "ECHO:%s\\n" "$line";; esac; done');
  const status = join(dir, 'customers.json');
  await writeFile(status, JSON.stringify({ sessions: {}, members: ['customer-007'] }));
  const customer = await script('customer-status', `cat '${status}'`);
  const message = await script('message-session', `printf '%s|%s\n' "$1" "$2" >> '${join(dir, 'delivered')}'`);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none', publicOrigin: 'https://board.example' },
    boards: [{ id: 'work', name: 'Programs', columns: ['You', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }, { id: 'customers', name: 'Customers', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: fake, workingPattern: 'esc to interrupt' } },
    hooks: { customerStatus: customer, messageSession: message }, pageCheck: { pattern: '^https://forge\\.example\\.com/w/[^\\s/]+' }, agentSocket: join(dir, 'agent.sock'), sessionCwd: dir });
  for (const name of ['prog-agent', 'prog-related', 'prog-other']) await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_HOME='${home}' '${fake}' --model test`]);
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store, () => new Date(now), async url => { checked.push(String(url)); if (String(url).includes('/slow-')) return new Promise<Response>(resolve => slowPage.push(resolve)); return { ok: pageStatus >= 200 && pageStatus < 300 } as Response; });
  await board.refresh(); socket = await startAgentSocket(board); http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('questions share one store, old questions group, and ERP checks are cached for one hour', async () => {
  const first = await board.ask('prog-agent', 'First?', 'Yes', 'Context');
  const second = await board.ask('prog-agent', 'Second?');
  assert.deepEqual(board.card('prog-agent')?.questions.map(q => q.id), [second.id, first.id]);
  assert.equal(board.card('prog-agent')?.questions[1].context, 'Context');
  assert.equal(board.state.inbox.filter(item => item.cardId === 'prog-agent').length, 1);
  assert.equal(board.state.inbox.find(item => item.cardId === 'prog-agent')?.priority, 'decision');
  const erp = await board.ask('prog-related', 'https://forge.example.com/w/decision');
  assert.equal(erp.page?.state, 'live'); assert.equal(checked.length, 1);
  await board.refresh(); tick(30 * 60000); await board.refresh(); assert.equal(checked.length, 1);
  pageStatus = 404; tick(31 * 60000); await board.refresh();
  assert.equal(checked.length, 2); assert.equal(board.card('prog-related')?.questions[0].page?.state, 'expired');
  assert.deepEqual(board.card('prog-related')?.questions[0].page, { state: 'expired' });
  assert.equal(board.state.inbox.find(item => item.cardId === 'prog-related')?.url, undefined);
  // Iteration 10 keeps every open question actionable, including an old one.
  await board.closeQuestion(first.id, 'obsolete'); await board.closeQuestion(second.id, 'obsolete');
  await board.seen('prog-related');
  board.store.questions[erp.id].askedAt = new Date(now.getTime() - 8 * 86400000).toISOString(); await board.store.save(); await board.refresh();
  assert.equal(board.card('prog-related')?.questions[0].old, true);
  assert.equal(board.state.inbox.find(item => item.cardId === 'prog-related')?.old, undefined, JSON.stringify(board.state.inbox.map(item => [item.cardId, item.old])));
  await board.closeQuestion(erp.id, 'obsolete');
});

test('stored pages enforce file limits, auth, sandbox CSP, board answers, and 30-day retention', async () => {
  const html = join(dir, 'decision.html'); await writeFile(html, '<h1>Decision</h1>');
  const txt = join(dir, 'decision.txt'); await writeFile(txt, 'plain');
  const large = join(dir, 'large.html'); await writeFile(large, Buffer.alloc(5 * 1024 * 1024 + 1));
  const link = join(dir, 'link.html'); await symlink(html, link);
  for (const file of [txt, large, link, 'relative.html']) assert.equal((await agent({ cmd: 'ask', args: { session: 'prog-agent', text: 'Bad?', page: file } })).ok, false);
  const plain = await board.ask('prog-agent', 'No page?');
  assert.equal((await api(`/api/pages/${plain.id}/answers`, 'POST', { text: 'Invalid' })).status, 404);
  await board.closeQuestion(plain.id, 'resolved');
  const asked = await agent({ cmd: 'ask', args: { session: 'prog-agent', text: 'Approve?', page: html, recommendation: 'Sí', context: 'Facts', label: 'Decision' } });
  assert.equal(asked.ok, true); const id = asked.questionId;
  assert.deepEqual(board.card('prog-agent')?.questions.find(q => q.id === id)?.page, { url: `/pages/${id}`, state: 'tablero' });
  await writeFile(html, '<h1>Source changed</h1>');
  const page = await fetch(`${base}/pages/${id}`);
  // the stored copy (not the changed source), with the copy script every served page gets (server/src/page-copy.mjs)
  assert.equal(page.status, 200);
  const served = await page.text();
  assert.ok(served.includes(`window.location.replace('/#/pagina/${id}')`));
  assert.equal(served.replace(/<script>if\(window\.top===window\)[\s\S]*?<\/script>/, ''), `<h1>Decision</h1>${PAGE_COPY_SHIM}`);
  assert.equal(page.headers.get('content-security-policy'), "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; default-src 'self' 'unsafe-inline' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; frame-ancestors 'self'");
  assert.equal(page.headers.get('x-frame-options'), null);
  const deniedConfig = { ...config, auth: { mode: 'cloudflare-access' as const, teamDomain: 'example.cloudflareaccess.com', audience: 'test', allowEmails: ['owner@example.com'] } };
  const deniedBoard = new BoardService(deniedConfig, board.store, () => new Date(now));
  const deniedServer = createHttp(deniedBoard);
  await new Promise<void>(resolve => deniedServer.listen(0, '127.0.0.1', resolve));
  try { assert.equal((await fetch(`http://127.0.0.1:${(deniedServer.address() as import('node:net').AddressInfo).port}/pages/${id}`)).status, 401); }
  finally { await new Promise<void>(resolve => deniedServer.close(() => resolve())); }
  assert.equal((await api(`/api/pages/${id}/answers`, 'POST', { text: 'Proceed' })).status, 200);
  await until(() => !!board.store.questions[id].closedAt);
  assert.ok(!board.card('prog-agent')?.questions.some(q => q.id === id));
  assert.equal((await fetch(`${base}/pages/${id}`)).status, 200);
  tick(31 * 86400000); await board.refresh(); assert.equal((await fetch(`${base}/pages/${id}`)).status, 404);
});

test('a stored page gets the copy script before its first script, and copying falls back to execCommand, then to the board', async () => {
  const html = join(dir, 'copy.html');
  const source = '<!doctype html><html><head><title>Copy</title><script>window.early=1</script></head><body><button id="copy">Copiar respuestas</button><script>document.getElementById("copy").onclick=()=>navigator.clipboard.writeText("1. Sí")</script></body></html>';
  await writeFile(html, source);
  const asked = await agent({ cmd: 'ask', args: { session: 'prog-agent', text: 'Copy?', page: html } });
  assert.equal(asked.ok, true);
  const served = await (await fetch(`${base}/pages/${asked.questionId}`)).text();
  assert.ok(served.startsWith('<!doctype html>'));
  assert.ok(served.includes(PAGE_COPY_SHIM));
  assert.ok(served.indexOf('window.location.replace') < served.indexOf(PAGE_COPY_SHIM));
  assert.ok(served.indexOf(PAGE_COPY_SHIM) < served.indexOf('window.early=1'));
  assert.equal(served.replace(/<script>if\(window\.top===window\)[\s\S]*?<\/script>/, '').replace(PAGE_COPY_SHIM, ''), source);
  await board.closeQuestion(asked.questionId, 'resolved');

  // the script itself, in a frame where each way can fail
  const code = PAGE_COPY_SHIM.slice('<script>'.length, -'</script>'.length);
  function frame({ native, exec = false, top = false }: { native?: 'ok' | 'reject' | 'missing'; exec?: boolean; top?: boolean }) {
    const listeners: ((event: any) => void)[] = [];
    const timers: (() => void)[] = [];
    const posted: any[] = []; const copied: string[] = []; const execs: string[] = [];
    // the frame's objects come from another realm: kept as plain JSON
    const parent = { postMessage: (message: any) => posted.push(JSON.parse(JSON.stringify(message))) };
    const area = { value: '', style: {} as any, setAttribute() {}, focus() {}, select() {}, setSelectionRange() {}, remove() {} };
    const document = { activeElement: null, body: { appendChild() {} }, createElement: () => area, execCommand: (cmd: string) => { execs.push(`${cmd}:${area.value}`); return exec; } };
    const clipboard = native === 'missing' ? undefined : { writeText: (text: string) => { copied.push(text); return native === 'ok' ? Promise.resolve() : Promise.reject(new Error('NotAllowedError')); } };
    const ctx: any = { navigator: { clipboard }, document, Promise, Error, String, Object, setTimeout: (fn: () => void) => timers.push(fn), clearTimeout() {}, addEventListener: (_: string, fn: (event: any) => void) => listeners.push(fn), removeEventListener: (_: string, fn: (event: any) => void) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); } };
    ctx.window = ctx; ctx.parent = top ? ctx : parent;
    runInNewContext(code, ctx);
    const reply = (data: any, source: unknown = parent) => [...listeners].forEach(fn => fn({ source, data }));
    return { ctx, posted, copied, execs, reply, timers, write: (text: string) => ctx.navigator.clipboard.writeText(text) as Promise<void> };
  }
  const settled = (p: Promise<void>) => p.then(() => 'ok', (e: Error) => `failed: ${e.message}`);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  // the native call works: nothing else runs
  let f = frame({ native: 'ok' });
  assert.equal(await settled(f.write('a')), 'ok'); assert.deepEqual([f.copied, f.execs, f.posted.length], [['a'], [], 0]);
  // the native call is refused: the textarea copy
  f = frame({ native: 'reject', exec: true });
  assert.equal(await settled(f.write('b')), 'ok'); assert.deepEqual([f.copied, f.execs, f.posted.length], [['b'], ['copy:b'], 0]);
  // both refused: the board copies it and says so
  f = frame({ native: 'reject' });
  let out = settled(f.write('c')); await flush();
  assert.deepEqual(f.posted, [{ type: 'forja-page-copy', text: 'c', id: 'c1' }]);
  f.reply({ type: 'forja-page-copied', ok: true, id: 'other' }); f.reply({ type: 'forja-page-copied', ok: true, id: 'c1' }, {});
  f.reply({ type: 'forja-page-copied', ok: true, id: 'c1' });
  assert.equal(await out, 'ok');
  // the board could not either
  out = settled(f.write('d')); await flush();
  f.reply({ type: 'forja-page-copied', ok: false, id: 'c2' });
  assert.equal(await out, 'failed: copy failed');
  // no answer from the board
  out = settled(f.write('e')); await flush();
  f.timers.at(-1)!();
  assert.equal(await out, 'failed: copy timed out');
  // no clipboard at all (an insecure page): writeText exists and goes straight to the fallbacks
  f = frame({ native: 'missing' });
  assert.equal(typeof f.ctx.navigator.clipboard.writeText, 'function');
  out = settled(f.write('f')); await flush();
  assert.deepEqual([f.execs, f.posted.map(m => m.text)], [['copy:f'], ['f']]);
  f.reply({ type: 'forja-page-copied', ok: true, id: 'c1' });
  assert.equal(await out, 'ok');
  // a page opened on its own (no board around it) fails instead of waiting
  f = frame({ native: 'reject', top: true });
  assert.equal(await settled(f.write('g')), 'failed: copy failed'); assert.equal(f.posted.length, 0);
});

test('all five close paths deliver once, outside asks use their hook, and notice failure leaves the question open', async () => {
  const fail = await script('notify-fail', 'exit 1'); config.hooks!.notifyQuestion = fail;
  const failedNotice = await board.ask('prog-agent', 'No notice?');
  await until(() => !!board.store.questions[failedNotice.id]);
  assert.ok(board.card('prog-agent')?.questions.some(q => q.id === failedNotice.id));
  assert.equal((await api(`/api/questions/${failedNotice.id}/dismiss`, 'POST', {})).status, 200);
  const fromBoard = await board.ask('prog-agent', 'Board answer?');
  assert.equal((await api('/api/cards/prog-agent/answer', 'POST', { questionId: fromBoard.id, text: 'Sí' })).status, 200);
  await until(async () => /ECHO:\[OWNER] Sobre «Board answer\?»: Sí/.test(await tmux(config, ['capture-pane', '-p', '-t', '=prog-agent:'])));
  const noticeLog = join(dir, 'notice-log');
  const notify = await script('notify', `printf '%s\\n' "$1" >> '${noticeLog}'\nprintf '{"notifyId":"notice-1"}'`); config.hooks!.notifyQuestion = notify;
  const fromNotice = await board.ask('prog-agent', 'WhatsApp answer?');
  tick(61000); await board.refresh();
  await until(() => board.store.questions[fromNotice.id].notifyId === 'notice-1');
  const noticePayload = JSON.parse((await readFile(noticeLog, 'utf8')).trim());
  assert.equal(noticePayload.id, fromNotice.id); assert.equal(noticePayload.boardUrl, 'https://board.example/#/card/prog-agent');
  await board.refresh(); assert.equal((await readFile(noticeLog, 'utf8')).trim().split('\n').length, 1);
  // The one-time move of open ask-owner questions keeps their time and sends no notice.
  const moved = await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Moved from ask-owner?', askedAt: new Date(now.getTime() - 9 * 86400000).toISOString(), silent: true } });
  assert.equal(moved.ok, true); await sleep(300);
  assert.equal((await readFile(noticeLog, 'utf8')).trim().split('\n').length, 1);
  assert.equal(board.card('prog-agent')?.questions.find(q => q.id === moved.questionId)?.old, true);
  assert.equal((await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'From the future?', askedAt: new Date(now.getTime() + 86400000).toISOString() } })).ok, false);
  await api(`/api/questions/${moved.questionId}/dismiss`, 'POST', {});
  assert.equal((await agent({ cmd: 'answer', args: { notifyId: 'notice-1', text: 'No' } })).ok, true);
  const customerAsk = await board.ask('customer-007', 'Customer decision?');
  assert.equal((await agent({ cmd: 'answer', args: { questionId: customerAsk.id, text: 'Proceed' } })).ok, true);
  await until(async () => /customer-007\|\[OWNER] Sobre «Customer decision\?»: Proceed/.test(await readFile(join(dir, 'delivered'), 'utf8').catch(() => '')));
  const sessionClose = await board.ask('prog-agent', 'Session closes?');
  assert.equal((await agent({ cmd: 'ask-close', args: { questionId: sessionClose.id, reason: 'resolved' } })).ok, true);
  const cliClose = await board.ask('prog-agent', 'CLI closes?');
  await exec(join(process.cwd(), '../cli/forja'), ['ask', '--close', cliClose.id, '--reason', 'resolved'], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket! } });
  assert.ok(board.store.questions[cliClose.id].closedAt);
  assert.equal((await agent({ cmd: 'ask', session: '/tmp/tmux,1,2', args: { session: 'prog-agent', text: 'Invalid?' } })).ok, false);
  const html = join(dir, 'answer.html'); await writeFile(html, '<p>Answer</p>');
  const page = await board.ask('prog-agent', 'Page answer?', undefined, undefined, html);
  assert.equal((await api(`/api/pages/${page.id}/answers`, 'POST', { text: 'Change' })).status, 200);
  await until(() => !!board.store.questions[page.id].closedAt && !!board.store.questions[fromNotice.id].closedAt && !!board.store.questions[fromBoard.id].closedAt);
  for (const id of [failedNotice.id, fromBoard.id, fromNotice.id, sessionClose.id, page.id]) assert.ok(board.store.questions[id].closedAt);
  assert.equal((await agent({ cmd: 'answer', args: { questionId: fromNotice.id, text: 'Again' } })).ok, false);
  const outside = join(dir, 'outside.json'); await writeFile(outside, JSON.stringify([{ id: 'external-1', session: 'customer-007', label: 'Customer', text: 'Outside?', since: now.toISOString() }]));
  config.hooks!.externalAsks = await script('outside-list', `cat '${outside}'`);
  config.hooks!.answerExternalAsk = await script('outside-answer', `printf '%s|%s' "$1" "$2" > '${join(dir, 'outside-answer.txt')}'`);
  tick(61000); await board.refresh();
  assert.equal(board.card('customer-007')?.questions[0].via, 'external');
  assert.equal((await api('/api/cards/customer-007/answer', 'POST', { questionId: 'x:external-1', text: 'Yes' })).status, 200);
  await until(() => !!board.store.questions['x:external-1'].closedAt);
  assert.equal(await readFile(join(dir, 'outside-answer.txt'), 'utf8'), 'external-1|Yes');
  assert.ok(!board.card('customer-007')?.questions.some(q => q.id === 'x:external-1'));
});

test('question notices wait one minute, keep only the latest held ask per session, and link to its page', async () => {
  const log = join(dir, 'once-notices.log');
  const previous = config.hooks!.notifyQuestion;
  const previousUrl = config.publicUrl;
  config.hooks!.notifyQuestion = await script('once-notify', `printf '%s\n' "$1" >> '${log}'\nprintf '{"notifyId":"sent-%s"}' "$(date +%s%N)"`);
  const notices = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  try {
    const first = await board.ask('prog-agent', 'First wording?');
    assert.ok(board.card('prog-agent')?.questions.some(q => q.id === first.id));
    tick(21000);
    config.publicUrl = 'https://pages.example';
    const html = join(dir, 'once-page.html'); await writeFile(html, '<h1>Review</h1>');
    const second = await board.ask('prog-agent', 'Final wording?', 'Approve', undefined, html, 'Prototype');
    tick(39000); await board.refresh();
    assert.deepEqual(await notices(), []);
    tick(21000); await board.refresh();
    await until(async () => (await notices()).length === 1);
    assert.equal((await notices())[0].id, second.id);
    assert.equal((await notices())[0].boardUrl, `https://pages.example/#/pagina/${second.id}`);
    assert.equal((await notices())[0].label, 'Prototype');
    config.publicUrl = previousUrl;
    const closed = await board.ask('prog-agent', 'Close this?');
    await board.closeQuestion(closed.id, 'resolved');
    tick(61000); await board.refresh(); assert.equal((await notices()).length, 1);
    const sent = await board.ask('prog-agent', 'One more?');
    tick(61000);
    const later = await board.ask('prog-agent', 'Another after delivery?');
    await until(async () => (await notices()).length === 2);
    assert.equal((await notices())[1].boardUrl, 'https://board.example/#/card/prog-agent');
    tick(61000); await board.refresh(); await until(async () => (await notices()).length === 3);
    assert.deepEqual((await notices()).map(item => item.id), [second.id, sent.id, later.id]);
    for (const q of [first, second, sent, later]) await board.closeQuestion(q.id, 'cleanup');
  } finally { config.hooks!.notifyQuestion = previous; config.publicUrl = previousUrl; }
});

test('a held question survives a restart and sends only once', async () => {
  const log = join(dir, 'held-restart-notices.log');
  const hooks = { ...config.hooks, notifyQuestion: await script('held-restart-notify', `printf '%s\n' "$1" >> '${log}'\nprintf '{"notifyId":"held-once"}'`) };
  const path = join(dir, 'held-restart-state.json');
  const firstStore = new Store(path);
  firstStore.cards['prog-agent'] = board.store.cards['prog-agent']; await firstStore.save();
  const first = new BoardService({ ...config, hooks }, firstStore, () => new Date(now));
  await first.refresh();
  const q = await first.ask('prog-agent', 'After restart?');
  const secondStore = new Store(path); await secondStore.load();
  const second = new BoardService({ ...config, hooks }, secondStore, () => new Date(now));
  tick(30000); await second.refresh();
  assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
  tick(30000); await second.refresh();
  await until(() => secondStore.questions[q.id].notifyId === 'held-once');
  const thirdStore = new Store(path); await thirdStore.load();
  const third = new BoardService({ ...config, hooks }, thirdStore, () => new Date(now));
  await third.refresh();
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
});

test('messages keep questions open, record replies for program and asleep customer, and notes give in ranked order', async () => {
  const q = await board.ask('prog-agent', 'Keep open?');
  const message = await api('/api/cards/prog-agent/message', 'POST', { text: 'What do you think?' });
  assert.equal(message.status, 200); assert.equal(message.data.awaitingReply, true);
  // The row stays in Para ti while the session thinks, even without a dot.
  assert.equal(board.state.inbox.find(item => item.cardId === 'prog-agent')?.awaitingReply, true);
  assert.ok(board.card('prog-agent')?.questions.some(item => item.id === q.id));
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'start', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.turn === 'working' && board.store.cards['prog-agent'].replyWorkSeen === true; });
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'stop', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.thread.some(entry => entry.from === 'session') || false; });
  assert.equal(board.card('prog-agent')?.awaitingReply, false);
  await board.closeQuestion(q.id, 'resolved'); await board.refresh();
  assert.notEqual(board.card('prog-agent')?.why, 'replied');
  await board.seen('prog-agent'); assert.equal(board.card('prog-agent')?.dot, false);
  const customer = await api('/api/cards/customer-007/message', 'POST', { text: 'Any update?' });
  assert.equal(customer.status, 200); assert.equal(customer.data.awaitingReply, true);
  assert.match(await readFile(join(dir, 'delivered'), 'utf8'), /customer-007\|\[OWNER] Any update\?/);
  board.store.cards['customer-007'].lastSaid = 'Customer session replied.';
  tick(180001); await board.refresh();
  assert.notEqual(board.card('customer-007')?.why, 'replied'); assert.equal(board.card('customer-007')?.thread.at(-1)?.text, 'Customer session replied.');
  await board.patch('prog-related', { touches: ['server/src'] });
  await board.patch('prog-other', { touches: ['unrelated'] });
  const note = await board.note('Fix server', 'Full brief', 'work', 'prog-other');
  await board.patch(note.id, { touches: ['server/src/http.ts'] });
  const options = await api(`/api/cards/${note.id}/give-options`);
  assert.deepEqual(options.data.map((item: { cardId: string }) => item.cardId).slice(0, 2), ['prog-other', 'prog-related']);
  // Only a known creator is marked; the web preselects nothing otherwise.
  assert.deepEqual(options.data.filter((item: { creator: boolean }) => item.creator).map((item: { cardId: string }) => item.cardId), ['prog-other']);
  const given = await api(`/api/cards/${note.id}/give`, 'POST', { cardId: 'prog-agent' });
  assert.equal(given.status, 200); assert.equal(given.data.givenTo, 'prog-agent'); assert.ok(given.data.closedAt);
  assert.equal(board.card('prog-agent')?.awaitingReply, true);
  assert.deepEqual(board.card('prog-agent')?.thread.at(-1)?.from, 'owner');
  assert.equal(board.card('prog-agent')?.thread.at(-1)?.text, 'Tarea: Fix server');
  const pane = await tmux(config, ['capture-pane', '-p', '-t', '=prog-agent:']); assert.match(pane, /Tarea: Fix server/); assert.match(pane, /Full brief/);
});

test('pageCheck accepts a local pattern and rejects invalid regex', async () => {
  assert.throws(() => validate({ ...config, pageCheck: { pattern: '[' } }), /Invalid pageCheck/);
  const previous = config.pageCheck;
  const previousStatus = pageStatus; pageStatus = 404;
  config.pageCheck = { pattern: '^http://127\\.0\\.0\\.1:[0-9]+/w/[^/]+$' };
  try {
    const local = await board.ask('prog-agent', 'Local: http://127.0.0.1:4999/w/expired');
    await until(async () => { await board.refresh(); return board.card('prog-agent')?.questions.find(q => q.id === local.id)?.page?.state === 'expired'; });
    assert.deepEqual(board.card('prog-agent')?.questions.find(q => q.id === local.id)?.page, { state: 'expired' });
    await board.closeQuestion(local.id, 'done');
  } finally { config.pageCheck = previous; pageStatus = previousStatus; }
});

test('cardless questions answer through a live pane or message hook and retain an unavailable delivery', async () => {
  const put = async (id: string, session: string) => {
    board.store.questions[id] = { id, cardId: null, session, text: '¿Procedo?', askedAt: now.toISOString(), via: 'board', notifyError: 'silent migration' };
    await board.store.save(); await board.refresh();
    return board.state.inbox.find(item => item.id === id)?.questions[0];
  };
  await tmux(config, ['new-session', '-d', '-s', 'untracked', '-c', dir, 'exec sh']);
  try {
    assert.equal((await put('cardless-live', 'untracked'))?.answerable, true);
    assert.equal((await api('/api/questions/cardless-live/answer', 'POST', { text: 'Sí' })).status, 200);
    await until(async () => /Sobre «¿Procedo\?»: Sí/.test(await tmux(config, ['capture-pane', '-p', '-t', '=untracked:'])));
  } finally { await tmux(config, ['kill-session', '-t', '=untracked']); }
  assert.equal((await put('cardless-hook', 'absent-customer'))?.answerable, true);
  assert.equal((await api('/api/questions/cardless-hook/answer', 'POST', { text: 'Por hook' })).status, 200);
  await until(async () => /absent-customer\|\[OWNER] Sobre «¿Procedo\?»: Por hook/.test(await readFile(join(dir, 'delivered'), 'utf8').catch(() => '')));
  const hook = config.hooks!.messageSession; delete config.hooks!.messageSession;
  try {
    assert.equal((await put('cardless-dead', 'absent-session'))?.answerable, false);
    const refused = await api('/api/questions/cardless-dead/answer', 'POST', { text: 'Sí' });
    assert.deepEqual([refused.status, refused.data], [200, { ok: true }]);
    assert.equal(board.store.questions['cardless-dead'].closedAt, undefined);
    assert.equal(board.store.questions['cardless-dead'].pendingAnswer?.text, 'Sí');
  } finally { config.hooks!.messageSession = hook; }
});

test('give-options resolves a renamed creator and a routine session', async () => {
  const renamed = await board.note('Renamed owner', 'Work', 'work', 'old-creator');
  board.store.sessionAliases['old-creator'] = 'prog-agent';
  assert.deepEqual(board.giveOptions(renamed.id).filter(option => option.creator).map(option => option.cardId), ['prog-agent']);
  config.boards.push({ id: 'routine-board', name: 'Routines', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true });
  config.routines = [{ id: 'daily', name: 'Daily', cadence: 'daily', session: 'routine-daily', agent: 'fake', model: 'test' }];
  const home = join(dir, 'agent-8'); const fake = join(dir, 'fakeagent');
  await tmux(config, ['new-session', '-d', '-s', 'routine-daily', '-c', dir, `exec env FAKE_HOME='${home}' '${fake}' --model test`]);
  const routine = await board.note('Routine owner', 'Work', 'work', 'daily');
  await board.refresh();
  assert.deepEqual(board.giveOptions(routine.id).filter(option => option.creator).map(option => option.cardId), ['routine-daily']);
  await tmux(config, ['kill-session', '-t', '=routine-daily']);
  delete board.store.sessionAliases['old-creator']; delete config.routines; config.boards.pop();
});

test('an awaiting reply without a question does not enter Para ti', async () => {
  await board.seen('prog-agent');
  assert.equal(board.card('prog-agent')?.questions.length, 0);
  assert.equal(board.card('prog-agent')?.dot, false);
  await board.message('prog-agent', 'Please think about this.');
  assert.equal(board.card('prog-agent')?.questions.length, 0);
  assert.equal(board.card('prog-agent')?.dot, false);
  assert.equal(board.state.inbox.find(item => item.cardId === 'prog-agent'), undefined);
});

test('card clear leaves independently open questions and their notices in place', async () => {
  const log = join(dir, 'clear-source.log');
  const outside = join(dir, 'clear-outside.json');
  await writeFile(outside, JSON.stringify([{ id: 'clear-imported', session: 'customer-007', label: 'Customer', text: 'Still pending?', since: now.toISOString() }]));
  config.hooks!.externalAsks = await script('clear-outside-list', `cat '${outside}'`);
  config.hooks!.answerExternalAsk = await script('clear-outside-close', `printf '%s|%s|%s\n' "$1" "$2" "$3" >> '${log}'`);
  tick(61000); await board.refresh();
  const own = await board.ask('customer-007', 'Also pending?');
  board.store.questions[own.id].notifyId = 'still-live'; await board.store.save();
  assert.equal((await agent({ cmd: 'clear', args: { card: 'customer-007' } })).ok, true);
  assert.equal(board.store.questions['x:clear-imported'].closedAt, undefined);
  assert.equal(board.store.questions[own.id].closedAt, undefined);
  assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
  assert.equal(board.store.questions[own.id].notifyId, 'still-live');
  await board.closeQuestion('x:clear-imported', 'resolved'); await board.closeQuestion(own.id, 'resolved');
  delete config.hooks!.externalAsks;
});

test('an outside ask answered elsewhere leaves the board; Ya no aplica on one already answered outside closes it', async () => {
  const outside = join(dir, 'answered-outside.json');
  const asks = (ids: string[]) => writeFile(outside, JSON.stringify(ids.map(id => ({ id, session: 'customer-007', label: 'Customer', text: `${id}?`, since: now.toISOString() }))));
  await asks(['gone-a', 'gone-b', 'gone-c']);
  config.hooks!.externalAsks = await script('answered-outside-list', `cat '${outside}'`);
  // gone-b was answered outside meanwhile; gone-c's hook fails for another reason
  config.hooks!.answerExternalAsk = await script('answered-outside-close', 'if [ "$1" = gone-b ]; then echo "ask gone-b was already answered" >&2; exit 1; fi\nif [ "$1" = gone-c ]; then echo "disk full" >&2; exit 1; fi\nexit 0');
  tick(61000); await board.refresh();
  assert.deepEqual(['x:gone-a', 'x:gone-b', 'x:gone-c'].map(id => !!board.store.questions[id] && !board.store.questions[id].closedAt), [true, true, true]);
  await board.closeQuestion('x:gone-b', 'dismissed');
  assert.equal(board.store.questions['x:gone-b'].closeReason, 'dismissed');
  await assert.rejects(board.closeQuestion('x:gone-c', 'dismissed'), /disk full/);
  assert.equal(board.store.questions['x:gone-c'].closedAt, undefined);
  // a failed read of the outside list closes nothing
  config.hooks!.externalAsks = await script('answered-outside-broken', 'exit 1');
  tick(61000); await board.refresh();
  assert.equal(board.store.questions['x:gone-a'].closedAt, undefined);
  // gone-a was answered in its session: it left the outside list, so it leaves the board
  await asks(['gone-c']);
  config.hooks!.externalAsks = await script('answered-outside-list2', `cat '${outside}'`);
  config.hooks!.answerExternalAsk = await script('answered-outside-confirm', 'if [ "$1" = gone-a ] && [ "$FORJA_HOOK_DRY_RUN" = 1 ]; then echo "ask gone-a was already answered" >&2; exit 1; fi\nexit 0');
  tick(61000); await board.refresh();
  assert.equal(board.store.questions['x:gone-a'].closeReason, 'answered outside');
  assert.equal(board.store.questions['x:gone-c'].closedAt, undefined);
  assert.equal(board.state.inbox.flatMap(item => item.questions).some(q => q.id === 'x:gone-a' || q.id === 'x:gone-b'), false);
  config.hooks!.answerExternalAsk = await script('answered-outside-close-ok', 'exit 0');
  await board.closeQuestion('x:gone-c', 'resolved');
  delete config.hooks!.externalAsks;
});

test('first refresh imports pre-deploy questions silently, then a new ask notifies once', async () => {
  const log = join(dir, 'migration-notices.log');
  const pending = join(dir, 'migration-pending.jsonl');
  const outside = join(dir, 'migration-outside.json');
  const legacyTime = new Date(now.getTime() - 60000).toISOString();
  await writeFile(pending, JSON.stringify({ id: 'legacy-pending', session: 'prog-agent', text: 'Pending?', askedAt: legacyTime }) + '\n');
  await writeFile(outside, JSON.stringify([{ id: 'legacy-outside', session: 'customer-007', label: 'Customer', text: 'Outside?', since: legacyTime }]));
  const hooks = { ...config.hooks, notifyQuestion: await script('migration-notify', `printf '%s\n' "$1" >> '${log}'\nprintf '{"notifyId":"one"}'`), pendingQuestions: await script('migration-pending-hook', `cat '${pending}'`), externalAsks: await script('migration-outside-hook', `cat '${outside}'`) };
  const migrated = new Store(join(dir, 'migration-state.json'));
  migrated.cards['prog-agent'] = { ...board.store.cards['prog-agent'], question: { id: 'legacy-card', text: 'Card?', askedAt: legacyTime }, laterQuestions: [{ id: 'legacy-later', text: 'Later?', askedAt: legacyTime }] };
  migrated.questions['legacy-stored'] = { id: 'legacy-stored', cardId: 'prog-agent', session: 'prog-agent', text: 'Stored?', askedAt: legacyTime, via: 'board' };
  await migrated.save(); await migrated.load();
  const fresh = new BoardService({ ...config, hooks }, migrated, () => new Date(now));
  await fresh.refresh(); await fresh.pollQuestions(); await fresh.refresh();
  assert.deepEqual(['legacy-card', 'legacy-later', 'legacy-stored', 'legacy-pending', 'x:legacy-outside'].map(id => !!migrated.questions[id]), [true, true, true, true, true]);
  assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
  const asked = await fresh.ask('prog-agent', 'New after deploy?');
  tick(61000); await fresh.refresh();
  await until(async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length === 1);
  assert.equal(JSON.parse((await readFile(log, 'utf8')).trim()).id, asked.id);
  await fresh.refresh();
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
});

test('restart starts at most two notice hooks and retries an ambiguous send with the same id', async () => {
  const log = join(dir, 'restart-notices.log');
  const hooks = { ...config.hooks, notifyQuestion: await script('restart-notify', `printf 'start:%s\n' "$1" >> '${log}'\nsleep 0.3\nprintf 'end:%s\n' "$1" >> '${log}'\nprintf '{"notifyId":"sent"}'`) };
  const persisted = new Store(join(dir, 'restart-state.json'));
  for (let i = 0; i < 5; i++) persisted.questions[`retry-${i}`] = { id: `retry-${i}`, cardId: 'prog-agent', session: 'prog-agent', text: `Retry ${i}?`, askedAt: now.toISOString(), via: 'board', notifyAttempts: 1, notifyLastAttemptAt: new Date(now.getTime() - 600001).toISOString(), notifyError: 'notify failed' };
  await persisted.save(); await persisted.load();
  const restarted = new BoardService({ ...config, hooks }, persisted, () => new Date(now));
  await restarted.refresh();
  await until(() => Object.values(persisted.questions).every(q => q.notifyId === 'sent'));
  let active = 0, max = 0;
  for (const line of (await readFile(log, 'utf8')).trim().split('\n')) { active += line.startsWith('start:') ? 1 : -1; max = Math.max(max, active); }
  assert.equal(active, 0); assert.ok(max <= 2, `max notice hooks: ${max}`);
  const sent = join(dir, 'ambiguous-sent');
  hooks.notifyQuestion = await script('ambiguous-notify', `id=$(printf '%s' "$1" | cut -d '"' -f4)\nif [ ! -e '${sent}' ]; then printf '%s\n' "$id" > '${sent}'; exit 1; fi\nprintf '{"notifyId":"deduped"}'`);
  const q = await restarted.ask('prog-agent', 'Ambiguous?');
  tick(61000); await restarted.refresh();
  await until(() => persisted.questions[q.id].notifyError === 'notify failed');
  tick(600001);
  await until(async () => { await restarted.refresh(); return persisted.questions[q.id].notifyId === 'deduped'; });
  assert.equal(await readFile(sent, 'utf8'), `${q.id}\n`);
});

test('a second pane reply with the same sentence is a new reply', async () => {
  await board.message('prog-agent', 'First decision?');
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'same', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.awaitingReply === false; });
  assert.equal(board.card('prog-agent')?.lastSaid, 'Sí.');
  await board.seen('prog-agent');
  await board.message('prog-agent', 'Another decision?');
  assert.equal(board.card('prog-agent')?.awaitingReply, true);
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'start', 'Enter']);
  await until(async () => { await board.refresh(); return board.store.cards['prog-agent'].replyWorkSeen === true; });
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'same', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.awaitingReply === false; });
  assert.equal(board.card('prog-agent')?.thread.at(-1)?.text, 'Sí.');
});

test('Para ti ranks customer, decision, then notice; thread exposes its last three entries', async () => {
  await board.seen('prog-agent'); await board.seen('customer-007');
  const notice = await board.note('New notice');
  const decision = await board.ask('prog-related', 'Decide now?');
  const customer = await board.ask('customer-007', 'Customer asks?');
  const ids = board.state.inbox.filter(item => !item.old).map(item => item.cardId);
  assert.ok(ids.includes('customer-007') && ids.includes('prog-related'));
  assert.ok(!ids.includes(notice.id));
  assert.deepEqual(board.state.inbox.filter(item => !item.old).map(item => item.priority).slice(0, 2), ['decision', 'decision']);
  await board.closeQuestion(decision.id, 'resolved'); await board.closeQuestion(customer.id, 'resolved');
  for (const text of ['One', 'Two', 'Three', 'Four']) await board.message('prog-agent', text);
  assert.deepEqual(board.card('prog-agent')?.thread.map(entry => entry.text), ['Two', 'Three', 'Four']);
  assert.equal(board.card('prog-agent')?.awaitingReply, true);
});

test('a stopped program and an asleep customer wait for a new sentence after the owner writes', async () => {
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'quiet', 'Enter']);
  await board.refresh();
  await board.store.set({ ...board.store.cards['prog-agent'], lastSaid: 'Previous answer.' });
  await board.refresh();
  await board.message('prog-agent', 'What now?');
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'start', 'Enter']);
  await until(async () => { await board.refresh(); return board.store.cards['prog-agent'].replyWorkSeen === true; });
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'quiet', 'Enter']);
  await board.refresh();
  assert.equal(board.card('prog-agent')?.awaitingReply, true);
  assert.equal(board.card('prog-agent')?.thread.at(-1)?.from, 'owner');
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'stop', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.awaitingReply === false; });
  await board.store.set({ ...board.store.cards['customer-007'], lastSaid: 'Previous customer answer.' });
  await board.refresh();
  await board.message('customer-007', 'Any update?');
  tick(180001); await board.refresh();
  assert.equal(board.card('customer-007')?.awaitingReply, true);
  assert.equal(board.card('customer-007')?.thread.at(-1)?.from, 'owner');
  await board.store.set({ ...board.store.cards['customer-007'], lastSaid: 'New customer answer.' });
  await board.refresh();
  assert.equal(board.card('customer-007')?.thread.at(-1)?.text, 'New customer answer.');
});

test('an old open question takes priority over a fresh customer notice', async () => {
  const q = await board.ask('customer-007', 'Old decision?');
  board.store.questions[q.id].askedAt = new Date(now.getTime() - 8 * 86400000).toISOString();
  await board.store.save(); await board.seen('customer-007'); await board.refresh();
  await writeFile(join(dir, 'customers.json'), JSON.stringify({ members: ['customer-007'], sessions: { 'customer-007': { name: 'Customer', lastFrom: 'customer', lastAt: now.toISOString(), lastText: 'New message', waitingSince: now.toISOString() } } }));
  tick(11 * 60000); await board.refresh();
  const item = board.state.inbox.find(row => row.cardId === 'customer-007');
  assert.equal(board.card('customer-007')?.why, 'question');
  assert.equal(item?.old, undefined);
  assert.equal(item?.questions.find(question => question.id === q.id)?.old, true);
  await board.closeQuestion(q.id, 'resolved');
  await writeFile(join(dir, 'customers.json'), JSON.stringify({ members: ['customer-007'], sessions: {} }));
  tick(61000); await board.refresh();
});

test('a tmux caller can ask and close only on its own card', async () => {
  const sessionId = (await tmux(config, ['display-message', '-p', '-t', '=prog-agent:', '#{session_id}'])).trim();
  const caller = `private,1,${sessionId}`;
  const other = await board.ask('prog-related', 'Other decision?');
  assert.equal((await agent({ cmd: 'ask', session: caller, args: { card: 'prog-related', text: 'Wrong card?' } })).ok, false);
  assert.equal((await agent({ cmd: 'ask-close', session: caller, args: { questionId: other.id, reason: 'wrong card' } })).ok, false);
  assert.equal((await agent({ cmd: 'answer', session: caller, args: { questionId: other.id, text: 'Wrong answer' } })).ok, false);
  assert.equal(board.store.questions[other.id].closedAt, undefined);
  const own = await board.ask('prog-agent', 'Own decision?');
  assert.equal((await agent({ cmd: 'ask-close', session: caller, args: { questionId: own.id, reason: 'resolved' } })).ok, true);
  await board.closeQuestion(other.id, 'resolved');
});

test('ask --mine shows only open questions of the caller, including imported asks, newest first', async () => {
  const sessionId = (await tmux(config, ['display-message', '-p', '-t', '=prog-agent:', '#{session_id}'])).trim();
  const caller = `private,1,${sessionId}`;
  const older = await board.ask('prog-agent', 'Older?');
  tick(1000);
  const closed = await board.ask('prog-agent', 'Closed?');
  await board.closeQuestion(closed.id, 'answered elsewhere');
  tick(1000);
  const newer = await board.ask('prog-agent', 'Newer?');
  tick(1000);
  const multiline = await board.ask('prog-agent', 'One\ttwo\nthree?');
  const other = await board.ask('prog-related', 'Other?');
  const importedAt = new Date(now.getTime() + 1000).toISOString();
  board.store.questions['x:mine-import'] = { id: 'x:mine-import', cardId: null, session: 'prog-agent', text: 'Outside?', askedAt: importedAt, via: 'whatsapp', externalId: 'mine-import' };
  await board.store.save(); await board.refresh();
  try {
    const expected = [{ id: 'x:mine-import', askedAt: importedAt, text: 'Outside?' }, { id: multiline.id, askedAt: multiline.askedAt, text: 'One\ttwo\nthree?' }, { id: newer.id, askedAt: newer.askedAt, text: 'Newer?' }, { id: older.id, askedAt: older.askedAt, text: 'Older?' }];
    assert.deepEqual((await agent({ cmd: 'ask-mine', session: caller })).questions, expected);
    const cli = join(process.cwd(), '../cli/forja');
    const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket!, TMUX: caller };
    assert.equal((await exec(cli, ['ask', '--mine'], { env })).stdout, expected.map(q => `${q.id}\t${q.askedAt}\t${q.text.replace(/[\t\r\n\u2028\u2029]+/g, ' ')}\n`).join(''));
    assert.deepEqual(JSON.parse((await exec(cli, ['ask', '--mine', '--json'], { env })).stdout), expected);
    await assert.rejects(exec(cli, ['ask', '--mine', '--session', 'prog-agent'], { env }), /explicit card or session only outside tmux/);
    const outside = { ...env, TMUX: '' };
    await assert.rejects(exec(cli, ['ask', '--mine'], { env: outside }), /session required/);
    assert.deepEqual(JSON.parse((await exec(cli, ['ask', '--mine', '--session', 'prog-agent', '--json'], { env: outside })).stdout), expected);
    await board.closeQuestion(older.id, 'done'); await board.closeQuestion(newer.id, 'done'); await board.closeQuestion(multiline.id, 'done');
    delete board.store.questions['x:mine-import']; await board.store.save(); await board.refresh();
    assert.equal((await exec(cli, ['ask', '--mine', '--session', 'prog-agent'], { env: outside })).stdout, '');
  } finally {
    for (const id of [older.id, newer.id, multiline.id, other.id]) if (!board.store.questions[id]?.closedAt) await board.closeQuestion(id, 'cleanup');
    delete board.store.questions['x:mine-import']; await board.store.save(); await board.refresh();
  }
});

test('ask-mine reads stored questions within 50 ms during a 60-session refresh', async () => {
  const sessionId = (await tmux(config, ['display-message', '-p', '-t', '=prog-agent:', '#{session_id}'])).trim();
  const caller = `private,1,${sessionId}`;
  const extra = Array.from({ length: 57 }, (_, i) => `perf-${i}`);
  try {
    for (const name of extra) await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_HOME='${join(dir, 'agent-8')}' '${join(dir, 'fakeagent')}'`]);
    board.store.questions['perf-question'] = { id: 'perf-question', cardId: 'prog-agent', session: 'prog-agent', text: 'Answer?', askedAt: now.toISOString(), via: 'board', notifyError: 'silent migration' };
    await board.store.save();
    const pending = board.refresh();
    const start = performance.now();
    const response = await agent({ cmd: 'ask-mine', session: caller });
    const elapsed = performance.now() - start;
    console.log(`ASK_MINE_60_MS ${elapsed.toFixed(2)}`);
    assert.equal(response.ok, true);
    assert.ok(response.questions.some((q: { id: string }) => q.id === 'perf-question'));
    assert.ok(elapsed < 50, `ask-mine took ${elapsed.toFixed(2)} ms`);
    await pending;
  } finally {
    delete board.store.questions['perf-question']; await board.store.save();
    for (const name of extra) await tmux(config, ['kill-session', '-t', `=${name}:`]).catch(() => {});
  }
});

test('dismiss and session-close call the outside source hook with a close marker', async () => {
  const list = join(dir, 'close-outside.json');
  const log = join(dir, 'close-outside.log');
  await writeFile(list, JSON.stringify(['dismiss-me', 'session-close-me'].map(id => ({ id, session: 'customer-007', label: 'Customer', text: id, since: now.toISOString() }))));
  config.hooks!.externalAsks = await script('close-outside-list', `cat '${list}'`);
  config.hooks!.answerExternalAsk = await script('close-outside-hook', `printf '%s|%s|%s\n' "$1" "$2" "$3" >> '${log}'`);
  tick(61000); await board.refresh();
  assert.equal((await api('/api/questions/x:dismiss-me/dismiss', 'POST', {})).status, 200);
  assert.equal((await agent({ cmd: 'ask-close', args: { questionId: 'x:session-close-me', reason: 'no longer needed' } })).ok, true);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['dismiss-me|--close|dismissed', 'session-close-me|--close|no longer needed']);
  assert.ok(board.store.questions['x:dismiss-me'].closedAt && board.store.questions['x:session-close-me'].closedAt);
});

test('failed notices persist attempts, retry after ten minutes, and stop after three', async () => {
  const log = join(dir, 'retry-notices.log');
  config.hooks!.notifyQuestion = await script('retry-notice-fail', `printf 'attempt\n' >> '${log}'\nexit 1`);
  const q = await board.ask('prog-agent', 'Retry notice?');
  tick(61000); await board.refresh();
  await until(() => board.store.questions[q.id].notifyError === 'notify failed');
  assert.equal(board.store.questions[q.id].notifyAttempts, 1);
  tick(9 * 60000); await board.refresh();
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
  tick(60000); await board.refresh();
  await until(() => board.store.questions[q.id].notifyAttempts === 2 && board.store.questions[q.id].notifyError === 'notify failed');
  config.hooks!.notifyQuestion = await script('retry-notice-success', `printf '{"notifyId":"retried-notice"}'`);
  tick(10 * 60000); await board.refresh();
  await until(() => board.store.questions[q.id].notifyId === 'retried-notice');
  await board.closeQuestion(q.id, 'resolved');
  config.hooks!.notifyQuestion = await script('retry-notice-fail-again', `printf 'attempt\n' >> '${log}'\nexit 1`);
  const exhausted = await board.ask('prog-agent', 'Three attempts?');
  tick(61000); await board.refresh();
  await until(() => board.store.questions[exhausted.id].notifyAttempts === 1 && board.store.questions[exhausted.id].notifyError === 'notify failed');
  for (const count of [2, 3]) { tick(10 * 60000); await board.refresh(); await until(() => board.store.questions[exhausted.id].notifyAttempts === count && board.store.questions[exhausted.id].notifyError === 'notify failed'); }
  tick(10 * 60000); await board.refresh();
  assert.equal(board.store.questions[exhausted.id].notifyAttempts, 3);
  await board.closeQuestion(exhausted.id, 'resolved');
  const delayedLog = join(dir, 'delayed-notice.log');
  config.hooks!.notifyQuestion = await script('delayed-notice', `printf 'started\n' >> '${delayedLog}'\nsleep 1\nprintf 'sent\n' >> '${delayedLog}'\nprintf '{"notifyId":"too-late"}'`);
  const closed = await board.ask('prog-agent', 'Close before notice?');
  tick(61000); await board.refresh();
  await until(async () => (await readFile(delayedLog, 'utf8').catch(() => '')).includes('started'));
  await board.closeQuestion(closed.id, 'resolved');
  await sleep(1200);
  assert.equal((await readFile(delayedLog, 'utf8')).trim(), 'started');
  assert.equal(board.store.questions[closed.id].notifyId, undefined);
});

test('a page source replaced with a symlink during validation cannot expose the replacement', async () => {
  const source = join(dir, 'racy.html'); const backup = join(dir, 'racy-backup.html'); const privateFile = join(dir, 'private.html');
  await writeFile(source, '<h1>Public page</h1>'); await writeFile(privateFile, '<h1>Private content</h1>');
  const fsPromises = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const original = fsPromises.lstat;
  fsPromises.lstat = (async (...args: Parameters<typeof original>) => {
    const info = await original(...args);
    if (args[0] === source) { await rename(source, backup); await symlink(privateFile, source); }
    return info;
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    const result = await agent({ cmd: 'ask', args: { session: 'prog-agent', text: 'Racy page?', page: source } });
    assert.equal(result.ok, true);
    const page = await fetch(`${base}/pages/${result.questionId}`);
    const served = await page.text();
    assert.ok(served.includes(`window.location.replace('/#/pagina/${result.questionId}')`));
    assert.equal(served.replace(/<script>if\(window\.top===window\)[\s\S]*?<\/script>/, ''), `<h1>Public page</h1>${PAGE_COPY_SHIM}`);
    await board.closeQuestion(result.questionId, 'resolved');
  } finally { fsPromises.lstat = original; syncBuiltinESMExports(); }
});

test('ERP checks run behind the refresh with at most two requests in flight', async () => {
  const urls = ['slow-one', 'slow-two', 'slow-three'].map(name => `https://forge.example.com/w/${name}`);
  const questions: { id: string; page?: { state: string } }[] = [];
  for (const url of urls) {
    const q = await Promise.race([board.ask('prog-agent', url), sleep(1000).then(() => { throw new Error('refresh blocked on ERP'); })]);
    questions.push(q);
    assert.equal(q.page?.state, 'unknown');
  }
  assert.equal(checked.filter(url => url.includes('/slow-')).length, 2);
  slowPage.shift()!({ ok: true } as Response);
  await until(() => checked.filter(url => url.includes('/slow-')).length === 3);
  for (const resolve of slowPage.splice(0)) resolve({ ok: true } as Response);
  await until(async () => { await board.refresh(); return questions.every(q => board.card('prog-agent')?.questions.find(item => item.id === q.id)?.page?.state === 'live'); });
  for (const q of questions) await board.closeQuestion(q.id, 'resolved');
});

test('a program reply between polls is recognized from its new last sentence', async () => {
  await board.message('prog-agent', 'Quick answer?');
  await tmux(config, ['send-keys', '-t', '=prog-agent:', 'fast', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.thread.at(-1)?.text === 'Fast reply.'; });
  assert.equal(board.card('prog-agent')?.thread.at(-1)?.text, 'Fast reply.');
});

test('a stored page runs sandboxed: no same origin, no alias answer route, a null origin cannot answer', async () => {
  const html = join(dir, 'sandboxed.html'); await writeFile(html, '<h1>Sandboxed</h1>');
  const q = await board.ask('prog-agent', 'Sandboxed page?', undefined, undefined, html);
  const csp = (await fetch(`${base}/pages/${q.id}`)).headers.get('content-security-policy') || '';
  assert.match(csp, /(^|;\s*)sandbox\b/); assert.match(csp, /\ballow-scripts\b/); assert.doesNotMatch(csp, /allow-same-origin/);
  assert.match(csp, /frame-ancestors 'self'/); assert.match(csp, /fonts\.googleapis\.com/); assert.match(csp, /fonts\.gstatic\.com/);
  assert.equal((await api(`/pages/${q.id}/answers`, 'POST', { text: 'Alias' })).status, 404);
  // what a sandboxed page sends when it calls the API itself: an opaque origin
  const opaque = await fetch(`${base}/api/pages/${q.id}/answers`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }, body: JSON.stringify({ text: 'From the page' }) });
  assert.notEqual(opaque.status, 200);
  assert.equal(board.store.questions[q.id].closedAt, undefined);
  assert.ok(board.card('prog-agent')?.questions.some(item => item.id === q.id));
  await board.closeQuestion(q.id, 'resolved');
});

test('an open question survives a new tmux identity under the same name and is still answerable', async () => {
  const home = join(dir, 'agent-8'); const fake = join(dir, 'fakeagent'); const name = 'prog-reborn';
  const start = () => tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_HOME='${home}' '${fake}' --model test`]);
  await start();
  try {
    await until(async () => { await board.refresh(); return !!board.card(name); });
    const before = board.card(name)!;
    const q = await board.ask(name, 'Still open after waking?');
    await tmux(config, ['kill-session', '-t', `=${name}`]);
    await start();
    await until(async () => { await board.refresh(); const card = board.card(name); return !!card && card.sessionId !== before.sessionId && card.agent === 'fake' && card.agentState !== 'gone' && card.questions[0]?.answerable; });
    assert.ok(board.card(name)!.sessionCreated !== undefined);
    assert.equal(board.store.questions[q.id].closedAt, undefined);
    assert.deepEqual(board.card(name)?.questions.map(item => item.id), [q.id]);
    assert.equal(board.card(name)?.questions[0].answerable, true);
    assert.equal((await api(`/api/cards/${name}/answer`, 'POST', { questionId: q.id, text: 'Sí' })).status, 200);
    await until(() => !!board.store.questions[q.id].closedAt);
    await until(async () => /ECHO:\[OWNER] Sobre «Still open after waking\?»: Sí/.test(await tmux(config, ['capture-pane', '-p', '-t', `=${name}:`])));
  } finally { await tmux(config, ['kill-session', '-t', `=${name}`]).catch(() => {}); }
});

test('a silent moved ask keeps its old notice id: no new notice, and a reply to that notice closes and delivers', async () => {
  const log = join(dir, 'legacy-notify.log');
  const previous = config.hooks!.notifyQuestion;
  config.hooks!.notifyQuestion = await script('legacy-notify', `printf '%s\n' "$1" >> '${log}'\nprintf '{"notifyId":"fresh"}'`);
  try {
    const refused = await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Loud with old id?', notifyId: 'legacy-m0' } });
    assert.deepEqual([refused.ok, refused.error], [false, 'notifyId requires silent']);
    assert.equal((await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Bad id?', silent: true, notifyId: '' } })).ok, false);
    assert.equal((await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Long id?', silent: true, notifyId: 'x'.repeat(201) } })).ok, false);
    const moved = await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Moved with its notice?', askedAt: new Date(now.getTime() - 2 * 86400000).toISOString(), silent: true, notifyId: 'legacy-m1' } });
    assert.equal(moved.ok, true);
    assert.equal(board.store.questions[moved.questionId].notifyId, 'legacy-m1');
    tick(11 * 60000); await board.refresh(); await sleep(300);
    assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
    assert.equal((await agent({ cmd: 'answer', args: { notifyId: 'legacy-m1', text: 'Adelante' } })).ok, true);
    await until(() => !!board.store.questions[moved.questionId].closedAt);
    await until(async () => /ECHO:\[OWNER] Sobre «Moved with its notice\?»: Adelante/.test(await tmux(config, ['capture-pane', '-p', '-J', '-S', '-50', '-t', '=prog-agent:'])));
    assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
  } finally { config.hooks!.notifyQuestion = previous; }
});

test('a client that half-closes after its line still gets one answer (board and ask)', async () => {
  const halfClosed = (request: object) => new Promise<string>((resolve, reject) => {
    const connection = createConnection(config.agentSocket!); let output = '';
    connection.on('connect', () => { connection.write(JSON.stringify(request) + '\n'); connection.end(); });
    connection.on('data', data => output += data.toString());
    connection.on('close', () => resolve(output));
    connection.on('error', reject);
  });
  const boardLines = (await halfClosed({ cmd: 'board', session: '', pane: '', args: {} })).split('\n').filter(Boolean);
  assert.equal(boardLines.length, 1); assert.equal(JSON.parse(boardLines[0]).ok, true);
  const askLines = (await halfClosed({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Half closed?', silent: true } })).split('\n').filter(Boolean);
  assert.equal(askLines.length, 1); const asked = JSON.parse(askLines[0]);
  assert.equal(asked.ok, true); assert.ok(board.store.questions[asked.questionId]);
  await board.closeQuestion(asked.questionId, 'resolved');
});

test('a notice carries only an explicit question label', async () => {
  const log = join(dir, 'label-notices.log');
  const previous = config.hooks!.notifyQuestion;
  config.hooks!.notifyQuestion = await script('label-notify', `printf '%s\\n' "$1" >> '${log}'\nprintf '{"notifyId":"label-%s"}' "$(date +%s%N)"`);
  try {
    const plain = await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'No label given?' } });
    assert.equal(plain.ok, true);
    tick(61000); await board.refresh();
    await until(async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length === 1);
    const labeled = await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Label given?', label: 'Revisiones' } });
    tick(61000); await board.refresh();
    await until(async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length === 2);
    const sent = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const byId = (id: string) => sent.find(item => item.id === id);
    assert.equal(byId(plain.questionId).label, '');
    assert.equal(byId(labeled.questionId).label, 'Revisiones');
    assert.equal(board.store.questions[plain.questionId].label, undefined, 'the stored question keeps no invented label');
    for (const id of [plain.questionId, labeled.questionId]) await board.closeQuestion(id, 'resolved');
  } finally { config.hooks!.notifyQuestion = previous; }
});

test('ask warns once for a long or multi-paragraph context and stores the full text', async () => {
  const cli = join(process.cwd(), '../cli/forja');
  const genericConfig = join(dir, 'generic-cli-config.json');
  await writeFile(genericConfig, '{}');
  const env = { ...process.env, FORJA_CONFIG: genericConfig, FORJA_AGENT_SOCKET: config.agentSocket! };
  for (const context of ['A'.repeat(421), 'Primer párrafo.\n\nSegundo párrafo.']) {
    const result = await exec(cli, ['ask', '--session', 'prog-agent', '--context', context, '¿Lo hacemos?'], { env });
    assert.equal(result.stderr.split('The context is shortened to one paragraph; put details on the page.').length - 1, 1);
    const id = result.stdout.trim();
    assert.equal(board.store.questions[id]?.context, context);
    await board.closeQuestion(id, 'test cleanup');
  }
});

test('a moved ask with a legacyId is created once; a live notice id cannot be reused', async () => {
  const ask = (args: object) => agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', silent: true, ...args } });
  const moved = (legacyId: string) => Object.values(board.store.questions).filter(q => q.legacyId === legacyId);
  const loud = await agent({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Loud legacy?', legacyId: 'legacy-loud' } });
  assert.deepEqual([loud.ok, loud.error], [false, 'legacyId requires silent']);
  for (const legacyId of ['', 'x'.repeat(201), 7]) assert.equal((await ask({ text: 'Bad legacy?', legacyId })).ok, false);
  const first = await ask({ text: 'Moved once?', legacyId: 'legacy-a', notifyId: 'notice-a' });
  assert.equal(first.ok, true);
  const again = await ask({ text: 'Moved once?', legacyId: 'legacy-a', notifyId: 'notice-a' });
  assert.deepEqual([again.ok, again.questionId], [true, first.questionId]);
  assert.equal(moved('legacy-a').length, 1);
  assert.equal(board.store.questions[first.questionId].legacyId, 'legacy-a');
  // another moved question cannot take a notice id that an open question holds
  const taken = await ask({ text: 'Same notice?', legacyId: 'legacy-b', notifyId: 'notice-a' });
  assert.deepEqual([taken.ok, taken.error], [false, 'notifyId in use']);
  assert.deepEqual([(await ask({ text: 'Same notice, no legacy?', notifyId: 'notice-a' })).error], ['notifyId in use']);
  assert.equal(moved('legacy-b').length, 0);
  // a reply to that notice closes exactly the one question; a rerun after that still creates nothing
  assert.equal((await agent({ cmd: 'answer', args: { notifyId: 'notice-a', text: 'Hecho' } })).ok, true);
  await until(() => !!board.store.questions[first.questionId].closedAt);
  const afterClose = await ask({ text: 'Moved once?', legacyId: 'legacy-a', notifyId: 'notice-a' });
  assert.deepEqual([afterClose.ok, afterClose.questionId], [true, first.questionId]);
  assert.equal(moved('legacy-a').length, 1);
  // once that question is closed its notice id is free for another moved question
  const reused = await ask({ text: 'Notice free now?', legacyId: 'legacy-c', notifyId: 'notice-a' });
  assert.equal(reused.ok, true);
  await board.closeQuestion(reused.questionId, 'resolved');
});

test('a moved ask of an asleep or gone session is kept by session name; a normal ask there is still refused', async () => {
  const ask = (args: object) => agent({ cmd: 'ask', session: '', pane: '', args: { session: 'customer-012', ...args } });
  const normal = await ask({ text: '¿Despierta?' });
  assert.deepEqual([normal.ok, normal.error], [false, 'session not running']);
  const first = await ask({ text: '¿Movida dormida?', silent: true, legacyId: 'legacy-asleep', notifyId: 'notice-asleep', askedAt: new Date(now.getTime() - 86400000).toISOString() });
  assert.equal(first.ok, true, first.error);
  const stored = board.store.questions[first.questionId];
  assert.deepEqual([stored.cardId, stored.session, stored.legacyId], [null, 'customer-012', 'legacy-asleep']);
  assert.equal((await ask({ text: '¿Movida dormida?', silent: true, legacyId: 'legacy-asleep', notifyId: 'notice-asleep' })).questionId, first.questionId);
  await board.refresh();
  assert.ok(board.state.inbox.some(item => item.cardId === null && item.questions.some(q => q.id === first.questionId)));
  await board.closeQuestion(first.questionId, 'resolved');
});

test('one connection carries one request: a second line in a later chunk is ignored', async () => {
  const before = Object.values(board.store.questions).filter(q => /^Chunked (one|two)\?$/.test(q.text)).length;
  const output = await new Promise<string>((resolve, reject) => {
    const connection = createConnection(config.agentSocket!); let text = '';
    connection.on('connect', async () => {
      connection.write(JSON.stringify({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Chunked one?', silent: true } }) + '\n');
      await sleep(50);
      connection.write(JSON.stringify({ cmd: 'ask', session: '', pane: '', args: { session: 'prog-agent', text: 'Chunked two?', silent: true } }) + '\n');
      connection.end();
    });
    connection.on('data', data => text += data.toString());
    connection.on('close', () => resolve(text));
    connection.on('error', reject);
  });
  await sleep(300);
  const created = Object.values(board.store.questions).filter(q => /^Chunked (one|two)\?$/.test(q.text));
  assert.equal(created.length - before, 1);
  assert.equal(created[0].text, 'Chunked one?');
  const lines = output.split('\n').filter(Boolean); assert.equal(lines.length, 1); assert.equal(JSON.parse(lines[0]).ok, true);
  for (const q of created) await board.closeQuestion(q.id, 'resolved');
});

test('ask-close from outside tmux retires an imported outside ask through its hook, once', async () => {
  const list = join(dir, 'retire-outside.json'); const log = join(dir, 'retire-outside.log');
  await writeFile(list, JSON.stringify([{ id: 'retire-me', session: 'customer-007', label: 'Customer', text: 'Imported copy?', since: now.toISOString() }]));
  config.hooks!.externalAsks = await script('retire-outside-list', `cat '${list}'`);
  config.hooks!.answerExternalAsk = await script('retire-outside-hook', `printf '%s|%s|%s\\n' "$1" "$2" "$3" >> '${log}'`);
  try {
    tick(61000); await board.refresh();
    assert.ok(board.card('customer-007')?.questions.some(q => q.id === 'x:retire-me'));
    const closed = await agent({ cmd: 'ask-close', session: '', pane: '', args: { questionId: 'x:retire-me', reason: 'moved to Forja' } });
    assert.equal(closed.ok, true);
    assert.ok(board.store.questions['x:retire-me'].closedAt);
    tick(61000); await board.refresh();
    assert.ok(!board.card('customer-007')?.questions.some(q => q.id === 'x:retire-me'), 'not imported again');
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['retire-me|--close|moved to Forja']);
    assert.equal((await agent({ cmd: 'ask-close', session: '', pane: '', args: { questionId: 'x:retire-me', reason: 'again' } })).ok, false);
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['retire-me|--close|moved to Forja']);
  } finally { delete config.hooks!.externalAsks; }
});

test('card done tells an asleep customer that asked, through the customer hook', async () => {
  await board.store.set({ ...(board.store.cards['prog-other'] || board.card('prog-other')!), pending: [{ noteId: 'n-asleep', title: 'Carousel', at: new Date(Date.parse(board.state.now) - 3600000).toISOString(), by: 'customer-007' }], delivery: null } as any);
  await board.deliver('prog-other', 'Carousel in production', 'https://example.com/carousel');
  await until(async () => (await readFile(join(dir, 'delivered'), 'utf8').catch(() => '')).includes('customer-007|[FORGE] prog-other terminó lo que pediste: Carousel in production Resultado: https://example.com/carousel'));
});
