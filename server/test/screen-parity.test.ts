// Review of iteration 9 (report-opus.md): the pane's screen is read from its structure on real Claude Code layouts
// (fixtures/claude-screens/, captured from a real 2.1.303 session and redacted fleet panes), and every parity route
// is checked against a fake pane that draws those same layouts (fixtures/fake-claude.mjs). One test per finding.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { tmux } from '../src/tmux.js';
import { parseCodexScreen } from '../src/codex-screen.js';
import { automaticSend, confirmedSubmission, ConversationParity, ownTyped, parseClaudeScreen, sendGuard } from '../src/conversation-parity.js';
import { handleAgentRequest } from '../src/agent-socket.js';
import { normalizeClaude } from '../../shared/transcript.mjs';
import { procStart } from '../src/agents.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-screen-parity-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const line = (row: object) => JSON.stringify(row) + '\n';
const screens = join(import.meta.dirname, 'fixtures', 'claude-screens');

test('local menus are distinct from approval prompts and a draft under a pending permission', () => {
  const model = parseCodexScreen('  Select Model and Effort\n› 1. Example\n  enter select · esc back');
  const status = parseCodexScreen('› old prompt\n  >_ Session status\n  Context window: 99%\n  ←/→ tabs · c copy all · esc close');
  for (const screen of [model, status]) {
    assert.equal(screen.commandMenu, true);
    assert.equal(screen.draft, null);
  }
  const approval = parseCodexScreen('  Would you like to run the following command?\n› 1. Yes, proceed (y)\n  Press enter to confirm or esc to cancel');
  assert.equal(approval.commandMenu, false);
  assert.equal(approval.draft, null);
  const prompt = '─────\n Do you want to proceed?\n';
  const permission = parseClaudeScreen(prompt + ' ❯ 1. Yes\n   2. No\n tab to amend · ctrl+x r to report unwanted prompt · esc to cancel');
  assert.equal(permission.screen.kind, 'permission');
  assert.equal(permission.commandMenu, false);
  const pending = parseClaudeScreen(prompt + '   1. Yes\n   2. No\n\n  Send or clear your message to answer · ctrl+s to stash\n\n─────\n❯ sample\n─────');
  assert.equal(pending.draft, null);
  assert.equal(pending.commandMenu, false);
  assert.ok(ownTyped('[Pasted text #1 +1 line]', 'first\n' + 'x'.repeat(1000)));
});

test('real Claude empty Try placeholder is not a draft during harness switch', () => {
  const screen = ['  Sonnet 5.5 | ctx: 0.0k/1000.0k', '────────────────────────────────────────────────────────────────────────────────', '❯ Try "fix lint errors"', '────────────────────────────────────────────────────────────────────────────────', '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents'].join('\n');
  const parsed = parseClaudeScreen(screen);
  assert.equal(parsed.screen.kind, 'composer');
  assert.equal(parsed.draft, '');
});
const fixture = (name: string) => readFile(join(screens, `${name}.txt`), 'utf8');
let dir: string, home: string, fake: string, config: Config, board: BoardService, server: ReturnType<typeof createHttp>, base: string;
async function api(path: string, method = 'GET', body?: object) {
  const result = await fetch(base + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: result.status, data: await result.json().catch(() => null) };
}
async function until<T>(check: () => Promise<T> | T, timeout = 8000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) { const value = await check(); if (value || Date.now() > deadline) return value; await wait(50); }
}
const logOf = (name: string) => readFile(join(dir, `${name}.keys`), 'utf8').catch(() => '');
/** A fake Claude pane in its own tmux session, bound to a transcript (every Claude session card has the conversation). */
async function session(name: string, flags = '', firstRows: object[] = [], envs = '', registry = false) {
  await tmux(config, ['new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', dir, `exec env -u CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS CLAUDE_CONFIG_DIR='${home}' FAKE_CLAUDE_LOG='${join(dir, `${name}.keys`)}' ${registry ? `FAKE_SESSION_ID='s-${name}'` : ''} ${envs} '${fake}' ${flags}`]);
  let pid: number | undefined;
  for (let i = 0; i < 60 && !(pid = board.conversationSource(name)?.pid); i++) { await board.refresh(); await wait(100); }
  assert.ok(pid, `${name} is a Claude card`);
  if (!registry) await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: `s-${name}` }));
  await writeFile(join(home, 'projects', 'sample', `s-${name}.jsonl`), [...firstRows, { type: 'user', uuid: `u-${name}`, timestamp: new Date().toISOString(), message: { content: 'hola' } }].map(line).join(''));
  assert.equal(board.card(name)?.conversation, true, `${name} has the conversation`);
  const status = await until(async () => { const r = await api(`/api/cards/${name}/conversation/status`); return r.status === 200 && r.data.screen.kind !== 'unknown' ? r.data : null; });
  assert.ok(status, `${name} status`);
  return status;
}
const status = async (name: string) => (await api(`/api/cards/${name}/conversation/status`)).data;
const control = async (name: string, op: string, value?: string) => { const s = await status(name); return api(`/api/cards/${name}/conversation/control`, 'POST', { op, value, expectedSessionId: s.sessionId, expectedScreenNonce: s.screen.nonce }); };
async function routinePane(id: string, envs = '') {
  const name = `guard-${id}`;
  await session(name, '', [], envs);
  if (!config.boards.some(item => item.routines)) config.boards.push({ id: 'routines', name: 'Routines', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true });
  config.routines = [...(config.routines || []), { id, name: id, cadence: 'daily', session: name, prompt: `RUN-${id}` }];
  await board.refresh();
  assert.ok(board.pane(`routine-${id}`));
  return { name, pane: board.pane(`routine-${id}`)!.id, run: () => handleAgentRequest(board, { cmd: 'routine', args: { action: 'run', id } }) };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-screen-parity-'));
  home = join(dir, '.claude-5');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await mkdir(join(home, 'projects', 'sample'), { recursive: true });
  fake = join(dir, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures', 'fake-claude.mjs'), 'utf8'));
  await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, resume: `${fake} --resume {id} --model {model}`, workingPattern: 'esc to interrupt' } }, sessionCwd: dir });
  await tmux(config, ['new-session', '-d', '-s', 'keepalive', 'sleep 600']);
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store); await board.refresh();
  server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()));
  await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('terminal send checks its pane without waiting behind an unrelated slow board pass', async () => {
  await session('fast-send');
  (board as any).conversationAgents.delete('fast-send');
  // A board pass held until the send answers (20 s ceiling): a send that waited for it could not answer first.
  const original = (board as any).rebuild.bind(board);
  let release!: () => void;
  const held = new Promise(resolve => { release = () => resolve(board.state); });
  (board as any).rebuild = () => held;
  const slow = board.refresh();
  const ceiling = setTimeout(() => release(), 20000);
  const request = api('/api/cards/fast-send/send', 'POST', { text: 'send-during-refresh', requireComposer: true });
  try {
    assert.equal(await Promise.race([request.then(() => 'sent'), held.then(() => 'board pass')]), 'sent');
    assert.equal((await request).status, 200);
  } finally {
    clearTimeout(ceiling); (board as any).rebuild = original; release(); await slow;
    await tmux(config, ['kill-session', '-t', '=fast-send:']).catch(() => {});
    await board.store.delete('fast-send'); await board.refresh();
  }
});

