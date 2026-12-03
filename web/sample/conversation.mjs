// In-memory mock of the iteration-9 conversation API (docs/ref-api.md "Iteration 9: Claude conversation") and of
// the parity contract the server lane builds (parity/report.md §3): status, tasks, a task's output, expand, control,
// and the keys a menu takes. Used by sample/server.mjs for development and web/verify.mjs. A test double: the session
// is simulated (a reply after REPLY_MS, a growing background output), never a real agent.

const MIN = 60000;
/** Like the server (the 10 points, 9): the status says a turn runs only while the card's activity says so (a session
 * that only waits on its own background job sits at its input box); a card without `activity`, its `turn`. */
const inTurn = (card) => (card.activity ? card.activity.state === 'turn' : card.turn === 'working');
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

/** A long transcript: 64 filler turns, then one of every kind the normalizer emits. */
export function seedEvents() {
  const ev = [];
  let n = 0;
  const id = (p) => `${p}:${++n}`;
  const at = (minutesAgo) => iso(minutesAgo * MIN);
  for (let i = 0; i < 64; i++) {
    const t = 900 - i * 12;
    ev.push({ k: 'user', id: id('u'), at: at(t), text: `Turno ${i + 1}: revisa el paso ${i + 1} del plan.` });
    ev.push({ k: 'thinking', id: id('th'), at: at(t - 0.2), ms: 2000 + (i % 5) * 1000 });
    ev.push({ k: 'tool', id: id('c'), at: at(t - 0.3), kind: 'bash', name: 'Bash', label: `Correr las pruebas del paso ${i + 1}`, status: 'done', ms: 3200, summary: `ok ${i + 1}` });
    ev.push({ k: 'text', id: id('t'), at: at(t - 1), md: `Paso ${i + 1} revisado: **todo en verde**. Sigo con el ${i + 2}.` });
    ev.push({ k: 'turn', id: id('r'), at: at(t - 1), ms: 48000 });
  }
  const T = 120;
  ev.push({ k: 'user', id: id('u'), at: at(T), text: 'Revisa por qué el tablero tarda en abrir con muchas sesiones y arréglalo.' });
  ev.push({ k: 'thinking', id: id('th'), at: at(T - 0.1), ms: 8000 });
  ev.push({ k: 'tool', id: id('c'), at: at(T - 0.2), kind: 'bash', name: 'Bash', label: 'Medir cuánto tarda en abrir', status: 'done', ms: 4200, summary: 'p95 1.84 s con 120 tarjetas' });
  ev.push({ k: 'tool', id: id('c'), at: at(T - 0.3), kind: 'read', name: 'Read', label: 'store.ts', path: 'web/src/store.ts', status: 'done', ms: 40, summary: '513 líneas' });
  ev.push({ k: 'tool', id: id('c'), at: at(T - 0.4), kind: 'search', name: 'Grep', label: 'JSON.stringify · src', status: 'done', ms: 90, summary: '3 coincidencias' });
  ev.push({ k: 'tool', id: id('c'), at: at(T - 0.5), kind: 'bash', name: 'Bash', label: 'Perfil del render', status: 'failed', error: true, ms: 1300, summary: 'Error: chromium no encontrado' });
  ev.push({ k: 'edit', id: id('d'), at: at(T - 1), tool: 'Edit', path: 'web/src/store.ts', file: 'store.ts', add: 3, del: 1, status: 'done', ms: 30, hunks: [{ oldStart: 28, newStart: 28, lines: [' function share(prev: State | null, next: State): State {', '-  if (!prev) return next;', '+  if (!prev) return next;', '+  // the same card keeps its object: memoized tiles skip the event', '+  const old = new Map(prev.cards.map((c) => [c.id, c]));', '   const before = cardKeys(prev.cards);'] }] });
  ev.push({ k: 'edit', id: id('d'), at: at(T - 1.2), tool: 'Write', path: 'web/src/perf.ts', file: 'perf.ts', created: true, add: 4, del: 0, status: 'done', ms: 20, hunks: [{ oldStart: 0, newStart: 1, lines: ['+export function mark(name: string) {', '+  performance.mark(name);', '+  return () => performance.measure(name, name);', '+}'] }] });
  ev.push({ k: 'text', id: id('t'), at: at(T - 2), md: '## Qué encontré\n\nEl tablero compara cada tarjeta con `JSON.stringify` en cada evento. Con 120 tarjetas eso cuesta **1.8 s**.\n\n| Paso | Antes | Después |\n|---|---|---|\n| Comparar tarjetas | 1.84 s | 0.11 s |\n| Pintar el tablero | 0.40 s | 0.38 s |\n| Total | 2.24 s | 0.49 s |\n\n```ts\nconst o = old.get(c.id);\nreturn o && o.updatedAt === c.updatedAt ? o : c;\n```\n\n- Lo probé con 120 tarjetas.\n- Falta medirlo en el teléfono.' });
  ev.push({ k: 'turn', id: id('r'), at: at(T - 2), ms: 51000 });
  ev.push({ k: 'user', id: id('u'), at: at(90), text: 'Mira estas dos capturas del teléfono.', images: 2 });
  const agentDone = id('a');
  ev.push({ k: 'agent', id: agentDone, at: at(89), description: 'Revisar el tablero en el teléfono', subagent: 'general-purpose', status: 'done', ms: 95000, prompt: PHONE_PROMPT, result: PHONE_RESULT });
  ev.push({ k: 'compact', id: id('x'), at: at(80), trigger: 'auto', tokens: 182000 });
  ev.push({ k: 'command', id: id('m'), at: at(70), text: '/model claude-opus-5-5' });
  ev.push({ k: 'error', id: id('e'), at: at(69), text: 'API Error: 529 overloaded. Reintentando en 8 s.' });
  ev.push({ k: 'question', id: id('q'), at: at(60), questions: [{ q: '¿Qué se abre primero al entrar a una tarjeta?', header: 'Vista', multi: false, options: [{ label: 'Conversación', description: 'La terminal queda a un toque.' }, { label: 'Terminal', description: 'Como hoy.' }] }], answers: { '¿Qué se abre primero al entrar a una tarjeta?': 'Conversación' } });
  ev.push({ k: 'user', id: id('u'), at: at(30), text: '[reviewer 21:07Z] (prog-board) ¿Cómo va la vista de conversación?', from: 'reviewer' });
  ev.push({ k: 'text', id: id('t'), at: at(29), md: 'Voy bien: la vista ya lee el transcript real. Corro las pruebas en segundo plano y un subagente revisa el diseño.' });
  const bg = id('c');
  ev.push({ k: 'tool', id: bg, at: at(28), kind: 'bash', name: 'Bash', label: 'npm test en segundo plano', bg: true, status: 'done', ms: 800, summary: 'Command running in background with ID: b1' });
  const agentBg = id('a');
  ev.push({ k: 'agent', id: agentBg, at: at(27), description: 'Revisar el diseño de la conversación', subagent: 'general-purpose', background: true, status: 'running', prompt: DESIGN_PROMPT });
  // a Codex agent this session launched: the server lists it by its unit, which the command's output names
  const laneCall = id('c');
  ev.push({ k: 'tool', id: laneCall, at: at(26), kind: 'bash', name: 'Bash', label: 'Lanzar un agente Codex para las pruebas', status: 'done', ms: 1200, summary: 'Running as unit: cx-revisar-pruebas-7f3a.service', out: 'Running as unit: cx-revisar-pruebas-7f3a.service' });
  ev.push({ k: 'tool', id: id('c'), at: at(1), kind: 'wait', name: 'Monitor', label: 'Esperar a que terminen las pruebas', status: 'running' });
  return { events: ev, ids: { bg, agentBg, agentDone, laneCall }, seq: n };
}

