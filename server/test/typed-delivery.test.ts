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

// Claude Code 2.1.337, measured: an upload path typed as its own line becomes "[Image #N]" where it stands, so with a file
// path ahead of an image the token sits in the middle of the box. Forge must still know that box as its own text.
test('a box with an image token between a file path and the text is the text Forge typed', async () => {
  const { parseClaudeScreen } = await import('../src/claude-screen.js');
  const { ownTyped } = await import('../src/conversation-parity.js');
  const rule = '─'.repeat(100);
  const box = (lines: string[]) => [' ▐▛███▜▌   Claude Code v2.1.337', '', rule, ...lines.map((line, i) => (i ? '  ' : '❯ ') + line), rule, '  ⏵⏵ bypass permissions on (shift+tab to cycle)', ''].join('\n');
  const pdf = '/tmp/uploads/Cotizacion_Ejemplo.pdf', png = '/tmp/uploads/Captura 2026-01-02 at 10.00.00 AM.png';
  const words = 'mira lo que me mandaron, checa eso que opinas? analiza todo y dime que piensas de la propuesta, que opinas de todo?';
  const cases: Array<[string[], string, boolean]> = [
    [[pdf, '[Image #1]', words.slice(0, 60), words.slice(60)], `${pdf}\n${png}\n${words}`, true],
    [['[Image #1]', words], `${png}\n${words}`, true],
    [[pdf, '[Image #1]'], `${pdf}\n${png}`, true],
    [['[Image #1]'], png, true],
    [['[Image #1]', '[Image #2]', words], `${png}\n${png}\n${words}`, true],
    // someone else's words around a token are not Forge's text
    [[pdf, '[Image #1]', 'otra cosa que alguien dejó'], `${pdf}\n${png}\n${words}`, false],
    [['otra cosa', '[Image #1]', words], `${png}\n${words}`, false],
  ];
  for (const [lines, text, own] of cases) {
    const screen = parseClaudeScreen(box(lines));
    assert.equal(screen.screen.kind, 'composer');
    assert.ok(screen.draft, `draft for ${JSON.stringify(lines)}`);
    assert.equal(ownTyped(screen.draft!, text), own, JSON.stringify(lines));
  }
});

// Codex keeps a blank line of a pasted message inside its input box; the footer after the box starts styled.
test('a Codex box with a blank line inside the message is the whole message, never the footer', async () => {
  const { parseCodexScreen } = await import('../src/codex-screen.js');
  const { ownTyped } = await import('../src/conversation-parity.js');
  const text = 'Línea uno de prueba\nLínea dos con más texto\n\nLínea cuatro tras una vacía\nResponde solo OK.';
  const screen = [
    '╭────────────────────────╮', '│ permissions: YOLO mode │', '╰────────────────────────╯', '',
    '\x1b[1m›\x1b[0m Línea uno de prueba', '  Línea dos con más texto', '', '  Línea cuatro tras una vacía', '  Responde solo OK.', '',
    '  \x1b[38;5;147m00000000-0000-4000-8000-000000000000\x1b[39m                    ⚠ 2 warnings · f2 to view', '',
  ].join('\n');
  const parsed = parseCodexScreen(screen);
  assert.equal(parsed.screen.kind, 'composer');
  assert.equal(parsed.draft, text);
  assert.equal(ownTyped(parsed.draft!, text), true);
  // an empty box still reads as empty with the same footer
  const empty = parseCodexScreen(screen.replace(/\x1b\[1m›\x1b\[0m Línea uno de prueba\n  Línea dos con más texto\n\n  Línea cuatro tras una vacía\n  Responde solo OK\./, '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m'));
  assert.equal(empty.draft, '');
});

test('a Codex box taller than its pane, with no footer left, still shows what Forge typed', async () => {
  const { parseCodexScreen } = await import('../src/codex-screen.js');
  const { ownTyped } = await import('../src/conversation-parity.js');
  const rule = '\x1b[38;5;244m' + '─'.repeat(80);
  const box = (first: string) => ['\x1b[2m◦\x1b[0m \x1b[2mWorking\x1b[0m \x1b[2m(15m 14s • \x1b[0;1mesc\x1b[0;2m to interrupt)', '\x1b[0m', rule, first,
    '  second row of the sample text that is long enough to fill the visible box', '  third row and the end of it.', '', rule].join('\n');
  const text = 'A first line that no longer fits.\nfirst row still shown\nsecond row of the sample text that is long enough to fill the visible box third row and the end of it.\n';
  const tall = parseCodexScreen(box('\x1b[1m\x1b[39m›\x1b[0m first row still shown                    \x1b[2m↑\n\x1b[0m').replace('\x1b[0m\n  second', '\x1b[0m  second'));
  assert.equal(tall.screen.kind, 'running');
  assert.equal(tall.draft, 'first row still shown\nsecond row of the sample text that is long enough to fill the visible box\nthird row and the end of it.');
  assert.ok(ownTyped(tall.draft!, text));
  assert.ok(!ownTyped(tall.draft!, text + 'something else'));
  // An arrow the message itself ends with is text, and a selected option is still not a box.
  assert.match(parseCodexScreen(box('\x1b[1m\x1b[39m›\x1b[0m go up ↑')).draft!, /^go up ↑\n/);
  assert.equal(parseCodexScreen(box('\x1b[7m› 1. Yes, proceed')).screen.kind, 'unknown');
});