test('P0 real layouts: each screen kind comes from its own shape, the fleet footer is no permission prompt', async () => {
  const expected: Record<string, [string, string | null]> = {
    'composer-default': ['composer', 'default'], 'composer-placeholder': ['composer', 'default'], 'composer-draft': ['composer', 'default'],
    'mode-accept-edits': ['composer', 'acceptEdits'], 'mode-plan': ['composer', 'plan'], 'mode-auto': ['composer', 'auto'],
    'live-bypass-idle': ['composer', 'bypassPermissions'], 'live-bypass-idle-agents': ['composer', 'bypassPermissions'],
    'running-spinner': ['running', 'default'], 'running-timer': ['running', 'default'], 'running-streaming': ['running', 'default'], 'running-queued': ['running', 'default'],
    'live-bypass-running': ['running', 'bypassPermissions'], 'live-bypass-running-shells': ['running', 'bypassPermissions'],
    // while text streams Claude hides the spinner; with a draft typed the footer drops "esc to interrupt" too
    'streaming-with-draft': ['composer', 'default'],
    'permission-bash': ['permission', null], 'permission-bash-moved': ['permission', null], 'permission-edit': ['permission', null], 'permission-write': ['permission', null],
    'question': ['question', null], 'question-moved': ['question', null], 'plan-approval': ['planApproval', null],
    'model-picker': ['menu', null], 'effort-confirm': ['menu', null], 'running-effort-confirm': ['menu', null],
    // round 3, a real 2.1.303 session: "/model" typed with its suggestions drawn above the box, and a 40-line paste
    // shown as "[Pasted text #1 +40 lines]"; the footer shows no mode while either is up
    'composer-slash-suggestions': ['composer', null], 'composer-paste-token': ['composer', null],
    // a real 2.1.335 session: a long typed message taller than the 80x24 pane, its box shows the last rows under
    // "─── ↑ 30 more ───" and no `❯` row
    'composer-scrolled-draft': ['composer', 'bypassPermissions'],
    // a scrolled box under a title too long for its rule: "─── ↑ 3 more  <title…> ─", no dashes after "more"
    'composer-scrolled-long-title': ['composer', 'bypassPermissions'],
    // a real 2.1.354 session: paragraphs with blank lines between them, scrolled so that a blank line is the first row
    'composer-scrolled-blank-first': ['composer', 'bypassPermissions'],
    // a session title longer than the box fills its top rule: " <title…> ─", with no leading dashes
    'composer-long-title': ['composer', 'bypassPermissions'],
    // a named session shows its name in the top rule, after "↑ N more"
    'composer-scrolled-named': ['composer', 'bypassPermissions'],
    // a real 2.1.337 resume of an old, large conversation: its summary-or-full choice takes the box's place
    'resume-from-summary': ['menu', null],
    // a real 2.1.352 start in a folder this account home never trusted: no box, nothing a guarded send may type into
    'folder-trust': ['unknown', null],
  };
  const files = (await readdir(screens)).filter(name => name.endsWith('.txt')).map(name => name.slice(0, -4)).sort();
  assert.deepEqual(files, Object.keys(expected).sort(), 'every captured layout has an expectation');
  for (const [name, [kind, mode]] of Object.entries(expected)) {
    const parsed = parseClaudeScreen(await fixture(name));
    assert.equal(parsed.screen.kind, kind, `${name} kind`);
    assert.equal(parsed.permissionMode, mode, `${name} mode`);
    assert.equal(parsed.working === null, kind !== 'running', `${name}: working is null unless running`);
  }
  // the old repository fixtures too
  for (const [name, kind] of [['claude-idle-screen', 'composer'], ['claude-working-screen', 'running']]) assert.equal(parseClaudeScreen(await readFile(join(import.meta.dirname, 'fixtures', `${name}.txt`), 'utf8')).screen.kind, kind, name);
  // the placeholder (drawn dim) is no draft; typed text is
  assert.equal(parseClaudeScreen(await fixture('composer-placeholder')).draft, '');
  assert.equal(parseClaudeScreen(await fixture('composer-draft')).draft, 'a draft the owner is still typing');
  assert.equal(parseClaudeScreen(await fixture('composer-slash-suggestions')).draft, '/model');
  assert.equal(parseClaudeScreen(await fixture('composer-paste-token')).draft, '[Pasted text #1 +40 lines]');
  const scrolled = parseClaudeScreen(await fixture('composer-scrolled-draft'));
  assert.ok(scrolled.draft?.startsWith('sigue y sigue una frase larga') && scrolled.draft.endsWith('que sigue y sigue'), 'the visible tail is the draft');
  const { ownTyped } = await import('../src/conversation-parity.js');
  const long = 'Responde solo OK3. ' + Array.from({ length: 6 }, (_, i) => `Párrafo ${i + 1}: ` + 'una frase larga con acentos, ñ y 🙂 que sigue y sigue '.repeat(8)).join('\n');
  assert.ok(ownTyped(scrolled.draft!, long), 'the tail of what Forge typed is its own text');
  assert.ok(!ownTyped(scrolled.draft!, 'otra cosa'));
  const named = parseClaudeScreen(await fixture('composer-scrolled-named'));
  assert.ok(named.draft?.startsWith('report is ready') && named.draft.endsWith('everything matches.'), 'a named session\'s scrolled box is still the input box');
  assert.ok(ownTyped(named.draft!, 'Automation: weekly report\nThe report is ready in reports/weekly.md; the numbers come from the three dashboards and the notes file. Check the totals once more, fix any row that does not add up, and close the run with the usual done command when everything matches.'));
  assert.equal(parseClaudeScreen(await fixture('composer-long-title')).draft, '', 'a long title above the box is no draft');
  const longTitled = parseClaudeScreen(await fixture('composer-scrolled-long-title'));
  assert.ok(longTitled.draft?.startsWith('[from planner] Please review') && longTitled.draft.endsWith('until the new one is confirmed.'), 'a scrolled box under a long title is still the input box');
  const timer = parseClaudeScreen(await fixture('running-timer'));
  assert.deepEqual(timer.working, { verb: 'Percolating', elapsedMs: 10000, tokens: 387 });
  const fleet = parseClaudeScreen(await fixture('live-bypass-idle'));
  assert.deepEqual([fleet.model, fleet.context.usedPercent], ['Opus 5.5', 47]);
  const question = parseClaudeScreen(await fixture('question'));
  assert.deepEqual(question.dialog?.options.map(option => option.label), ['Apple', 'Pear', 'Plum', 'Type something.', 'Chat about this']);
});

test('P1-2 the nonce hashes the structure: the spinner, timer and tokens never change it, a moved selection does', async () => {
  const working = await fixture('running-timer');
  const nonces = new Set(['·', '✢', '✶', '✻', '*'].map((glyph, i) => parseClaudeScreen(working.replace('✻ Percolating… (10s · ↓ 387 tokens)', `${glyph} Percolating… (${10 + i}s · ↓ ${387 + i * 100} tokens)`)).screen.nonce));
  assert.equal(nonces.size, 1, 'one working screen, one nonce');
  assert.equal(parseClaudeScreen(await fixture('running-spinner')).screen.nonce, parseClaudeScreen(await fixture('running-streaming')).screen.nonce);
  assert.notEqual(parseClaudeScreen(await fixture('permission-bash')).screen.nonce, parseClaudeScreen(await fixture('permission-bash-moved')).screen.nonce);
  assert.notEqual(parseClaudeScreen(await fixture('question')).screen.nonce, parseClaudeScreen(await fixture('question-moved')).screen.nonce);
  assert.notEqual(parseClaudeScreen(await fixture('composer-default')).screen.nonce, parseClaudeScreen(await fixture('composer-draft')).screen.nonce);
});

test('P0 an idle pane with the fleet\'s bypass footer offers no permission answer, and none reaches the pane', async () => {
  const s = await session('fleet-idle', '--mode bypassPermissions', [{ type: 'permission-mode', permissionMode: 'bypassPermissions' }]);
  assert.deepEqual([s.screen.kind, s.permissionMode, s.working], ['composer', 'bypassPermissions', null]);
  assert.equal((await control('fleet-idle', 'permission', 'no')).status, 409);
  assert.equal((await control('fleet-idle', 'permission', 'yes')).status, 409);
  assert.equal((await control('fleet-idle', 'answer', '0')).status, 409);
  assert.equal((await control('fleet-idle', 'interrupt')).status, 409, 'nothing to interrupt on an idle screen');
  await wait(200);
  assert.equal(await logOf('fleet-idle'), '', 'no key reached the pane');
});

test('P1-2 model and effort work on a real composer, only for this session; interrupt only while running', async () => {
  await session('controls', '--mode bypassPermissions --work 6000', [{ type: 'permission-mode', permissionMode: 'bypassPermissions' }]);
  assert.equal((await control('controls', 'model', 'claude-sonnet-5-5')).status, 200);
  assert.match(await logOf('controls'), /^set:session:Sonnet 5\.5:high$/m, 'picked in the picker with s (this session only)');
  assert.equal((await control('controls', 'effort', 'xhigh')).status, 200);
  assert.match(await logOf('controls'), /^set:session:Sonnet 5\.5:xhigh$/m);
  assert.equal((await control('controls', 'effort', 'auto')).status, 400, 'the picker has no auto level');
  assert.equal((await control('controls', 'model', 'Not A Model')).status, 400);
  assert.doesNotMatch(await logOf('controls'), /^set:default:/m, 'never saved as the default for new sessions');
  assert.equal((await status('controls')).screen.kind, 'composer', 'the picker is closed again');
  // a turn runs: model and effort wait for the composer, interrupt is accepted
  const sent = await api('/api/cards/controls/send', 'POST', { text: 'trabaja', requireComposer: true });
  assert.equal(sent.status, 200);
  const running = await until(async () => { const r = await status('controls'); return r.screen.kind === 'running' ? r : null; });
  assert.equal(running?.working?.verb, 'Working');
  const queued = await control('controls', 'model', 'claude-opus-5-5');
  assert.deepEqual([queued.status, queued.data.applied], [200, 'next-turn']);
  assert.equal((await control('controls', 'interrupt')).status, 200);
  assert.ok(await until(async () => /^key:"\\u001b"$/m.test(await logOf('controls'))), 'Escape reached the pane');
  assert.ok(await until(async () => (await status('controls')).screen.kind === 'composer'));
});

test('effort control is reflected by status before another turn', async () => {
  await session('current-effort', '', [], 'FAKE_EFFORT_BADGE=1');
  assert.equal((await status('current-effort')).effort, 'high');
  const result = await control('current-effort', 'effort', 'xhigh');
  assert.equal(result.status, 200);
  assert.equal((await status('current-effort')).effort, 'xhigh');
});

test('P1-3 permission mode: one guarded Shift+Tab at a time, each confirmed by the redrawn footer, no overshoot', async () => {
  await session('modes', '--mode acceptEdits --redraw 150', [], '', true);
  const presses = async () => ((await logOf('modes')).match(/^key:"\\u001b\[Z"$/gm) || []).length;
  assert.equal((await control('modes', 'permissionMode', 'auto')).status, 200);
  assert.equal(await presses(), 2, 'acceptEdits → plan → auto');
  assert.equal((await status('modes')).permissionMode, 'auto');
  assert.equal((await control('modes', 'permissionMode', 'default')).status, 200);
  assert.equal(await presses(), 3);
  assert.equal((await status('modes')).permissionMode, 'default');
  await board.refresh();
  assert.ok(board.conversationSource('modes')?.id, 'the late registry binds on the next refresh');
  assert.ok(board.pane('modes'), 'pane before bypass');
  const bypass = await control('modes', 'permissionMode', 'bypassPermissions');
  assert.equal(bypass.status, 200, JSON.stringify(bypass.data));
  assert.ok(['now', 'next-turn'].includes(bypass.data.applied));
  assert.equal((await status('modes')).permissionMode, 'bypassPermissions');
  const resumedPid = board.conversationSource('modes')?.pid;
  assert.ok(resumedPid, 'resumed process exists');
  assert.ok((await readFile(`/proc/${resumedPid}/environ`, 'utf8')).split('\0').includes('CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1'));
  assert.equal(await presses(), 3);
});

test('a live Claude registry created after the first board pass binds on the next refresh', async () => {
  await session('late-registry');
  assert.equal(board.store.cards['late-registry']?.resumeId, undefined, 'first pass saw no registry');
  await board.refresh();
  assert.equal(board.store.cards['late-registry']?.resumeId, 's-late-registry');
  assert.equal(board.conversationSource('late-registry')?.id, 's-late-registry');
});

