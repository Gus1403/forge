import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanTranscript } from '../src/links.js';
import { KeptFiles } from '../src/kept-files.js';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { validate } from '../src/config.js';

process.env.FORJA_TMUX_SOCKET = `forja-review6-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
delete process.env.TMUX; delete process.env.TMUX_PANE;
const assistant = (url: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: url }] } });

async function files() {
  const dir = await mkdtemp(join(tmpdir(), 'forja-review6-'));
  const root = join(dir, 'root'); const outside = join(dir, 'outside');
  await mkdir(root); await mkdir(outside);
  const config = validate({ listen: { host: '127.0.0.1', port: 4797 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }], agents: {}, fileRoots: [root], linkHosts: ['example.test'], timezone: 'UTC' });
  return { dir, root, outside, config, close: () => rm(dir, { recursive: true, force: true }) };
}

test('file response keeps the verified descriptor when a linked pathname changes', async () => {
  const f = await files();
  try {
    const path = join(f.root, 'report.html'); await writeFile(path, 'inside');
    const external = join(f.outside, 'private.html'); await writeFile(external, 'outside');
    const content = await new KeptFiles(() => join(f.dir, 'files')).serve(path);
    assert.ok('body' in content);
    await rm(path); await symlink(external, path);
    assert.equal(content.body.toString(), 'inside');
  } finally { await f.close(); }
});

test('transcript discovery rejects session and project symlinks outside their home', async () => {
  const f = await files();
  try {
    const home = join(f.dir, 'home'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'one'), { recursive: true });
    const externalSession = join(f.outside, '1.json'); await writeFile(externalSession, '{"sessionId":"sid"}');
    const transcript = join(f.outside, 'sid.jsonl'); await writeFile(transcript, assistant('https://example.test/private'));
    await symlink(externalSession, join(home, 'sessions', '1.json'));
    await symlink(transcript, join(home, 'projects', 'one', 'sid.jsonl'));
    assert.deepEqual(await scanTranscript(f.config, home, 1), []);
    await rm(join(home, 'sessions', '1.json')); await writeFile(join(home, 'sessions', '1.json'), '{"sessionId":"sid"}');
    assert.deepEqual(await scanTranscript(f.config, home, 1), []);
  } finally { await f.close(); }
});

test('transcript cache retains a verified path and invalidates it when removed', async () => {
  const f = await files();
  try {
    const home = join(f.dir, 'home'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'z'), { recursive: true });
    await writeFile(join(home, 'sessions', '2.json'), '{"sessionId":"sid"}');
    const original = join(home, 'projects', 'z', 'sid.jsonl'); await writeFile(original, assistant('https://example.test/original'));
    assert.deepEqual((await scanTranscript(f.config, home, 2)).map(x => x.url), ['https://example.test/original']);
    await mkdir(join(home, 'projects', 'a')); await writeFile(join(home, 'projects', 'a', 'sid.jsonl'), assistant('https://example.test/new'));
    assert.deepEqual((await scanTranscript(f.config, home, 2)).map(x => x.url), ['https://example.test/original']);
    await rm(original);
    assert.deepEqual((await scanTranscript(f.config, home, 2)).map(x => x.url), ['https://example.test/new']);
  } finally { await f.close(); }
});

async function boardFixture() {
  const f = await files();
  let time = '2026-10-14T12:00:00Z';
  const store = new Store(join(f.dir, 'state.json')); await store.load();
  const board = new BoardService(f.config, store, () => new Date(time));
  return { ...f, store, board, setTime: (value: string) => { time = value; } };
}

test('a structured question reopens an archived program and stays dotted after seen', async () => {
  const f = await boardFixture();
  try {
    await f.store.set({ id: 'waiting', kind: 'session', board: 'work', title: 'Waiting', updatedAt: '2026-10-14T12:00:00Z', workedAt: '2026-10-14T12:00:00Z', closedAt: '2026-10-14T11:00:00Z', question: { id: 'q1', text: 'Decision?', askedAt: '2026-10-14T11:30:00Z' } });
    await f.board.refresh();
    assert.equal(f.board.card('waiting')?.closedAt, null);
    assert.equal(f.board.card('waiting')?.why, 'question'); assert.equal(f.board.card('waiting')?.dot, true);
    await f.board.seen('waiting'); assert.equal(f.board.card('waiting')?.dot, true);
  } finally { await f.close(); }
});

test('a stopped program rests after seen and keeps its last line', async () => {
  const f = await boardFixture();
  try {
    await f.store.set({ id: 'idle', kind: 'session', board: 'work', title: 'Idle', updatedAt: '2026-10-14T11:00:00Z', workedAt: '2026-10-14T11:00:00Z', lastSaid: 'Waiting for input.' });
    await f.board.refresh();
    assert.equal(f.board.card('idle')?.why, 'closed'); assert.equal(f.board.card('idle')?.dot, false);
    await f.board.seen('idle');
    assert.equal(f.board.card('idle')?.turn, 'rest'); assert.equal(f.board.card('idle')?.line, 'Waiting for input.');
  } finally { await f.close(); }
});
