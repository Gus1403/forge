import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';

const base = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
  boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {} };

test('a configured missing add-on stops startup; a generic config exposes generic state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-addon-contract-'));
  const previous = process.env.FORJA_CONFIG;
  const allow = process.env.FORJA_ALLOW_NO_AUTH;
  try {
    process.env.FORJA_ALLOW_NO_AUTH = '1';
    process.env.FORJA_CONFIG = join(dir, 'config.json');
    await writeFile(process.env.FORJA_CONFIG, JSON.stringify({ ...base, addons: { path: join(dir, 'missing') } }));
    await assert.rejects(loadConfig(), /Configured Forge add-on is missing:/);
    await writeFile(process.env.FORJA_CONFIG, JSON.stringify(base));
    const config = await loadConfig();
    const board = new BoardService(config, new Store(join(dir, 'state.json')));
    assert.deepEqual(board.state.boards.map(item => item.id), ['work']);
    assert.deepEqual(board.state.addon, { ownerLabel: 'Owner', ownerTag: '[OWNER]', tagLabels: {}, folders: [{ id: 'work', label: 'Work', prefixes: [] }], namingPrefixes: [], questionChannel: null, questionDescription: null });
  } finally {
    if (previous === undefined) delete process.env.FORJA_CONFIG;
    else process.env.FORJA_CONFIG = previous;
    if (allow === undefined) delete process.env.FORJA_ALLOW_NO_AUTH;
    else process.env.FORJA_ALLOW_NO_AUTH = allow;
    await rm(dir, { recursive: true, force: true });
  }
});