test('bypass waits for a running turn before resuming the Claude process', async () => {
  await session('bypass-turn', '--mode default --work 2500', [], '', true);
  const pid = board.conversationSource('bypass-turn')!.pid;
  assert.equal((await api('/api/cards/bypass-turn/send', 'POST', { text: 'trabaja', requireComposer: true })).status, 200);
  assert.ok(await until(async () => (await status('bypass-turn')).screen.kind === 'running'));
  const result = await control('bypass-turn', 'permissionMode', 'bypassPermissions');
  assert.deepEqual([result.status, result.data.applied], [200, 'next-turn']);
  assert.equal(board.conversationSource('bypass-turn')?.pid, pid, 'the live turn keeps its process');
  assert.ok(await until(async () => { await board.refresh(); return (await status('bypass-turn')).permissionMode === 'bypassPermissions'; }, 20000), 'applies after the turn');
  assert.notEqual(board.conversationSource('bypass-turn')?.pid, pid);
});

test('bypass waits while a background shell is alive', async () => {
  const root = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-bypass-task', 'tasks');
  await mkdir(root, { recursive: true });
  try {
    await session('bypass-task', '--mode default', [], `FAKE_BACKGROUND_OUTPUT='${join(root, 'btask.output')}' FAKE_BACKGROUND_CMD='sleep 5'`, true);
    const pid = board.conversationSource('bypass-task')!.pid;
    await appendFile(join(home, 'projects', 'sample', 's-bypass-task.jsonl'),
      line({ type: 'assistant', uuid: 'task-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-task', name: 'Bash', input: { command: 'sleep 5', run_in_background: true } }] } }) +
      line({ type: 'user', uuid: 'task-result', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-task', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'btask' } }));
    assert.ok(await until(async () => (await api('/api/cards/bypass-task/conversation/tasks')).data?.running > 0));
    const result = await control('bypass-task', 'permissionMode', 'bypassPermissions');
    assert.deepEqual([result.status, result.data.applied], [200, 'next-turn']);
    assert.equal(board.conversationSource('bypass-task')?.pid, pid, 'the shell keeps its parent process');
    assert.ok(await until(async () => { await board.refresh(); return (await status('bypass-task')).permissionMode === 'bypassPermissions'; }, 20000), 'applies after the shell ends');
  } finally { await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-bypass-task'), { recursive: true, force: true }); }
});

test('bypass uses the mode picker when the live Claude process already has the bypass variable', async () => {
  await session('bypass-env', '--mode acceptEdits', [], 'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1', true);
  const pid = board.conversationSource('bypass-env')!.pid;
  const result = await control('bypass-env', 'permissionMode', 'bypassPermissions');
  assert.deepEqual([result.status, result.data.applied], [200, 'now']);
  assert.equal(board.conversationSource('bypass-env')?.pid, pid, 'only the in-place picker changed');
  assert.equal((await status('bypass-env')).permissionMode, 'bypassPermissions');
});

test('P2-10 /send for a conversation client is refused while the pane shows a dialog', async () => {
  await session('dialog', '', [], `FAKE_CLAUDE_TRANSCRIPT='${join(home, 'projects', 'sample', 's-dialog.jsonl')}'`);
  assert.equal((await api('/api/cards/dialog/send', 'POST', { text: '/model' })).status, 200);
  assert.ok(await until(async () => (await status('dialog')).screen.kind === 'menu'));
  await assert.rejects(confirmedSubmission(config, board.pane('dialog')!.id, 'ordinary text', 'claude', Date.now()), /delivery uncertain/);
  const before = await logOf('dialog');
  assert.equal((await api('/api/cards/dialog/send', 'POST', { text: '2 dudas', requireComposer: true })).status, 409);
  await wait(300);
  assert.equal(await logOf('dialog'), before, 'nothing typed into the open menu');
  assert.equal((await api('/api/cards/dialog/key', 'POST', { key: 'Escape' })).status, 200);
  assert.ok(await until(async () => (await status('dialog')).screen.kind === 'composer'));
  assert.equal((await api('/api/cards/dialog/send', 'POST', { text: 'ya', requireComposer: true })).status, 200);
});

test('Forge: the message of the conversation is the one sent: text already in the terminal box is cleared first, once', async () => {
  await session('drafted');
  await tmux(config, ['send-keys', '-t', '=drafted:', '-l', 'texto que quedó en la terminal']);
  assert.ok(await until(async () => (await logOf('drafted')).includes('key:"l"')));
  await wait(200);
  const before = await logOf('drafted');
  const sent = await api('/api/cards/drafted/send', 'POST', { text: 'MI MENSAJE', requireComposer: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const log = (await logOf('drafted')).slice(before.length);
  assert.ok(log.includes('key:"\\u0015"'), 'cleared with Ctrl+U');
  assert.deepEqual(log.split('\n').filter(row => row.startsWith('line:')), ['line:MI MENSAJE'], 'his message, once, and not the old text');
});

test('what Forge typed is recognized when the CLI folds an image path or a long paste into its own token', async () => {
  const { ownTyped } = await import('../src/conversation-parity.js');
  const path = '/home/u/.local/state/forja/uploads/20261112/8e47-Screenshot.png';
  assert.ok(ownTyped('[Image #27] what do you mean with read only', `${path}\nwhat do you mean with read only`), 'image + words');
  assert.ok(ownTyped('[Image #27][Image #28]hola', `${path}\n${path}\nhola`), 'two images + a short word');
  assert.ok(ownTyped('[Image #3]', path), 'image alone');
  assert.ok(ownTyped('[Pasted text #1 +40 lines]', 'x'.repeat(4000)), 'a folded paste alone');
  assert.ok(ownTyped('hola', 'hola'), 'plain text');
  assert.ok(!ownTyped('[Image #2] otra cosa que escribió él', `${path}\nhola`), 'a token beside someone else\'s words is not ours');
  assert.ok(!ownTyped('otra cosa', 'hola'), 'other text is not ours');
});

test('P1-4 tasks: only verified running ones plus one page of finished ones, read incrementally; one SSE pass at a time', async () => {
  await session('heavy');
  const pid = board.conversationSource('heavy')?.pid;
  const pane = board.pane('heavy')?.id;
  assert.ok(pid && pane);
  const processStartedAt = Date.now() - 2000;
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, procStart: await procStart(pid), tmux: `heavy:@1.${pane}`, startedAt: processStartedAt, sessionId: 's-heavy' }));
  const transcript = join(home, 'projects', 'sample', 's-heavy.jsonl');
  const tasksDir = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-heavy', 'tasks');
  await mkdir(tasksDir, { recursive: true });
  try {
    const rows: string[] = [];
    for (let i = 0; i < 1500; i++) {
      const id = `bheavy${i}`;
      rows.push(line({ type: 'assistant', uuid: `ha-${i}`, timestamp: new Date(i < 1497 ? Date.now() - (2000 - i) * 1000 : processStartedAt + 1000 + i).toISOString(), message: { content: [{ type: 'tool_use', id: `tool-h${i}`, name: 'Bash', input: { description: `Tarea ${i}`, command: 'true', run_in_background: true } }] } }));
      rows.push(line({ type: 'user', uuid: `hr-${i}`, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: `tool-h${i}`, content: 'launched' }] }, toolUseResult: { backgroundTaskId: id } }));
      if (i < 1497) rows.push(line({ type: 'user', uuid: `hn-${i}`, timestamp: new Date().toISOString(), message: { content: `<task-notification><task-id>${id}</task-id><status>completed</status></task-notification>` } }));
    }
    await appendFile(transcript, rows.join(''));
    await Promise.all(Array.from({ length: 1500 }, (_, i) => writeFile(join(tasksDir, `bheavy${i}.output`), `salida ${i}\n`)));
    const first = await api('/api/cards/heavy/conversation/tasks');
    assert.equal(first.status, 200);
    assert.equal(first.data.running, 0, 'a transcript and an output file alone cannot establish a live shell');
    assert.equal(first.data.tasks.length, 50, 'newest 50 finished');
    assert.equal(first.data.finishedTotal, 1500);
    assert.equal(first.data.nextPage, 1);
    assert.equal(first.data.tasks[0].id, 'bheavy1499', 'finished ones newest first');
    const second = await api('/api/cards/heavy/conversation/tasks?page=1');
    assert.equal(second.data.tasks.length, 50);
    assert.equal(second.data.tasks[0].id, 'bheavy1449');
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) await api('/api/cards/heavy/conversation/tasks');
    const each = (performance.now() - t0) / 5;
    assert.ok(each < 150, `an unchanged session costs ${each.toFixed(0)} ms per pass`);
    // a slow status never piles up: one pass of the stream at a time
    const original = ConversationParity.prototype.status;
    let inFlight = 0, most = 0;
    ConversationParity.prototype.status = async function (this: ConversationParity, ...args: Parameters<ConversationParity['status']>) { inFlight++; most = Math.max(most, inFlight); try { await wait(2500); return await original.apply(this, args); } finally { inFlight--; } };
    const controller = new AbortController();
    try {
      const stream = await fetch(base + '/api/events?conversation=heavy&only=conversation', { signal: controller.signal });
      assert.equal(stream.status, 200);
      await wait(4500);
      assert.equal(most, 1, 'never more than one status read in flight');
    } finally { controller.abort(); ConversationParity.prototype.status = original; }
  } finally { await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-heavy'), { recursive: true, force: true }); }
});

