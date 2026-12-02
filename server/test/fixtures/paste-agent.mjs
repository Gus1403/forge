#!/usr/bin/env node
import { StringDecoder } from 'node:string_decoder';

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdout.write('\x1b[?2004hPROMPT:ready\r\n');
const decoder = new StringDecoder('utf8');
let pending = '', input = '', pasting = false;
function consume() {
  while (pending) {
    if (pending.startsWith('\x1b[200~')) { pending = pending.slice(6); pasting = true; continue; }
    if (pending.startsWith('\x1b[201~')) { pending = pending.slice(6); pasting = false; continue; }
    if (pending[0] === '\x1b' && ('\x1b[200~'.startsWith(pending) || '\x1b[201~'.startsWith(pending))) return;
    const char = pending[0]; pending = pending.slice(1);
    if (!pasting && (char === '\r' || char === '\n')) {
      process.stdout.write(`ECHO:${input.replaceAll('\n', '\\n').replaceAll('\r', '\\r')}\r\n`);
      input = '';
    } else input += char;
  }
}
process.stdin.on('data', chunk => { pending += decoder.write(chunk); consume(); });
