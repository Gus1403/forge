// Forge speed bench (docs/runbook-speed-bench.md). Run from server/: `node --import tsx scripts/speed-bench.mjs [--ref <git ref>]`.
// Without --ref it measures this working tree; with --ref it measures that commit's server (for a before/after pair under
// the same host load). It never writes to the live state, the live tmux server or a live session:
// - phase 1 reads a private copy of the live state (pending answers, pending harness settings and deferred switches
//   removed, so nothing is typed into a live pane), lists live panes and processes read-only, and serves that copy on
//   127.0.0.1:<port> with hooks, cleanup, sleeper, waker, automations and naming off; it mutates only the copy;
// - phase 2 wakes a fake Claude on a private tmux socket, once on an idle board and once while a board pass as long as
//   phase 1's refresh is in flight (what a wake on the live board meets).
// It prints one `BENCH_RESULT {json}` line and deletes its temporary directory (it holds a copy of live state).
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback; };
const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(arg('port', '4797'));
const ref = arg('ref', '');
const work = await mkdtemp(join(tmpdir(), 'forja-speed-bench-'));
await chmod(work, 0o700);
const privateSocket = `forja-speed-bench-${process.pid}`;
try {
  // The server under test: this tree, or `ref` exported next to this tree's node_modules.
  let src = join(serverDir, 'src');
  if (ref) {
    const root = (await exec('git', ['-C', serverDir, 'rev-parse', '--show-toplevel'])).stdout.trim();
    const tree = join(work, 'tree');
    await mkdir(tree);
    const archive = spawnSync('sh', ['-c', 'git -C "$1" archive "$2" server/src shared | tar -x -C "$3"', 'archive', root, ref, tree], { stdio: 'inherit' });
    if (archive.status !== 0) throw new Error(`cannot export ${ref}`);
    await symlink(join(serverDir, 'node_modules'), join(tree, 'server', 'node_modules'));
    src = join(tree, 'server', 'src');
  }
  const load = name => import(pathToFileURL(join(src, name)).href);
  const [{ Store }, { BoardService }, { createHttp }, { processes }, { panes }, { taskOutputOwners }, { validate }] = await Promise.all(['store.ts', 'cards.ts', 'http.ts', 'agents.ts', 'tmux.ts', 'activity-sampler.ts', 'config.ts'].map(load));
  const free = await new Promise(done => { const probe = createServer().once('error', () => done(false)).listen(port, '127.0.0.1', () => probe.close(() => done(true))); });
  if (!free) throw new Error(`port ${port} is in use`);
  const time = async fn => { const at = performance.now(); const value = await fn(); return { ms: Math.round(performance.now() - at), value }; };
  const quantiles = rows => { const x = rows.map(row => row.ms).sort((a, b) => a - b); return { n: x.length, p50: x[Math.floor((x.length - 1) * 0.5)] ?? null, p95: x[Math.floor((x.length - 1) * 0.95)] ?? null, max: x.at(-1) ?? null, status: [...new Set(rows.map(row => row.status))] }; };
  const off = config => ({ ...config, listen: { host: '127.0.0.1', port }, auth: { mode: 'none' }, hooks: undefined, cleanup: { empty: 'off', finished: 'off' }, sleeper: { mode: 'log' }, waker: { mode: 'log' }, automations: { scheduler: 'off', dataDir: join(work, 'automations') }, agentSocket: join(work, 'agent.sock'), pageCheck: undefined, erpWalk: undefined, push: undefined, naming: { enabled: false } });
  process.env.FORJA_ALLOW_NO_AUTH = '1';
  delete process.env.FORJA_TMUX_SOCKET;

  // Phase 1: the live board, from a private copy.
  const statePath = join(work, 'state.json');
  const live = JSON.parse(await readFile(process.env.FORJA_STATE || join(homedir(), '.local/state/forja/state.json'), 'utf8'));
  for (const question of Object.values(live.questions || {})) delete question.pendingAnswer;
  for (const card of Object.values(live.cards || {})) { delete card.pendingHarnessSetting; delete card.pendingWakeSwitch; }
  await writeFile(statePath, JSON.stringify(live), { mode: 0o600 });
  process.env.FORJA_STATE = statePath;
  const config = off(JSON.parse(await readFile(process.env.FORJA_CONFIG || join(homedir(), '.config/forja/config.json'), 'utf8')));
  const store = new Store(statePath); await store.load();
  const board = new BoardService(config, store);
  const lag = monitorEventLoopDelay({ resolution: 10 }); lag.enable();
  const paneList = await time(() => panes(config)), ps = await time(() => processes()), tree = await time(() => processes(paneList.value.map(pane => pane.pid))), owners = await time(() => taskOutputOwners(tree.value));
  const refreshes = []; for (let pass = 0; pass < 3; pass++) refreshes.push((await time(() => board.refresh())).ms);
  const server = createHttp(board); await new Promise((yes, no) => { server.once('error', no); server.listen(port, '127.0.0.1', yes); });
  const base = `http://127.0.0.1:${port}`;
  // One open page: the board passes run at the cadence they have while the owner looks at it.
  const page = new AbortController();
  const events = fetch(`${base}/api/events`, { signal: page.signal }).then(response => response.body?.pipeTo(new WritableStream())).catch(() => {});
  const request = async (method, path) => { const at = performance.now(); const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined, signal: AbortSignal.timeout(120000) }); await response.arrayBuffer(); return { ms: Math.round(performance.now() - at), status: response.status }; };
  const ids = board.state.cards.filter(card => card.conversation && card.session).slice(0, 6).map(card => card.id);
  const tasks = []; for (let i = 0; i < 12 && ids.length; i++) tasks.push(await request('GET', `/api/cards/${encodeURIComponent(ids[i % ids.length])}/conversation/tasks`));
  const seenId = board.state.cards.find(card => card.kind === 'session' && card.turn !== 'working')?.id;
  const seen = []; if (seenId) for (let i = 0; i < 6; i++) seen.push(await request('POST', `/api/cards/${encodeURIComponent(seenId)}/seen`));
  const dismiss = []; for (const question of Object.values(store.questions).filter(q => !q.closedAt && !q.externalId).slice(0, 4)) dismiss.push(await request('POST', `/api/questions/${encodeURIComponent(question.id)}/dismiss`));
  const audit = await time(() => board.audit());
  page.abort(); await events;
  await new Promise(done => server.close(() => done()));
  lag.disable();
  const liveRefreshMs = refreshes.at(-1);

  // Phase 2: wake a fake Claude on a private tmux socket.
  const home = join(work, 'claude-home'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
  const fake = join(work, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(serverDir, 'test', 'fixtures', 'fake-claude.mjs'), 'utf8')); await chmod(fake, 0o755);
  const at = new Date(Date.now() - 3600000).toISOString();
  await writeFile(join(home, 'projects', 'p', 'conv-bench.jsonl'), [{ type: 'user', timestamp: at, message: { role: 'user', content: 'work' } }, { type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }].map(row => JSON.stringify(row) + '\n').join(''));
  const wakeConfig = validate({ ...off({}), tmuxArgs: ['-L', privateSocket], timezone: 'UTC', sessionCwd: work,
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, resume: `'${fake}' --resume {id}` } } });
  const tmux = (...args) => exec('tmux', ['-L', privateSocket, ...args]);
  const until = async (check, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return; await new Promise(done => setTimeout(done, 100)); } throw new Error('wake bench timed out'); };
  process.env.FORJA_STATE = join(work, 'wake-state.json');
  const wakeBoard = new BoardService(wakeConfig, new Store(join(work, 'wake-state.json')));
  const wakeServer = createHttp(wakeBoard); await new Promise(yes => wakeServer.listen(port, '127.0.0.1', yes));
  await tmux('new-session', '-d', '-s', 'bench-wake', '-x', '120', '-y', '40', '-c', work, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_SESSION_ID=conv-bench '${fake}'`);
  await until(async () => { await wakeBoard.refresh(); return !!wakeBoard.store.cards['bench-wake']?.resumeId && wakeBoard.card('bench-wake')?.agentState !== 'gone'; });
  const wakeOnce = async heldMs => {
    await tmux('kill-session', '-t', '=bench-wake:').catch(() => {});
    await until(async () => { await wakeBoard.refresh(); return !!wakeBoard.card('bench-wake')?.canWake; });
    let pass;
    if (heldMs) {
      // A pass as long as the live board's is in flight when the owner opens the thread.
      const original = wakeBoard.rebuild;
      wakeBoard.rebuild = () => new Promise(done => setTimeout(() => { wakeBoard.rebuild = original; done(original.call(wakeBoard)); }, heldMs));
      pass = wakeBoard.refresh();
    }
    const started = performance.now(); let paneMs = null;
    const watch = (async () => { while (paneMs === null && performance.now() - started < 300000) { if (await tmux('has-session', '-t', '=bench-wake:').then(() => true, () => false)) paneMs = Math.round(performance.now() - started); else await new Promise(done => setTimeout(done, 20)); } })();
    const answer = await request('POST', '/api/cards/bench-wake/wake');
    await watch; await pass;
    return { answerMs: answer.ms, status: answer.status, paneMs };
  };
  const idleWakes = [], loadedWakes = [];
  for (let i = 0; i < 3; i++) idleWakes.push(await wakeOnce(0));
  for (let i = 0; i < 2; i++) loadedWakes.push(await wakeOnce(liveRefreshMs));
  await new Promise(done => wakeServer.close(() => done()));

  console.log('BENCH_RESULT ' + JSON.stringify({
    tree: ref || 'working tree', hostLoad: (await readFile('/proc/loadavg', 'utf8')).trim().split(' ').slice(0, 3), processes: ps.value.length, cards: board.state.cards.length,
    stageMs: { panes: paneList.ms, ps: ps.ms, procTree: tree.ms, outputOwners: owners.ms, refreshes, audit: audit.ms },
    eventLoopMs: { p50: Math.round(lag.percentile(50) / 1e6), p99: Math.round(lag.percentile(99) / 1e6), max: Math.round(lag.max / 1e6) },
    tasks: quantiles(tasks), seen: quantiles(seen), dismiss: quantiles(dismiss),
    wake: { idleBoard: idleWakes, duringLivePass: { passMs: liveRefreshMs, runs: loadedWakes } },
  }));
} finally {
  await exec('tmux', ['-L', privateSocket, 'kill-server']).catch(() => {});
  await rm(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid()}`, privateSocket), { force: true });
  await rm(work, { recursive: true, force: true });
}
process.exit(0);
