// Real-agent transport trial on an isolated Forge server, state directory, and tmux socket.
// Run: server/node_modules/.bin/tsx ops/trial-transports.mjs
// Set FORJA_TRIAL_ATTACH_ONLY=1 for three first-message image/PDF repeats per side.
// Set FORJA_TRIAL_LATENCY_ONLY=1 for two latency repeats, or CONTROLS_ONLY/STOP_ONLY=1
// to verify those cells on fresh sessions. KINDS and TRANSPORTS accept comma-separated subsets.
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { start } from '../server/src/main.ts';
import { parseClaudeScreen } from '../server/src/conversation-parity.ts';
import { liveText } from '../server/src/conversation.ts';
import { protocolRequest, protocolStatus, waitProtocolStopped } from '../server/src/protocol/client.ts';
import WebSocket from '../server/node_modules/ws/wrapper.mjs';

const run = promisify(execFile);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = await mkdtemp(join(tmpdir(), 'forge-real-trial-'));
const tmuxSocket = `forja-real-trial-${process.pid}`;
const agents = Object.fromEntries(['claude', 'codex'].map(kind => [kind, {
  label: kind, process: kind, models: kind === 'claude' ? ['claude-opus-5-5', 'claude-sonnet-5-5'] : ['gpt-6-sol', 'gpt-6-astra'],
  homesGlob: join(homedir(), kind === 'claude' ? '.claude' : '.codex'), homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME',
  launch: kind === 'claude' ? 'claude --dangerously-skip-permissions --model {model}' : 'codex --dangerously-bypass-approvals-and-sandbox -m {model} -c check_for_update_on_startup=false',
  resume: kind === 'claude' ? 'claude --resume {id} --dangerously-skip-permissions --model {model}' : 'codex resume {id} --dangerously-bypass-approvals-and-sandbox -m {model} -c check_for_update_on_startup=false',
}]));
const kinds = process.env.FORJA_TRIAL_KINDS?.split(',').filter(Boolean) || ['claude', 'codex'];
const transports = process.env.FORJA_TRIAL_TRANSPORTS?.split(',').filter(Boolean) || ['terminal', 'protocol'];
const controlsOnly = process.env.FORJA_TRIAL_CONTROLS_ONLY === '1';
const stopOnly = process.env.FORJA_TRIAL_STOP_ONLY === '1';
const cellFilter = process.env.FORJA_TRIAL_CELL_FILTER?.split(',').filter(Boolean) || null;
const config = { listen: { host: '127.0.0.1', port: 4797 }, auth: { mode: 'none' }, conversation: { enabled: true }, naming: { enabled: false }, agentSocket: join(root, 'agent.sock'), sessionCwd: root,
  boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents };
await writeFile(join(root, 'config.json'), JSON.stringify(config), { mode: 0o600 });
process.env.FORJA_CONFIG = join(root, 'config.json'); process.env.FORJA_STATE = join(root, 'state.json'); process.env.FORJA_ALLOW_NO_AUTH = '1'; process.env.FORJA_TMUX_SOCKET = tmuxSocket; process.env.FORJA_PROTOCOL_NO_SYSTEMD = '1';
let server, socket, board;
const url = 'http://127.0.0.1:4797';
const records = [];
const tracks = new Map();
const api = async (path, method = 'GET', value) => {
  const response = await fetch(url + path, { method, headers: value ? { 'content-type': 'application/json' } : {}, body: value ? JSON.stringify(value) : undefined });
  const raw = await response.text(); let result; try { result = JSON.parse(raw); } catch { result = raw; }
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(result).slice(0, 200)}`);
  return result;
};
const wait = async (predicate, timeout = 120000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return true; await pause(250); }
  return false;
};
async function track(id) {
  const response = await fetch(url + `/api/events?conversation=${id}&only=conversation`);
  if (!response.ok) throw new Error(`SSE ${response.status}`);
  const reader = response.body.getReader(), frames = [];
  tracks.set(id, { reader, frames });
  void (async () => { let raw = ''; try { for (;;) { const part = await reader.read(); if (part.done) break; raw += Buffer.from(part.value).toString(); let end; while ((end = raw.indexOf('\n\n')) >= 0) {
    const frame = raw.slice(0, end); raw = raw.slice(end + 2);
    const type = /^event: (.+)$/m.exec(frame)?.[1], data = /^data: (.+)$/m.exec(frame)?.[1];
    if (type && data) try { frames.push({ type, data: JSON.parse(data), time: Date.now() }); } catch { /* malformed frame is recorded below */ }
  } } } catch { /* closing */ } })();
  return frames;
}
async function status(id, transport) {
  if (transport === 'protocol') return (await protocolStatus(board.store, id))?.state;
  try { return (await api(`/api/cards/${id}/conversation/status`)).screen.kind; } catch { return 'unknown'; }
}
async function control(id, op, value) {
  const current = await api(`/api/cards/${id}/conversation/status`);
  return api(`/api/cards/${id}/conversation/control`, 'POST', { op, value, expectedSessionId: current.sessionId, expectedScreenNonce: current.screen.nonce });
}
function measure(frames, from, to, transport, baselineLive = null) {
  const recent = frames.filter(f => f.time >= from && f.time <= to);
  let lastLive = baselineLive;
  const textFrames = recent.filter(f => {
    if (f.type === 'conversation-delta') return f.data.k === 'text';
    if (f.type !== 'conversation') return false;
    const finishedText = f.data?.events?.some(e => e.k === 'text' && Date.parse(e.at) >= from);
    const live = transport === 'terminal' && typeof f.data?.live === 'string' ? f.data.live.trim() : '';
    const newLive = live && live !== lastLive;
    if (live) lastLive = live;
    return !!(finishedText || newLive);
  });
  const gaps = textFrames.slice(1).map((f, i) => f.time - textFrames[i].time).sort((a, b) => a - b);
  const events = recent.flatMap(f => f.type === 'conversation' ? (f.data.events || []).map(e => ({ ...e, frameAt: f.time })) : []);
  const unique = items => [...new Map(items.map(item => [item.id, item])).values()];
  const starts = unique(events.filter(e => ['tool', 'edit', 'agent', 'question'].includes(e.k) && e.status === 'running' && Date.parse(e.at) >= from));
  const latencies = starts.map(e => e.frameAt - Date.parse(e.at)).filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const user = events.find(e => e.k === 'user' && Date.parse(e.at) >= from);
  const firstNativeText = events.find(e => e.k === 'text' && Date.parse(e.at) >= from);
  const median = values => values.length ? values[Math.floor(values.length / 2)] : null;
  return { receivedMs: user ? Date.parse(user.at) - from : null, nativeFirstTextMs: firstNativeText ? Date.parse(firstNativeText.at) - from : null, firstTextMs: textFrames.length ? textFrames[0].time - from : null, chunks: textFrames.length, medianGapMs: median(gaps), steps: starts.length, stepLatenciesMs: latencies, stepLatencyMs: median(latencies) };
}
async function createTrackedSession(id, payload, waitForReadyAnswer = false) {
  const from = Date.now();
  const creating = api('/api/sessions', 'POST', { name: id, ...payload });
  void creating.catch(() => {});
  const visible = await wait(async () => (await api('/api/state')).cards.some(card => card.id === id), 30000);
  if (!visible) { await creating; throw new Error('card never became visible'); }
  // The pane is the terminal CLI's native first-token surface. Poll it independently of SSE
  // for first-message attachment trials; the native JSONL records completed messages later.
  const paneSample = { firstTextAt: null };
  if (process.env.FORJA_TRIAL_ATTACH_ONLY && payload.agent === 'claude' && payload.transport === 'terminal') {
    void (async () => {
      const deadline = Date.now() + 90000;
      while (!paneSample.firstTextAt && Date.now() < deadline) {
        const pane = board.pane(id);
        if (pane) {
          const screen = await run('tmux', ['-L', tmuxSocket, 'capture-pane', '-p', '-t', pane.id]).then(result => result.stdout).catch(() => '');
          if (liveText(screen)) paneSample.firstTextAt = Date.now();
        }
        if (!paneSample.firstTextAt) await pause(100);
      }
    })();
  }
  let frames;
  const subscribed = await wait(async () => { try { frames = await track(id); return true; } catch { return false; } }, 30000);
  if (!subscribed) { await creating; throw new Error('conversation stream unavailable'); }
  await creating;
  if (waitForReadyAnswer) {
    const ready = await wait(async () => {
      const state = await status(id, payload.transport);
      if (state !== 'idle' && state !== 'composer') return false;
      const page = await api(`/api/cards/${id}/conversation`).catch(() => ({ events: [] }));
      return page.events.some(e => e.k === 'text' && /READY/.test(e.md || ''));
    }, 60000);
    if (!ready) throw new Error('initial READY turn did not finish');
    await pause(700);
  }
  return { from, frames, paneSample };
}
async function cell(id, kind, transport, name, prompt, options = {}) {
  await pause(400); // Let the prior turn's coalesced SSE final frame clear before the next send.
  const frames = tracks.get(id).frames, startIndex = frames.length, from = Date.now();
  const baselineLive = [...frames].reverse().find(f => f.type === 'conversation')?.data?.live || null;
  try {
    await api(`/api/cards/${id}/send`, 'POST', { text: prompt });
    if (options.midTurn) { await pause(options.midTurn); await api(`/api/cards/${id}/send`, 'POST', { text: 'QUEUED-CHECK: answer this after the current turn, with the words QUEUE-DELIVERED.' }); }
    if (options.stop) {
      const running = await wait(async () => ['busy', 'running'].includes(await status(id, transport)), 15000);
      if (!running) { const result = { kind, transport, cell: name, notRun: 'turn did not enter a controllable running state' }; records.push(result); console.log(JSON.stringify(result)); return false; }
      await pause(500);
      await control(id, 'interrupt');
    }
    let sawBusy = false;
    let questionAnswered = false;
    const settled = await wait(async () => {
      const state = await status(id, transport);
      if (['busy', 'running', 'waiting'].includes(state)) sawBusy = true;
      if (options.question && !questionAnswered) {
        const current = await api(`/api/cards/${id}/conversation/status`);
        if (current.screen.kind === 'question') {
          await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'answer', value: '0', requestId: current.requestId, expectedSessionId: current.sessionId, expectedScreenNonce: current.screen.nonce });
          questionAnswered = true;
        }
      }
      const newFrames = frames.slice(startIndex).some(f => f.type === 'conversation' || f.type === 'conversation-delta' || f.type === 'conversation-live');
      if (!newFrames || (state !== 'idle' && state !== 'composer') || options.question && !questionAnswered) return false;
      if (options.midTurn || options.expect) {
        const page = await api(`/api/cards/${id}/conversation`).catch(() => ({ events: [] }));
        const fresh = page.events.filter(e => Date.parse(e.at) >= from);
        if (options.expect && !fresh.some(e => e.k === 'text' && (e.md || '').includes(options.expect))) return false;
        if (options.midTurn && !(fresh.some(e => e.k === 'user' && /QUEUED-CHECK/.test(e.text || '')) && fresh.some(e => e.k === 'text' && /QUEUE-DELIVERED/.test(e.md || '')))) return false;
      }
      return true;
    }, options.timeout || 90000);
    const to = Date.now();
    const native = (await api(`/api/cards/${id}/conversation`)).events || [];
    const nativeSteps = new Set(native.filter(e => ['tool', 'edit', 'agent', 'question'].includes(e.k) && Date.parse(e.at) >= from).map(e => e.id)).size;
    let postStopDraftLength;
    let postStopDraftCleared;
    if (options.stop && kind === 'claude' && transport === 'terminal') {
      await pause(1000);
      const pane = board.pane(id);
      if (pane) {
        const draft = async () => parseClaudeScreen((await run('tmux', ['-L', tmuxSocket, 'capture-pane', '-p', '-t', pane.id])).stdout).draft.length;
        postStopDraftLength = await draft();
        if (postStopDraftLength) { await api(`/api/cards/${id}/key`, 'POST', { key: 'Escape' }); postStopDraftCleared = await wait(async () => await draft() === 0, 3000); }
      }
    }
    const result = { kind, transport, cell: name, repeat: options.repeat || 1, busy: sawBusy, settled, ...(postStopDraftLength === undefined ? {} : { postStopDraftLength, postStopDraftCleared }), ...(options.question ? { questionAnswered } : {}), ...(options.midTurn ? { queuedDelivered: native.some(e => e.k === 'user' && /QUEUED-CHECK/.test(e.text || '')) && native.some(e => e.k === 'text' && /QUEUE-DELIVERED/.test(e.md || '')) } : {}), terminalTab: await terminalWorks(id), ...measure(frames.slice(startIndex), from, to, transport, baselineLive), nativeSteps };
    records.push(result); console.log(JSON.stringify(result));
    return settled;
  } catch (error) { const result = { kind, transport, cell: name, error: String(error).slice(0, 200) }; records.push(result); console.log(JSON.stringify(result)); return false; }
}
async function terminalWorks(id) {
  return await new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:4797/ws/term?card=${id}`, { headers: { Origin: 'http://127.0.0.1:4797' } });
    const timer = setTimeout(() => { ws.terminate(); resolve(false); }, 5000);
    ws.once('message', () => { clearTimeout(timer); ws.close(); resolve(true); });
    ws.once('error', () => { clearTimeout(timer); resolve(false); });
  });
}
try {
  ({ server, socket, board } = await start());
  if (process.env.FORJA_TRIAL_QUESTION_ONLY) {
    for (const transport of transports) {
      const id = `question-claude-${transport}`;
      try {
        await createTrackedSession(id, { agent: 'claude', model: agents.claude.models[0], account: 'auto', task: 'Say READY and wait for the next instruction.', transport, ...(transport === 'protocol' ? { permissionMode: process.env.FORJA_TRIAL_QUESTION_MODE || 'default' } : {}) }, true);
        await cell(id, 'claude', transport, 'question prompt', 'Use AskUserQuestion to ask which of two arbitrary colors I prefer, then wait for the answer and say DONE-QUESTION.', { question: true, timeout: 60000, expect: 'DONE-QUESTION' });
      } catch (error) { const result = { kind: 'claude', transport, cell: 'question prompt', error: String(error).slice(0, 200) }; records.push(result); console.log(JSON.stringify(result)); }
    }
  }
  if (!process.env.FORJA_TRIAL_QUESTION_ONLY && !process.env.FORJA_TRIAL_ATTACH_ONLY) for (const kind of kinds) for (const transport of transports) {
    const id = `trial-${kind}-${transport}`;
    try {
      await createTrackedSession(id, { agent: kind, model: agents[kind].models[0], account: 'auto', task: 'Say READY and wait for the next instruction.', transport }, true);
      const tasks = controlsOnly ? [] : stopOnly ? [
        ['Stop', 'Run the command `sleep 20` in the foreground and wait for it to exit before replying DONE-STOP.', { stop: true, timeout: 30000 }],
      ] : [
        ...[1, 2].flatMap(repeat => [
          ['plain question', 'In two sentences, what does a tmux socket do? End with DONE-PLAIN.', { repeat, expect: 'DONE-PLAIN' }],
          ['3 searches + fetch', 'Run three web searches in parallel for the official Node.js, TypeScript, and tmux documentation. Fetch one result page. Summarize the four tool results briefly. End DONE-WEB.', { repeat, expect: 'DONE-WEB' }],
          ['long Bash + 40 s', `Run a Bash command that prints numbers 1 through 1000, sleeps 40 seconds, then writes trial-long-${repeat}.txt containing DONE-LONG. After it finishes, say DONE-LONG.`, { repeat, timeout: 110000, expect: 'DONE-LONG' }],
          ['edit', `Edit trial-edit-${repeat}.txt in this directory to contain the exact line DONE-EDIT, using your file edit tool. Then say DONE-EDIT.`, { repeat, expect: 'DONE-EDIT' }],
          ...(kind === 'claude' ? [['subagent', 'Delegate to a subagent: inspect the files in this directory and report how many there are. Wait for it, then say DONE-AGENT.', { repeat, expect: 'DONE-AGENT' }]] : []),
        ]),
        ...(process.env.FORJA_TRIAL_LATENCY_ONLY ? [] : [
          ['queued mid-turn', 'Run Bash sleep 12, then say DONE-QUEUE.', { midTurn: 1500, timeout: 60000, expect: 'DONE-QUEUE' }],
          ['Stop', 'Run the command `sleep 20` in the foreground and wait for it to exit before replying DONE-STOP.', { stop: true, timeout: 30000 }],
          ...(kind === 'claude' ? [['question prompt', 'Use AskUserQuestion to ask which of two arbitrary colors I prefer, then wait for the answer and say DONE-QUESTION.', { question: true, timeout: 60000, expect: 'DONE-QUESTION' }]] : []),
        ]),
      ];
      for (const [name, prompt, options] of tasks) if (!cellFilter || cellFilter.includes(name)) await cell(id, kind, transport, name, prompt, options || {});
      if (!process.env.FORJA_TRIAL_LATENCY_ONLY && !stopOnly) {
      try {
        const model = agents[kind].models[1];
        const m = await control(id, 'model', model);
        const e = await control(id, 'effort', 'high');
        const verification = await cell(id, kind, transport, 'model + effort verification', 'Reply with DONE-SETTING.', { timeout: 60000 });
        const observed = await api(`/api/cards/${id}/conversation/status`);
        const result = { kind, transport, cell: 'model + effort', modelAccepted: !!m.accepted, effortAccepted: !!e.accepted, nextTurnSettled: verification, configuredModel: observed.model?.configured, actualModel: observed.model?.actual, actualEffort: observed.effort, modelApplied: observed.model?.actual === model, effortApplied: observed.effort === 'high' }; records.push(result); console.log(JSON.stringify(result));
      } catch (error) { const result = { kind, transport, cell: 'model + effort', error: String(error).slice(0, 200) }; records.push(result); console.log(JSON.stringify(result)); }
      try { if (transport === 'terminal') { const result = { kind, transport, cell: 'sleep + wake', notRun: 'terminal transport has no manual sleep route' }; records.push(result); console.log(JSON.stringify(result)); } else { await api(`/api/cards/${id}/sleep`, 'POST', {}); const slept = (await protocolStatus(board.store, id))?.stopped === true; await api(`/api/cards/${id}/wake`, 'POST', {}); const awake = await wait(async () => ['idle', 'composer'].includes(await status(id, transport)), 30000); const result = { kind, transport, cell: 'sleep + wake', slept, awake, terminalTab: await terminalWorks(id) }; records.push(result); console.log(JSON.stringify(result)); } }
      catch (error) { const result = { kind, transport, cell: 'sleep + wake', error: String(error).slice(0, 200) }; records.push(result); console.log(JSON.stringify(result)); }
      try { const switched = await api(`/api/cards/${id}/harness`, 'POST', { agent: kind === 'claude' ? 'codex' : 'claude', model: kind === 'claude' ? agents.codex.models[0] : agents.claude.models[0], transport }); const result = { kind, transport, cell: 'Claude↔Codex', switched: switched.agent === (kind === 'claude' ? 'codex' : 'claude') }; records.push(result); console.log(JSON.stringify(result)); }
      catch (error) { const result = { kind, transport, cell: 'Claude↔Codex', error: String(error).slice(0, 200) }; records.push(result); console.log(JSON.stringify(result)); }
      }
      const term = await terminalWorks(id); console.log(JSON.stringify({ kind, transport, terminalTabResponds: term }));
    } catch (error) { console.log(JSON.stringify({ kind, transport, setupError: String(error).slice(0, 200) })); }
  }
  if (!process.env.FORJA_TRIAL_QUESTION_ONLY && process.env.FORJA_TRIAL_ATTACH_ONLY) {
    const pngPath = join(root, 'trial.png');
    await run('convert', ['-size', '128x128', 'xc:blue', pngPath]);
    const png = await readFile(pngPath);
    const stream = 'BT /F1 12 Tf 20 20 Td (PDF CHECK) Tj ET';
    const parts = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    let pdf = '%PDF-1.4\n'; const offsets = [0];
    for (let i = 0; i < parts.length; i++) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${parts[i]}\nendobj\n`; }
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${parts.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${parts.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const upload = async (name, bytes) => {
      const started = await api('/api/uploads', 'POST', { name, size: bytes.length });
      const id = started.uploadId;
      const wrote = await fetch(url + `/api/uploads/${id}?offset=0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes });
      if (!wrote.ok) throw new Error(`upload ${name}: ${wrote.status}`);
      await api(`/api/uploads/${id}/finish`, 'POST', {});
      return id;
    };
    for (const kind of kinds) for (const transport of transports) for (let repeat = 1; repeat <= 3; repeat++) {
      const id = `attach-${kind}-${transport}-${repeat}`;
      try {
        const uploadIds = [await upload('trial.png', png), await upload('trial.pdf', Buffer.from(pdf))];
        const { from, frames, paneSample } = await createTrackedSession(id, { agent: kind, model: agents[kind].models[0], account: 'auto', task: 'Inspect both attached files. State the image dominant color and the exact text in the PDF, then say DONE-ATTACH.', transport, uploadIds });
        const settled = await wait(async () => {
          const page = await api(`/api/cards/${id}/conversation`).catch(() => ({ events: [] }));
          return page.events.some(e => e.k === 'text' && /DONE-ATTACH/.test(e.md || '')) && ['idle', 'composer'].includes(await status(id, transport));
        }, 90000);
        const page = await api(`/api/cards/${id}/conversation`);
        const events = page.events || [];
        const measured = measure(frames, from, Date.now(), transport);
        const received = events.find(e => e.k === 'user');
        const nativeJournal = transport === 'protocol' ? (await readFile(join(root, 'protocol', id, 'events.jsonl'), 'utf8')).split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }) : [];
        const firstToken = nativeJournal.find(e => e.type === 'delta' && e.k === 'text');
        const result = { kind, transport, repeat, cell: 'first-message image + PDF', settled, imageVisible: events.some(e => e.k === 'user' && e.images), imageRead: events.some(e => e.k === 'text' && /blue/i.test(e.md || '')), pdfNamed: JSON.stringify(events).includes('trial.pdf'), pdfRead: events.some(e => e.k === 'text' && /PDF CHECK/.test(e.md || '')), terminalTab: await terminalWorks(id), ...measured, agentReceivedMs: received ? Date.parse(received.at) - from : null, agentFirstTokenMs: firstToken ? Date.parse(firstToken.at) - from : paneSample.firstTextAt ? paneSample.firstTextAt - from : null, nativeSteps: new Set(events.filter(e => ['tool', 'edit', 'agent', 'question'].includes(e.k)).map(e => e.id)).size };
        records.push(result); console.log(JSON.stringify(result));
        if (transport === 'protocol' && repeat === 1) {
          await api(`/api/cards/${id}/sleep`, 'POST', {});
          const slept = (await protocolStatus(board.store, id))?.stopped === true;
          await api(`/api/cards/${id}/wake`, 'POST', {});
          const awake = await wait(async () => (await protocolStatus(board.store, id))?.stopped === false, 30000);
          const sleep = { kind, transport, cell: 'sleep + wake', slept, awake }; records.push(sleep); console.log(JSON.stringify(sleep));
        }
      } catch (error) { const result = { kind, transport, repeat, cell: 'first-message image + PDF', error: String(error).slice(0, 200) }; records.push(result); console.log(JSON.stringify(result)); }
    }
  }
  console.log(JSON.stringify({ matrix: records }));
} finally {
  for (const track of tracks.values()) await track.reader.cancel().catch(() => {});
  for (const id of Object.keys(board?.store.cards || {})) {
    const s = await protocolStatus(board.store, id).catch(() => null);
    if (s && !s.stopped) await protocolRequest(board.store, id, { cmd: 'stop' }).catch(() => {});
    if (s) await waitProtocolStopped(board.store, id).catch(() => {});
  }
  if (server) await new Promise(resolve => server.close(resolve));
  if (socket) await new Promise(resolve => socket.close(resolve));
  await run('tmux', ['-L', tmuxSocket, 'kill-server']).catch(() => {});
  await rm(join(process.env.TMUX_TMPDIR || tmpdir(), `tmux-${process.getuid()}`, tmuxSocket), { force: true });
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify({ teardown: true, serverStopped: !server?.listening, stateRemoved: true, tmuxSocket }));
}
