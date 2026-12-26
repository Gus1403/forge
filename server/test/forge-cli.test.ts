import { createServer } from 'node:net';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { validate, type Config } from '../src/config.js';
import { createSession } from '../src/sessions.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { enqueuePane, paneScreen, tmux } from '../src/tmux.js';

process.env.FORJA_TMUX_SOCKET = `forja-test-cli-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const exec = promisify(execFile);
const root = join(import.meta.dirname, '../..');
let dir: string, config: Config, board: BoardService, socket: Awaited<ReturnType<typeof startAgentSocket>>;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function cli(binary: 'forge' | 'forja', args: string[], sender?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_STRICT: '1' };
  delete env.TMUX; delete env.TMUX_PANE;
  if (sender) env.TMUX = (await tmux(config, ['display-message', '-p', '-t', `=${sender}:`, '#{socket_path},#{pid},#{session_id}'])).trim();
  try { const result = await exec(process.execPath, [join(root, 'cli', binary), ...args], { env }); return { code: 0, out: result.stdout.trim(), err: result.stderr.trim() }; }
  catch (error) { const e = error as Error & { code?: number; stdout?: string; stderr?: string }; return { code: e.code || 1, out: e.stdout?.trim() || '', err: e.stderr?.trim() || '' }; }
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-new-cli-'));
  for (const kind of ['claude', 'codex']) {
    await mkdir(join(dir, `.${kind}`), { recursive: true });
    const script = join(dir, `fake${kind}`);
    await writeFile(script, `#!${process.execPath}\n${await readFile(join(import.meta.dirname, 'fixtures/fake-switch.mjs'), 'utf8')}`);
    await chmod(script, 0o755);
  }
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Programas', columns: ['You', 'Working', 'Rest', 'Archive'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
    agents: Object.fromEntries(['claude', 'codex'].map(kind => [kind, { label: kind, process: `fake${kind}`, models: [`${kind}-test`], homesGlob: join(dir, `.${kind}`), homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: `env FAKE_KIND=${kind} FAKE_LOG='${join(dir, `${kind}.log`)}' '${join(dir, `fake${kind}`)}' --model {model}`, resume: `env FAKE_KIND=${kind} FAKE_LOG='${join(dir, `${kind}.log`)}' '${join(dir, `fake${kind}`)}' --resume {id} --model {model}`, readyPattern: 'READY' }])),
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock') });
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store); await board.refresh();
  await createSession(board, { name: 'actor', task: 'Owner starts actor', agent: 'claude', model: 'claude-test', account: 'auto' });
  await createSession(board, { name: 'costs', task: 'Owner asks about costs', agent: 'claude', model: 'claude-test', account: 'auto' });
  await createSession(board, { name: 'costs-two', task: 'Another costs topic', agent: 'claude', model: 'claude-test', account: 'auto' });
  await board.patch('costs', { name: 'Cóstos', work: 'Review billing totals' });
  await board.patch('costs-two', { name: 'Costs north' });
  socket = await startAgentSocket(board);
});
after(async () => {
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('help comes from the noun/verb table', async () => {
  const top = await cli('forge', ['--help']);
  const threads = await cli('forge', ['thread', '--help']);
  const folders = await cli('forge', ['folder', '--help']);
  assert.equal(top.code, 0); assert.equal(threads.code, 0); assert.equal(folders.code, 0);
  for (const noun of ['thread', 'folder', 'automation', 'ask', 'questions', 'answer', 'page', 'account']) assert.match(top.out, new RegExp(noun));
  assert.match(folders.out, /list, mode/);
  for (const verb of ['list', 'find', 'show', 'read', 'send', 'new', 'rename', 'pin', 'move', 'archive', 'reopen', 'delete', 'switch', 'wake', 'note', 'done']) assert.match(threads.out, new RegExp(`\\b${verb}\\b`));
});

test('folder list reports counts and mode changes through the agent socket', async () => {
  const listed = await cli('forge', ['folder', 'list', '--json']);
  assert.equal(listed.code, 0, listed.err);
  const folder = JSON.parse(listed.out)[0];
  assert.deepEqual(Object.keys(folder), ['id', 'name', 'mode', 'counts']);
  assert.equal(folder.id, 'work'); assert.equal(folder.name, 'Programas');
  assert.equal(folder.mode, 'priority'); assert.ok(folder.counts.active >= 3);
  const changed = await cli('forge', ['folder', 'mode', 'programas', 'manual', '--json']);
  assert.equal(changed.code, 0, changed.err);
  assert.equal(JSON.parse(changed.out).mode, 'manual');
  assert.equal(board.store.listModes.work, 'manual');
  const plain = await cli('forge', ['folder', 'list']);
  assert.match(plain.out, /^work\tProgramas\tmanual\t\d+\t\d+\t\d+$/);
  const back = await cli('forge', ['folder', 'mode', 'work', 'priority', '--json']);
  assert.equal(back.code, 0, back.err); assert.equal(JSON.parse(back.out).mode, 'priority');
  assert.equal(board.store.listModes.work, undefined);
  const invalid = await cli('forge', ['folder', 'mode', 'work', 'random']); assert.notEqual(invalid.code, 0);
  const missing = await cli('forge', ['folder', 'mode', 'missing', 'manual']); assert.notEqual(missing.code, 0);
});

test('references resolve exact id, accent/case display name, work note and unique fuzzy; ambiguity and miss have distinct exits', async () => {
  board.card('costs')!.customer = { name: 'Parser Example', lastFrom: 'customer', lastAt: new Date().toISOString(), lastText: 'Hello' };
  const id = await cli('forge', ['thread', 'find', 'costs', '--json']); assert.equal(id.code, 0); assert.equal(JSON.parse(id.out)[0].id, 'costs');
  const name = await cli('forge', ['thread', 'show', 'COSTOS', '--json']); assert.equal(name.code, 0); assert.equal(JSON.parse(name.out).id, 'costs');
  const work = await cli('forge', ['thread', 'find', 'billing totals', '--json']); assert.equal(work.code, 0); assert.equal(JSON.parse(work.out)[0].id, 'costs');
  const fuzzy = await cli('forge', ['thread', 'find', 'north', '--json']); assert.equal(fuzzy.code, 0); assert.equal(JSON.parse(fuzzy.out)[0].id, 'costs-two');
  const customer = await cli('forge', ['thread', 'find', 'Parser Example', '--json']); assert.equal(customer.code, 0); assert.equal(JSON.parse(customer.out)[0].id, 'costs');
  const ambiguous = await cli('forge', ['thread', 'show', 'cost', '--json']); assert.equal(ambiguous.code, 3); assert.equal(JSON.parse(ambiguous.out).candidates.length, 2);
  const none = await cli('forge', ['thread', 'show', 'no such topic', '--json']); assert.equal(none.code, 4);
});

test('read spans Claude, Codex, sleep and harness segments with bounded redacted output', async () => {
  await createSession(board, { name: 'codex-topic', task: 'Codex first turn', agent: 'codex', model: 'codex-test', account: 'auto' });
  const codex = await cli('forge', ['thread', 'read', 'codex-topic', '--json']);
  assert.equal(codex.code, 0, codex.err); assert.match(JSON.parse(codex.out).text, /Codex first turn/);
  await tmux(config, ['kill-session', '-t', '=codex-topic']);
  await board.store.set({ ...board.store.cards['codex-topic'], sleptAt: new Date().toISOString() }); await board.refresh();
  assert.equal(board.card('codex-topic')?.asleep, true);
  const asleepList = await cli('forge', ['thread', 'list', '--state', 'asleep', '--json']); assert.ok(JSON.parse(asleepList.out).some((row: any) => row.id === 'codex-topic'));
  const asleep = await cli('forge', ['thread', 'read', 'codex-topic', '--json']);
  assert.equal(asleep.code, 0, asleep.err); assert.match(JSON.parse(asleep.out).text, /Codex first turn/);
  const old = await cli('forge', ['thread', 'read', 'costs', '--since', '2100-01-01T00:00:00Z', '--json']);
  assert.equal(old.code, 0, old.err); assert.equal(JSON.parse(old.out).text, '');
  const bounded = await cli('forge', ['thread', 'read', 'costs', '--full', '--max-bytes', '1', '--json']);
  assert.equal(bounded.code, 0, bounded.err); assert.equal(JSON.parse(bounded.out).truncated, true); assert.match(JSON.parse(bounded.out).notice, /max-bytes/);
  await board.switchHarness('costs', 'codex', 'codex-test');
  const afterSwitch = await cli('forge', ['thread', 'send', 'costs', 'Codex continuation', '--json'], 'actor'); assert.equal(afterSwitch.code, 0, afterSwitch.err);
  const switched = await cli('forge', ['thread', 'read', 'costs', '--full', '--json']);
  assert.equal(switched.code, 0, switched.err); assert.match(JSON.parse(switched.out).text, /Owner asks about costs/); assert.match(JSON.parse(switched.out).text, /Codex continuation/);
  assert.ok(board.card('costs')?.segments?.some(segment => segment.agent === 'claude'));
  const segment = board.card('costs')!.segments![0];
  const extra = Array.from({ length: 55 }, (_, i) => {
    const at = new Date(Date.now() - (55 - i) * 1000).toISOString();
    return JSON.stringify({ type: 'user', uuid: `older-${i}`, timestamp: at, message: { content: `Older turn ${i}` } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: `older-answer-${i}`, timestamp: at, message: { content: [{ type: 'text', text: 'Ready' }] } }) + '\n';
  }).join('');
  await appendFile(join(segment.home, 'projects', 'test', `${segment.id}.jsonl`), extra);
  const last = await cli('forge', ['thread', 'read', 'costs', '--last', '50', '--json']); assert.equal(last.code, 0, last.err); assert.equal(JSON.parse(last.out).turns, 50); assert.equal(JSON.parse(last.out).truncated, true);
  const wakeSend = await cli('forge', ['thread', 'send', 'codex-topic', 'Resume work', '--wake', '--json'], 'actor');
  assert.equal(wakeSend.code, 0, wakeSend.err);
});

test('list state, show, read, send and legacy rename all cross the real socket', async () => {
  const list = await cli('forge', ['thread', 'list', '--json']); assert.equal(list.code, 0); assert.ok(JSON.parse(list.out).some((row: any) => row.id === 'costs'));
  const show = await cli('forge', ['thread', 'show', 'costs', '--json']); assert.equal(JSON.parse(show.out).work, 'Review billing totals');
  const read = await cli('forge', ['thread', 'read', 'costs', '--last', '1', '--json']); assert.equal(read.code, 0, read.err); assert.match(JSON.parse(read.out).text, /Codex continuation/);
  const sent = await cli('forge', ['thread', 'send', 'costs-two', 'Please check this', '--json'], 'actor'); assert.equal(sent.code, 0, sent.err);
  const end = Date.now() + 5000; let log = '';
  while (Date.now() < end) { log = await readFile(join(dir, 'claude.log'), 'utf8'); if (log.includes('Please check this')) break; await wait(50); }
  assert.match(log, /\[de actor \(actor\)\] Please check this/);
  const messageFile = join(dir, 'message.txt'); await writeFile(messageFile, 'Please check file');
  const fromFile = await cli('forge', ['thread', 'send', 'costs-two', '--from-file', messageFile, '--json'], 'actor'); assert.equal(fromFile.code, 0, fromFile.err);
  assert.match(await readFile(join(dir, 'claude.log'), 'utf8'), /Please check file/);
  const secret = await cli('forge', ['thread', 'send', 'costs-two', 'Contact alice@example.com', '--json'], 'actor'); assert.equal(secret.code, 0, secret.err);
  const redacted = await cli('forge', ['thread', 'read', 'costs-two', '--last', '1', '--json']); assert.equal(redacted.code, 0, redacted.err);
  assert.doesNotMatch(JSON.parse(redacted.out).text, /alice@example.com/);
  const old = await cli('forja', ['card', 'rename', 'One', '--card', 'costs'], 'actor');
  const modern = await cli('forge', ['thread', 'rename', 'costs', 'One'], 'actor');
  assert.equal(old.code, 0); assert.equal(modern.code, 0);
  assert.equal(JSON.parse(old.out).name, JSON.parse(modern.out).name);
  const archived = await cli('forge', ['thread', 'archive', 'costs-two', '--json']); assert.equal(archived.code, 0, archived.err);
  const filtered = await cli('forge', ['thread', 'list', '--state', 'archived', '--json']); assert.ok(JSON.parse(filtered.out).some((row: any) => row.id === 'costs-two'));
  const archivedRead = await cli('forge', ['thread', 'read', 'costs-two', '--json']); assert.equal(archivedRead.code, 0, archivedRead.err); assert.match(JSON.parse(archivedRead.out).text, /Please check this/);
});

test('the name the owner reads wins over partial matches and archived threads', async () => {
  const { findThreads, resolveThread } = await import('../src/forge-threads.js');
  const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'session', session: id, title: id, work: '', lastSaid: '', questions: [], ...extra });
  const board = { state: { cards: [card('prog-costos'), card('prog-ayuda-y-docs-costos-de-meta-iguales', { closedAt: '2026-11-01T00:00:00Z' }), card('prog-campanas', { work: 'revisa costos de anuncios' }), card('prog-cobranza'), card('example-host', { name: 'King', lastSaid: 'los costos bajaron' })], boards: [] }, card(id: string) { return this.state.cards.find((c: any) => c.id === id); } } as any;
  assert.equal(resolveThread(board, 'Costos').id, 'prog-costos');
  assert.equal(findThreads(board, 'costos')[0].id, 'prog-costos');
  assert.equal(resolveThread(board, 'king').id, 'example-host');
  assert.throws(() => resolveThread(board, 'co'), /ambiguous/);
});