test('a finished shell is named, counted, and timed from its real records', async t => {
  await session('task-truth');
  const transcript = join(home, 'projects', 'sample', 's-task-truth.jsonl');
  const root = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-truth', 'tasks');
  await mkdir(root, { recursive: true });
  const start = new Date(Date.now() - 60_000).toISOString();
  const end = new Date(Date.now() - 50_000).toISOString();
  try {
    // Anonymized from a live Claude background Bash call/result pair.
    const realShape = (await readFile(join(import.meta.dirname, 'fixtures', 'background-shell-sample.jsonl'), 'utf8')).trim().split('\n').map(row => ({ ...JSON.parse(row), timestamp: start }));
    await appendFile(transcript, realShape.map(line).join(''));
    await writeFile(join(root, 'btruth.output'), 'sample-output\n[exited with code 0]\n');
    await writeFile(join(root, 'borphan.output'), '[exited with code 1]\n');
    const old = new Date(end);
    const { utimes } = await import('node:fs/promises');
    await utimes(join(root, 'btruth.output'), old, old);
    const list = await api('/api/cards/task-truth/conversation/tasks');
    assert.equal(list.status, 200);
    await t.test('an output file without a call is not a task', () => assert.equal(list.data.tasks.length, 1));
    await t.test('the command is the title when description is blank', () => assert.equal(list.data.tasks[0].label, 'printf sample-output'));
    await t.test('a shell with an exit marker is finished and counted', () => {
      assert.equal(list.data.tasks[0].status, 'done');
      assert.equal(list.data.running, 0);
      assert.equal(list.data.finishedTotal, 1);
    });
    await t.test('finished duration and elapsed time stop at exit', () => {
      assert.ok(Math.abs(Date.parse(list.data.tasks[0].endedAt) - Date.parse(end)) <= 2, 'the file timestamp records the exit');
      assert.ok(list.data.tasks[0].durationMs >= 9_000 && list.data.tasks[0].durationMs <= 11_000);
      assert.equal(list.data.tasks[0].elapsedMs, list.data.tasks[0].durationMs);
    });
  } finally { await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-truth'), { recursive: true, force: true }); }
});

test('a shell is running only while its verified process still holds this task output', async () => {
  const root = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-live', 'tasks');
  await mkdir(root, { recursive: true });
  try {
    await session('task-live', '', [], `FAKE_BACKGROUND_OUTPUT='${join(root, 'blive.output')}'`);
    const pid = board.conversationSource('task-live')?.pid;
    const pane = board.pane('task-live')?.id;
    assert.ok(pid && pane);
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, procStart: await procStart(pid), tmux: `task-live:@1.${pane}`, startedAt: Date.now() - 1000, status: 'busy', sessionId: 's-task-live' }));
    const transcript = join(home, 'projects', 'sample', 's-task-live.jsonl');
    await appendFile(transcript,
      line({ type: 'assistant', uuid: 'live-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-live', name: 'Bash', input: { description: 'Wait briefly', command: 'sleep 2', run_in_background: true } }] } }) +
      line({ type: 'user', uuid: 'live-result', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-live', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'blive' } }));
    const active = await api('/api/cards/task-live/conversation/tasks');
    assert.equal(active.data.tasks[0].label, 'Wait briefly');
    assert.equal(active.data.tasks[0].status, 'running');
    const ended = await until(async () => { const list = await api('/api/cards/task-live/conversation/tasks'); return list.data.running === 0 ? list.data : null; }, 4000);
    assert.ok(ended);
    assert.equal(active.data.running, 1);
    assert.equal(ended.tasks[0].status, 'ended');
  } finally { await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-live'), { recursive: true, force: true }); }
});

test('a running task reports fresh output after an append without a directory change', async () => {
  const root = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-refresh', 'tasks');
  const output = join(root, 'brefresh.output');
  await mkdir(root, { recursive: true });
  try {
    await session('task-refresh', '', [], `FAKE_BACKGROUND_OUTPUT='${output}' FAKE_BACKGROUND_CMD='sleep 15'`);
    const pid = board.conversationSource('task-refresh')?.pid;
    const pane = board.pane('task-refresh')?.id;
    assert.ok(pid && pane);
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, procStart: await procStart(pid), tmux: `task-refresh:@1.${pane}`, startedAt: Date.now() - 1000, status: 'busy', sessionId: 's-task-refresh' }));
    await appendFile(join(home, 'projects', 'sample', 's-task-refresh.jsonl'),
      line({ type: 'assistant', uuid: 'refresh-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-refresh', name: 'Bash', input: { description: 'Watch output', command: 'sleep 15', run_in_background: true } }] } }) +
      line({ type: 'user', uuid: 'refresh-result', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-refresh', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'brefresh' } }));
    const { utimes } = await import('node:fs/promises');
    const old = new Date(Date.now() - 180000);
    await utimes(output, old, old);
    const stale = await api('/api/cards/task-refresh/conversation/tasks');
    assert.equal(stale.data.tasks[0].status, 'running');
    assert.ok(stale.data.tasks[0].quietMs >= 150000);
    await appendFile(output, 'fresh output\n');
    const fresh = await api('/api/cards/task-refresh/conversation/tasks');
    assert.equal(fresh.data.tasks[0].status, 'running');
    assert.ok(fresh.data.tasks[0].quietMs < 5000);
  } finally {
    await api('/api/cards/task-refresh/conversation/tasks/brefresh/stop', 'POST').catch(() => {});
    await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-refresh'), { recursive: true, force: true });
  }
});

