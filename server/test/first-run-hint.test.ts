import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstRunHint } from '../src/sessions.js';

test('a Claude first-run or login screen is reported as not logged in', () => {
  assert.match(firstRunHint('claude', " Let's get started.\n Choose the text style that looks best with your terminal\n ❯ ✔ Auto (match terminal)\n") || '', /^not logged in$/);
  assert.match(firstRunHint('claude', 'Select login method:\n ❯ 1. Claude account with subscription\n') || '', /^not logged in$/);
});

test('a Codex sign-in screen is reported as not logged in', () => {
  assert.match(firstRunHint('codex', '  Welcome to Codex\n> 1. Sign in with ChatGPT\n  2. Sign in with Device Code\n  Press enter to continue\n') || '', /^not logged in$/);
});

test('an ordinary screen or another agent gets no hint', () => {
  assert.equal(firstRunHint('claude', '❯ \n  ? for shortcuts\n'), null);
  assert.equal(firstRunHint('codex', '› Ask Codex to do anything\n'), null);
  assert.equal(firstRunHint('shell', 'Sign in with ChatGPT'), null);
});
