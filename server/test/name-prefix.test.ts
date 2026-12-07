import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardNamePrefix, homeBoard, validate, type Config } from '../src/config.js';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';

const board = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], ...extra });
const config = (boards: unknown[]) => validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards, agents: {} } as unknown as Config);

test('a board names new sessions with its own prefix, else its literal folder pattern, else nothing', () => {
  assert.equal(boardNamePrefix({ namePrefix: 'team-' }), 'team-');
  assert.equal(boardNamePrefix({ namePrefix: '', match: ['^project-'] }), '', 'an explicit empty prefix wins');
  assert.equal(boardNamePrefix({ match: ['^project-', '^proj-'] }), 'project-');
  assert.equal(boardNamePrefix({ match: ['^clients?-'] }), '', 'a pattern that is not a literal prefix gives none');
  assert.equal(boardNamePrefix({}), '');
  const cfg = config([board('work'), board('projects', { default: true, namePrefix: 'project-' })]);
  assert.equal(homeBoard(cfg).id, 'projects');
  assert.equal(homeBoard(config([board('work'), board('other')])).id, 'work');
});

test('a namePrefix that could not start a session name is refused', () => {
  for (const namePrefix of ['Project-', 'project', 'pro ject-', '-', 7]) assert.throws(() => config([board('work', { namePrefix })]), /Invalid namePrefix for work/);
  assert.doesNotThrow(() => config([board('work', { namePrefix: '' })]));
  assert.doesNotThrow(() => config([board('work', { namePrefix: 'my-team-' })]));
});

test('the state tells the screen each board prefix, so new chats and notes are named by configuration', async () => {
  const store = new Store(join(await mkdtemp(join(tmpdir(), 'forja-name-prefix-')), 'state.json')); await store.load();
  const service = new BoardService(config([board('work', { default: true }), board('projects', { match: ['^project-'] }), board('clients', { match: ['^client-'], namePrefix: 'customer-', customers: true })]), store);
  assert.deepEqual(service.state.boards.map(item => [item.id, item.namePrefix]), [['work', ''], ['projects', 'project-'], ['clients', 'customer-']]);
});
