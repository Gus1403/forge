import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { send, tmux, typedPieces, TYPED_CHUNK } from '../src/tmux.js';
import { deliveryFor, sendGuard } from '../src/conversation-parity.js';
import type { Config } from '../src/config.js';

// Claude Code folds one bracketed paste longer than 800 characters or 3 lines into a "[Pasted text #N]" chip and sends
// it as <pasted_content>: the owner's own message then reads as material he did not write. A typed delivery reaches the
// CLI as pastes too short to fold and Ctrl+J between lines.
const CLI_FOLD_CHARS = 800;

test('typed pieces: lines split by a null, short chunks of whole graphemes, the text rebuilt exactly', () => {
  const thumb = '\u{1F44D}\u{1F3FD}';
  const line = 'a'.repeat(TYPED_CHUNK - 1) + thumb + 'ñ'.repeat(900);
  const text = `hola ${thumb}\r\n\n${line}\rfin`;
  const pieces = typedPieces(text);
  assert.deepEqual(pieces.slice(0, 3), [`hola ${thumb}`, null, null]);
  for (const piece of pieces) if (piece !== null) {
    assert.ok(piece.length <= TYPED_CHUNK, `piece of ${piece.length}`);
    assert.ok(!/[\r\n]/.test(piece));
  }
  // the emoji with its skin tone is never cut between two pieces
  assert.ok(pieces.some(piece => piece?.startsWith(thumb)), 'the emoji that does not fit starts the next piece');
  assert.ok(!pieces.some(piece => piece?.startsWith('\u{1F3FD}') || piece?.endsWith('\u{1F44D}')));
  assert.equal(pieces.map(piece => piece ?? '\n').join(''), text.replace(/\r\n?/g, '\n'));
  assert.deepEqual(typedPieces(''), []);
});

test('Claude threads get the typed delivery; Codex and other agents keep one paste', () => {
  assert.equal(deliveryFor('claude'), 'typed');
  assert.equal(deliveryFor('codex'), 'paste');
  assert.equal(deliveryFor(undefined), 'paste');
  // the conversation's composer (requireComposer) sends through this guard
  const config = { tmuxArgs: ['-L', 'unused'] } as unknown as Config;
  assert.equal(sendGuard(config, '%1', { requireComposer: true }, 'hola', null, 'claude')?.delivery, 'typed');
  assert.equal(sendGuard(config, '%1', { requireComposer: true }, 'hola', null, 'codex')?.delivery, 'paste');
});

// Real tmux on a private socket; the pane runs a recorder that asks for bracketed paste, like the CLI does, and keeps
// every byte it receives.
test('a typed send reaches the pane as short pastes and Ctrl+J, never one long or multi-line paste', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-typed-'));
  const socket = `forge-typed-${process.pid}`;
  const config = { tmuxArgs: ['-L', socket] } as unknown as Config;
  const out = join(dir, 'input.bin');
  const recorder = join(dir, 'rec.cjs');
  writeFileSync(recorder, `const fs=require('fs');fs.writeFileSync(${JSON.stringify(out)},'');process.stdin.setRawMode(true);process.stdout.write('\\x1b[?2004hready\\n');process.stdin.on('data',d=>fs.appendFileSync(${JSON.stringify(out)},d));setInterval(()=>{},1000);`);
  try {
    await tmux(config, ['new-session', '-d', '-x', '120', '-y', '40', '-s', 'rec', process.execPath, recorder]);
    const pane = (await tmux(config, ['display-message', '-p', '-t', '=rec:', '#{pane_id}'])).trim();
    for (let i = 0; i < 100 && !(existsSync(out) && (await tmux(config, ['capture-pane', '-p', '-t', pane])).includes('ready')); i++) await new Promise(resolve => setTimeout(resolve, 50));
    const text = ['Primera línea con acentos y 🙂', 'segunda ' + 'palabra '.repeat(200), '', '/ruta al inicio @alguien', 'x'.repeat(1700)].join('\n');
    await send(config, pane, text, 'typed');
    let raw = '';
    for (let i = 0; i < 100 && !raw.endsWith('\r'); i++) { await new Promise(resolve => setTimeout(resolve, 50)); raw = readFileSync(out, 'utf8'); }
    const pastes: string[] = [];
    const rebuilt = raw.replace(/\x1b\[200~([\s\S]*?)\x1b\[201~/g, (_all, body: string) => { pastes.push(body); return body; });
    assert.ok(pastes.length > 1, 'typed delivery uses several pastes');
    for (const body of pastes) {
      assert.ok(body.length <= CLI_FOLD_CHARS, `a paste of ${body.length} characters would fold into a chip`);
      assert.ok(!/[\r\n]/.test(body), 'a paste never carries a line break');
    }
    // the line breaks are Ctrl+J (a newline in the box), the last byte is the Enter that submits
    assert.equal(rebuilt, `${text}\r`);
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a plain send is still one paste (shells, Codex)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-typed-'));
  const socket = `forge-paste-${process.pid}`;
  const config = { tmuxArgs: ['-L', socket] } as unknown as Config;
  const out = join(dir, 'input.bin');
  const recorder = join(dir, 'rec.cjs');
  writeFileSync(recorder, `const fs=require('fs');fs.writeFileSync(${JSON.stringify(out)},'');process.stdin.setRawMode(true);process.stdout.write('\\x1b[?2004hready\\n');process.stdin.on('data',d=>fs.appendFileSync(${JSON.stringify(out)},d));setInterval(()=>{},1000);`);
  try {
    await tmux(config, ['new-session', '-d', '-x', '120', '-y', '40', '-s', 'rec', process.execPath, recorder]);
    const pane = (await tmux(config, ['display-message', '-p', '-t', '=rec:', '#{pane_id}'])).trim();
    for (let i = 0; i < 100 && !(existsSync(out) && (await tmux(config, ['capture-pane', '-p', '-t', pane])).includes('ready')); i++) await new Promise(resolve => setTimeout(resolve, 50));
    const text = 'uno\ndos\ntres';
    await send(config, pane, text);
    let raw = '';
    for (let i = 0; i < 100 && !raw.endsWith('\r'); i++) { await new Promise(resolve => setTimeout(resolve, 50)); raw = readFileSync(out, 'utf8'); }
    assert.equal(raw, `\x1b[200~${text}\x1b[201~\r`);
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
