import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panes, tmux } from '../src/tmux.js';
import type { Config } from '../src/config.js';

test('tmux pane inventory stays parseable when the service has the C locale', async () => {
  const prior = { socket: process.env.FORJA_TMUX_SOCKET, all: process.env.LC_ALL, ctype: process.env.LC_CTYPE, lang: process.env.LANG };
  process.env.FORJA_TMUX_SOCKET = `forja-locale-${process.pid}`;
  process.env.LC_ALL = 'C';
  delete process.env.LC_CTYPE;
  delete process.env.LANG;
  const config = {} as Config;
  try {
    await tmux(config, ['new-session', '-d', '-s', 'locale', 'sleep 10']);
    const pane = (await panes(config)).find(item => item.session === 'locale');
    assert.ok(pane, 'the created session should appear in the pane inventory');
    assert.ok(pane.id.startsWith('%'));
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    for (const [key, value] of Object.entries({ FORJA_TMUX_SOCKET: prior.socket, LC_ALL: prior.all, LC_CTYPE: prior.ctype, LANG: prior.lang })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
