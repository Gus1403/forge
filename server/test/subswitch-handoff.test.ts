import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeNormalizer, normalizeClaude } from '../../shared/transcript.mjs';
import { transcriptById, ownerTyped, transcriptActivity } from '../src/links.js';
import { validate } from '../src/config.js';
import { ConversationService } from '../src/conversation.js';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-test-handoff-${process.pid}`;

const at = (n: number) => new Date(Date.UTC(2026, 10, 14, 10, 0, n)).toISOString();
const user = (text: string, n: number) => ({ type: 'user', uuid: `u-${n}`, timestamp: at(n), message: { content: text } });
const answer = (text: string, n: number) => ({ type: 'assistant', uuid: `a-${n}`, timestamp: at(n), message: { content: [{ type: 'text', text }] } });
const limit = (text: string, n: number) => ({ ...answer(text, n), isApiErrorMessage: true });
const row = (value: object) => JSON.stringify(value) + '\n';

test('a handled limit and handoff render as the original prompt followed by the real answer', () => {
  const records = [user('Finish the report', 0), limit("You've hit your weekly limit", 1), user('[subswitch] Continue the same task', 2), answer('Report ready', 3)];
  const n = new ClaudeNormalizer();
  n.push(records.slice(0, 2));
  assert.deepEqual(n.events.map(event => event.k), ['user', 'error']);
  const change = n.push(records.slice(2));
  assert.deepEqual(n.events.map(event => [event.k, event.text || event.md]), [['user', 'Finish the report'], ['text', 'Report ready']]);
  assert.ok(change.removed.includes('e:a-1:0'), 'the streaming view must remove an error already shown');
  assert.deepEqual(normalizeClaude(records).events.map(event => event.k), ['user', 'text']);
});

test('legacy handoffs are hidden; a limit without a later handoff stays visible', () => {
  for (const opening of ['The account was moved after a usage wall.', 'subswitch moved this session to a working Claude account']) {
    const events = normalizeClaude([user('Try again', 0), limit("You've hit your monthly spend limit", 1), user(`${opening} Keep working`, 2), answer('Done', 3)]).events;
    assert.deepEqual(events.map(event => event.k), ['user', 'text']);
  }
  assert.deepEqual(normalizeClaude([user('Try again', 0), limit("You've hit your 5-hour limit", 1)]).events.map(event => event.k), ['user', 'error']);
  assert.deepEqual(normalizeClaude([user('I quoted [subswitch] in the middle', 0), limit('API failed', 1), user('[subswitch] Continue', 2)]).events.map(event => event.k), ['user', 'error']);
});

test('card preview and owner prompt tracking ignore the handoff and handled limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-handoff-test-'));
  const home = join(dir, 'home');
  try {
    await mkdir(join(home, 'projects', 'sample'), { recursive: true });
    await mkdir(join(home, 'sessions'));
    const config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: { claude: { label: 'Claude', process: 'claude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'claude' } }, sessionCwd: dir });
    const file = join(home, 'projects', 'sample', 'handoff-test.jsonl');
    await writeFile(file, [answer('Prior real answer', 0), user('Finish the report', 1), limit("You've hit your weekly limit", 2), user('[subswitch] Continue', 3)].map(row).join(''));
    const preview = await transcriptById(config, home, 'handoff-test');
    assert.equal(preview.lastText, 'Prior real answer');
    assert.equal(preview.lastMessageKey, 't:handoff-test:a-0');
    assert.equal(preview.replyCandidate, false);
    assert.deepEqual(await ownerTyped(config, home, undefined, 'handoff-test', Date.parse(at(0))), ['Finish the report']);
    const activity = await transcriptActivity(config, home, undefined, 'handoff-test');
    assert.equal(activity?.lastTurnAt, Date.parse(at(2)), 'the handoff does not restart the activity clock');
    const store = new Store(join(dir, 'state.json'));
    await store.load();
    await store.set({ id: 'handoff-card', kind: 'session', board: 'work', title: 'Report', agent: 'claude', updatedAt: at(3), resumeId: 'handoff-test', resumeHome: home, lastSaid: "You've hit your weekly limit", replyKey: 't:handoff-test:a-2', replyBaselineKey: 't:handoff-test:a-0', awaitingReply: true, thread: [{ from: 'owner', text: 'Finish the report', at: at(1) }] } as any);
    const board = new BoardService(config, store);
    await board.refresh();
    assert.equal(board.card('handoff-card')?.lastSaid, 'Prior real answer');
    assert.equal(board.card('handoff-card')?.awaitingReply, true);
    assert.equal(board.card('handoff-card')?.repliedAt, undefined);
    assert.equal(board.card('handoff-card')?.replyKey, 't:handoff-test:a-0');
    assert.deepEqual(board.card('handoff-card')?.thread.map(entry => entry.from), ['owner']);
    await appendFile(file, row(answer('Report ready', 4)));
    store.cards['handoff-card'].goneSince = undefined;
    await board.refresh();
    assert.equal(board.card('handoff-card')?.lastSaid, 'Report ready');
    assert.equal(board.card('handoff-card')?.awaitingReply, false);
    assert.equal(board.card('handoff-card')?.thread.at(-1)?.text, 'Report ready');
    await writeFile(file, [answer('Prior real answer', 0), user('Finish the report', 1), limit("You've hit your weekly limit", 2)].map(row).join(''));
    assert.equal((await transcriptById(config, home, 'handoff-test')).lastText, "You've hit your weekly limit");
    await writeFile(file, [user('Finish the report', 1), limit("You've hit your weekly limit", 2), user('[subswitch] Continue', 3)].map(row).join(''));
    assert.deepEqual(await transcriptById(config, home, 'handoff-test').then(facts => [facts.lastText, facts.lastMessageKey, facts.replyCandidate]), ['Finish the report', 'u:handoff-test:u-1', false]);
    store.cards['handoff-card'].lastSaid = '[subswitch] Continue';
    store.cards['handoff-card'].awaitingReply = true;
    store.cards['handoff-card'].goneSince = at(3);
    await board.refresh();
    assert.equal(board.card('handoff-card')?.lastSaid, 'Finish the report');
    assert.equal(board.card('handoff-card')?.awaitingReply, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a live conversation retracts an already streamed limit when the handoff arrives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-handoff-stream-'));
  const home = join(dir, 'home');
  let service: ConversationService | undefined;
  try {
    await mkdir(join(home, 'projects', 'sample'), { recursive: true });
    await mkdir(join(home, 'sessions'));
    const config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: { claude: { label: 'Claude', process: 'claude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'claude' } }, sessionCwd: dir });
    const file = join(home, 'projects', 'sample', 'handoff-live.jsonl');
    await writeFile(file, [user('Finish the report', 0), limit("You've hit your weekly limit", 1)].map(row).join(''));
    const board = { config, card: () => ({ id: 'card', agent: 'claude', conversation: true }), conversationSource: () => ({ home, id: 'handoff-live' }), pane: () => undefined, subscribe: () => () => {}, store: { cards: {}, path: join(dir, 'state.json') } } as any;
    service = new ConversationService(board, false);
    const before = await service.page('card');
    assert.deepEqual(before.events.map(event => event.k), ['user', 'error']);
    const frames: { type: string; value: any }[] = [];
    const stop = await service.watch('card', (type, value) => frames.push({ type, value }));
    await appendFile(file, [user('[subswitch] Continue', 2), answer('Report ready', 3)].map(row).join(''));
    const deadline = Date.now() + 3000;
    while (!frames.some(frame => frame.type === 'conversation-reset') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
    const reset = frames.findIndex(frame => frame.type === 'conversation-reset');
    assert.ok(reset >= 0, 'the stream resets when it must retract an earlier event');
    assert.deepEqual(frames[reset + 1]?.value.events.map((event: any) => [event.k, event.text || event.md]), [['user', 'Finish the report'], ['text', 'Report ready']]);
    assert.deepEqual((await service.page('card')).events.map(event => event.k), ['user', 'text']);
    stop();
  } finally { service?.close(); await rm(dir, { recursive: true, force: true }); }
});