test('a technical id that is another thread\'s name is ambiguous, never a guess', async () => {
  const { resolveThread } = await import('../src/forge-threads.js');
  const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'session', session: id, title: id, work: '', lastSaid: '', questions: [], ...extra });
  const cards = [card('example-host', { name: 'customer-042' }), card('speedrun-application', { name: 'example-host' })];
  const board = { state: { cards }, card: (id: string) => cards.find(item => item.id === id) } as never;
  assert.throws(() => resolveThread(board, 'example-host'), /ambiguous/);
  assert.equal(resolveThread(board, 'speedrun-application').id, 'speedrun-application');
  assert.equal(resolveThread(board, 'customer-042').id, 'example-host');
  assert.equal(resolveThread(board, undefined, 'example-host').id, 'example-host');
  // a readable name still wins over a partial technical id
  const more = [card('routine-seo', { name: 'SEO diario' }), card('seo-geo-coordinator', { name: 'shell-1' })];
  assert.equal(resolveThread({ state: { cards: more }, card: (id: string) => more.find(item => item.id === id) } as never, 'seo').id, 'routine-seo');
});

for (const kind of ['claude', 'codex']) {
  for (const mode of ['idle', 'busy', 'asleep', 'limit', 'scrollback', 'exit', 'placeholder', 'delayed', 'shell']) test(`terminal delivery ${kind} ${mode}`, async t => {
    const id = 'box-' + kind + '-' + mode, key = 'sample-key';
    const home = join(dir, '.' + kind), agent = config.agents[kind];
    const command = (path: string, flags: string) => `exec env ${agent.homeEnv}='${path}' ${flags} ${agent.launch.replace('{model}', kind + '-test')}`;
    const limited = ['limit', 'scrollback', 'exit', 'placeholder', 'delayed', 'shell'].includes(mode);
    const flags = mode === 'busy' ? 'FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1' : limited ? 'FAKE_WALL=1' : '';
    await tmux(config, ['new-session', '-d', '-s', id, '-c', dir, command(home, flags)]);
    t.after(async () => { await tmux(config, ['kill-session', '-t', '=' + id]).catch(() => {}); });
    await t.waitFor(async () => {
      await board.refresh();
      assert.equal(board.card(id)?.agent, kind);
      assert.ok(board.store.cards[id].resumeId);
      assert.ok(board.conversationSource(id)?.pid);
    }, { timeout: 5000 });
    const native = board.store.cards[id].resumeId!;
    if (mode === 'asleep') {
      await tmux(config, ['kill-session', '-t', '=' + id]);
      await board.store.set({ ...board.store.cards[id], sleptAt: new Date().toISOString() });
      await board.refresh();
      assert.ok(board.card(id)?.asleep);
    }
    const send = () => cli('forge', ['thread', 'send', id, id, '--key', key, '--json'], 'actor');
    const status = () => cli('forge', ['thread', 'status', id, '--key', key, '--json'], 'actor');
    const subscription = limited && t.mock.method(board, 'subscribe');
    if (limited) {
      await t.waitFor(async () => assert.match(await paneScreen(config, board.pane(id)!.id), /hit your (usage )?limit/));
      const previous = process.env.FORJA_DRAFT_WAIT_MS;
      process.env.FORJA_DRAFT_WAIT_MS = '4000';
      t.after(() => {
        if (previous === undefined) delete process.env.FORJA_DRAFT_WAIT_MS;
        else process.env.FORJA_DRAFT_WAIT_MS = previous;
      });
    }
    const log = join(dir, kind + '.log');
    const before = (await readFile(log, 'utf8').catch(() => '')).length;
    const wake = t.mock.method(board, 'wakeReady');
    const pending = send();
    if (subscription) await t.waitFor(() => assert.ok(subscription.mock.callCount()), { timeout: 5000 });
    if (mode === 'exit') {
      await tmux(config, ['kill-session', '-t', '=' + id]);
      // A send may also be the first observer of the exit.
      if (kind === 'claude') {
        await board.refresh();
        assert.equal(board.card(id)?.agentState, 'gone');
      }
    } else if (['placeholder', 'delayed', 'shell'].includes(mode)) {
      const pane = board.pane(id)!.id;
      await tmux(config, ['respawn-pane', '-k', '-t', pane, mode === 'placeholder' ? 'exec sleep 30' : 'exec bash --norc -i']);
      if (mode === 'placeholder') {
        // Keep the mover's placeholder past the grace period, then let it resume.
        await wait(2200);
        const screen = await paneScreen(config, pane);
        await tmux(config, ['respawn-pane', '-k', '-t', pane, command(home, '') + ' --resume ' + native]);
        await t.waitFor(async () => { await board.refresh(); assert.ok(board.conversationSource(id)?.pid); });
        await pending;
        assert.doesNotMatch(screen, /exec env/);
        assert.equal(wake.mock.callCount(), 0);
      } else if (mode === 'delayed') {
        // Another process takes the shell while Claude picks an account or Codex waits in the pane queue.
        const marker = join(dir, 'picking'), chooser = join(dir, 'choose');
        const hooks = config.hooks;
        await writeFile(chooser, `#!/bin/sh\n: > '${marker}'\nsleep 0.5\necho '${home}'\n`, { mode: 0o755 });
        config.hooks = { pickAccount: chooser };
        let release!: () => void;
        const held = enqueuePane(pane, () => new Promise<void>(resolve => { release = resolve; }));
        try {
          await t.waitFor(async () => {
            assert.ok(wake.mock.callCount());
            if (kind === 'claude') await readFile(marker);
          }, { timeout: 5000 });
          await tmux(config, ['respawn-pane', '-k', '-t', pane, command(home, '') + ' --resume ' + native]);
          await t.waitFor(async () => assert.match(await paneScreen(config, pane), /READY/));
        } finally { release(); await held; config.hooks = hooks; }
      }
    } else if (limited) {
      // The terminal account mover replaces the process in the same pane.
      const waiting = await t.waitFor(async () => {
        const response = await status();
        if (response.err === 'unknown thread verb') return response;
        assert.equal(response.code, 0);
        return response;
      }, { timeout: 2500 });
      assert.equal(waiting.code, 0, waiting.err);
      const next = join(dir, '.' + kind + '-' + mode);
      await mkdir(next);
      assert.ok(!(await readFile(join(dir, kind + '.log'), 'utf8').catch(() => '')).includes(id));
      await tmux(config, ['respawn-pane', '-k', '-t', board.pane(id)!.id, command(next, mode === 'scrollback' ? 'FAKE_WALL=1' : '') + ' --resume ' + native]);
      if (mode === 'scrollback') await t.waitFor(async () => assert.match(await paneScreen(config, board.pane(id)!.id), /hit your (usage )?limit/));
      await t.waitFor(async () => { await board.refresh(); assert.equal(board.conversationSource(id)?.home, next); });
    }
    const sent = await pending;
    if (mode === 'delayed') assert.doesNotMatch((await readFile(log, 'utf8')).slice(before), /exec env/);
    assert.equal(sent.code, 0, sent.err || sent.out);
    assert.equal((await send()).code, 0);
    const lines = (await readFile(join(dir, kind + '.log'), 'utf8')).split('\n').filter(line => line.endsWith(' ' + id));
    assert.deepEqual(lines, ['[de actor (actor)] ' + id]);
    const receipt = await status();
    assert.equal(receipt.code, 0, receipt.err);
    assert.equal(JSON.parse(receipt.out).state, mode === 'busy' ? 'received' : 'done');
    assert.equal(board.store.cards[id].resumeId, native);
  });
}

