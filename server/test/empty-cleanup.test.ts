import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { emptyCardDecision, probeEvents } from '../src/empty-cleanup.js';
import { validate, type Config } from '../src/config.js';
import type { StoredCard, StoredQuestion } from '../src/types.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-test-empty-${process.pid}`;
const old = new Date(Date.now() - 31 * 60000).toISOString();
const base = (): StoredCard => ({ id: 'probe', kind: 'session', title: 'probe', board: 'work', updatedAt: old, goneSince: old, closedAt: null, agent: 'claude', lastSaid: '' });
const config = (home: string, mode: 'off' | 'log' | 'on' = 'log'): Config => validate({
  listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, cleanup: { empty: mode },
  boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archive'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
  agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'fakeclaude', resume: 'fakeclaude' } },
});

test('every independent record of intent or work keeps a gone card', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-empty-facts-'));
  try {
    const cfg = config(join(dir, '.claude'));
    const decide = (card: StoredCard, questions: Record<string, StoredQuestion> = {}, cards: Record<string, StoredCard> = { probe: card }, answers: { card: string }[] = [], automated = false) => emptyCardDecision(cfg, card, cards, questions, answers, Date.now(), false, automated);
    assert.equal((await decide(base())).remove, true);
    for (const extra of [
      { held: [{ id: 'unsent-1', text: 'Keep', at: old, state: 'not_sent' as const }] }, { sleptAt: old }, { pinned: true }, { createdAt: old }, { createdBy: 'owner' }, { startedBy: 'owner' }, { nameSource: 'owner' as const },
      { work: 'Build it' }, { touches: ['server'] }, { requestedBy: 'owner' }, { pending: [{ noteId: 'n', title: 'Task', at: old, by: 'owner' }] }, { pendingBriefs: { n: 'Do it' } }, { need: 'ask' as const },
      { delivery: { reason: 'Done', at: old } }, { links: [{ title: 'Result', url: '/result', at: old }] }, { lines: [{ by: 'owner', text: 'Keep', at: old }] },
      { thread: [{ from: 'owner' as const, text: 'Keep', at: old }] }, { customer: { name: 'Customer', lastFrom: 'customer' as const, lastAt: old, lastText: 'Help' } },
    ]) assert.equal((await decide({ ...base(), ...extra })).remove, false, JSON.stringify(extra));
    assert.equal((await decide(base(), { q: { id: 'q', cardId: 'probe', session: 'probe', text: 'Why?', askedAt: old, via: 'board' } })).remove, false);
    assert.equal((await decide(base(), { q: { id: 'q', cardId: 'probe', session: 'probe', text: 'Why?', askedAt: old, via: 'board', closedAt: old } })).remove, false);
    assert.equal((await decide(base(), {}, { probe: base(), note: { id: 'note', kind: 'note', updatedAt: old, createdBy: 'probe' } })).remove, false);
    assert.equal((await decide(base(), {}, { probe: base() }, [{ card: 'probe' }])).remove, false);
    assert.equal((await decide(base(), {}, { probe: base() }, [], true)).remove, false);
    const routineConfig = { ...cfg, routines: [{ id: 'daily', name: 'Daily', cadence: 'daily', session: 'probe' }] };
    assert.equal((await emptyCardDecision(routineConfig, base(), { probe: base() }, {}, [], Date.now(), false, false)).remove, false);
    assert.equal((await emptyCardDecision(cfg, base(), { probe: base() }, {}, [], Date.now(), true, false)).remove, false);
    assert.equal((await decide({ ...base(), goneSince: new Date(Date.now() - 29 * 60000).toISOString() })).remove, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('normalized exchanges protect customers; a short probe without tools is empty', () => {
  assert.equal(probeEvents([{ k: 'user', text: 'hola' }, { k: 'text', md: 'hola' }]).remove, true);
  assert.equal(probeEvents([{ k: 'user', text: 'hola' }, { k: 'tool' }]).remove, false);
  assert.equal(probeEvents([{ k: 'user', text: 'Help with a build' }, { k: 'text', md: 'Okay' }]).remove, false);
  assert.equal(probeEvents([{ k: 'user', text: 'Need help with my account' }, { k: 'text', md: 'I can help' }, { k: 'user', text: 'Here are details' }]).remove, false);
});

test('a customer conversation read through the transcript normalizer is retained', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-empty-customer-'));
  try {
    const home = join(dir, '.claude');
    await mkdir(join(home, 'projects', 'work'), { recursive: true });
    const id = '11111111-1111-4111-8111-111111111111';
    const rows = [
      { type: 'user', uuid: 'u1', timestamp: old, message: { content: 'Can you help my account?' } },
      { type: 'assistant', uuid: 'a1', timestamp: old, message: { content: [{ type: 'text', text: 'Yes, what happened?' }] } },
      { type: 'user', uuid: 'u2', timestamp: old, message: { content: 'My team cannot sign in.' } },
      { type: 'assistant', uuid: 'a2', timestamp: old, message: { content: [{ type: 'text', text: 'I will check.' }] } },
    ];
    await writeFile(join(home, 'projects', 'work', `${id}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const card = { ...base(), id: 'customer', resumeId: id, resumeHome: home };
    const result = await emptyCardDecision(config(home), card, { customer: card }, {}, [], Date.now(), false, false);
    assert.equal(result.remove, false);
    assert.match(result.why, /exchange/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('off leaves empty cards untouched, log writes one would-remove line, on saves removal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-empty-modes-'));
  try {
    for (const mode of ['off', 'log', 'on'] as const) {
      const folder = join(dir, mode); await mkdir(folder);
      const store = new Store(join(folder, 'state.json')); await store.set(base());
      const cfg = config(join(folder, '.claude'), mode);
      if (mode === 'log') delete cfg.cleanup; // the default is the shadow mode
      const board = new BoardService(cfg, store);
      await board.refresh(); await board.refresh();
      const kept = !!store.cards.probe;
      assert.equal(kept, mode !== 'on', mode);
      const log = await readFile(join(folder, 'audit.log'), 'utf8').catch(() => '');
      assert.equal(log.trim().split('\n').filter(Boolean).length, mode === 'off' ? 0 : 1, mode);
      if (mode !== 'off') assert.match(log, mode === 'log' ? /would remove empty session/ : /remove empty session/);
      const persisted = new Store(join(folder, 'state.json')); await persisted.load();
      assert.equal(!!persisted.cards.probe, kept);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
