// A native-transcript fake for both configured harness kinds. Never invokes a vendor CLI.
import { appendFileSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

if (process.env.FAKE_FAIL === '1') process.exit(3);
const claude = process.env.FAKE_KIND === 'claude';
const selectedModel = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : claude ? 'Opus 5.5' : 'gpt-6-sol';
const home = process.env[claude ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'];
const resumeAt = process.argv.indexOf('--resume');
const id = resumeAt >= 0 ? process.argv[resumeAt + 1] : randomUUID();
const log = process.env.FAKE_LOG;
let file;
let registryPath = '';
if (claude) {
  const project = join(home, 'projects', 'test');
  mkdirSync(project, { recursive: true });
  file = join(project, `${id}.jsonl`);
  const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  mkdirSync(join(home, 'sessions'), { recursive: true });
  registryPath = join(home, 'sessions', `${process.pid}.json`);
  writeFileSync(registryPath, JSON.stringify({ pid: process.pid, procStart, sessionId: id, tmux: `fake.${process.env.TMUX_PANE || ''}`, status: process.env.FAKE_BUSY === '1' ? 'busy' : 'idle' }));
} else {
  const folder = join(home, 'sessions', '2026', '11', '12');
  mkdirSync(folder, { recursive: true });
  file = join(folder, `rollout-2026-11-12T00-00-00-${id}.jsonl`);
}
let fd = process.env.FAKE_DELAY_ROLLOUT === '1' ? null : openSync(file, 'a+');
let input = process.env.FAKE_DRAFT || '';
let paste = false;
let buffer = '';
let count = 0;
let trusted = process.env.FAKE_TRUST !== '1';
let trustYes = false;
let busy = process.env.FAKE_BUSY === '1';
let dialogOpen = process.env.FAKE_DIALOG === '1';
let exitAsked = false;
const interruptible = process.env.FAKE_INTERRUPTIBLE === '1';
const queuedTurn = process.env.FAKE_QUEUE_TURN === '1';
let firstInterrupt = true;
let interruptedQueue = '';
let clearAttempts = 0;
const clearDelay = Number(process.env.FAKE_CLEAR_DELAY || 0);
const queue = [];
const record = (text) => {
  fd ??= openSync(file, 'a+');
  const at = new Date().toISOString();
  if (claude) {
    appendFileSync(fd, JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: at, message: { content: text } }) + '\n');
    appendFileSync(fd, JSON.stringify({ type: 'assistant', uuid: randomUUID(), timestamp: at, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Ready' }] } }) + '\n');
  } else {
    appendFileSync(fd, JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type: 'item_completed', item: { type: 'UserMessage', id: `u${++count}`, content: [{ type: 'text', text }] } } }) + '\n');
    appendFileSync(fd, JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type: 'item_completed', item: { type: 'AgentMessage', id: `a${count}`, content: [{ type: 'text', text: 'Ready' }] } } }) + '\n');
    appendFileSync(fd, JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type: 'task_complete' } }) + '\n');
  }
};
const render = () => {
  const rule = '─'.repeat(80);
  let lines;
  if (!trusted && process.env.FAKE_TRUST_DEFAULT_NO === '1') lines = ['Quick safety check: do you trust this folder?', trustYes ? '  No, exit' : ' ❯ No, exit', trustYes ? ' ❯ Yes, I trust this folder' : '   Yes, I trust this folder', 'Enter to confirm · Esc to cancel'];
  else if (!trusted) lines = ['Do you trust the contents of this directory?', '› Yes, continue', '  No, exit'];
  else if (claude && process.env.FAKE_WALL === '1') lines = ['READY', "You've hit your limit", 'Your limit resets at 2026-11-13T00:00:00Z', rule, `❯ ${input}`, rule, `  ${selectedModel} | ctx: 1k/200k (1%)`, '  ⏵⏵ accept edits on'];
  else if (exitAsked) lines = ['READY', rule, '  Background work is running', '  The following will stop when you exit:', '  shell · Watch a build', '  ❯ 1. Exit and stop tasks', '    2. Move to background and exit', '    3. Stay', '  enter to confirm · esc to cancel'];
  else if (dialogOpen) lines = ['READY', rule, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend'];
  else if (process.env.FAKE_QUESTION === '1') lines = ['READY', rule, ' Which option?', ' ❯ 1. First', '   2. Second', 'Enter to select · ↑/↓ to navigate · Esc to cancel'];
  else if (claude) lines = ['READY', ...(busy ? ['✻ Working… (1s)'] : []), rule, `❯ ${input.length > 76 ? '[Pasted text #1 +2 lines]' : input}`, rule, `  ${selectedModel} | ctx: 1k/200k (1%)`, '  ⏵⏵ accept edits on'];
  else {
    const parts = input.match(new RegExp(`.{1,${Math.max(20, (process.stdout.columns || 80) - 4)}}`, 'g')) || [];
    const prompt = parts.length ? [`\x1b[1m›\x1b[0m ${parts[0]}`, ...parts.slice(1).map(part => `  ${part}`)] : [`\x1b[1m›\x1b[0m ${process.env.FAKE_PLACEHOLDER_NESTED === '1' ? '\x1b[2m\x1b[3mAsk Codex to do anything\x1b[0m' : '\x1b[2mAsk Codex to do anything\x1b[0m'}`];
    lines = ['READY', ...(process.env.FAKE_WALL === '1' ? ["■ You've hit your usage limit."] : []), ...(busy ? ['esc to interrupt'] : []), ...(queue.length ? ['Messages to be submitted after next tool call', ...queue.map(text => `  ↳ ${text}`), ''] : []), ...prompt, '', `  ${selectedModel} · f2 to view`];
  }
  process.stdout.write('\x1b[2J\x1b[H' + lines.join('\r\n'));
};
const submit = () => {
  const text = input; input = '';
  if (log) appendFileSync(log, text + '\n');
  // Like the real CLI, a Claude that exits removes its registry entry: its transcript is then found only by its saved id.
  if (process.env.FAKE_BLANK && (text === '/exit' || text === 'Start blank')) {
    process.stdout.write('\x1b[2J\x1b[H');
    return setTimeout(() => text === '/exit' ? process.exit(0) : render(), Number(process.env.FAKE_BLANK));
  }
  if (text === '/exit' && process.env.FAKE_EXIT_TASKS === '1') { exitAsked = true; return render(); }
  if (text === '/exit' || exitAsked) { render(); try { rmSync(join(home, 'sessions', `${process.pid}.json`), { force: true }); } catch {} process.exit(0); }
  if (busy && interruptible) { queue.push(text); if (claude) {
    const at = new Date().toISOString();
    appendFileSync(fd, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: text, timestamp: at }) + '\n');
    appendFileSync(fd, JSON.stringify({ type: 'attachment', uuid: randomUUID(), timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: text, timestamp: at } }) + '\n');
  } render(); return; }
  if (text) record(text);
  render();
};
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdout.write('\x1b[?2004h');
process.stdin.on('data', data => {
  buffer += data.toString();
  while (buffer) {
    if (buffer.startsWith('\x1b[B')) { trustYes = true; buffer = buffer.slice(3); render(); continue; }
    if (buffer.startsWith('\x1b[200~')) { paste = true; buffer = buffer.slice(6); continue; }
    if (buffer.startsWith('\x1b[201~')) { paste = false; buffer = buffer.slice(6); render(); continue; }
    if (paste) { const end = buffer.indexOf('\x1b[201~'); input += (end < 0 ? buffer : buffer.slice(0, end)).replace(/\r?\n/g, ' '); buffer = end < 0 ? '' : buffer.slice(end); continue; }
    const char = buffer[0]; buffer = buffer.slice(1);
    // Ctrl+J is Claude Code's newline key (2.1.335), never a submit; this box keeps one line, as for pasted line breaks
    if (char === '\n' && claude && trusted) { input += ' '; render(); }
    else if (char === '\r' || char === '\n') { if (!trusted) { if (process.env.FAKE_TRUST_DEFAULT_NO !== '1' || trustYes) trusted = true; render(); } else submit(); }
    else if (char === '\x15') { if (++clearAttempts > clearDelay) input = ''; render(); }
    else if (char === '\x1b' && dialogOpen && process.env.FAKE_DIALOG_DISMISS === '1') { dialogOpen = false; render(); }
    else if (char === '\x1b' && busy && interruptible) {
      if (queuedTurn && firstInterrupt && queue.length) {
        firstInterrupt = false;
        const next = queue.shift();
        interruptedQueue = next;
        if (claude) appendFileSync(fd, JSON.stringify({ type: 'queue-operation', operation: 'dequeue', content: next, timestamp: new Date().toISOString() }) + '\n');
        if (claude) record(next);
      } else {
        busy = false;
        if (process.env.FAKE_QUEUE_DRAFT === '1') input = interruptedQueue;
        if (registryPath) { const old = JSON.parse(readFileSync(registryPath, 'utf8')); writeFileSync(registryPath, JSON.stringify({ ...old, status: 'idle' })); }
      }
      render();
    }
    else if (char === '\x7f') { input = input.slice(0, -1); render(); }
    else if (char !== '\x1b') { input += char; render(); }
  }
});
render();