test('thread sends through an old limit line with an empty composer', async t => {
  const id = 'old-wall', agent = config.agents.claude;
  const previous = process.env.FORJA_DRAFT_WAIT_MS;
  process.env.FORJA_DRAFT_WAIT_MS = '3000';
  t.after(async () => {
    if (previous === undefined) delete process.env.FORJA_DRAFT_WAIT_MS;
    else process.env.FORJA_DRAFT_WAIT_MS = previous;
    await tmux(config, ['kill-session', '-t', '=' + id]).catch(() => {});
  });
  const command = "exec env CLAUDE_CONFIG_DIR='" + join(dir, '.claude') + "' FAKE_WALL=1 " + agent.launch.replace('{model}', 'claude-test');
  await tmux(config, ['new-session', '-d', '-s', id, '-c', dir, command]);
  await t.waitFor(async () => {
    await board.refresh();
    assert.ok(board.conversationSource(id)?.id);
    assert.match(await paneScreen(config, board.pane(id)!.id), /hit your limit/);
  }, { timeout: 5000 });
  const result = await cli('forge', ['thread', 'send', id, 'after reset', '--json'], 'actor');
  assert.equal(result.code, 0, result.out || result.err);
  assert.match(await readFile(join(dir, 'claude.log'), 'utf8'), /after reset/);
});

test('thread reports the generated key and status command on remote abort', async t => {
  const saved = config.agentSocket;
  const path = join(dir, 'remote.sock');
  let key = '';
  const remote = createServer(socket => socket.once('data', data => {
    key = JSON.parse(data.toString()).args.key;
    socket.end(JSON.stringify({ ok: false, error: 'The operation was aborted' }) + '\n');
  }));
  await new Promise<void>(resolve => remote.listen(path, resolve));
  t.after(() => { config.agentSocket = saved; remote.close(); });
  config.agentSocket = path;
  const sent = await cli('forge', ['thread', 'send', 'remote-sample', 'check this', '--json']);
  assert.equal(sent.code, 1);
  assert.match(sent.err, /operation was aborted/);
  assert.ok(key && sent.err.includes('forge thread status remote-sample --key ' + key), sent.err);
});
