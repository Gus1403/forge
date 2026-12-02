#!/usr/bin/env node
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const id = process.env.FORJA_NATIVE_ID;
const home = process.env.CLAUDE_CONFIG_DIR;
const project = process.cwd().replaceAll('/', '-');
const dir = join(home, 'projects', project);
mkdirSync(dir, { recursive: true });
const transcript = join(dir, `${id}.jsonl`);
const previous = (() => { try { return readFileSync(transcript, 'utf8'); } catch { return ''; } })().split('\n').filter(Boolean).flatMap(line => {
  try { const row = JSON.parse(line); return row.type === 'user' ? [String(row.message?.content || '')] : []; }
  catch { return []; }
});
const emit = row => process.stdout.write(JSON.stringify(row) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const row = JSON.parse(line);
  if (row.type !== 'user') return;
  const content = row.message?.content;
  const prompt = typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text || '').join('\n') : '';
  appendFileSync(transcript, JSON.stringify({ type: 'user', sessionId: id, cwd: process.cwd(), message: { content: prompt } }) + '\n');
  const answer = `seen:${[...previous, prompt].join('|')}`;
  previous.push(prompt);
  appendFileSync(transcript, JSON.stringify({ type: 'assistant', sessionId: id, cwd: process.cwd(), message: { content: [{ type: 'text', text: answer }] } }) + '\n');
  const finish = () => { emit({ type: 'assistant', message: { id: randomUUID(), content: [{ type: 'text', text: answer }] } }); emit({ type: 'result', session_id: id }); };
  if (prompt === 'hold') setTimeout(finish, 20000);
  else finish();
});
