import test from 'node:test';
import assert from 'node:assert/strict';
import { tmuxTarget } from '../src/agent-socket.js';

test('the calling session is resolved from the real $TMUX format and prefers the pane', () => {
  assert.equal(tmuxTarget('/tmp/tmux-1000/default,255246,2'), '$2'); // real tmux: no "$" in the variable
  assert.equal(tmuxTarget('/tmp/x,1,$7'), '$7');
  assert.equal(tmuxTarget('/tmp/x,1,2', '%14'), '%14');
  assert.equal(tmuxTarget('/tmp/x,1,2', '14; rm'), '$2');
  assert.equal(tmuxTarget('/tmp/x,1,abc'), null);
});
