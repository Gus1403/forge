#!/usr/bin/env node
// The e2e fake agent: the paste agent of server/test/fixtures (bracketed paste, one ECHO line per submitted line) plus
// what iteration 7 measures. It writes a Claude-like home (sessions/<pid>.json -> projects/fake/<id>.jsonl) so the
// server reads its conversation id and its last sentence, and it obeys three submitted lines:
//   WORK          shows "✻ Working… (Ns · esc to interrupt)" on its last line, refreshed every 300 ms
//   STOP <text>   stops working, prints <text> and appends it to the transcript as the assistant's message
//   SAY <text>    prints <text> and appends it to the transcript (without working first)
// `--resume <id>` reuses that conversation id and prints RESUMED:<id>, as `claude --resume` would.
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
const id = resume || randomUUID();
const home = process.env.FAKE_HOME;
const transcript = home ? join(home, 'projects', 'fake', `${id}.jsonl`) : null;
if (home) {
  mkdirSync(join(home, 'sessions'), { recursive: true });
  mkdirSync(join(home, 'projects', 'fake'), { recursive: true });
  // The transcript exists from the start: the server indexes project files once per two minutes.
  appendFileSync(transcript, '');
  writeFileSync(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id }));
}
function said(text) {
  if (transcript) appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n');
}

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdout.write(`\x1b[?2004h${resume ? `RESUMED:${resume}\r\n` : ''}PROMPT:ready\r\n`);
let working = null;
let lane = null;
let waiting = false;
let started = 0;
const tick = () => process.stdout.write(`\r\x1b[2K✻ Working… (${Math.floor((Date.now() - started) / 1000)}s · esc to interrupt)`);
function stop() { if (working) { clearInterval(working); working = null; process.stdout.write('\r\x1b[2K'); } }
function line(text) {
  if (working) process.stdout.write('\r\x1b[2K');
  if (waiting) { process.stdout.write('\r\x1b[2K'); waiting = false; }
  process.stdout.write(`ECHO:${text.replaceAll('\n', '\\n').replaceAll('\r', '\\r')}\r\n`);
  if (text === '/exit') process.exit(0);
  if (text === 'WORK') { if (!working) { started = Date.now(); working = setInterval(tick, 300); } tick(); return; }
  if (text === 'WAIT') { stop(); waiting = true; process.stdout.write('✻ Waiting for 1 background agent to finish'); return; }
  if (text === 'LANE') {
    stop();
    // a real launch: the session's own call and systemd's answer to it
    const calledAt = new Date().toISOString();
    const codex = spawn(process.env.FORJA_FAKE_CODEX, ['120'], { stdio: 'ignore' });
    lane = codex;
    writeFileSync(process.env.FORJA_FAKE_UNIT_PID, String(codex.pid));
    writeFileSync(process.env.FORJA_FAKE_UNIT_STATE, 'active');
    if (transcript) appendFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: calledAt, message: { content: [{ type: 'tool_use', id: 'toolu_fake_launch', input: { command: 'systemd-run --user --unit=cx-fake --wait /bin/sh' } }] } }) + '\n' + JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fake_launch', content: 'Running as unit: cx-fake.service; invocation ID: 0' }] } }) + '\n');
    spawn('sh', ['-c', 'while systemctl --user is-active cx-fake >/dev/null; do sleep 0.2; done'], { stdio: 'ignore', env: { ...process.env, PATH: `${process.env.FORJA_FAKE_BIN}:${process.env.PATH}` } });
    process.stdout.write('❯\r\n2 shells\r\n'); return;
  }
  if (text === 'UNLANE') {
    writeFileSync(process.env.FORJA_FAKE_UNIT_STATE, 'inactive');
    lane?.kill(); lane = null;
    process.stdout.write('❯\r\n2 shells\r\n'); return;
  }
  const command = text.match(/^(STOP|SAY) (.+)$/s);
  if (command) { stop(); process.stdout.write(`${command[2]}\r\n`); said(command[2]); return; }
  if (working) tick();
}

const decoder = new StringDecoder('utf8');
let pending = '', input = '', pasting = false;
function consume() {
  while (pending) {
    if (pending.startsWith('\x1b[200~')) { pending = pending.slice(6); pasting = true; continue; }
    if (pending.startsWith('\x1b[201~')) { pending = pending.slice(6); pasting = false; continue; }
    if (pending[0] === '\x1b' && ('\x1b[200~'.startsWith(pending) || '\x1b[201~'.startsWith(pending))) return;
    const char = pending[0]; pending = pending.slice(1);
    if (!pasting && (char === '\r' || char === '\n')) { line(input); input = ''; }
    else input += char;
  }
}
process.stdin.on('data', chunk => { pending += decoder.write(chunk); consume(); });