/** A Codex session's rollout (increment 4): the same event kinds, with commands, an edit and the answer; Codex has
 * no subagents, model picker or permission mode here. */
export function codexSeedEvents() {
  const ev = [];
  let n = 0;
  const id = (p) => `${p}:${++n}`;
  const at = (minutesAgo) => iso(minutesAgo * MIN);
  ev.push({ k: 'user', id: id('u'), at: at(190), text: 'Compara los resultados de prueba con la compilación y dime qué falló.' });
  ev.push({ k: 'thinking', id: id('th'), at: at(189.9), ms: 6000 });
  ev.push({ k: 'tool', id: id('c'), at: at(189.8), kind: 'bash', name: 'exec', label: 'Leer resultados de la compilación', status: 'done', ms: 2100, summary: '412 pruebas' });
  ev.push({ k: 'tool', id: id('c'), at: at(189.5), kind: 'bash', name: 'exec', label: 'Comparar resultados con lo esperado', status: 'done', ms: 5400, summary: '409 pasaron, 3 fallaron' });
  ev.push({ k: 'edit', id: id('d'), at: at(189), tool: 'apply_patch', path: 'scripts/compare-results.ts', file: 'compare-results.ts', add: 6, del: 2, status: 'done', ms: 40, hunks: [{ oldStart: 12, newStart: 12, lines: [' const tolerance = 0;', '-const byScore = (test) => test.score;', '+const byScore = (test) => Math.round(test.score * 100);'] }] });
  ev.push({ k: 'text', id: id('t'), at: at(188), md: 'Listo. **409 de 412** pruebas pasaron. Las 3 que fallaron:\n\n| Prueba | Esperado | Actual |\n|---|---|---|\n| parser-large | pass | fail |\n| build-clean | pass | sin resultado |\n| theme-dark | pass | fail |' });
  ev.push({ k: 'turn', id: id('r'), at: at(188), ms: 132000 });
  return { events: ev, ids: {}, seq: n };
}

const DESIGN_PROMPT = 'Revisa el diseño de la Conversación en escritorio y teléfono, claro y oscuro.\nToma capturas de cada estado (vacío, cargando, error, mucho texto) y compáralas con la maqueta.\nSi algo se desborda o no se lee, dime en qué archivo y línea está y propón el cambio.\nNo cambies código: solo revisa y reporta con las rutas de las capturas.\nAl terminar, deja un resumen de una pantalla.';
const PHONE_PROMPT = 'Abre el tablero a 390 px y mide cuánto tarda en abrir con 120 tarjetas. Dime si algo se desborda.';
const PHONE_RESULT = 'En el teléfono el tablero abre en **0.6 s**. No hay desborde a 390 px.\n\n- Probé claro y oscuro.\n- Las capturas están en `verify/phone-*.png`.';
const LANE_PROMPT = 'Corre las pruebas del servidor y arregla las que fallen. No toques el frontend. Pega la salida de npm test al final.';

/**
 * A subagent's or Codex agent's steps over time, like a growing child transcript or rollout: each step appears at `c`
 * (ms) and, when it has a `done` version, turns into it at `d`. Ids are stable, so a later page replaces a step.
 */
