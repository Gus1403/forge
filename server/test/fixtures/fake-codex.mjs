// Small Codex TUI fake: the real composer line and footer, with a native rollout behind it.
import { openSync, writeSync, closeSync, readFileSync } from 'node:fs';
let fd = openSync(process.env.FAKE_CODEX_ROLLOUT, 'a+');
let count = 0, input = '', buffer = '', paste = false, model = 'gpt-6-sol', running = false;
let last = '';
const wrapped = () => input.match(new RegExp(`.{1,${process.stdout.columns - 3}}`, 'gu'))?.join('\r\n  ');
const render = () => process.stdout.write(`\x1b[2J\x1b[H${last}• ${running ? 'Working · esc to interrupt' : 'Ready'}\r\n\r\n\x1b[1m›\x1b[0m ${wrapped() || '\x1b[2mAsk Codex to do anything\x1b[0m'}\r\n\r\n  ${model} · f2 to view`);
function submit(text) {
  if (text === ':run') { running = true; writeSync(fd, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'task_started' } }) + '\n'); render(); return; }
  if (text.startsWith(':model ')) { model = text.slice(7); render(); return; }
  if (text.startsWith(':switch ')) { closeSync(fd); fd = openSync(text.slice(8), 'a+'); render(); return; }
  if (text.startsWith(':screen ')) { process.stdout.write(readFileSync(text.slice(8), 'utf8')); return; }
  last = `ECHO:${text}\r\n`;
  writeSync(fd, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'item_completed', item: { type: 'UserMessage', id: `sent-${++count}`, content: [{ type: 'text', text }] } } }) + '\n');
  render();
}
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdout.write('\x1b[?2004h');
process.stdin.on('data', data => {
  buffer += data.toString();
  while (buffer) {
    if (buffer.startsWith('\x1b[200~')) { paste = true; buffer = buffer.slice(6); continue; }
    if (buffer.startsWith('\x1b[201~')) { paste = false; buffer = buffer.slice(6); render(); continue; }
    if (paste) { const end = buffer.indexOf('\x1b[201~'); input += (end < 0 ? buffer : buffer.slice(0, end)).replace(/\r?\n/g, ' '); buffer = end < 0 ? '' : buffer.slice(end); continue; }
    const char = buffer[0]; buffer = buffer.slice(1);
    if (char === '\r' || char === '\n') { const text = input; input = ''; if (text) submit(text); else render(); }
    else if (char === '\x1b' && running) { running = false; writeSync(fd, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'turn_aborted' } }) + '\n'); render(); }
    else if (char === '\x15') { input = ''; render(); }
    else if (char === '\x7f') { input = input.slice(0, -1); render(); }
    else if (char !== '\x1b') { input += char; render(); }
  }
});
render();
