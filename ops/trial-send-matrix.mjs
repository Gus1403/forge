// Send matrix against a running Forge: every message shape the conversation composer can send, on throwaway threads
// this script creates and archives. Each cell checks the HTTP answer, that the message arrives as the owner's own
// message (no pasted block) with every attachment, and that a terminal's input box is empty afterwards.
// Run: FORJA_URL=https://forge.example.com CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… server/node_modules/.bin/tsx ops/trial-send-matrix.mjs
// TARGETS (comma list, default all): claude-terminal, codex-terminal, claude-protocol, claude-terminal@<host>
// (FORJA_TRIAL_HOST names the other host; omitted, that target is skipped). CELLS filters cells by name.
// FORJA_URL=isolated starts a throwaway Forge in this process (port 4797, no auth, own state and tmux socket, real
// claude/codex binaries) and tears it down: the only way to send to protocol threads, which a service token may not.
// Writes a JSON report to FORJA_TRIAL_OUT (default ./send-matrix.json). Invented text and files only.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync, crc32 } from 'node:zlib';
import { parseClaudeScreen } from '../server/src/claude-screen.ts';
import { parseCodexScreen } from '../server/src/codex-screen.ts';

const run = promisify(execFile);
if (!process.env.FORJA_URL) { console.error('FORJA_URL required'); process.exit(2); }
const isolated = process.env.FORJA_URL === 'isolated';
const base = isolated ? 'http://127.0.0.1:4797' : process.env.FORJA_URL.replace(/\/$/, '');
const tmuxSocket = isolated ? `forja-send-matrix-${process.pid}` : '';
const tmuxArgs = tmuxSocket ? ['-L', tmuxSocket] : [];
let isolatedServer = null;
if (isolated) {
  const { homedir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'forge-send-matrix-state-'));
  const agents = Object.fromEntries(['claude', 'codex'].map(kind => [kind, {
    label: kind, process: kind, models: kind === 'claude' ? ['claude-opus-5-5', 'claude-sonnet-5-5'] : ['gpt-6-sol', 'gpt-6-astra'],
    homesGlob: join(homedir(), kind === 'claude' ? '.claude' : '.codex'), homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME',
    launch: kind === 'claude' ? 'claude --dangerously-skip-permissions --model {model}' : 'codex --dangerously-bypass-approvals-and-sandbox -m {model} -c check_for_update_on_startup=false',
    resume: kind === 'claude' ? 'claude --resume {id} --dangerously-skip-permissions --model {model}' : 'codex resume {id} --dangerously-bypass-approvals-and-sandbox -m {model} -c check_for_update_on_startup=false',
  }]));
  const config = { listen: { host: '127.0.0.1', port: 4797 }, auth: { mode: 'none' }, conversation: { enabled: true }, naming: { enabled: false }, agentSocket: join(root, 'agent.sock'), sessionCwd: root,
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents };
  await writeFile(join(root, 'config.json'), JSON.stringify(config), { mode: 0o600 });
  Object.assign(process.env, { FORJA_CONFIG: join(root, 'config.json'), FORJA_STATE: join(root, 'state.json'), FORJA_ALLOW_NO_AUTH: '1', FORJA_TMUX_SOCKET: tmuxSocket, FORJA_PROTOCOL_NO_SYSTEMD: '1' });
  const { start } = await import('../server/src/main.ts');
  isolatedServer = { root, ...(await start()) };
}
const auth = process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {};
const host = process.env.FORJA_TRIAL_HOST || '';
const wanted = process.env.TARGETS?.split(',').filter(Boolean);
const cellFilter = process.env.CELLS?.split(',').filter(Boolean);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const forgeCli = process.env.FORGE_CLI || 'forge';