function timeline(task, created) {
  const out = [];
  const st = (c, run, done, d) => out.push({ c, d, run, done: done ?? run });
  const iso2 = (ms) => new Date(ms).toISOString();
  const tool = (k, c, kind, label, extra = {}, ms = 900) => {
    const base = { k: 'tool', id: `${task.id}:c${k}`, at: iso2(c), kind, name: kind === 'bash' ? 'Bash' : kind === 'read' ? 'Read' : 'Grep', label, ...extra };
    st(c, { ...base, status: 'running' }, { ...base, status: 'done', ms, out: extra.out ?? `listo: ${label}` }, c + ms);
  };
  if (task.id === 'a1') {
    const start = Date.parse(task.startedAt);
    st(start, { k: 'user', id: 'a1:u0', at: iso2(start), text: DESIGN_PROMPT });
    // a long history first: the drawer opens on its newest 60 steps, older ones on scroll up
    for (let i = 1; i <= 70; i++) {
      const c = start + i * 15000;
      if (i % 7 === 0) st(c, { k: 'text', id: `a1:t${i}`, at: iso2(c), md: `Paso ${i}: **revisé** la pantalla ${i / 7}. Sigo con la siguiente.` });
      else if (i % 7 === 3) tool(i, c, 'read', `ChatView.tsx · parte ${i}`, { path: 'web/src/chat/ChatView.tsx', out: `${400 + i} líneas` }, 40);
      else if (i % 7 === 5) tool(i, c, 'search', `cdraw · chat.css (${i})`, { cmd: 'cdraw', out: '6 coincidencias' }, 80);
      else tool(i, c, 'bash', `Captura ${i} a 390 px`, { cmd: `node verify.mjs --only conversacion --shot ${i}`, out: `verify/phone-light-${i}.png` }, 2400);
    }
    st(start + 71 * 15000, { k: 'edit', id: 'a1:d71', at: iso2(start + 71 * 15000), tool: 'Edit', path: 'web/src/chat/chat.css', file: 'chat.css', add: 2, del: 1, status: 'done', ms: 30, hunks: [{ oldStart: 336, newStart: 336, lines: ['-.cdraw { width: min(520px, 100%); }', '+.cdraw { width: min(640px, 100%); }', '+.phone .cdraw { width: 100%; }'] }] });
    // then live: a step every 1.5 s while the drawer is open
    const live = ['Capturas en modo oscuro', 'Comparar con la maqueta', 'Medir el contraste del texto', 'Capturas con mucho texto', 'Revisar el estado vacío', 'Revisar el estado de error'];
    for (let k = 0; k < 40; k++) {
      const c = created + 3000 + k * 1500;
      if (k % 3 === 2) st(c, { k: 'text', id: `a1:lt${k}`, at: iso2(c), md: `Voy en el paso en vivo ${k + 1}: ${live[k % live.length].toLowerCase()} se ve bien.` });
      else tool(`l${k}`, c, 'bash', `${live[k % live.length]} (${k + 1})`, { cmd: `node verify.mjs --scheme dark --step ${k + 1}`, out: `ok ${k + 1}` }, 1000);
    }
  } else if (task.id === 'a2') {
    const start = Date.parse(task.startedAt);
    st(start, { k: 'user', id: 'a2:u0', at: iso2(start), text: PHONE_PROMPT });
    tool(1, start + 2000, 'read', 'store.ts', { path: 'web/src/store.ts', out: '513 líneas' }, 40);
    tool(2, start + 4000, 'bash', 'Medir el tablero a 390 px', { cmd: 'node scripts/bench.mjs --width 390 --cards 120', out: 'p95 0.61 s con 120 tarjetas' }, 30000);
    st(start + 40000, { k: 'text', id: 'a2:t3', at: iso2(start + 40000), md: 'Abre rápido. Reviso que nada se desborde.' });
    tool(4, start + 42000, 'bash', 'Buscar desbordes a 390 px', { cmd: 'node verify.mjs --only overflow', out: 'sin desborde' }, 20000);
    st(start + 90000, { k: 'text', id: 'a2:t5', at: iso2(start + 90000), md: PHONE_RESULT });
  } else if (task.id === LANE_RUN) {
    const start = Date.parse(task.startedAt);
    st(start, { k: 'user', id: `${task.id}:u0`, at: iso2(start), text: LANE_PROMPT });
    const exec = (k, c, label, cmd, out, ms) => {
      const base = { k: 'tool', id: `${task.id}:c${k}`, at: iso2(c), kind: 'bash', name: 'exec', label, cmd };
      st(c, { ...base, status: 'running' }, { ...base, status: 'done', ms, out }, c + ms);
    };
    exec(1, start + 3000, 'npm test', 'cd server && npm test', '# tests 210\n# pass 208\n# fail 2', 90000);
    st(start + 95000, { k: 'text', id: `${task.id}:t2`, at: iso2(start + 95000), md: 'Fallan **2** pruebas de `conversation-parity`: el cursor de páginas viejas no incluye el registro anterior.' });
    st(start + 100000, { k: 'edit', id: `${task.id}:d3`, at: iso2(start + 100000), tool: 'Edit', path: 'server/src/conversation-parity.ts', file: 'conversation-parity.ts', add: 2, del: 1, status: 'done', ms: 20, hunks: [{ oldStart: 210, newStart: 210, lines: ['   const end = previous ? last + 1 : size;', '-  const window = await detailRows(handle, path, end);', '+  // the record crossing the edge stays with its page', '+  const window = await detailRows(handle, path, end, { keepPrevious: true });'] }] });
    for (let k = 0; k < 30; k++) exec(`l${k}`, created + 2500 + k * 2000, `npm test -- parity (${k + 1})`, `cd server && npm test -- --test-name-pattern=parity`, `# pass ${k + 1}`, 1500);
  } else if (task.id === LANE_FAIL) {
    st(Date.parse(task.startedAt), { k: 'error', id: `e:${task.id}:0`, at: task.startedAt, text: 'El carril terminó con error; no hay registro de pasos disponible.' });
  } else {
    // a card's own seeded task (Forge's list): its prompt, a few steps a minute apart, and its last words when done
    const start = Date.parse(task.startedAt);
    st(start, { k: 'user', id: `${task.id}:u0`, at: iso2(start), text: task.prompt || task.label });
    const steps = ['Leer el plan', 'Buscar dónde se calcula', 'Correr las pruebas del cambio', 'Revisar el resultado'];
    steps.forEach((label, i) => tool(i + 1, start + (i + 1) * 60000, i === 1 ? 'search' : i === 0 ? 'read' : 'bash', label, { cmd: label.toLowerCase() }, 4000));
    if (task.status !== 'running') st(start + 5 * 60000, { k: 'text', id: `${task.id}:t9`, at: iso2(start + 5 * 60000), md: 'Listo: quedó revisado.' });
  }
  return out;
}
/**
 * The steps contract (2026-11-30): one running turn with every kind of step the server now makes public, as the phases
 * a test appends one after another (ids are stable: a later phase replaces a step by id, running → done). Tool events
 * carry their command (`cmd`), output (`out`), a web search's `query` and `results`, a fetched page's `url`.
 */