test('a reused shell output file shows only its last run in task detail', async () => {
  await session('task-runs');
  const transcript = join(home, 'projects', 'sample', 's-task-runs.jsonl');
  const root = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-runs', 'tasks');
  await mkdir(root, { recursive: true });
  try {
    await appendFile(transcript,
      line({ type: 'assistant', uuid: 'runs-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-runs', name: 'Bash', input: { description: 'Inspect sample', command: 'cat sample', run_in_background: true } }] } }) +
      line({ type: 'user', uuid: 'runs-result', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-runs', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'bruns' } }));
    await writeFile(join(root, 'bruns.output'), 'FIRST RUN\n[exited with code 0]\nSECOND RUN\n[exited with code 1]\n');
    const detail = await api('/api/cards/task-runs/conversation/tasks/bruns');
    assert.equal(detail.status, 200);
    assert.equal(detail.data.chunk, 'SECOND RUN\n[exited with code 1]\n');
    assert.equal(detail.data.truncatedRuns, 1);
    assert.equal(detail.data.status, 'failed');
    const old = new Date(Date.now() - 60_000);
    const { utimes } = await import('node:fs/promises');
    await utimes(join(root, 'bruns.output'), old, old);
    const reusedWithoutOutput = await api('/api/cards/task-runs/conversation/tasks/bruns');
    assert.equal(reusedWithoutOutput.data.chunk, '', 'a new call cannot inherit an old run with no new bytes');
    assert.equal(reusedWithoutOutput.data.truncatedRuns, 2);
  } finally { await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-task-runs'), { recursive: true, force: true }); }
});

test('P2-5 a subagent page carries its steps as an events array', async () => {
  await session('child');
  const transcript = join(home, 'projects', 'sample', 's-child.jsonl');
  const childDir = join(home, 'projects', 'sample', 's-child', 'subagents');
  await mkdir(childDir, { recursive: true });
  await appendFile(transcript, line({ type: 'assistant', uuid: 'c-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-child', name: 'Agent', input: { description: 'Hijo', prompt: 'x', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'c-res', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-child', content: 'launched' }] }, toolUseResult: { agentId: 'achild', status: 'async_launched' } }));
  await writeFile(join(childDir, 'agent-achild.jsonl'), line({ type: 'assistant', uuid: 'cs-1', timestamp: new Date().toISOString(), message: { id: 'cm1', content: [{ type: 'text', text: 'Paso del hijo' }] } }));
  const page = await api('/api/cards/child/conversation/tasks/achild');
  assert.equal(page.status, 200);
  assert.equal(page.data.source, 'childRollout');
  assert.ok(Array.isArray(page.data.events), 'events is an array');
  assert.equal(page.data.events[0].md, 'Paso del hijo');
  assert.equal(page.data.chunk, undefined, 'no JSON text in chunk');
});

test('a child with an oversized first record has a prompt, paired tools, older pages and live steps', async () => {
  await session('largechild');
  const transcript = join(home, 'projects', 'sample', 's-largechild.jsonl');
  const childDir = join(home, 'projects', 'sample', 's-largechild', 'subagents');
  await mkdir(childDir, { recursive: true });
  await appendFile(transcript, line({ type: 'assistant', uuid: 'lc-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-largechild', name: 'Agent', input: { description: 'Leer', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'lc-res', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-largechild', content: 'launched' }] }, toolUseResult: { agentId: 'alargechild', status: 'async_launched' } }));
  const child = join(childDir, 'agent-alargechild.jsonl');
  const at = new Date().toISOString();
  await writeFile(child, [
    { type: 'user', isSidechain: true, uuid: 'lc-prompt', timestamp: at, message: { content: 'Investiga el archivo' }, padding: 'x'.repeat(150_000) },
    { type: 'assistant', isSidechain: true, uuid: 'lc-tool', timestamp: at, message: { content: [{ type: 'tool_use', id: 'lc-read', name: 'Read', input: { file_path: '/tmp/example' } }] } },
    { type: 'user', isSidechain: true, uuid: 'lc-tool-result', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'lc-read', content: 'resultado emparejado' }] } },
    { type: 'assistant', isSidechain: true, uuid: 'lc-last', timestamp: at, message: { content: [{ type: 'text', text: 'Paso más reciente' }] } },
  ].map(line).join(''));
  const url = '/api/cards/largechild/conversation/tasks/alargechild';
  const latest = await api(url + '?limitEvents=2');
  assert.equal(latest.status, 200);
  assert.equal(latest.data.header, 'Investiga el archivo');
  assert.equal(latest.data.events.length, 2);
  assert.equal(latest.data.events[0].out, 'resultado emparejado');
  assert.equal(latest.data.events[1].md, 'Paso más reciente');
  const older = await api(url + `?limitEvents=2&before=${encodeURIComponent(latest.data.before)}`);
  assert.equal(older.status, 200);
  assert.equal(older.data.events[0].k, 'user');
  await appendFile(child, line({ type: 'assistant', isSidechain: true, uuid: 'lc-live', timestamp: at, message: { content: [{ type: 'text', text: 'Nuevo paso' }] } }));
  const next = await api(url + `?after=${encodeURIComponent(latest.data.after)}`);
  assert.equal(next.status, 200);
  assert.deepEqual(next.data.events.map((event: { md?: string }) => event.md), ['Nuevo paso']);
  const response = await fetch(base + '/api/events?conversation=largechild&task=alargechild&only=conversation');
  const reader = response.body!.getReader();
  const pushed: any[] = [];
  let raw = '';
  const reading = (async () => {
    try { for (;;) {
      const part = await reader.read(); if (part.done) break;
      raw += Buffer.from(part.value).toString();
      const frames = raw.split('\n\n'); raw = frames.pop() || '';
      for (const frame of frames) if (frame.startsWith('event: conversation-task\n')) pushed.push(JSON.parse(frame.slice(frame.indexOf('data: ') + 6)));
    } } catch { /* stream cancelled */ }
  })();
  try {
    assert.ok(await until(() => pushed.length > 0, 5000));
    await appendFile(child, line({ type: 'assistant', isSidechain: true, uuid: 'lc-pushed', timestamp: at, message: { content: [{ type: 'text', text: 'Paso enviado en vivo' }] } }));
    assert.ok(await until(() => pushed.some(page => page.events.some((event: { md?: string }) => event.md === 'Paso enviado en vivo')), 5000));
  } finally { await reader.cancel(); await reading; }
  await appendFile(transcript, line({ type: 'user', uuid: 'lc-done', timestamp: at, message: { content: '<task-notification><task-id>alargechild</task-id><status>completed</status><result>Resultado final del hijo</result></task-notification>' } }));
  const done = await api(url);
  assert.equal(done.data.status, 'done');
  assert.equal(done.data.result, 'Resultado final del hijo');
});

test('older child pages retain events that share one JSONL record', async () => {
  await session('blocks');
  await appendFile(join(home, 'projects', 'sample', 's-blocks.jsonl'), line({ type: 'assistant', uuid: 'blocks-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-blocks', name: 'Agent', input: { description: 'Haz cuatro pasos', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'blocks-result', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-blocks', content: 'launched' }] }, toolUseResult: { agentId: 'ablocks', status: 'async_launched' } }));
  const childDir = join(home, 'projects', 'sample', 's-blocks', 'subagents');
  await mkdir(childDir, { recursive: true });
  await writeFile(join(childDir, 'agent-ablocks.jsonl'), line({ type: 'user', isSidechain: true, uuid: 'blocks-user', message: { content: 'Haz cuatro pasos' } })
    + line({ type: 'assistant', isSidechain: true, uuid: 'blocks-assistant', message: { content: ['uno', 'dos', 'tres', 'cuatro'].map(text => ({ type: 'text', text })) } }));
  const url = '/api/cards/blocks/conversation/tasks/ablocks?limitEvents=2';
  const latest = await api(url);
  assert.deepEqual(latest.data.events.map((event: { md?: string }) => event.md), ['tres', 'cuatro']);
  const older = await api(url + `&before=${encodeURIComponent(latest.data.before)}`);
  assert.deepEqual(older.data.events.map((event: { md?: string }) => event.md), ['uno', 'dos']);
  const first = await api(url + `&before=${encodeURIComponent(older.data.before)}`);
  assert.deepEqual(first.data.events.map((event: { text?: string }) => event.text), ['Haz cuatro pasos']);
  assert.equal(first.data.hasMore, false);
});

test('a tool result at the history window edge keeps its preceding call', async () => {
  await session('edgepair');
  await appendFile(join(home, 'projects', 'sample', 's-edgepair.jsonl'), line({ type: 'assistant', uuid: 'edgepair-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-edgepair', name: 'Agent', input: { description: 'Lee el archivo', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'edgepair-result', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-edgepair', content: 'launched' }] }, toolUseResult: { agentId: 'aedgepair', status: 'async_launched' } }));
  const childDir = join(home, 'projects', 'sample', 's-edgepair', 'subagents');
  await mkdir(childDir, { recursive: true });
  await writeFile(join(childDir, 'agent-aedgepair.jsonl'), [
    { type: 'user', isSidechain: true, uuid: 'edge-user', message: { content: 'Lee el archivo' } },
    { type: 'assistant', isSidechain: true, uuid: 'edge-call', message: { content: [{ type: 'tool_use', id: 'edge-read', name: 'Read', input: { file_path: '/tmp/example' } }] } },
    { type: 'user', isSidechain: true, uuid: 'edge-result', message: { content: [{ type: 'tool_result', tool_use_id: 'edge-read', content: 'resultado unido' }] }, padding: 'x'.repeat(150_000) },
    { type: 'assistant', isSidechain: true, uuid: 'edge-later', message: { content: [{ type: 'text', text: 'z'.repeat(8 * 1024 * 1024) }] } },
  ].map(line).join(''));
  const page = await api('/api/cards/edgepair/conversation/tasks/aedgepair?limitEvents=2');
  assert.equal(page.status, 200);
  assert.equal(page.data.events[0].out, 'resultado unido');
});

test('a transcript owned cx lane is listed, detailed and completed; a foreign or reused unit is excluded', async () => {
  await session('lanes');
  const transcript = join(home, 'projects', 'sample', 's-lanes.jsonl');
  const codexHome = join(dir, 'codex-home');
  const date = new Date();
  const day = join(codexHome, 'sessions', String(date.getUTCFullYear()), String(date.getUTCMonth() + 1).padStart(2, '0'), String(date.getUTCDate()).padStart(2, '0'));
  await mkdir(day, { recursive: true });
  const rolloutId = '11111111-2222-4333-8444-555555555555';
  const rollout = join(day, `rollout-test-${rolloutId}.jsonl`);
  const at = (ms: number) => new Date(ms).toISOString();
  const started = Math.floor(Date.now() / 1000);
  await writeFile(rollout, [
    { type: 'session_meta', timestamp: at(started * 1000), payload: { id: rolloutId, cwd: dir } },
    { type: 'event_msg', timestamp: at(started * 1000), payload: { type: 'item_completed', item: { id: 'user-lane', type: 'UserMessage', content: [{ type: 'text', text: 'Revisa el servidor' }] } } },
    { type: 'event_msg', timestamp: at(started * 1000), payload: { type: 'item_completed', item: { id: 'text-lane', type: 'AgentMessage', content: [{ type: 'text', text: 'Paso de Codex' }] } } },
  ].map(line).join(''));
  const codex = join(dir, 'codex');
  await symlink(process.execPath, codex);
  const holder = spawn(codex, ['-e', 'require("node:fs").openSync(process.argv[1], "r"); setInterval(() => {}, 1000)', rollout], { stdio: 'ignore' });
  const state = join(dir, 'lane-state');
  const ctl = join(dir, 'lane-systemctl');
  const logAlias = join(dir, 'lane.log'), answerAlias = join(dir, 'lane.answer');
  const log = join(dir, 'lane.testlane.log'), answer = join(dir, 'lane.testlane.answer');
  const coldLogAlias = join(dir, 'cold.log'), coldAnswerAlias = join(dir, 'cold.answer');
  const failedLogAlias = join(dir, 'failed.log'), failedAnswerAlias = join(dir, 'failed.answer');
  const escapeAnswerAlias = join(dir, 'escape.answer');
  const outside = join(dir, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'marker.answer'), 'outside-file-marker');
  await symlink(join(outside, 'marker.answer'), join(dir, 'escape.testlane.answer'));
  const coldLog = join(dir, 'cold.testlane.log'), coldAnswer = join(dir, 'cold.testlane.answer');
  await writeFile(log, `cx: attempt=1 home=${codexHome}\nsession id: ${rolloutId}\n`);
  await writeFile(answer, '');
  await writeFile(coldLog, `cx: attempt=1 home=${codexHome}\nsession id: ${rolloutId}\ntestlane EXIT:0\n`);
  await writeFile(coldAnswer, 'Respuesta recuperada');
  await writeFile(state, 'active');
  const ctlCalls = join(dir, 'lane-systemctl.calls');
  await writeFile(ctl, `#!/bin/sh\necho "$*" >> '${ctlCalls}'\ncase "$*" in *cx-owned-lane.service*) printf 'ActiveState=%s\\nMainPID=${holder.pid}\\nExecMainStartTimestamp=@${started}\\nResult=success\\n' "$(cat '${state}')";; *cx-cold-lane.service*|*cx-escape-lane.service*) printf 'ActiveState=inactive\\nMainPID=0\\nExecMainStartTimestamp=@${started}\\nResult=success\\n';; *cx-failed-lane.service*) printf 'ActiveState=failed\\nMainPID=0\\nExecMainStartTimestamp=@${started}\\nResult=exit-code\\n';; *cx-reused.service*) printf 'ActiveState=active\\nMainPID=${holder.pid}\\nExecMainStartTimestamp=@${started}\\nResult=success\\n';; esac\n`);
  await chmod(ctl, 0o755);
  const previous = process.env.FORJA_SYSTEMCTL_BIN;
  process.env.FORJA_SYSTEMCTL_BIN = ctl;
  try {
    const call = (id: string, unit: string, when: number, variant: 'live' | 'cold' | 'failed' | 'escape' = 'live') => line({ type: 'assistant', uuid: `${id}-call`, timestamp: at(when), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `systemd-run --user --unit=${unit} env FORGE_LANE_RUN_ID=testlane cx --name testlane --log ${variant === 'cold' ? coldLogAlias : variant === 'failed' || variant === 'escape' ? failedLogAlias : logAlias} --answer ${variant === 'cold' ? coldAnswerAlias : variant === 'failed' ? failedAnswerAlias : variant === 'escape' ? escapeAnswerAlias : answerAlias} -- exec` } }] } });
    const result = (id: string, unit: string, when: number) => line({ type: 'user', uuid: `${id}-result`, timestamp: at(when), message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Running as unit: ${unit}.service` }] } });
    await appendFile(transcript, call('owned-launch', 'cx-owned-lane', (started - 1) * 1000) + result('owned-launch', 'cx-owned-lane', (started + 1) * 1000)
      + call('cold-launch', 'cx-cold-lane', (started - 1) * 1000, 'cold') + result('cold-launch', 'cx-cold-lane', (started + 1) * 1000)
      + call('failed-launch', 'cx-failed-lane', (started - 1) * 1000, 'failed') + result('failed-launch', 'cx-failed-lane', (started + 1) * 1000)
      + call('escape-launch', 'cx-escape-lane', (started - 1) * 1000, 'escape') + result('escape-launch', 'cx-escape-lane', (started + 1) * 1000)
      + call('reused-launch', 'cx-reused', (started - 3600) * 1000) + result('reused-launch', 'cx-reused', (started - 3599) * 1000));
    const route = '/api/cards/lanes/conversation/tasks';
    const listed = await api(route);
    assert.equal(listed.status, 200);
    assert.ok(listed.data.tasks.some((task: { id: string; kind: string; status: string }) => task.id === 'cx-owned-lane' && task.kind === 'lane' && task.status === 'running'));
    assert.ok(!listed.data.tasks.some((task: { id: string }) => task.id === 'cx-reused' || task.id === 'cx-foreign'));
    const recovered = await api(route + '/cx-cold-lane');
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.status, 'done');
    assert.equal(recovered.data.result, 'Respuesta recuperada');
    assert.ok(recovered.data.events.some((event: { md?: string }) => event.md === 'Paso de Codex'));
    const failed = await api(route + '/cx-failed-lane');
    assert.equal(failed.data.status, 'failed');
    assert.equal(failed.data.events[0].k, 'error');
    const escaped = await api(route + '/cx-escape-lane');
    assert.equal(escaped.status, 200);
    assert.equal(escaped.data.result, null);
    // the lane someone has open is read again on every request, not from the five-second list cache, so its end shows at once
    const unitReads = async () => (await readFile(ctlCalls, 'utf8').catch(() => '')).split('\n').filter(row => row.includes('cx-owned-lane.service')).length;
    const readsBefore = await unitReads();
    await api(route + '/cx-owned-lane'); await api(route + '/cx-owned-lane');
    assert.ok(await unitReads() - readsBefore >= 2, 'an open lane is read on each request');
    const live = await api(route + '/cx-owned-lane');
    assert.equal(live.status, 200);
    assert.equal(live.data.header, 'Revisa el servidor');
    assert.ok(live.data.events.some((event: { md?: string }) => event.md === 'Paso de Codex'));
    await appendFile(rollout, line({ type: 'event_msg', timestamp: at(Date.now()), payload: { type: 'item_completed', item: { id: 'new-lane', type: 'AgentMessage', content: [{ type: 'text', text: 'Nuevo paso Codex' }] } } }));
    const next = await api(route + `/cx-owned-lane?after=${encodeURIComponent(live.data.after)}`);
    assert.deepEqual(next.data.events.map((event: { md?: string }) => event.md), ['Nuevo paso Codex']);
    const response = await fetch(base + '/api/events?conversation=lanes&task=cx-owned-lane&only=conversation');
    const reader = response.body!.getReader();
    const pushed: any[] = [];
    let raw = '';
    const reading = (async () => {
      try { for (;;) {
        const part = await reader.read(); if (part.done) break;
        raw += Buffer.from(part.value).toString();
        const frames = raw.split('\n\n'); raw = frames.pop() || '';
        for (const frame of frames) if (frame.startsWith('event: conversation-task\n')) pushed.push(JSON.parse(frame.slice(frame.indexOf('data: ') + 6)));
      } } catch { /* stream cancelled */ }
    })();
    try {
      assert.ok(await until(() => pushed.length > 0, 5000));
      await appendFile(rollout, line({ type: 'event_msg', timestamp: at(Date.now()), payload: { type: 'item_completed', item: { id: 'pushed-lane', type: 'AgentMessage', content: [{ type: 'text', text: 'Paso Codex en vivo' }] } } }));
      assert.ok(await until(() => pushed.some(page => page.events.some((event: { md?: string }) => event.md === 'Paso Codex en vivo')), 5000));
      await writeFile(answer, 'A'.repeat(70_000) + ' password=samplefakevalue');
      await appendFile(log, 'testlane EXIT:0\n');
      await writeFile(state, 'inactive');
      holder.kill();
      assert.ok(await until(() => pushed.some(page => page.status === 'done' && typeof page.result === 'string' && page.result.includes('password=[oculto]')), 5000));
    } finally { await reader.cancel(); await reading; }
    const done = await api(route + '/cx-owned-lane');
    assert.equal(done.status, 200);
    assert.equal(done.data.status, 'done');
    assert.ok(done.data.result.length <= 65536);
    assert.ok(done.data.result.includes('password=[oculto]'));
    assert.ok(!done.data.result.includes('samplefakevalue'));
    assert.ok(done.data.events.length >= 2);
  } finally {
    holder.kill();
    if (previous === undefined) delete process.env.FORJA_SYSTEMCTL_BIN;
    else process.env.FORJA_SYSTEMCTL_BIN = previous;
  }
});

test('P2-8 task output pages end on a newline, so a secret is never split and shown joined', async () => {
  await session('secret');
  const transcript = join(home, 'projects', 'sample', 's-secret.jsonl');
  const tasksDir = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-secret', 'tasks');
  await mkdir(tasksDir, { recursive: true });
  try {
    await appendFile(transcript, line({ type: 'assistant', uuid: 's-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-secret', name: 'Bash', input: { description: 'Secreto', command: 'x', run_in_background: true } }] } })
      + line({ type: 'user', uuid: 's-res', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-secret', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'bsecret' } }));
    const secret = 'a1b2c3d4'.repeat(5);
    const filler = 'x'.repeat(32768 - 20) + '\n';
    await writeFile(join(tasksDir, 'bsecret.output'), `${filler}token ${secret}\nfin\n`);
    let after = Buffer.from('0').toString('base64url'), joined = '';
    for (let i = 0; i < 10; i++) {
      const page = await api(`/api/cards/secret/conversation/tasks/bsecret?after=${after}&limitBytes=32768`);
      assert.equal(page.status, 200);
      joined += page.data.chunk;
      if (page.data.eof) break;
      after = page.data.after;
    }
    assert.ok(!joined.includes(secret), 'the secret never shows, also when the pages are joined');
    assert.ok(joined.includes('[oculto]') && joined.endsWith('fin\n'), 'the line is there, redacted, and nothing is lost');
  } finally { await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 's-secret'), { recursive: true, force: true }); }
});

test('P2-7 expand reads the one record by its indexed offset, not the transcript from byte 0', async () => {
  await session('expand');
  const transcript = join(home, 'projects', 'sample', 's-expand.jsonl');
  // 96 MiB of earlier history, then the call and its result
  const filler = line({ type: 'user', uuid: 'filler', timestamp: new Date().toISOString(), message: { content: 'y'.repeat(1024 * 1024) } });
  const handle = await (await import('node:fs/promises')).open(transcript, 'a');
  for (let i = 0; i < 96; i++) await handle.write(filler.replace('"filler"', `"filler-${i}"`));
  await handle.close();
  await appendFile(transcript, line({ type: 'assistant', uuid: 'x-call', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-x', name: 'Bash', input: { description: 'Expandir', command: 'echo expand-me' } }] } })
    + line({ type: 'user', uuid: 'x-res', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-x', content: 'salida expandida' }] } }));
  await api('/api/cards/expand/conversation/tasks'); // the index catches up with the appended tail
  const t0 = performance.now();
  const expanded = await api('/api/cards/expand/conversation/c:x-call:0/expand');
  const ms = performance.now() - t0;
  assert.equal(expanded.status, 200);
  assert.deepEqual([expanded.data.command, expanded.data.output], ['echo expand-me', 'salida expandida']);
  assert.ok(ms < 250, `expand took ${ms.toFixed(0)} ms`);
});

test('P2-9 a queued prompt is consumed by its user row or expires when its turn ends; a later identical message shows', () => {
  const ts = (n: number) => new Date(1730000000000 + n * 1000).toISOString();
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: ts(1), message: { content: 'haz X' } },
    { type: 'attachment', uuid: 'q1', timestamp: ts(2), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'sí', origin: { kind: 'human' }, humanTurn: true } },
    { type: 'assistant', uuid: 'a1', timestamp: ts(3), message: { id: 'm1', content: [{ type: 'text', text: 'Hecho. ¿Sigo?' }] } },
    { type: 'system', subtype: 'turn_duration', uuid: 's1', timestamp: ts(4), durationMs: 2000 },
    { type: 'user', uuid: 'u2', timestamp: ts(60), message: { content: 'sí' } },
    { type: 'assistant', uuid: 'a2', timestamp: ts(61), message: { id: 'm2', content: [{ type: 'text', text: 'Sigo.' }] } },
  ];
  assert.deepEqual(normalizeClaude(rows).events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['haz X', 'sí', 'sí']);
  // the repeat inside the same turn is still recognised
  const same = [rows[0], rows[1], { type: 'user', uuid: 'u1b', timestamp: ts(3), message: { content: 'sí' } }, rows[2], rows[3]];
  assert.deepEqual(normalizeClaude(same).events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['haz X', 'sí']);
});

// Review round 3 (review3/report-opus.md).
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\u00a0/g, ' ').split('\n').map(row => row.trimEnd()).join('\n');
/** The session's registry entry as the real CLI writes it (pid, process start, tmux pane, status). */
async function registry(name: string, status: 'busy' | 'idle') {
  const pid = board.conversationSource(name)!.pid!;
  const paneId = (await tmux(config, ['display-message', '-p', '-t', `=${name}:`, '#{pane_id}'])).trim();
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, procStart: await procStart(pid), tmux: `${name}:@0.${paneId}`, sessionId: `s-${name}`, status }));
}

test('R3 P1-1 a live status line with any phrase before the ellipsis is running; a "●" answer line never is', async () => {
  const run = plain(await fixture('live-bypass-running'));
  const status = /^✻ Xxxxxxx… \(2m 56s · ↓ 1\.7k tokens\)$/m;
  assert.match(run, status);
  for (const [line, phrase] of [['✻ Running the ready gate… (2m 56s · ↓ 1.7k tokens)', 'Running the ready gate'], ['✻ Compacting conversation… (12s)', 'Compacting conversation'], ['✶ fix the flaky test in cards.ts… (3s)', 'fix the flaky test in cards.ts'], ['* Befuddling… ', 'Befuddling']]) {
    const parsed = parseClaudeScreen(run.replace(status, line));
    assert.equal(parsed.screen.kind, 'running', line);
    assert.equal(parsed.working?.verb, phrase, line);
  }
  const idle = plain(await fixture('composer-default'));
  for (const line of ['● Perfecto… ya quedó.', '● Revisando… (3s)', '✻ Listo… y algo más']) {
    const parsed = parseClaudeScreen(idle.replace('✻ Baked for 12s · done 8:07 AM', line));
    assert.deepEqual([parsed.screen.kind, parsed.working], ['composer', null], line);
  }
  // the streaming frame: Claude hides the status line and the bypass footer has no "esc to interrupt"; only the
  // session registry says a turn runs
  const streaming = plain(await fixture('running-streaming')).replace(/ {2}⏸ manual mode on · esc to interrupt/, '  Opus 5.5 | ctx: 437.9k/1000.0k (44%) | branch | branch\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents');
  assert.equal(parseClaudeScreen(streaming).screen.kind, 'composer');
  assert.equal(parseClaudeScreen(streaming, { busy: true }).screen.kind, 'running');
  assert.notEqual(parseClaudeScreen(streaming).screen.nonce, parseClaudeScreen(streaming, { busy: true }).screen.nonce);
  // a busy registry never turns a dialog into a running screen
  assert.equal(parseClaudeScreen(await fixture('permission-bash'), { busy: true }).screen.kind, 'permission');
});

test('R3 P1-1 a fleet pane working under a multi-word status, or streaming with a busy registry, is running', async () => {
  await session('phrase', '--mode bypassPermissions --work 8000', [{ type: 'permission-mode', permissionMode: 'bypassPermissions' }], `FAKE_STATUS='Running the ready gate'`);
  assert.equal((await api('/api/cards/phrase/send', 'POST', { text: 'trabaja', requireComposer: true })).status, 200);
  const running = await until(async () => { const r = await status('phrase'); return r.screen.kind === 'running' ? r : null; });
  assert.equal(running?.working?.verb, 'Running the ready gate');
  assert.deepEqual([(await control('phrase', 'model', 'claude-sonnet-5-5')).status, (await control('phrase', 'effort', 'high')).status], [200, 200], 'changes queue without opening a picker mid-turn');
  assert.doesNotMatch(await logOf('phrase'), /^line:\/model$/m);
  assert.equal((await control('phrase', 'interrupt')).status, 200);
  assert.ok(await until(async () => (await status('phrase')).screen.kind === 'composer'));

  await session('stream', '--mode bypassPermissions --work 8000', [{ type: 'permission-mode', permissionMode: 'bypassPermissions' }], 'FAKE_STREAM=1');
  assert.equal((await api('/api/cards/stream/send', 'POST', { text: 'trabaja', requireComposer: true })).status, 200);
  assert.ok(await until(async () => /^line:trabaja$/m.test(await logOf('stream'))));
  await wait(300);
  assert.equal((await status('stream')).screen.kind, 'composer', 'the screen alone cannot tell (status line hidden, bypass footer)');
  // without a registry entry the text still being drawn above the box keeps the picker shut
  assert.equal((await control('stream', 'model', 'claude-sonnet-5-5')).status, 200);
  assert.equal((await control('stream', 'permissionMode', 'plan')).status, 200);
  assert.doesNotMatch(await logOf('stream'), /^line:\/model$|^key:"\\u001b\[Z"$/m);
  await registry('stream', 'busy');
  const busy = await status('stream');
  assert.deepEqual([busy.screen.kind, busy.phase], ['running', 'working']);
  assert.equal((await control('stream', 'model', 'claude-sonnet-5-5')).status, 200);
  assert.doesNotMatch(await logOf('stream'), /^line:\/model$/m, 'the picker never opened mid-turn');
  assert.equal((await control('stream', 'interrupt')).status, 200);
  await registry('stream', 'idle');
  assert.ok(await until(async () => (await status('stream')).screen.kind === 'composer'));
});

test('R3 P1-2 /send never types /model or /effort with a value (they rewrite the home default); bare /model opens the picker', async () => {
  await session('slash', '', [], `FAKE_CLAUDE_TRANSCRIPT='${join(home, 'projects', 'sample', 's-slash.jsonl')}'`);
  for (const text of ['/model claude-sonnet-5-5', '/effort high', '  /model sonnet']) assert.equal((await api('/api/cards/slash/send', 'POST', { text, requireComposer: true })).status, 400, text);
  assert.equal((await api('/api/cards/slash/send', 'POST', { text: '/effort high' })).status, 400, 'the unguarded send too');
  await wait(300);
  assert.equal(await logOf('slash'), '', 'nothing reached the pane');
  assert.equal((await api('/api/cards/slash/send', 'POST', { text: '/model', requireComposer: true })).status, 200);
  assert.equal((await readFile(join(home, 'projects', 'sample', 's-slash.jsonl'), 'utf8')).trim().split('\n').length, 1, 'opening a menu writes no user row');
  assert.ok(await until(async () => (await status('slash')).screen.kind === 'menu'));
  assert.doesNotMatch(await logOf('slash'), /^set:/m);
});

test('R3 P2-a the screen is checked before Enter: a dialog gets no key and mismatched text is refused', async () => {
  await session('race', '--mode bypassPermissions', [], 'FAKE_DIALOG_ON_PASTE=1');
  assert.equal((await api('/api/cards/race/send', 'POST', { text: 'sigue con lo tuyo', requireComposer: true })).status, 409);
  assert.ok(await until(async () => (await status('race')).screen.kind === 'question'));
  const log = await logOf('race');
  assert.match(log, /^dialog:shown$/m);
  assert.doesNotMatch(log, /^key:/m, 'no Enter (nor any other key) into the dialog');
  assert.doesNotMatch(log, /^answered:/m);

  // A CLI redraw that changes the pasted text must not submit a different message as the owner's words.
  await session('mangle', '', [], 'FAKE_PASTE_MANGLE=1');
  assert.equal((await api('/api/cards/mangle/send', 'POST', { text: 'mi mensaje', requireComposer: true })).status, 409);
  const mangled = await logOf('mangle');
  assert.doesNotMatch(mangled, /^line:/m, 'never submit different text');
  assert.ok(!parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', '=mangle:'])).draft, 'nothing left in the box');
});

test('R3 P2-b a late picker never changes the home default and the request is accepted', async () => {
  await session('slowpick', '--mode bypassPermissions', [{ type: 'permission-mode', permissionMode: 'bypassPermissions' }], 'FAKE_PICKER_DELAY=3500');
  assert.equal((await control('slowpick', 'model', 'claude-sonnet-5-5')).status, 200);
  assert.match(await logOf('slowpick'), /^set:session:Sonnet 5\.5:high$/m);

  await session('latepick', '--mode bypassPermissions', [{ type: 'permission-mode', permissionMode: 'bypassPermissions' }], 'FAKE_PICKER_DELAY=7500');
  const late = await control('latepick', 'model', 'claude-sonnet-5-5');
  assert.equal(late.status, 200);
  assert.ok(['now', 'next-turn'].includes(late.data.applied));
  const log = await logOf('latepick');
  assert.doesNotMatch(log, /^set:default:/m);
});

test('R3 P2-c a footer redraw slower than 1.5 s is waited for: one press, the requested mode, no failure', async () => {
  await session('slowmode', '--mode acceptEdits --redraw 1800');
  assert.equal((await control('slowmode', 'permissionMode', 'plan')).status, 200);
  assert.equal(((await logOf('slowmode')).match(/^key:"\\u001b\[Z"$/gm) || []).length, 1);
  assert.equal((await status('slowmode')).permissionMode, 'plan');
});

test('R3 P2-d a draft that starts with a numbered item is still the input box', async () => {
  const idle = plain(await fixture('composer-default'));
  for (const draft of ['1. revisa esto', '2) y ❯ 1. Yes']) {
    const parsed = parseClaudeScreen(idle.replace(/^❯$/m, `❯ ${draft}`));
    assert.deepEqual([parsed.screen.kind, parsed.draft, parsed.dialog], ['composer', draft, null], draft);
  }
});

test('R3 P2-g /send takes text only on the input box (idle or running): an un-numbered selector is refused', async () => {
  await session('selector', '', [], `FAKE_CLAUDE_TRANSCRIPT='${join(home, 'projects', 'sample', 's-selector.jsonl')}'`);
  assert.equal((await api('/api/cards/selector/send', 'POST', { text: '/config' })).status, 200);
  assert.equal((await readFile(join(home, 'projects', 'sample', 's-selector.jsonl'), 'utf8')).trim().split('\n').length, 1, 'opening a menu writes no user row');
  assert.ok(await until(async () => (await status('selector')).screen.kind === 'unknown'));
  const before = await logOf('selector');
  assert.equal((await api('/api/cards/selector/send', 'POST', { text: 'hola', requireComposer: true })).status, 409);
  await wait(300);
  assert.equal(await logOf('selector'), before, 'nothing typed into the selector');
});

test('a long line in a short pane: the box shows only its tail and Forge still submits it once', async () => {
  await session('clip', '', [], 'FAKE_CLIP_ROWS=3');
  const text = `[OWNER] Sobre «${'una pregunta larga '.repeat(8)}»: ${'una respuesta larga '.repeat(12)}fin`;
  await automaticSend(config, board.pane('clip')!.id, text, board.conversationSource('clip'));
  assert.ok(await until(async () => (await logOf('clip')).includes(`line:${text}`)));
});

test('an Enter the CLI does not take is pressed again on the same text', async () => {
  await session('swallow', '', [], 'FAKE_SWALLOW_ENTER=1');
  await automaticSend(config, board.pane('swallow')!.id, 'respuesta de owner', board.conversationSource('swallow'));
  const log = await until(async () => { const keys = await logOf('swallow'); return keys.includes('line:respuesta de owner') ? keys : null; });
  assert.match(log!, /enter:swallowed[\s\S]*line:respuesta de owner/);
  assert.equal(log!.match(/^line:/gm)?.length, 1);
});

test('a later attempt that finds its own unsent text presses Enter on it without typing it again', async () => {
  await session('leftover', '', [], 'FAKE_CLIP_ROWS=3');
  const pane = board.pane('leftover')!.id;
  const text = `[OWNER] Sobre «${'otra pregunta '.repeat(10)}»: ${'su respuesta '.repeat(14)}fin`;
  await tmux(config, ['send-keys', '-t', pane, '-l', text]);
  // the whole text is in the box (typed key by key) before the later attempt looks at it
  assert.ok(await until(async () => /fin$/.test(parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', pane])).draft || '')));
  await automaticSend(config, pane, text, board.conversationSource('leftover'));
  const log = await until(async () => { const keys = await logOf('leftover'); return keys.includes('line:') ? keys : null; });
  assert.deepEqual(log!.match(/^line:.*$/gm), [`line:${text}`]);
});

test('routine run waits for a real-layout draft, then times out without touching it', async () => {
  assert.equal(parseClaudeScreen(await fixture('composer-draft')).draft, 'a draft the owner is still typing');
  const { name, pane, run } = await routinePane('draft');
  await tmux(config, ['send-keys', '-t', pane, '-l', 'human draft']);
  assert.ok(await until(async () => parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', pane])).draft === 'human draft'));
  process.env.FORJA_DRAFT_WAIT_MS = '250';
  try {
    await assert.rejects(run(), /draft in composer/);
    assert.equal(parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', pane])).draft, 'human draft');
    assert.doesNotMatch(await logOf(name), /^line:/m);
    assert.equal(board.card('routine-draft')?.runningSince, null);
  } finally { delete process.env.FORJA_DRAFT_WAIT_MS; }
});

test('routine run delivers once when a real-layout draft is cleared during the wait', async () => {
  const { name, pane, run } = await routinePane('cleared');
  await tmux(config, ['send-keys', '-t', pane, '-l', 'human draft']);
  assert.ok(await until(async () => parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', pane])).draft === 'human draft'));
  process.env.FORJA_DRAFT_WAIT_MS = '3000';
  try {
    const pending = run();
    await wait(150);
    assert.doesNotMatch(await logOf(name), /^line:/m);
    await tmux(config, ['send-keys', '-t', pane, 'C-u']);
    await pending;
    assert.equal((await logOf(name)).split('line:RUN-cleared').length - 1, 1);
  } finally { delete process.env.FORJA_DRAFT_WAIT_MS; }
});

test('routine run delivers immediately to an empty real-layout composer', async () => {
  assert.equal(parseClaudeScreen(await fixture('live-bypass-idle')).draft, '');
  const { name, run } = await routinePane('empty');
  await run();
  assert.equal((await logOf(name)).split('line:RUN-empty').length - 1, 1);
});

test('routine run leaves a permission dialog unanswered', async () => {
  assert.equal(parseClaudeScreen(await fixture('permission-bash')).screen.kind, 'permission');
  const { name, pane, run } = await routinePane('permission', 'FAKE_START_PERMISSION=1');
  assert.ok(await until(async () => parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', pane])).screen.kind === 'permission'));
  process.env.FORJA_DRAFT_WAIT_MS = '250';
  try {
    await assert.rejects(run(), /screen blocked/);
    assert.doesNotMatch(await logOf(name), /permission:answered|^line:/m);
    assert.equal(board.card('routine-permission')?.runningSince, null);
  } finally { delete process.env.FORJA_DRAFT_WAIT_MS; }
});

test('a scrolled message whose first visible row is blank is still Forge\u2019s own text in the box', async () => {
  const { draft } = parseClaudeScreen(await fixture('composer-scrolled-blank-first'));
  assert.ok(draft?.startsWith('P02 invented sample words') && draft.endsWith('harmless input box'));
  assert.equal(ownTyped(draft!, `P00 rows above the box\n\n${draft}`), true);
  assert.equal(ownTyped(draft!, `${draft} and words the box does not show`), false);
});

test('a retry empties leftover text taller than the box shows before typing', async () => {
  // an input box that shows its last 6 rows of 60 and, like the CLI, drops one row per Ctrl+U
  const box = `const rows=Array.from({length:60},(_,i)=>i%4===3?'':'leftover row '+i);const draw=()=>{const seen=rows.slice(-6),more=rows.length-seen.length;process.stdout.write('\\x1b[2J\\x1b[H'+[more?'─── ↑ '+more+' more '+'─'.repeat(40):'─'.repeat(50),...(seen.length?seen:['']).map((r,i)=>(more||i?(r?'  ':''):'❯ ')+r),'─'.repeat(50),'  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\\r\\n'))};process.stdin.setRawMode(true);process.stdin.on('data',d=>{for(const c of d)if(c===21)rows.pop();draw()});draw();`;
  const id = (await tmux(config, ['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'tall-leftover', '-x', '100', '-y', '30', process.execPath, '-e', box])).trim();
  const draft = async () => parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', id])).draft;
  assert.ok(await until(async () => !!(await draft())?.includes('leftover row 58')));
  await sendGuard(config, id, { requireComposer: true }, 'Hello')!.before();
  assert.equal(await draft(), '');
  await tmux(config, ['kill-session', '-t', '=tall-leftover']);
});

test('a send waits out a screen caught mid-redraw and refuses a dialog at once, pressing nothing in either', async () => {
  const pane = async (name: string, script: string) => (await tmux(config, ['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', name, '-x', '148', '-y', '46', 'bash', '-c', script])).trim();
  const show = (name: string) => `clear; cat '${join(screens, `${name}.txt`)}'`;
  const log = join(await mkdtemp(join(tmpdir(), 'forge-redraw-')), 'keys.txt');
  const guard = (id: string) => sendGuard(config, id, { requireComposer: true }, 'Hello')!.before();
  const redraw = await pane('redraw', `echo loading; sleep 0.6; ${show('live-bypass-idle')}; IFS= read -r -n 1 key; printf %s "$key" > '${log}'; sleep 60`);
  await guard(redraw);
  await assert.rejects(readFile(log, 'utf8'), { code: 'ENOENT' });
  const dialog = await pane('redraw-dialog', `${show('permission-bash')}; sleep 60`);
  assert.ok(await until(async () => parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', dialog])).screen.kind === 'permission'));
  const started = Date.now();
  await assert.rejects(guard(dialog), (error: Error & { screen?: string }) => error.message === 'screen blocked' && error.screen === 'permission');
  assert.ok(Date.now() - started < 1000, 'a known dialog is not waited for');
  await tmux(config, ['kill-session', '-t', '=redraw']); await tmux(config, ['kill-session', '-t', '=redraw-dialog']);
});

test('the owner\u2019s messages replace a draft left in the terminal; a direct send without the composer flag does not', async () => {
  await session('owner-draft');
  const pane = board.pane('owner-draft')!.id;
  const leave = async (draft: string) => { await tmux(config, ['send-keys', '-t', pane, '-l', draft]); assert.ok(await until(async () => parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', pane])).draft === draft)); };
  const lines = async () => (await logOf('owner-draft')).match(/^line:.*$/gm) || [];
  await leave('human draft');
  assert.equal((await api('/api/cards/owner-draft/send', 'POST', { text: 'Direct message' })).status, 409, 'a raw send never clears');
  assert.equal(parseClaudeScreen(await tmux(config, ['capture-pane', '-p', '-e', '-t', pane])).draft, 'human draft');
  assert.deepEqual(await lines(), []);
  // his board message and the conversation's composer: his words go in, in place of what the terminal held
  assert.equal((await api('/api/cards/owner-draft/message', 'POST', { text: 'Board message' })).status, 200);
  assert.ok(await until(async () => (await lines()).length === 1));
  assert.deepEqual(await lines(), ['line:[OWNER] Board message']);
  assert.ok(await until(async () => (await status('owner-draft')).screen.kind === 'composer', 15000));
  await leave('otro borrador');
  assert.equal((await api('/api/cards/owner-draft/send', 'POST', { text: 'Composed message', requireComposer: true })).status, 200);
  assert.ok(await until(async () => (await lines()).length === 2));
  assert.deepEqual(await lines(), ['line:[OWNER] Board message', 'line:Composed message']);
});

// Cropped capture-pane -pe output, with the working directory replaced.
test('Codex 0.179 distinguishes styled composer drafts from selected permission options', async () => {
  const { draft, permission } = JSON.parse(await readFile(join(screens, '../composers.json'), 'utf8'));
  for (const prefix of ['No', 'Yes', 'Continue', 'Allow', 'Deny', 'Trust', 'Cancel', '1.']) {
    const screen = parseCodexScreen(draft.replace('No', prefix));
    assert.equal(screen.screen.kind, 'composer', prefix);
    assert.equal(screen.draft, prefix + ' changes. Reply only ok.');
  }
  assert.equal(parseCodexScreen(permission).screen.kind, 'permission');
  assert.equal(parseCodexScreen(permission.replace('date', 'context')).draft, null);
});

test('Claude 2.1.354 suggestion versus the same typed draft with and without color', async () => {
  const { ghost, typed, color, colortyped } = JSON.parse(await readFile(join(screens, '../composers.json'), 'utf8'));
  assert.equal(parseClaudeScreen(color).draft, '');
  assert.equal(parseClaudeScreen(colortyped).draft, 'Test 5.');
  assert.equal(parseClaudeScreen(ghost).draft, '');
  assert.equal(parseClaudeScreen(typed).draft, 'Test 7.');
});