const api = async (path, method = 'GET', body, headers = {}) => {
  const res = await fetch(base + path, { method, headers: { ...auth, ...(isolated ? { Origin: base } : {}), ...(body !== undefined && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
};
const cardOf = async id => { const { json } = await api('/api/state'); const cards = Array.isArray(json.cards) ? json.cards : Object.values(json.cards); return cards.find(c => c.id === id); };

// invented files: a small PDF and a PNG
const dir = await mkdtemp(join(tmpdir(), 'forge-send-matrix-'));
const pdf = join(dir, 'Presupuesto_Ejemplo_2026.pdf');
await writeFile(pdf, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const png = join(dir, 'Captura de ejemplo 10.00.00.png');
{
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(16, 0); ihdr.writeUInt32BE(16, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: 16 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(48, 0x55)])));
  await writeFile(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

async function upload(id, file) {
  const { readFile, stat } = await import('node:fs/promises');
  const size = (await stat(file)).size;
  const start = await api(`/api/cards/${encodeURIComponent(id)}/uploads`, 'POST', { name: file.split('/').pop(), composeOnly: true, size });
  if (start.status !== 201) throw new Error(`upload start ${start.status} ${start.text.slice(0, 120)}`);
  const put = await api(`/api/cards/${encodeURIComponent(id)}/uploads/${start.json.uploadId}?offset=0`, 'PUT', new Uint8Array(await readFile(file)), { 'Content-Type': 'application/octet-stream' });
  if (put.status >= 300) throw new Error(`upload put ${put.status}`);
  const fin = await api(`/api/cards/${encodeURIComponent(id)}/uploads/${start.json.uploadId}/finish`, 'POST', {});
  if (fin.status >= 300) throw new Error(`upload finish ${fin.status}`);
  return start.json.uploadId;
}
const userEvents = async id => { const r = await api(`/api/cards/${encodeURIComponent(id)}/conversation`); return (r.json?.events || []).filter(e => e.k === 'user'); };
const idle = async (id, ms = 120000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const c = await cardOf(id); if (c && !['turn', 'agents', 'command'].includes(c.activity?.state) && c.turn !== 'working') return true; await pause(1500); }
  return false;
};
const boxEmpty = async (card) => {
  if (card.transport === 'protocol') return 'n/a';
  const r = await api(`/api/cards/${encodeURIComponent(card.id)}/screen`);
  // the agent's own screen parser: past prompts in the scrollback also start with the prompt mark
  const parsed = (card.agent === 'codex' ? parseCodexScreen : parseClaudeScreen)(String(r.json?.text || ''));
  if (!['composer', 'running'].includes(parsed.screen.kind)) return `screen: ${parsed.screen.kind}`;
  return parsed.draft ? `left: ${parsed.draft.slice(0, 60)}` : 'empty';
};

const words = 'Revisa este presupuesto de ejemplo y dime qué opinas de los precios, los tiempos de entrega y las condiciones de pago; compáralo con lo que suele cobrarse y dime qué preguntarías antes de aceptarlo. Responde solo OK.';
const shapes = [
  { name: 'short', text: 'Prueba corta. Responde solo OK.' },
  { name: 'long-wrapped', text: words + ' ' + words },
  { name: 'multi-line', text: 'Línea uno de prueba\nLínea dos con más texto\n\nLínea cuatro tras una vacía\nResponde solo OK.' },
  { name: 'emoji-accents', text: 'Acentos áéíóú ñ ü ¿¡ y emojis 👍🏽 🎉 🇲🇽 — responde solo OK.' },
  { name: 'image', text: 'Con una imagen. Responde solo OK.', files: [png] },
  { name: 'pdf', text: 'Con un PDF. Responde solo OK.', files: [pdf] },
  { name: 'pdf+image', text: words, files: [pdf, png] },
  { name: 'image-only', text: '', files: [png] },
  { name: 'file-only', text: '', files: [pdf] },
];

async function cell(card, name, text, files = [], opts = {}) {
  const marker = `[m${Math.random().toString(36).slice(2, 7)}]`;
  const body = text ? `${text} ${marker}` : '';
  const before = (await userEvents(card.id)).length;
  const ids = [];
  for (const f of files) ids.push(await upload(card.id, f));
  const t0 = Date.now();
  const res = await api(`/api/cards/${encodeURIComponent(card.id)}/send`, 'POST', { text: body, ...(ids.length ? { uploadIds: ids } : {}), requireComposer: true, ...(opts.replaceDraft ? { replaceDraft: true } : {}) });
  const row = { target: card.target, cell: name, http: res.status, ms: Date.now() - t0, error: res.json?.error, draft: res.json?.draft };
  if (res.status !== 200) return row;
  let event = null;
  for (let i = 0; i < 60 && !event; i++) { await pause(1000); const events = await userEvents(card.id); event = events.slice(before).find(e => !body || String(e.text || '').includes(marker)) || null; }
  row.arrived = !!event;
  if (event) {
    row.pasted = (event.pasted || []).length;
    // each image as an image and each other file as a file, as the bubble shows them
    const kinds = (event.attachments || []).map(a => a.kind);
    const wantImages = files.filter(f => /\.png$/.test(f)).length, wantFiles = files.length - wantImages;
    row.attachments = kinds.join('+') || '-';
    row.attachmentsOk = kinds.filter(k => k === 'image').length === wantImages && kinds.filter(k => k === 'file').length === wantFiles;
    row.textOk = !body || String(event.text || '').replace(/\s+/g, ' ').includes(body.replace(/\s+/g, ' ').slice(-120).trim());
  }
  if (!opts.noWait) await idle(card.id);
  row.box = await boxEmpty(await cardOf(card.id));
  row.pass = res.status === 200 && row.arrived && row.pasted === 0 && row.attachmentsOk && row.textOk && (row.box === 'empty' || row.box === 'n/a');
  return row;
}

const targets = [
  { target: 'claude-terminal', agent: 'claude', transport: 'terminal', host: 'local' },
  { target: 'codex-terminal', agent: 'codex', transport: 'terminal', host: 'local' },
  { target: 'claude-protocol', agent: 'claude', transport: 'protocol', host: 'local' },
  ...(host ? [{ target: `claude-terminal@${host}`, agent: 'claude', transport: 'terminal', host }] : []),
].filter(t => !wanted || wanted.includes(t.target));

const rows = [];
const report = async () => {
  const out = process.env.FORJA_TRIAL_OUT || 'send-matrix.json';
  await writeFile(out, JSON.stringify(rows, null, 2));
};
for (const t of targets) {
  const name = `trial-send-${t.target.replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`;
  let id = null, createError = '';
  if (isolated) {
    const model = t.agent === 'claude' ? 'claude-opus-5-5' : 'gpt-6-sol';
    const created = api('/api/sessions', 'POST', { name, agent: t.agent, model, account: 'auto', task: 'Hilo de prueba de envíos. Responde solo OK a cada mensaje.', transport: t.transport, board: 'work' });
    void created.catch(() => {});
    for (let i = 0; i < 60 && !id; i++) { await pause(1000); id = (await cardOf(name)) ? name : null; }
    if (!id) createError = JSON.stringify((await created).json || {}).slice(0, 200);
  } else {
    const created = await run(forgeCli, ['thread', 'new', 'Hilo de prueba de envíos. Responde solo OK a cada mensaje.', '--agent', t.agent, '--transport', t.transport, '--host', t.host, '--name', name, '--json'], { timeout: 180000 }).catch(error => ({ stdout: '', error }));
    try { id = JSON.parse(created.stdout).id; } catch { createError = String(created.error?.stderr || created.error || created.stdout).slice(0, 200); }
  }
  if (!id) { rows.push({ target: t.target, cell: 'create', pass: false, error: createError }); continue; }
  await idle(id, 180000);
  const card = { ...(await cardOf(id)), target: t.target };
  console.error(`# ${t.target}: ${id}`);
  const runCell = async (cellName, fn) => {
    if (cellFilter && !cellFilter.includes(cellName)) return;
    try { const row = await fn(); rows.push(row); console.error(JSON.stringify(row)); }
    catch (error) { rows.push({ target: t.target, cell: cellName, pass: false, error: String(error?.message || error).slice(0, 200) }); }
    await report();
  };
  for (const s of shapes) await runCell(s.name, () => cell(card, s.name, s.text, s.files));
  // queued: a message sent while the agent is mid-turn is delivered as the next turn
  await runCell('mid-turn', async () => {
    const busy = await api(`/api/cards/${encodeURIComponent(id)}/send`, 'POST', { text: 'Ejecuta en bash: sleep 25 y luego responde solo LISTO.', requireComposer: true });
    if (busy.status !== 200) return { target: t.target, cell: 'mid-turn', pass: false, http: busy.status, error: `busy turn: ${busy.json?.error}` };
    await pause(6000);
    const row = await cell(card, 'mid-turn', 'Mensaje en cola mientras trabaja. Responde solo OK.', [], {});
    row.queuedWhileBusy = true;
    return row;
  });
  // a real leftover draft in a local terminal pane: the composer's message replaces it (owner 2026-11-13: "the thing on
  // the terminal doesn't matter"); the banner only shows text Ctrl+U could not empty
  await runCell('leftover-draft', async () => {
    if (t.transport !== 'terminal' || t.host !== 'local') return { target: t.target, cell: 'leftover-draft', pass: null, note: 'not run: needs a local terminal pane' };
    const pane = (await run('tmux', [...tmuxArgs, 'display-message', '-p', '-t', `=${id}:`, '#{pane_id}'])).stdout.trim();
    const leftover = 'texto que alguien dejó sin enviar';
    await run('tmux', [...tmuxArgs, 'send-keys', '-t', pane, '-l', leftover]);
    await pause(800);
    const row = await cell(card, 'leftover-draft', 'Mensaje que reemplaza el borrador. Responde solo OK.');
    const events = await userEvents(id);
    row.leftoverSent = events.some(e => String(e.text || '').includes(leftover));
    row.pass = row.pass && !row.leftoverSent;
    return row;
  });
  // after a model switch: the conversation's control when this caller may use it, else /model typed in the pane (what
  // the owner does in the terminal)
  await runCell('after-model', async () => {
    const c = await cardOf(id);
    const model = t.agent === 'claude' ? 'claude-sonnet-5-5' : 'gpt-6-astra';
    const ctl = await api(`/api/cards/${encodeURIComponent(id)}/conversation/control`, 'POST', { op: 'model', value: model, expectedSessionId: c?.sessionId ?? null, expectedScreenNonce: null });
    let how = `control ${ctl.status}`;
    if (ctl.status !== 200) {
      if (t.agent !== 'claude' || t.transport !== 'terminal' || t.host !== 'local') return { target: t.target, cell: 'after-model', pass: null, note: `not run: control ${ctl.status} ${ctl.json?.error || ''}, and /model can only be typed into a local Claude pane` };
      const pane = (await run('tmux', [...tmuxArgs, 'display-message', '-p', '-t', `=${id}:`, '#{pane_id}'])).stdout.trim();
      await run('tmux', [...tmuxArgs, 'send-keys', '-t', pane, '-l', '/model sonnet']);
      await pause(300);
      await run('tmux', [...tmuxArgs, 'send-keys', '-t', pane, 'Enter']);
      how = 'typed /model sonnet';
    }
    await pause(3000);
    await idle(id, 60000);
    const row = await cell(card, 'after-model', 'Después de cambiar el modelo, con imagen y PDF. Responde solo OK.', [pdf, png]);
    row.switch = how;
    return row;
  });
  if (process.env.FORJA_TRIAL_KEEP !== '1' && !isolated) await run(forgeCli, ['thread', 'archive', id]).catch(() => {});
}
await report();
if (isolatedServer) {
  const { protocolRequest, protocolStatus, waitProtocolStopped } = await import('../server/src/protocol/client.ts');
  const { rm } = await import('node:fs/promises');
  for (const cardId of Object.keys(isolatedServer.board?.store.cards || {})) {
    const status = await protocolStatus(isolatedServer.board.store, cardId).catch(() => null);
    if (status && !status.stopped) await protocolRequest(isolatedServer.board.store, cardId, { cmd: 'stop' }).catch(() => {});
    if (status) await waitProtocolStopped(isolatedServer.board.store, cardId).catch(() => {});
  }
  if (isolatedServer.server) await new Promise(resolve => isolatedServer.server.close(resolve));
  if (isolatedServer.socket) await new Promise(resolve => isolatedServer.socket.close(resolve));
  await run('tmux', [...tmuxArgs, 'kill-server']).catch(() => {});
  await rm(isolatedServer.root, { recursive: true, force: true });
  console.error('# isolated Forge torn down');
}
const fails = rows.filter(r => r.pass === false);
console.log(JSON.stringify({ cells: rows.length, pass: rows.filter(r => r.pass === true).length, fail: fails.length, notRun: rows.filter(r => r.pass === null).length }));
process.exit(fails.length ? 1 : 0);