export function stepsTurn() {
  const ws = (n, query, results) => ({ id: `sp:w${n}`, k: 'tool', kind: 'web', name: 'WebSearch', label: query, query, ...(results ? { status: 'done', ms: 2100 + n * 700, results, out: results.map((r) => `${r.title} ${r.url}`).join('\n') } : { status: 'running' }) });
  const links = {
    1: [{ title: 'Codex app: review what the agent did', url: 'https://example.com/codex/activity' }, { title: 'Agent activity timeline patterns', url: 'https://example.org/patterns/timeline' }, { title: 'Showing tool calls in chat UIs', url: 'https://example.net/blog/tool-calls' }],
    2: [{ title: 'Web search tool reference', url: 'https://example.com/docs/web-search' }, { title: 'Rendering search results inline', url: 'https://example.org/inline-results' }],
    3: [{ title: 'Folding finished work in a thread', url: 'https://example.net/fold' }],
  };
  const bash = { id: 'sp:b1', k: 'tool', kind: 'bash', name: 'Bash', label: 'Medir el ancho de la conversación a 390 px', cmd: 'node scripts/measure.mjs --width 390 --view conversation' };
  const read1 = { id: 'sp:r1', k: 'tool', kind: 'read', name: 'Read', label: 'ChatView.tsx', path: 'web/src/chat/ChatView.tsx' };
  const grep = { id: 'sp:g1', k: 'tool', kind: 'search', name: 'Grep', label: 'buildBlocks · web/src', cmd: 'buildBlocks' };
  const read2 = { id: 'sp:r2', k: 'tool', kind: 'read', name: 'Read', label: 'chat.css', path: 'web/src/chat/chat.css' };
  const edit = { id: 'sp:d1', k: 'edit', tool: 'Edit', path: 'web/src/chat/ChatView.tsx', file: 'ChatView.tsx', add: 2, del: 1, hunks: [{ oldStart: 290, newStart: 290, lines: ['-      for (const b of body) if (!isStepBlock(b)) rows.push({ t: \'block\', key: b.key, b });', '+      // every step in order, while it runs', '+      for (const b of body) rows.push({ t: \'block\', key: b.key, b, live: true });'] }] };
  const agent = { id: 'sp:a1', k: 'agent', description: 'Revisar la vista en el teléfono', subagent: 'general-purpose', prompt: 'Abre la Conversación a 390 px y dime si algún paso se corta o se desborda.' };
  const fetch = { id: 'sp:f1', k: 'tool', kind: 'web', name: 'WebFetch', label: 'https://example.com/codex/activity', url: 'https://example.com/codex/activity' };
  return [
    [{ id: 'sp:th1', k: 'thinking', ms: 3000, text: 'Primero veo cómo lo muestran otras apps y luego mido la vista.' }, { id: 'sp:t1', k: 'text', md: 'Busco cómo muestran otras apps cada paso del agente.' }],
    [ws(1, 'how the Codex app shows agent steps'), ws(2, 'web search results inline chat UI'), ws(3, 'fold finished agent work in a thread')],
    [ws(1, 'how the Codex app shows agent steps', links[1]), ws(2, 'web search results inline chat UI', links[2])],
    [ws(3, 'fold finished agent work in a thread', links[3]), { ...bash, status: 'running' }],
    [{ ...bash, status: 'done', ms: 4300, out: 'conversation width: 362 px\nrows over the edge: 0\nlongest label: 41 chars' }, { ...read1, status: 'running' }],
    [{ ...read1, status: 'done', ms: 40, out: '2112 líneas' }, { ...grep, status: 'done', ms: 90, out: 'web/src/chat/ChatView.tsx:61:function buildBlocks(\nweb/src/chat/ChatView.tsx:2094:  const { blocks } = useMemo(() => buildBlocks(events, null), [events]);' }, { ...read2, status: 'done', ms: 30, out: '480 líneas' }],
    [{ ...edit, status: 'running' }],
    [{ ...edit, status: 'done', ms: 30 }, { ...agent, status: 'running', background: true }],
    [{ ...agent, status: 'done', background: true, ms: 41000, result: 'A 390 px ningún paso se corta ni se desborda.' }, { ...fetch, status: 'running' }],
    [{ ...fetch, status: 'done', ms: 800, out: 'Codex: review what the agent did. Every command, search and edit shows in order while it works; when it finishes they fold into one line.' }],
  ];
}
/** The answer that ends the steps turn. */
export const STEPS_ANSWER = 'Listo: cada paso se ve en orden mientras trabaja y al terminar se pliega en una línea.';

/** Lifecycle notices injected into a session (the steps contract §2), as the server sends them: `event`, never his words.
 * Names and numbers are made up. */
export function lifecycleEvents() {
  return [
    { id: 'ev:l1', k: 'event', tag: 'NEW-REQUEST', who: 'Ada Demo', body: 'Hola, quiero revisar el tema de colores', text: '[NEW-REQUEST] Ada Demo <99900000001@s.whatsapp.net> escribió desde el formulario de prueba:\nHola, quiero revisar el tema de colores\nCanal: ejemplo · Hora: 10:42' },
    { id: 'ev:l2', k: 'event', tag: 'WAITING', who: 'Parser Example', body: 'Lleva 26 h sin actualizar la tarea', text: '[WAITING] Parser Example <120363000000000001@g.us>\nLleva 26 h sin actualizar la tarea\nÚltima nota: «Revisemos el cambio el jueves».' },
    { id: 'ev:l3', k: 'event', tag: 'FOLLOW-UP', body: 'Toca la revisión de la iteración 1', text: '[FOLLOW-UP] Toca la revisión de la iteración 1\nProgramada el lunes a las 09:00 por esta sesión.' },
  ];
}
/** The owner's own words relayed into the session (`[OWNER]`): a `user` event with `from: 'owner'`, its text with the tag. */
export const RELAYED_OWNER = { id: 'u:relayed-1', k: 'user', from: 'owner', text: '[OWNER] Sobre «Le abro la prueba sin tarjeta?»: Si, ábrela y avísame cuando quede.' };

const LANE_RUN = 'cx-revisar-pruebas-7f3a';
const LANE_FAIL = 'cx-revisar-deploy-91b2';
const RESULTS = { a2: PHONE_RESULT };

/** Forge: each card's own background work. prog-tablero has every kind (the conversation's own checks use it); a card
 * may seed its own (`mockTasks`, the list's children); the others have none. */
function tasksFor(card, ids) {
  if (card.mockTasks) return card.mockTasks.map((t) => ({ toolEventId: null, outputBytes: null, childId: null, elapsedMs: null, ...t, startedAt: iso((t.minutesAgo ?? 5) * MIN), minutesAgo: undefined }));
  if (card.id !== 'prog-tablero') return [];
  const started = Date.now() - 2 * MIN;
  return [
      { id: 'b1', kind: 'shell', toolEventId: ids.bg, label: 'npm test en segundo plano', status: 'running', startedAt: new Date(started).toISOString(), elapsedMs: null, outputBytes: 0, childId: null },
      { id: 'm1', kind: 'monitor', toolEventId: null, label: 'Esperar a que terminen las pruebas', status: 'running', startedAt: iso(MIN), elapsedMs: null, outputBytes: 0, childId: null },
      { id: 'a1', kind: 'agent', toolEventId: ids.agentBg, label: 'Revisar el diseño de la conversación', status: 'running', startedAt: iso(27 * MIN), elapsedMs: null, outputBytes: null, childId: 'a1' },
      { id: LANE_RUN, kind: 'lane', toolEventId: null, label: `${LANE_RUN} · revisar-pruebas`, status: 'running', startedAt: iso(26 * MIN), elapsedMs: null, outputBytes: null, childId: null },
      { id: 'b0', kind: 'shell', toolEventId: null, label: 'vite build', status: 'done', startedAt: iso(40 * MIN), elapsedMs: 12000, outputBytes: 2100, childId: null },
      { id: 'a2', kind: 'agent', toolEventId: ids.agentDone, label: 'Revisar el tablero en el teléfono', status: 'done', startedAt: iso(89 * MIN), elapsedMs: 95000, outputBytes: 18000, childId: 'a2' },
      { id: LANE_FAIL, kind: 'lane', toolEventId: null, label: `${LANE_FAIL} · revisar-deploy`, status: 'failed', startedAt: iso(100 * MIN), elapsedMs: 4000, outputBytes: null, childId: null },
      // finished, its result and finish time unknown (the server's `ended`): no time, no duration
      { id: 'b2', kind: 'shell', toolEventId: null, label: 'git fetch origin', status: 'ended', startedAt: iso(120 * MIN), elapsedMs: null, durationMs: null, endedAt: null, outputBytes: 300, childId: null },
  ];
}

/** One conversation's simulated session. `push(cardId, event, data)` writes an SSE frame to its watchers. */
export function createConversations({ replyMs = 3000, push }) {
  const byCard = new Map();
  const nonceOf = () => Math.random().toString(36).slice(2, 10);

  function get(card) {
    let c = byCard.get(card.id);
    if (!c) {
      const codex = card.agent === 'codex';
      const seed = codex ? codexSeedEvents() : seedEvents();
      // a session started in the mock: its own conversation, the owner's task first
      if (typeof card.mockFresh === 'string') seed.events = card.mockFresh ? [{ id: `u:fresh-${card.id}`, k: 'user', at: new Date(Date.now() - 1500).toISOString(), text: card.mockFresh }, { id: `t:fresh-${card.id}`, k: 'text', at: new Date().toISOString(), md: 'Recibido. Empiezo con el encargo.' }] : [];
      // increment 5: a thread that switched agents keeps one history, the switch a notice between its segments
      if (card.segments?.length) seed.events = [
        { id: 'u:mock-old', k: 'user', at: iso(110 * MIN), text: 'Revisa el contrato del hilo.' },
        { id: 't:mock-old', k: 'text', at: iso(100 * MIN), md: 'El contrato ya está definido.' },
        { id: `harness:${card.id}:0`, k: 'notice', text: `${card.segments[0].agent} → ${card.agent}`, at: card.segments[0].endedAt, from: card.segments[0].agent, to: card.agent, model: card.model },
        { id: 'u:mock-new', k: 'user', at: iso(40 * MIN), text: 'Continúa con las pruebas.' },
        { id: 't:mock-new', k: 'text', at: iso(30 * MIN), md: 'Sigo en el mismo hilo.' },
      ];
      const started = Date.now() - 2 * MIN;
      c = {
        events: seed.events,
        seq: seed.seq,
        live: null,
        // like the server (docs/ref-api.md increment 4): a Codex status says only what it can verify
        status: codex ? {
          cardId: card.id,
          sessionId: `rollout-${card.id}`,
          agent: 'codex',
          model: { configured: card.model || 'gpt-6-sol', actual: null },
          effort: null,
          context: { usedTokens: null, sizeTokens: null, usedPercent: null },
          usage: { fiveHourPercent: null, sevenDayPercent: null },
          permissionMode: null,
          phase: inTurn(card) ? 'working' : 'idle',
          working: inTurn(card) ? { verb: null, elapsedMs: null, tokens: null } : null,
          branch: null,
          cwd: '/home/owner/Code/forja',
          queuedCount: null,
          queued: null,
          screen: { kind: inTurn(card) ? 'running' : 'composer', nonce: nonceOf() },
          observedAt: new Date().toISOString(),
        } : {
          cardId: card.id,
          sessionId: `sess-${card.id}`,
          agent: card.agent,
          model: { configured: card.model || 'claude-opus-5-5', actual: card.model || 'claude-opus-5-5' },
          effort: 'high',
          context: { usedTokens: 84000, sizeTokens: 200000, usedPercent: 42 },
          usage: { fiveHourPercent: 31, sevenDayPercent: 12 },
          permissionMode: 'acceptEdits',
          phase: inTurn(card) ? 'running' : 'idle',
          working: inTurn(card) ? { verb: 'Cogitating', elapsedMs: 41000, tokens: 1200 } : null,
          branch: 'chat-ui',
          cwd: '/home/owner/Code/forja',
          queuedCount: 0,
          // the texts the CLI holds in its queue, oldest first (the server's queue-operation rows; see the web's
          // "For the server lane" note in docs/ref-api.md)
          queued: [],
          screen: { kind: inTurn(card) ? 'running' : 'composer', nonce: nonceOf() },
          observedAt: new Date().toISOString(),
        },
        tasks: codex ? [] : tasksFor(card, seed.ids),
        started,
        created: Date.now(),
        timelines: new Map(),
        queue: [],
        downs: 0,
        timers: [],
      };
      byCard.set(card.id, c);
    }
    return c;
  }
  const reset = () => {
    for (const c of byCard.values()) for (const t of c.timers) clearTimeout(t);
    byCard.clear();
  };
  const later = (c, ms, fn) => c.timers.push(setTimeout(fn, ms).unref?.() ?? 0);

  function emit(card, events, live) {
    const c = get(card);
    if (live !== undefined) c.live = live;
    push(card.id, 'conversation', { cardId: card.id, events, live: c.live });
  }
  function setStatus(card, patch) {
    const c = get(card);
    c.status = { ...c.status, ...patch, observedAt: new Date().toISOString() };
    if (patch.screen) c.status.screen = { kind: patch.screen.kind, nonce: nonceOf() };
    push(card.id, 'conversation-status', c.status);
  }
  function append(card, list) {
    const c = get(card);
    const out = list.map((e) => {
      const ev = { id: `${e.k}:live:${++c.seq}`, at: new Date().toISOString(), ...e };
      // the bytes of what he uploaded stay here, served by the attachment route
      (ev.attachments ?? []).forEach((a, i) => a.bytes && (c.bytes ??= new Map()).set(`${ev.id}#${i}`, a.bytes));
      return withAttachmentUrls(card, ev);
    });
    // like the server, an id already in the transcript is the same event, updated (a step running, then done)
    for (const e of out) {
      const i = c.events.findIndex((x) => x.id === e.id);
      if (i >= 0) c.events[i] = e;
      else c.events.push(e);
    }
    emit(card, out);
    return out;
  }

  /** GET /api/cards/:id/conversation: pages by human turns; the cursor is the index the page starts at. */
  function page(card, before, limit) {
    const c = get(card);
    let decoded;
    try { decoded = before ? JSON.parse(Buffer.from(before, 'base64url').toString()) : null; } catch { decoded = null; }
    let end = decoded && Number.isInteger(decoded.index) ? decoded.index : c.events.length;
    if (!Number.isInteger(end) || end < 0 || end > c.events.length) end = c.events.length;
    let start = end;
    let turns = 0;
    while (start > 0) {
      if (c.events[start - 1].k === 'user') {
        if (turns === limit) break;
        turns++;
      }
      start--;
    }
    const segment = c.events.slice(0, start).filter(event => event.k === 'notice' && event.from && event.to).length;
    return { events: c.events.slice(start, end), before: start > 0 ? Buffer.from(JSON.stringify({ segment, index: start })).toString('base64url') : null, live: c.live };
  }

  /**
   * A protocol session's text as it is written (docs/ref-api.md "Protocol sessions"): `conversation-delta` frames with a
   * few words each, then the final `conversation` event with the same id. `hold` keeps it half written until
   * `finishStream`. A client that subscribes meanwhile gets the text so far in one delta (`partialFrames`).
   */
  // `otherId`: like the real Claude journal, the final event comes under another id than the deltas, and the turn's end
  // then sends the streamed id's final too (same words)
  // `endless`: after `text` it keeps writing numbered words (a paragraph every 40) until `finishStream` or an interrupt,
  // so a test's every phase has text arriving however slow the machine is
  function stream(card, text, { ms = 60, words = 2, hold = false, done, otherId = false, endless = false } = {}) {
    const c = get(card);
    const eventId = `t:live:${++c.seq}`;
    const parts = text.match(/\S+\s*|\s+/g) ?? [];
    c.partial = { eventId, text: '', hold, parts, at: 0, done, otherId, endless };
    c.dseq = c.dseq ?? 0;
    const tick = () => {
      const p = c.partial;
      if (!p || p.eventId !== eventId) return;
      if (p.endless && p.at + words > p.parts.length) for (let n = p.parts.length; n < p.at + words; n++) p.parts.push(`palabra${n + 1}${n % 40 === 39 ? '.\n\n' : ' '}`);
      if (p.at < p.parts.length) {
        const append = p.parts.slice(p.at, p.at + words).join('');
        p.at += words;
        p.text += append;
        push(card.id, 'conversation-delta', { eventId, seq: ++c.dseq, k: 'text', append });
      }
      if (p.at >= p.parts.length && !p.hold && !p.endless) return finishStream(card);
      later(c, ms, tick);
    };
    later(c, ms, tick);
    return eventId;
  }
  function finishStream(card) {
    const c = get(card);
    const p = c.partial;
    if (!p) return;
    c.partial = null;
    const final = { id: p.otherId ? `${p.eventId}:msg` : p.eventId, k: 'text', at: new Date().toISOString(), md: p.parts.join('') };
    c.events.push(final);
    emit(card, [final]);
    if (p.otherId) emit(card, [{ ...final, id: p.eventId }]);
    p.done?.();
  }
  /** What a client that subscribes mid-turn is sent first: the partial text so far, in one delta. */
  function partialFrames(card) {
    const p = get(card).partial;
    return p && p.text ? [{ eventId: p.eventId, seq: get(card).dseq ?? 0, k: 'text', append: p.text }] : [];
  }

  /** The owner wrote (POST /send): the message, Pensando…, the reply typed in live, then formatted. */
  /** `attachments`: what he sent with it (contract §4), in order; the server reads them from the transcript. */
  function said(card, text, attachments) {
    const c = get(card);
    if (c.status.working) {
      c.queue.push(text);
      setStatus(card, { queuedCount: c.queue.length, queued: [...c.queue] });
      return;
    }
    turn(card, text, attachments);
  }
  function turn(card, text, attachments) {
    const c = get(card);
    const started = Date.now();
    append(card, [{ k: 'user', text, ...(attachments?.length ? { attachments } : {}) }]);
    setStatus(card, { working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 }, phase: 'running', screen: { kind: 'running' } });
    const reply = `Recibido: «${text.slice(0, 80)}». Lo hago **ahora** y te aviso aquí cuando quede.`;
    later(c, Math.round(replyMs / 2), () => {
      append(card, [{ k: 'thinking', ms: Math.round(replyMs / 2) }]);
      // a protocol session streams its answer in deltas (no pane to read)
      if (card.transport === 'protocol') {
        stream(card, reply, {
          done: () => {
            append(card, [{ k: 'turn', ms: Date.now() - started }]);
            setStatus(card, { working: null, phase: 'idle', screen: { kind: 'composer' } });
          },
        });
        return;
      }
      let i = 0;
      const step = () => {
        i = Math.min(reply.length, i + 12);
        emit(card, [], reply.slice(0, i));
        if (i < reply.length) later(c, 60, step);
        else
          later(c, 300, () => {
            c.live = null;
            append(card, [{ k: 'text', md: reply }, { k: 'turn', ms: Date.now() - started }]);
            emit(card, [], null);
            setStatus(card, { working: null, phase: 'idle', screen: { kind: 'composer' }, ...(c.status.model ? { model: { ...c.status.model, actual: c.status.model.configured } } : {}) });
            const next = c.queue.shift();
            if (next !== undefined) {
              setStatus(card, { queuedCount: c.queue.length, queued: [...c.queue] });
              turn(card, next);
            }
          });
      };
      step();
    });
  }

  /** POST /key on a conversation card: the keys a menu or the running turn takes. */
  function key(card, name) {
    const c = get(card);
    const kind = c.status.screen?.kind;
    if (kind === 'question') {
      if (name === 'Down') c.downs++;
      else if (name === 'Up') c.downs = Math.max(0, c.downs - 1);
      else if (name === 'Enter') {
        const q = [...c.events].reverse().find((e) => e.k === 'question' && !e.answers);
        if (q) {
          const one = q.questions[0];
          q.answers = { [one.q]: one.options[Math.min(c.downs, one.options.length - 1)]?.label ?? '' };
          emit(card, [q]);
        }
        c.downs = 0;
        setStatus(card, { screen: { kind: 'running' }, working: { verb: 'Thinking', elapsedMs: 0, tokens: 0 } });
      } else if (name === 'Escape') setStatus(card, { screen: { kind: 'composer' } });
      return;
    }
    if (kind === 'permission') {
      const tool = [...c.events].reverse().find((e) => e.k === 'tool' && e.status === 'running');
      if (name === 'Enter' && tool) {
        Object.assign(tool, { status: 'done', ms: 900, summary: 'accepted: queued at position 1' });
        emit(card, [tool]);
      } else if (name === 'Escape' && tool) {
        Object.assign(tool, { status: 'failed', error: true, summary: 'El dueño no lo dejó correr' });
        emit(card, [tool]);
      }
      setStatus(card, { screen: { kind: 'running' } });
      return;
    }
    if (name === 'Escape' && c.status.working) interrupt(card);
  }
  /** `byOwner`: Detener in Forge (the 10 points, 4: the conversation gets a `stopped` notice); Esc in the terminal and
   * Enviar ya (`sendNow: true`) only interrupt. */
  function interrupt(card, byOwner = false) {
    const c = get(card);
    for (const t of c.timers) clearTimeout(t);
    c.timers = [];
    c.live = null;
    c.partial = null;
    append(card, [{ k: 'notice', text: 'Interrumpido' }, ...(byOwner ? [{ k: 'notice', kind: 'stopped', by: 'owner', text: '' }] : [])]);
    emit(card, [], null);
    setStatus(card, { working: null, phase: 'idle', screen: { kind: 'composer' } });
    // like the CLI: what was queued while it worked is read right after the interruption
    const next = c.queue.shift();
    if (next !== undefined) {
      setStatus(card, { queuedCount: c.queue.length, queued: [...c.queue] });
      turn(card, next);
    }
  }

  /** POST .../conversation/control: refused on a stale session or screen, or while a menu is open. */
  function control(card, body) {
    const c = get(card);
    const s = c.status;
    // owner 2026-11-13: model, effort and permission mode change at ANY time (idle, working, a dialog open, asleep,
    // closed): applied now, from the next turn, or when it wakes; never refused for the screen, never waking it
    if (['model', 'effort', 'permissionMode'].includes(body.op)) {
      if (body.op === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(body.value)) return { status: 400, body: { error: 'invalid effort' } };
      const applied = !card.session ? 'on-wake' : s.screen?.kind === 'composer' ? 'now' : 'next-turn';
      if (body.op === 'model') {
        // asleep: the card's own model is what it wakes on
        if (!card.session) card.model = body.value;
        setStatus(card, { model: { configured: body.value, actual: s.model?.actual ?? null } });
      } else if (body.op === 'effort') setStatus(card, { effort: body.value });
      else setStatus(card, { permissionMode: body.value });
      return { status: 200, body: card.transport === 'protocol' ? { ok: true, applied } : { accepted: true, applied, observed: { model: c.status.model?.actual ?? null, effort: c.status.effort, permissionMode: c.status.permissionMode, screenKind: c.status.screen?.kind ?? null }, pending: false } };
    }
    if (body.expectedSessionId !== s.sessionId || body.expectedScreenNonce !== s.screen?.nonce) return { status: 409, body: { error: 'stale screen' } };
    // the guarded menu choices the server lane adds; without them (the default, like today's server) a menu refuses
    if (c.menuOps && body.op === 'answer' && s.screen?.kind === 'question') {
      c.downs = Number(body.value) || 0;
      key(card, 'Enter');
      return { status: 200, body: { accepted: true, observed: { screenKind: 'question' }, pending: true } };
    }
    if (c.menuOps && body.op === 'permission' && s.screen?.kind === 'permission') {
      key(card, body.value === 'yes' ? 'Enter' : 'Escape');
      return { status: 200, body: { accepted: true, observed: { screenKind: 'permission' }, pending: true } };
    }
    if (['menu', 'permission', 'question', 'planApproval'].includes(s.screen?.kind)) return { status: 409, body: { error: 'menu open' } };
    // like the server: a protocol session takes model, effort and interrupt through its worker, never a permission mode
    if (card.transport === 'protocol' && body.op === 'permissionMode') return { status: 409, body: { error: 'not supported' } };
    // like the server on a real pane: /model and Shift+Tab only from the input box, Escape only while a turn runs
    if (body.op === 'interrupt' && s.screen?.kind !== 'running') return { status: 409, body: { error: 'screen blocked' } };
    // owner 2026-11-13: a model or an effort changes while it works too, from its next turn
    const later = ['model', 'effort'].includes(body.op) && s.screen?.kind === 'running';
    if (['model', 'effort', 'permissionMode'].includes(body.op) && s.screen?.kind !== 'composer' && !later) return { status: 409, body: { error: 'screen blocked' } };
    if (body.op === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(body.value)) return { status: 400, body: { error: 'invalid effort' } };
    // like the server: the status line shows the new model at once; the transcript's model changes with the next response
    if (body.op === 'model') setStatus(card, { model: { configured: body.value, actual: c.status.model?.actual ?? null } });
    else if (body.op === 'effort') setStatus(card, { effort: body.value });
    else if (body.op === 'permissionMode') {
      if (body.value === 'bypassPermissions' && s.permissionMode !== 'bypassPermissions') return { status: 409, body: { error: 'bypass' } };
      setStatus(card, { permissionMode: body.value });
    } else if (body.op === 'interrupt') interrupt(card, body.sendNow !== true);
    else return { status: 400, body: { error: 'bad op' } };
    const now = c.status;
    // like the server today: a protocol control answers with the worker's own acknowledgement
    if (card.transport === 'protocol') return { status: 200, body: { ok: true, ...(['model', 'effort'].includes(body.op) ? { applied: later ? 'next-turn' : 'now' } : {}) } };
    return { status: 200, body: { accepted: true, ...(['model', 'effort'].includes(body.op) ? { applied: later ? 'next-turn' : 'now' } : {}), observed: { model: now.model?.actual ?? null, effort: now.effort, permissionMode: now.permissionMode, screenKind: now.screen?.kind ?? null }, pending: false } };
  }

  /**
   * GET .../conversation/tasks/:taskId?after=&before=&limitEvents=: a shell's output grows a line every 700 ms; a
   * subagent's or Codex agent's steps follow the contract: the newest page with the prompt (`header`), an opaque
   * `before` cursor for older steps, then (with `after`) only the steps created or updated since; `result` once done.
   */
  function task(card, taskId, after, before = null, limit = 60) {
    const c = get(card);
    const t = c.tasks.find((x) => x.id === taskId);
    if (!t) return null;
    const now = Date.now();
    if (t.kind === 'agent' || t.kind === 'lane') {
      if (!c.timelines.has(t.id)) c.timelines.set(t.id, timeline(t, c.created));
      const all = c.timelines.get(t.id).filter((x) => x.c <= now);
      const version = (x) => (x.d && x.d <= now ? x.done : x.run);
      const header = all[0]?.run.k === 'user' ? all[0].run.text : null;
      const base = { taskId, source: t.kind === 'lane' ? 'laneRollout' : 'childRollout', header, result: t.status === 'done' ? (RESULTS[t.id] ?? t.result ?? null) : null, after: String(now), eof: t.status !== 'running', truncated: false, status: t.status, observedAt: new Date(now).toISOString() };
      if (before) {
        const k = Number(Buffer.from(before, 'base64url').toString());
        const from = Math.max(0, k - limit);
        return { ...base, events: all.slice(from, k).map(version), before: from > 0 ? Buffer.from(String(from)).toString('base64url') : null, hasMore: from > 0 };
      }
      if (after) {
        const since = Number(after);
        return { ...base, events: all.filter((x) => x.c > since || (x.d && x.d > since && x.d <= now)).map(version), before: null, hasMore: false };
      }
      const from = Math.max(0, all.length - limit);
      return { ...base, events: all.slice(from).map(version), before: from > 0 ? Buffer.from(String(from)).toString('base64url') : null, hasMore: from > 0 };
    }
    const from = Number(after || 0) || 0;
    const lines = t.status === 'running' ? Math.min(400, 6 + Math.floor((now - c.started) / 700)) : 14;
    const out = [];
    for (let i = from; i < lines; i++) out.push(i % 9 === 8 ? `✓ suite ${Math.floor(i / 9) + 1}: 9 pruebas` : `  ✓ prueba ${i + 1} (${(i * 37) % 90 + 4} ms)`);
    // a finished command: the server sends its last run only and counts the earlier runs of the same output file
    if (t.status !== 'running' && from === 0 && t.kind === 'shell') out.push('[exited with code 1]');
    const truncatedRuns = t.kind === 'shell' && t.status !== 'running' ? (t.id === 'b0' ? 1 : 0) : 0;
    return { taskId, source: 'taskFile', chunk: out.length ? out.join('\n') + '\n' : '', truncatedRuns, after: String(lines), eof: true, truncated: false, status: t.status, observedAt: new Date(now).toISOString() };
  }

  /** GET .../conversation/:eventId/expand */
  function expand(card, eventId) {
    const e = get(card).events.find((x) => x.id === eventId);
    if (!e) return null;
    if (e.k === 'tool') {
      // a step that carries what it did (the steps contract): the same command and output, as the server's expand would
      const command = e.cmd ?? e.query ?? e.url ?? (e.kind === 'bash' ? `cd web && npx vitest run --reporter=dot  # ${e.label}` : e.path || e.label);
      const output = e.out ?? [e.summary || '', ...Array.from({ length: 8 }, (_, i) => `línea ${i + 1} de la salida completa de «${e.label}»`)].filter(Boolean).join('\n');
      return { id: e.id, kind: 'tool', command, output, truncated: false, sourceAt: e.at };
    }
    return { id: e.id, kind: e.k, truncated: false, sourceAt: e.at };
  }

  /** The session moved to another transcript (/clear, /resume): a reset frame, then the new tail as a resync frame. */
  function switched(card, events) {
    const c = get(card);
    for (const t of c.timers) clearTimeout(t);
    c.timers = [];
    c.events = events.map((e) => ({ id: `${e.k}:new:${++c.seq}`, at: new Date().toISOString(), ...e }));
    c.live = null;
    push(card.id, 'conversation-reset', { cardId: card.id, sessionId: c.status.sessionId, reason: 'switched' });
    push(card.id, 'conversation', { cardId: card.id, events: c.events.slice(-40), live: null, resync: true });
  }
  /** GET .../conversation/tasks?page=: every running task, then 50 finished ones per page, newest first. */
  function tasks(card, page) {
    const all = get(card).tasks;
    const running = all.filter((x) => x.status === 'running');
    const finished = all.filter((x) => x.status !== 'running');
    // a finished task's end and duration are fixed (null when unknown); elapsedMs grows only while it runs
    const done = (x) => {
      if (x.status === 'running' || x.durationMs !== undefined) return x;
      const start = Date.parse(x.startedAt ?? '');
      return { ...x, durationMs: x.elapsedMs ?? null, endedAt: Number.isFinite(start) && x.elapsedMs != null ? new Date(start + x.elapsedMs).toISOString() : null };
    };
    const shown = [...(page ? [] : running), ...finished.slice(page * 50, page * 50 + 50)].map(done);
    return { tasks: shown, running: running.length, finishedTotal: finished.length, nextPage: (page + 1) * 50 < finished.length ? page + 1 : null, observedAt: new Date().toISOString() };
  }

  /** POST .../conversation/tasks/:taskId/stop (the 10 points, 4): ends a running shell or monitor; 409 when it is not
   * running. */
  function stopTask(card, taskId) {
    const c = get(card);
    const t = c.tasks.find((x) => x.id === taskId);
    if (!t) return { status: 404, body: { error: 'not found' } };
    if (t.status !== 'running' || (t.kind !== 'shell' && t.kind !== 'monitor')) return { status: 409, body: { error: 'not running' } };
    t.status = 'stopped';
    t.endedAt = new Date().toISOString();
    t.durationMs = Date.parse(t.endedAt) - Date.parse(t.startedAt ?? t.endedAt);
    push(card.id, 'conversation-tasks', { cardId: card.id, ...tasks(card, 0) });
    return { status: 200, body: { ok: true, status: 'stopped' } };
  }
  return { get, reset, page, said, key, control, task, tasks, expand, append, setStatus, emit, switched, stream, finishStream, partialFrames, stopTask };
}

/**
 * Contract §4: a user event's attachments are addressed by the card, the event id and their index; one that is no longer
 * there (`available: false`) has no address. The bytes stay with the mock (`bytes`, or a generated picture).
 */
export function withAttachmentUrls(card, e) {
  if (e.k !== 'user' || !Array.isArray(e.attachments)) return e;
  return {
    ...e,
    attachments: e.attachments.map((a, i) => {
      if (a.available === false) return { kind: a.kind, name: a.name, available: false };
      const url = `/api/cards/${encodeURIComponent(card.id)}/attachments/${encodeURIComponent(e.id)}/${i}`;
      return { kind: a.kind, name: a.name, url, ...(a.kind === 'image' ? { thumbUrl: `${url}?thumb=1` } : {}), available: true };
    }),
  };
}
