// In-memory mock of the Forge API contract (docs/ref-api.md, up to "Iteración 15") for development
// and browser verification. No tmux, no auth, no persistence. Run: node sample/server.mjs
// The card derivation and the iteration-8 actions live in sample/engine.mjs, shared with the maqueta build.
// Test controls (not part of the contract): POST /__mock/reset, POST /__mock/scenario, GET /__mock/log,
// GET /__mock/term, GET|POST /__mock/push, POST /__mock/conversation (append events, set status/screen/tasks, menuOps: the answer/permission control ops; stream/finish: a protocol answer in deltas, `endless` until finish).
// Iteration 9: the conversation routes and the parity contract live in sample/conversation.mjs.
import http from 'node:http';
import { createECDH, createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { createEngine } from './engine.mjs';
import { createConversations } from './conversation.mjs';
import { createAutomations } from './automations.mjs';
import { withCopyShim } from '../../server/src/page-copy.mjs';
import { messageAnswerText } from '../../server/src/question-message.ts';

const PORT = Number(process.env.MOCK_PORT || 8787);
const QUIET = process.env.MOCK_QUIET === '1';
const WAKE_MS = Number(process.env.MOCK_WAKE_MS || 1000);
const REPLY_MS = Number(process.env.MOCK_REPLY_MS || 3000);
/** Contract §2: how long an answer from the question card is held for its Undo before it is delivered. */
const HOLD_MS = Number(process.env.MOCK_HOLD_MS || 0); // answers go out at once (2026-12-03)
/** Held answers: question id → its delivery timer. */
const holds = new Map();

// Iteration 7: every column is derived; `groups` says what each column holds.
const BOARDS = [
  // Iteration 11: no Por hacer (the server drops a `todo` column; an approved note is started when it is written)
  { id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], namePrefix: 'prog-' },
  { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], customers: true, namePrefix: 'customer-' },
  { id: 'rutinas', name: 'Rutinas', columns: ['Para ti', 'Trabajando', 'En reposo'], groups: ['you', 'working', 'rest'], routines: true },
];

const AGENTS = [
  {
    id: 'claude',
    label: 'Claude Code',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5'],
    accounts: Array.from({ length: 13 }, (_, i) => ({ id: `claude-${i + 1}`, label: `cuenta ${i + 1}` })),
  },
  {
    id: 'codex',
    label: 'Codex',
    models: ['gpt-6-sol', 'gpt-6-astra'],
    accounts: Array.from({ length: 6 }, (_, i) => ({ id: `codex-${i + 1}`, label: `cuenta ${i + 1}` })),
  },
];

const BIG = { cols: 185, rows: 55 };
const iso = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();
const H = 60;
const D = 24 * H;

/**
 * A card as the server stores it. `turn`, `why`, `line`, `since`, `seenAt` and `closedAt` are the
 * facts; `dot`, the output `turn` and `column` are derived from them in `out()` like the server does.
 */
function card(p) {
  const kind = p.kind || 'session';
  const live = kind !== 'note' && p.session !== null;
  return {
    kind,
    host: 'local',
    session: live ? (p.session ?? p.id) : null,
    sessionId: kind === 'session' ? `$${p.id.length}` : undefined,
    sessionCreated: kind === 'session' ? String(1700000000 + p.id.length) : undefined,
    workActive: live && (p.agentState ?? 'busy') === 'busy',
    background: 0,
    column: 0,
    work: '',
    pinned: false,
    name: null,
    workingSince: null,
    summary: '',
    touches: [],
    crosses: [],
    requestedBy: null,
    agent: kind === 'note' ? null : 'claude',
    model: kind === 'note' ? null : 'claude-opus-5-5',
    account: kind === 'note' ? null : 'cuenta 1',
    agentState: kind === 'note' ? null : live ? 'busy' : 'gone',
    limit: null,
    contextPct: kind === 'note' ? null : 34,
    need: null,
    needReason: '',
    questions: [],
    thread: [],
    awaitingReply: false,
    delivery: null,
    closedAt: null,
    customer: null,
    links: [],
    turn: 'rest',
    why: null,
    line: '',
    since: iso(30),
    lastSaid: '',
    asleep: false,
    canWake: false,
    seenAt: null,
    activityAt: kind === 'note' ? null : iso(3),
    size: live ? BIG : null,
    updatedAt: new Date().toISOString(),
    title: p.id,
    ...p,
  };
}
const seen = (minutesAgo) => ({ seenAt: iso(minutesAgo) });
const q = (id, minutesAgo, text, extra) => ({ id, text, askedAt: iso(minutesAgo), via: 'board', ...extra });
/** Iteration 11: a note the card received and has not delivered yet. */
const pend = (noteId, minutesAgo, title, by = 'owner') => ({ noteId, title, at: iso(minutesAgo), by });

function seed() {
  const codex = { agent: 'codex', model: 'gpt-6-sol' };
  const cust = (id, name, extra) => card({ id, board: 'clientes', model: 'claude-sonnet-5-5', title: name, customer: { name, lastFrom: 'us', lastAt: iso(50), lastText: '' }, ...extra });
  const routine = (id, title, extra) => card({ id: `routine-${id}`, kind: 'routine', title, board: 'rutinas', session: null, cadence: 'diaria', runningSince: null, lastStatus: null, lastSummary: '', lastRunAt: null, history: [], ...extra });
  const archived = (minutesAgo) => ({ closedAt: iso(minutesAgo), since: iso(minutesAgo), activityAt: iso(minutesAgo), turn: 'rest', ...seen(minutesAgo) });
  return {
    seq: 10,
    cards: [
      // ---- Programas: one card per `why`
      card({
        id: 'prog-theme', board: 'programas', work: 'Nuevo tema de colores en la interfaz', agentState: 'waiting', turn: 'you', why: 'question', since: iso(40),
        questions: [
          q('q1', 40, '¿Publico el tema de colores nuevo hoy o espero al lunes?', { label: 'Tema nuevo: cuándo publicar', recommendation: 'Hoy: ya está revisada y el tema anterior se puede volver a poner en un minuto.', context: 'El tema nuevo cambia el contraste; las capturas aprobadas siguen disponibles.' }),
          q('q1b', 38, '¿Aviso al equipo en el hilo del proyecto antes de publicarla?', { label: 'Aviso del nuevo tema al equipo', recommendation: 'Sí, una nota breve en el hilo del proyecto.' }),
          q('q1c', 35, '¿Quito el tema experimental de la galería?', { via: 'whatsapp' }),
        ],
      }),
      card({
        id: 'prog-reporte', board: 'programas', work: 'Reporte semanal de pruebas', agentState: 'idle', turn: 'you', why: 'finished', since: iso(2 * H), activityAt: iso(2 * H + 2),
        line: 'Reporte semanal listo, con la gráfica por canal y la comparación contra septiembre',
        delivery: { reason: 'Reporte semanal listo, con la gráfica por canal y la comparación contra septiembre', result: 'https://reports.example.test/semana-41', at: iso(2 * H) },
        links: [{ title: 'semana-41', url: 'https://reports.example.test/semana-41', at: iso(2 * H) }],
      }),
      card({
        id: 'prog-batches', board: 'programas', summary: 'Ritmo de ejecución de lotes', agentState: 'idle', turn: 'you', why: 'stopped', since: iso(31 * H), activityAt: iso(31 * H),
        line: 'Dejé el ritmo de ejecución listo; falta definir el límite diario.', lastSaid: 'Dejé el ritmo de ejecución listo; falta definir el límite diario.',
      }),
      card({
        id: 'prog-queue', board: 'programas', work: 'Cola nocturna', agentState: 'idle', turn: 'you', why: 'replied', since: iso(6), activityAt: iso(6),
        line: 'Unos 20 minutos; lo corro de noche para no frenar a nadie.', lastSaid: 'Unos 20 minutos; lo corro de noche para no frenar a nadie.',
        thread: [{ from: 'owner', text: '¿Cuánto tarda en correr todo?', at: iso(9) }, { from: 'session', text: 'Unos 20 minutos; lo corro de noche para no frenar a nadie.', at: iso(6) }],
      }),
      card({
        id: 'prog-build', board: 'programas', ...codex, work: 'Compilaciones de octubre', session: null, turn: 'you', why: 'closed', canWake: true, since: iso(5 * H), activityAt: iso(5 * H),
        line: 'Terminé la primera mitad de las compilaciones de octubre.', lastSaid: 'Terminé la primera mitad de las compilaciones de octubre.',
        // atorada: approved work pending and its session is gone
        pending: [pend('note-7', 6 * H, 'Ejecutar las compilaciones de octubre que faltan'), pend('note-8', 5 * H + 20, 'Avisar a equipo de pruebas cuando queden', 'prog-reporte')],
        // iteration 13: lines other sessions left on the card (forge card line --to)
        lines: [{ by: 'prog-reporte', text: 'Cambié el formato del reporte; deshacer: git revert 1a2b3c', at: iso(3 * H) }, { by: 'example-host', text: 'Las compilaciones de prueba se borran solas desde hoy', at: iso(50) }],
      }),
      // working: approved work pending, not atorada
      // a Codex session whose rollout the server found: the same Conversación as a Claude one
      card({ id: 'prog-compare', board: 'programas', ...codex, mockRollout: true, work: 'Comparar resultados de octubre', agentState: 'idle', turn: 'rest', since: iso(188), activityAt: iso(188), ...seen(180) }),
      card({ id: 'prog-sync', board: 'programas', ...codex, work: 'Sincronizar mensajes del teléfono con la bandeja', turn: 'working', since: iso(12), workingSince: iso(12), activityAt: iso(0.2), pending: [pend('note-6', 40, 'Sincronizar también los audios')] }),
      card({ id: 'prog-tablero', board: 'programas', summary: 'Tablero de sesiones, iteración 7', turn: 'working', why: null, since: iso(1), workingSince: iso(1), activityAt: iso(1), model: 'claude-opus-5-5', contextPct: 42, background: 2 }),
      // Forge: pinned, with the owner's own name and background work of every kind nested under it in the list
      card({
        id: 'prog-metrics', board: 'programas', name: 'Pruebas de octubre', pinned: true, work: 'Pruebas de octubre por canal', turn: 'working', since: iso(9), workingSince: iso(9), activityAt: iso(0.4), agentState: 'idle', background: 1,
        mockTasks: [
          { id: 'v-a1', kind: 'agent', label: 'Revisar las cifras por canal', status: 'running', minutesAgo: 6, prompt: 'Revisa las cifras de octubre por canal y dime si cuadran con las compilaciones.' },
          { id: 'cx-metrics-3c1d', kind: 'lane', label: 'cx-metrics-3c1d · compare-results', status: 'running', minutesAgo: 5 },
          { id: 'v-b1', kind: 'shell', label: 'npm test -- pruebas', status: 'done', minutesAgo: 8, elapsedMs: 42000 },
        ],
      }),
      card({ id: 'orchestrator', board: 'programas', pinned: true, work: 'Reparte el trabajo cuando se lo pides', agentState: 'idle', turn: 'you', why: 'finished', line: 'Repartí las tres tareas de hoy.', since: iso(3 * H), activityAt: iso(3 * H), ...seen(2 * H) }),
      // resting programs, more than a folder shows at once ("Mostrar N más")
      ...[
        ['prog-export', 'Exportar resultados a CSV', 2 * H],
        ['prog-agenda', 'Agenda compartida del equipo', 7 * H],
        ['prog-build-notes', 'Recordatorios de revisión', 20 * H],
        ['prog-docs', 'Documentación con ejemplos nuevos', 2 * D],
        ['prog-onboarding', 'Inicio de proyectos nuevos', 3 * D],
        ['prog-reportes-diarios', 'Reportes diarios por correo', 5 * D],
      ].map(([id, summary, ago]) => card({ id, board: 'programas', summary, agentState: 'idle', turn: 'rest', since: iso(ago), activityAt: iso(ago), ...seen(ago - 1) })),
      // increment 5: a Claude thread at its usage limit, and a thread that switched from Claude to Codex
      card({ id: 'prog-limite', board: 'programas', work: 'Revisión de la semana', agentState: 'idle', turn: 'rest', since: iso(4 * D), activityAt: iso(4 * D), ...seen(4 * D - 1), limit: { agent: 'claude', resetsAt: iso(-120) }, summary: 'Claude llegó a su límite' }),
      card({ id: 'prog-mixto', board: 'programas', work: 'Hilo entre agentes', agentState: 'idle', turn: 'rest', since: iso(4 * D), activityAt: iso(4 * D), ...seen(4 * D - 1), agent: 'codex', model: 'gpt-6-sol', segments: [{ agent: 'claude', home: '/mock/claude', id: 'mock-previous', startedAt: iso(120), endedAt: iso(60), model: 'claude-opus-5-5' }] }),
      card({ id: 'prog-login', board: 'programas', work: 'Entrar y salir sin recargar', session: null, turn: 'you', why: 'closed', canWake: true, line: 'El cambio quedó integrado.', since: iso(26 * H), activityAt: iso(26 * H), ...seen(20 * H), questions: [q('q9', 9 * D, '¿Conservo el estado de la sesión 30 días en el navegador?', { recommendation: 'Sí, para las pruebas de navegación.' })] }),
      card({
        id: 'note-1', kind: 'note', board: 'programas', title: 'Revisiones pendientes sin dueño', turn: 'you', why: 'note', line: 'Revisiones pendientes sin dueño',
        work: 'Dos revisiones pendientes no tienen revisor asignado.', createdBy: 'prog-reporte', createdAt: iso(2 * D + 60), since: iso(2 * D + 60),
        brief: 'En el reporte de Cambios del día aparecen dos revisiones pendientes sin revisor asignado (Módulo Alfa y Módulo Norte). Revisa por qué la asignación automática no les puso dueño, arregla la causa y asigna los dos.',
      }),
      // atorada: closed with approved work pending
      card({ id: 'prog-almacenamiento', board: 'programas', work: 'Límite de archivos por proyecto', session: null, ...archived(3 * D), pending: [pend('note-5', 3 * D + 30, 'Subir el límite de archivos de prueba a 10 GB')] }),
      card({ id: 'prog-release-notes', board: 'programas', ...codex, work: 'Avisos de publicación', session: null, ...archived(8 * D) }),
      card({ id: 'prog-search', board: 'programas', work: 'Búsqueda que abre al instante', session: null, ...archived(9 * D) }),
      // ---- Clientes
      // her last message is unanswered: a customer waiting (the server's rule: only then does a customer wait)
      cust('customer-001', 'Módulo Alfa', {
        turn: 'you', why: 'question', since: iso(31), agentState: 'waiting',
        customer: { name: 'Módulo Alfa', lastFrom: 'customer', lastAt: iso(33), lastText: '¿Lo pueden ajustar hoy?', waitingSince: iso(33) },
        questions: [q('q3', 31, '¿Cambio el analizador de Módulo Alfa para que abra una incidencia solo si falla una prueba?', { recommendation: 'Recomiendo que sí: hoy se llena su tablero con preguntas sueltas.', via: 'whatsapp' })],
        thread: [
          { from: 'owner', text: '¿Esto cambia las incidencias que ya están abiertas?', at: iso(20) },
          { from: 'session', text: 'No: solo cambia cuándo se abre una nueva. Las abiertas se quedan igual.', at: iso(18) },
        ],
      }),
      // her last message has no answer yet: her session's to answer, never the owner's turn
      cust('customer-026', 'Módulo Norte', { turn: 'rest', since: iso(25), line: '¿Está listo el parche del parser para revisar el viernes?', customer: { name: 'Módulo Norte', lastFrom: 'customer', lastAt: iso(25), waitingSince: iso(25), lastText: '¿Está listo el parche del parser para revisar el viernes?' } }),
      cust('customer-015', 'Módulo Gamma', { questions: [q('q5', 3 * H, 'gama temas: https://docs.example.test/pages/gama-temas', { page: { url: 'https://docs.example.test/pages/gama-temas', state: 'expired' } })], customer: { name: 'Módulo Gamma', lastFrom: 'customer', lastAt: iso(5 * H), lastText: '¿Ya está el cambio?', waitingSince: iso(5 * H) } }),
      cust('customer-023', 'Módulo Lumen', { turn: 'working', since: iso(2), workingSince: iso(2), customer: { name: 'Módulo Lumen', lastFrom: 'customer', lastAt: iso(3), lastText: 'Ok, ¿y el tema para listas grandes?' } }),
      cust('customer-011', 'Módulo Delta', { turn: 'rest', since: iso(4 * H), customer: { name: 'Módulo Delta', lastFrom: 'us', lastAt: iso(4 * H), lastText: 'Listo, comparto el cambio mañana temprano.' } }),
      cust('customer-027', 'Módulo Órbita', { turn: 'rest', session: null, asleep: true, canWake: true, since: iso(30 * H), customer: { name: 'Módulo Órbita', lastFrom: 'us', lastAt: iso(30 * H), lastText: 'Quedo atento a la revisión de la documentación.' } }),
      cust('customer-032', 'Módulo Prisma', { session: null, asleep: true, ...archived(5 * D), customer: { name: 'Módulo Prisma', lastFrom: 'us', lastAt: iso(5 * D), lastText: 'Gracias.' } }),
      cust('customer-037', 'Módulo Vértice', { session: null, asleep: true, ...archived(6 * D), customer: { name: 'Módulo Vértice', lastFrom: 'customer', lastAt: iso(6 * D), lastText: 'Lo vemos el próximo mes.' } }),
      cust('customer-035', 'Project Sol', { ...archived(4 * D), customer: { name: 'Project Sol', lastFrom: 'us', lastAt: iso(4 * D), lastText: 'Queda activo el módulo.' } }),
      // ---- Rutinas
      routine('changes', 'Cambios del día', { session: 'rut-changes', turn: 'you', why: 'done', line: '3 cambios nuevos, 2 revisiones pendientes', since: iso(50), lastStatus: 'ok', lastRunAt: iso(50), lastSummary: '3 cambios nuevos, 2 revisiones pendientes', resultUrl: 'https://example.com/result/changes' }),
      routine('checks', 'Revisión de pruebas', { turn: 'you', why: 'failed', line: 'No pude leer los resultados de ayer', since: iso(58), lastStatus: 'failed', lastRunAt: iso(58), lastSummary: 'No pude leer los resultados de ayer' }),
      routine('builds', 'Compilaciones del día', { turn: 'you', why: 'missed', line: '', since: iso(30), lastStatus: 'missed', dueAt: iso(60).slice(11, 16) }),
      routine('review', 'Revisión de código', {
        session: 'rut-review', agentState: 'waiting', cadence: 'lunes a viernes',
        questions: [q('q4', 2 * H, 'Hay 6 revisiones con parches propuestos. ¿Los revisas?', { recommendation: 'Cada uno trae su texto y Sí / No / Cambiar.', page: { url: '/pages/q4', state: 'tablero' } })],
      }),
      routine('issues', 'Revisión de incidencias', { session: 'rut-issues', turn: 'working', since: iso(18), workingSince: iso(18), runningSince: iso(18), activityAt: iso(0.3), questions: [q('q21', 30, '¿Actualizo hoy las tres incidencias que revisamos?', { recommendation: 'Sí, antes de las 18:00.' })] }),
      routine('artifacts', 'Artefactos', { turn: 'you', why: 'done', line: 'Sin novedad', since: iso(5 * H), lastStatus: 'ok', lastRunAt: iso(5 * H), ...seen(4 * H) }),

      // Automatizaciones (2026-11-12): the session cards of two more automations (mock/automations.mjs)
      routine('cleanup', 'Limpieza de entradas duplicadas en el índice de pruebas', { turn: 'rest', since: iso(12 * H), lastStatus: 'failed', lastRunAt: iso(12 * H), lastSummary: 'El issue tracker respondió 503', ...seen(11 * H) }),
      routine('releases', 'Publicaciones del mes', { turn: 'rest', since: iso(30) }),
    ],
    // Iteration 13, "Cerradas sin ti": closed without the owner (by its session, another session, the daily check)
    closed: [
      { cardId: 'prog-batches', question: q('qc1', 3 * H, '¿Subo el límite diario de pruebas a 2,000?', { label: 'Límite diario de lotes', recommendation: 'Sí, el ejecutor ya está listo.' }), closedAt: iso(50), reason: 'el cambio ya estaba aprobado en la tarea', by: 'session' },
      { cardId: 'prog-reporte', question: q('qc2', 2 * D, '¿Comparto el reporte también con el equipo de pruebas?'), closedAt: iso(5 * H), reason: 'duplicada de otra pregunta ya contestada', by: 'check' },
      { cardId: 'customer-011', question: q('qc3', 30 * H, 'Módulo Delta necesita procesar listas grandes, ¿activo el modo por lotes?', { label: 'Modo por lotes de Módulo Delta' }), closedAt: iso(20 * H), reason: 'Reemplazada por la versión completa', by: 'outside', reopenable: false },
    ],
    // asks that live outside Forge (the customers' ask channel)
    external: [
      { id: 'ext-1', session: 'customer-020', label: 'Project Example', text: '¿Asigno el perfil de prueba? El modo básico no cubre este caso.', recommendation: 'Sí: la prueba de interfaz necesita ese perfil.', since: iso(2 * H), via: 'whatsapp' },
      { id: 'ext-2', session: 'customer-046', label: 'Incidencias del proyecto', text: '¿Asigno las cuatro incidencias pendientes del proyecto?', since: iso(9 * D) },
      { id: 'ext-3', session: 'customer-006', label: 'Ada Demo', text: '¿Agendo la revisión para el jueves?', since: iso(12 * D) },
    ],
    others: ['svc-api', 'svc-worker', 'test-runner-1', 'gate-ready', 'scratch-1'].map((session) => ({ session })),
    logs: new Map(), // card id -> terminal bytes written after the intro
    log: [], // every mutation the web sent, for verify.mjs
    drafts: new Map(), // question id -> a migrated walk page's last draft (POST /api/pages/:id/draft)
    unauth: false,
    toolName: 'Forge',
    term: { connections: [], resizes: [], claims: [], ignored: 0 }, // what terminal clients asked for
    fit: new Map(), // card id -> size held by the latest fit client
    upload: { hold: false, fail: new Set(), waiting: [] }, // test controls for chunks: held answers, offsets failing once
  };
}

// The board itself (derivation, inbox, iteration-8 actions) is the shared engine; `db.cards` is its array.
function boot() {
  const d = seed();
  d.lastHost = 'local';
  // one machine by default (nothing about hosts shows); `/__mock/scenario {hosts, lastHost}` sets more
  d.hosts = [{ id: 'local', label: 'Local', online: true }];
  // a move's three steps (`move: {sleepMs, copyMs, wakeMs}`), refusals by card id (`fail`), and `drop`: it goes through but
  // its answer never arrives (a proxy cut it)
  d.move = { sleepMs: 60, copyMs: 60, wakeMs: 60, fail: {}, drop: false };
  d.pages = new Map(d.cards.flatMap((c) => (c.questions ?? []).filter((q) => q.page?.state === 'tablero').map((q) => [q.id, { question: q, state: 'open' }])));
  d.terminalOpens = [];
  d.devices = [{ id: '00000000-0000-4000-8000-000000000001', name: 'Sample laptop', platform: 'macos', createdAt: iso(2 * D), lastSeenAt: iso(1), push: true }];
  d.dictation = { configured: true, fail: 0, delayMs: 500, text: 'Oye, revisa también el diseño y dime si el contraste se ve claro en el teléfono.', log: [] };
  d.engine = createEngine({ boards: BOARDS, agents: AGENTS, cards: d.cards, external: d.external, closed: d.closed, conversation: true, replyMs: REPLY_MS, later: (fn, ms) => setTimeout(fn, ms).unref(), onChange: () => emit() });
  Object.defineProperty(d, 'cards', { get: () => d.engine.cards, set: (v) => { d.engine.cards = v; } });
  d.sentKeys = new Map();
  // (the last try was refused before anything was submitted)
  d.refusedKeys = new Set();
  // (the server has kept every key since then; `loseKeys`: a state file without them)
  d.keysSince = iso(23 * 60);
  d.autos = createAutomations({ cards: () => d.engine.cards, emit: () => emit() });
  return d;
}
let db = boot();

/** The skills a session sees (fixed sample: personal, project and plugin ones; Codex writes them with "$", a plugin's
 * as "$plugin:name"; Claude "/name", "/plugin:name"). */
const SKILL_SAMPLE = [
  { name: 'yolo', title: 'yolo', description: "Runs Project's full end-to-end pipeline from understanding through accepted submit.", scope: 'project', origin: 'Project' },
  { name: 'ship', title: 'ship', description: 'Ship a code change: check, review and submit.', scope: 'project', origin: 'Project' },
  { name: 'fix-bug', title: 'fix-bug', description: 'Reproduces, root-causes, and fixes a reported bug with a regression test.', scope: 'project', origin: 'Project' },
  { name: 'browser-verify', title: 'browser-verify', description: 'Produces headless Playwright evidence for a desk web flow or a read-only production flow.', scope: 'project', origin: 'Project' },
  { name: 'write-update', title: 'write-update', description: 'Drafts a project status update.', scope: 'personal', origin: null },
  { name: 'issue-tracker', title: 'issue-tracker', description: 'Manage a software issue tracker: bugs, tasks, reviews and releases.', scope: 'personal', origin: null },
  { name: 'sign-in-help', title: 'sign-in-help', description: 'Explains local test sign-in steps.', scope: 'personal', origin: null },
  { name: 'code-simplifier:code-simplifier', title: 'code-simplifier', description: 'Simplifies and refines code for clarity, consistency and maintainability.', scope: 'plugin', origin: 'code-simplifier' },
  { name: 'init', title: 'init', description: 'Initialize a new instructions file with codebase documentation.', scope: 'project', origin: 'Project' },
];
function skillsFor(card, extra) {
  const mark = card.agent === 'codex' ? '$' : '/';
  const list = [...SKILL_SAMPLE];
  for (let i = 1; i <= extra; i++) list.push({ name: `skill-${String(i).padStart(3, '0')}`, title: `skill-${String(i).padStart(3, '0')}`, description: `Extra skill number ${i}, for a long list.`, scope: i % 3 ? 'project' : 'personal', origin: i % 3 ? 'Project' : null });
  // like the server: Claude expands "/name" itself only at the start of a message, so it marks every skill leadingOnly
  return list.map((s) => ({ ...s, insert: `${mark}${s.name}`, ...(card.agent === 'codex' ? {} : { leadingOnly: true }) }));
}
const out = (c) => db.engine.out(c);

// ---------- Iteración 15: Subswitch's accounts as GET /api/accounts reads them (emails already masked) ----------
function accounts() {
  const win = (kind, usedPercent, hours) => ({ kind, usedPercent, resetsAt: iso(-hours * 60) });
  const acc = (id, extra) => ({ id, label: `cuenta ${id}`, email: `gu•••@example.test`, active: false, usable: true, error: null, limitObserved: false, limitResetsAt: null, windows: [], loginExpiresAt: null, ...extra });
  return {
    observedAt: iso(2),
    providers: [
      {
        id: 'claude',
        activeAccountId: '1',
        accounts: [
          acc('1', { active: true, windows: [win('weekly', 31, 140), win('weekly', 6, 140)], loginExpiresAt: iso(-20 * 60) }),
          acc('2', { email: 'ev•••@example.test', windows: [win('weekly', 12, 90), win('weekly', 3, 90)] }),
          acc('3', { usable: false, limitObserved: true, limitResetsAt: iso(-26 * 60), windows: [win('weekly', 100, 26), win('weekly', 8, 26)] }),
          acc('4', { email: null, usable: false, error: 'credentials-empty' }),
        ],
      },
      {
        id: 'codex',
        activeAccountId: '1',
        accounts: [acc('1', { active: true, windows: [win('five_hour', 18, 3), win('weekly', 4, 120)] }), acc('2', { usable: false, windows: [win('five_hour', 100, 2), win('weekly', 100, 60)] })],
      },
    ],
    autoResumes: 12,
  };
}

// ---------- push (in memory; nothing is really sent) ----------
const PUSH_HOSTS = ['push.apple.com', 'fcm.googleapis.com', 'mozilla.com', 'windows.com'];
const vapidKey = () => createECDH('prime256v1').generateKeys().toString('base64url');
const newPush = () => ({ publicKey: vapidKey(), subscriptions: new Map(), posts: 0, tests: 0 });
let push = newPush();
function pushEndpointOk(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

// ---------- state + SSE ----------
const sseClients = new Set();
// Iteration 9: the conversation watchers per card (GET /api/events?conversation=<card>)
const convClients = new Map();
// compose-only uploads waiting for their /send (uploadId → {card, path})
const pendingUploads = new Map();
// chunked uploads in progress (uploadId → {card, name, size, composeOnly, parts}); docs/ref-api.md §6
const UPLOAD_MAX = 2 * 1024 ** 3;
const UPLOAD_CHUNK = 4 * 1024 ** 2;
const chunked = new Map();
// finished page uploads waiting for their page's answer (uploadId → {question, path}); docs/ref-api.md §4
const pageFiles = new Map();
// finished uploads for a session not started yet, waiting for its POST /api/sessions (uploadId → path); docs/ref-api.md §6
const newFiles = new Map();
let uploadSeq = 0;
/** A file's announced name and size, as the server checks them: `{name}`, or the refusal's status. */
function announced(body) {
  const name = String(body.name || '').split(/[\\/]/).at(-1).replace(/[^\p{L}\p{N}._-]/gu, '-').replace(/^\.+/, '').slice(0, 120);
  if (!name || !Number.isSafeInteger(body.size) || body.size < 0) return { status: 400 };
  if (body.size > UPLOAD_MAX) return { status: 413 };
  return { name };
}
/** One chunk of an upload in progress (any order, several at once, the same one again), a card's or a page's. */
async function putPart(req, res, url, p, u) {
  const offset = Number(url.searchParams.get('offset'));
  const raw = await readBody(req, 17 * 1024 * 1024);
  db.log.push({ method: 'PUT', path: p, offset, bytes: raw.length, at: Date.now() });
  if (db.upload.fail.delete(offset)) return send(res, 503, { error: 'unavailable' });
  if (!Number.isSafeInteger(offset) || offset % UPLOAD_CHUNK || offset >= u.size || raw.length !== Math.min(UPLOAD_CHUNK, u.size - offset)) return send(res, 400, { error: 'request failed' });
  u.parts.set(offset / UPLOAD_CHUNK, raw);
  if (db.upload.hold) await new Promise((release) => db.upload.waiting.push(release));
  return send(res, 200, { ok: true });
}
const complete = (u) => u.parts.size === Math.ceil(u.size / UPLOAD_CHUNK);
/** The bytes of a sent attachment: what was uploaded, else a generated picture (its colour from its index). */
function attachmentBytes(c, ev, i) {
  const raw = conv.get(c).bytes?.get(`${ev.id}#${i}`);
  if (raw) return raw;
  const a = ev.attachments[i];
  if (a.kind !== 'image') return Buffer.from(`%PDF-1.4\n% ${a.name}\n%%EOF\n`);
  const colors = [[37, 99, 235], [22, 163, 74], [217, 119, 6], [220, 38, 38], [124, 58, 237], [8, 145, 178]];
  return png(...(i % 2 ? [480, 640] : [960, 600]), colors[i % colors.length]);
}
/** A PNG of one colour with a lighter band, w × h. */
function png(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td)); return Buffer.concat([len, td, cr]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const band = y > h * 0.4 && y < h * 0.6;
    for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; rows[o] = band ? 255 : r; rows[o + 1] = band ? 255 : g; rows[o + 2] = band ? 255 : b; }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
function sha256(u) {
  const hash = createHash('sha256');
  for (let i = 0; i < u.parts.size; i++) hash.update(u.parts.get(i));
  return hash.digest('hex');
}
const conv = createConversations({
  replyMs: REPLY_MS,
  push: (cardId, event, data) => {
    for (const res of convClients.get(cardId) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  },
});
function stateJSON() {
  const state = db.engine.state({ others: db.others, tool: { name: db.toolName, ...(db.publicUrl ? { publicUrl: db.publicUrl } : {}) } });
  // like the server (docs/ref-api.md, board task samples): a live conversation card carries its running tasks and the
  // eight newest finished ones, so the list reads them from the state stream instead of asking per card
  for (const c of state.cards) if (c.conversation && c.session) {
    const all = conv.tasks(find(c.id) || c, 0).tasks, started = (t) => Date.parse(t.startedAt ?? '') || 0;
    c.tasks = [...all.filter((t) => t.status === 'running'), ...all.filter((t) => t.status !== 'running').sort((a, b) => started(b) - started(a)).slice(0, 8)];
  }
  return JSON.stringify(state);
}
function emit() {
  const frame = `event: state\ndata: ${stateJSON()}\n\n`;
  for (const res of sseClients) res.write(frame);
}
function touch(c) {
  c.updatedAt = new Date().toISOString();
  return c;
}
setInterval(() => {
  for (const res of sseClients) res.write(': ping\n\n');
}, 20000).unref();

/** The last screen the board saw: what the pane showed when the session closed. */
function lastScreen(c) {
  const lines = [];
  for (let i = 0; i < 46; i++) lines.push(`  ✓ tests/${['compilaciones', 'bandeja', 'avisos'][i % 3]}/test_caso_${String(i + 1).padStart(3, '0')}.py${' '.repeat(30)}${(i * 37) % 900 + 12} ms`);
  lines.push('', `❯ ${c.work || c.summary || c.title}`, '', '● Plan', '  1. Leer el flujo completo', '  2. Cambiar lo mínimo', '  3. Prueba que lo habría detectado', '');
  lines.push('● Bash(npm test)', '  ⎿  41 passed in 12.4s', '', `● ${c.lastSaid || c.line || 'Listo.'}`, '', '❯ ', '', '  Opus 5.5 | ctx 41% | main');
  return lines.join('\n');
}

// ---------- fake terminal ----------
const ESC = '\x1b';
const PROMPT = `${ESC}[1;36m❯${ESC}[0m `;
const termClients = new Map(); // card id -> Set<ws>
const lineBuffers = new Map(); // ws -> typed line

function shortModel(m) {
  return (m || '').replace(/^claude-/, '').replace(/-(\d)-(\d)$/, ' $1.$2');
}
function intro(c, size) {
  const n = `\r\n`;
  const dim = (s) => `${ESC}[90m${s}${ESC}[0m`;
  const bold = (s) => `${ESC}[1;97m${s}${ESC}[0m`;
  // Earlier output, so the screen is as full as a session that has been working for a while.
  const history = [];
  const areas = ['inbox', 'contacts', 'campaigns', 'billing', 'calendar', 'catalog', 'reports', 'search'];
  for (let i = 0; i < size.rows - 26; i++) {
    const name = `tests/${areas[i % areas.length]}/test_case_${String(i + 1).padStart(3, '0')}.py`;
    const ms = `${(i * 37) % 900 + 12} ms`;
    history.push(`${ESC}[32m  ✓${ESC}[0m ${name}${dim(' '.repeat(Math.max(2, size.cols - name.length - ms.length - 6)) + ms)}`);
  }
  const lines = [
    ...history,
    '',
    dim(`❯ ${c.work || c.title}`),
    '',
    bold('● Leo el tablero antes de empezar.'),
    dim(`  Nadie más declaró estas partes${c.crosses.length ? `, salvo ${c.crosses.join(', ')} (ya le avisé en su tarjeta).` : '.'}`),
    '',
    bold('● Plan'),
    '  1. Leer el flujo completo',
    '  2. Cambiar lo mínimo',
    '  3. Prueba que lo habría detectado',
    '',
    `${ESC}[32m● Update(src/…)${ESC}[0m`,
    dim('  ⎿  Updated with 14 additions and 3 removals'),
    '',
    `${ESC}[34m● Bash(npm test)${ESC}[0m`,
    dim('  ⎿  41 passed in 12.4s'),
    '',
  ];
  if (c.questions?.length) lines.push(`${ESC}[33m● Pregunta enviada a mi tarjeta. Sigo con lo que no depende de la respuesta.${ESC}[0m`, '');
  if (c.woke) lines.push(`${ESC}[32m● Retomo la conversación donde quedó.${ESC}[0m`, '');
  return lines.join(n) + n;
}
// The window is as large as the latest fit client asked for; without one, its own size.
const windowSize = (c) => db.fit.get(c.id)?.size || c.size;
function attach(ws, c) {
  const size = windowSize(c);
  const { cols, rows } = size;
  ws.send(JSON.stringify({ type: 'size', cols, rows }));
  const right = `${cols}x${rows}  servidor`;
  const left = `[${c.title}] 0:${c.agent === 'codex' ? 'codex' : 'claude'}*`.slice(0, Math.max(0, cols - right.length - 1));
  const bar = left + ' '.repeat(Math.max(1, cols - left.length - right.length)) + right;
  const status = `${shortModel(c.model)} | ctx 31% | main · permisos abiertos`;
  let out = `${ESC}[2J${ESC}[H${ESC}[1;${rows - 2}r`;
  out += `${ESC}[${rows - 1};1H${ESC}[90m${status}${ESC}[0m`;
  out += `${ESC}[${rows};1H${ESC}[42;30m${bar}${ESC}[0m`;
  out += `${ESC}[1;1H${intro(c, size)}${db.logs.get(c.id) || ''}${PROMPT}`;
  ws.send(Buffer.from(out, 'utf8'));
}
// Iteration 3: input that goes through Forge (and a "claim" frame) makes the card's fit client the
// one that sizes the window again, without writing anything to the pane.
function takeWindow(c, ws = [...(termClients.get(c.id) || [])].filter((x) => x.fitWant && x.readyState === 1).at(-1)) {
  if (!ws?.fitWant) return;
  const held = db.fit.get(c.id);
  const same = held?.ws === ws && held.size.cols === ws.fitWant.cols && held.size.rows === ws.fitWant.rows;
  if (same) return;
  db.fit.set(c.id, { ws, size: ws.fitWant });
  redraw(c);
}
// tmux resized the window: every client gets the new size and a redraw.
function redraw(c) {
  for (const ws of termClients.get(c.id) || []) if (ws.readyState === 1) attach(ws, c);
}
function termWrite(c, text) {
  for (const ws of termClients.get(c.id) || []) if (ws.readyState === 1) ws.send(Buffer.from(text, 'utf8'));
}
function onInput(ws, c, data) {
  let line = lineBuffers.get(ws) || '';
  for (const ch of data) {
    if (ch === '\r' || ch === '\n') {
      // The typed characters are already on this client's screen; the log keeps the whole exchange
      // (attach() replays intro + log + prompt).
      const reply = `\r\n${ESC}[1;97m● Recibido:${ESC}[0m ${line}\r\n\r\n`;
      ws.send(Buffer.from(reply + PROMPT, 'utf8'));
      db.logs.set(c.id, (db.logs.get(c.id) || '') + PROMPT + line + reply);
      line = '';
    } else if (ch === '\x7f') {
      if (line.length) {
        line = line.slice(0, -1);
        ws.send(Buffer.from('\b \b'));
      }
    } else if (ch === '\x03') {
      line = '';
      ws.send(Buffer.from(`^C\r\n${PROMPT}`));
    } else if (ch >= ' ') {
      line += ch;
      ws.send(Buffer.from(ch, 'utf8'));
    }
  }
  lineBuffers.set(ws, line);
}

/** Iteration 8: an answer reaches the pane as `[OWNER] Sobre «<question>»: <text>`. */
function deliver(c, text, question) {
  const asked = question.length > 160 ? `${question.slice(0, 159)}…` : question;
  termLog(c, `${ESC}[33m[owner] Sobre «${asked}»: ${text}${ESC}[0m\r\n${ESC}[1;97m● Entendido. Continúo con eso.${ESC}[0m\r\n\r\n`);
  takeWindow(c);
}
function termLog(c, tail) {
  if (!c?.session) return;
  termWrite(c, `${tail}${PROMPT}`);
  db.logs.set(c.id, (db.logs.get(c.id) || '') + PROMPT + tail);
}

/**
 * A migrated walk page (`page.drafts`): like the server's injected bridge, every change autosaves a draft by
 * postMessage (`forja-page-draft`) and waits for `forja-page-drafted`; `forja-page-flush` saves a pending change at once
 * (`forja-page-flushed`). It has no send button of its own.
 */
function draftPage(text) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  return `<!doctype html><html lang="es-MX"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Revisión de temas</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px;color:#0f172a;background:#fff}h1{font-size:20px;margin:0 0 6px}p{color:#475569;margin:0 0 16px}
label{display:block;font-weight:600;margin:14px 0 6px}textarea{width:100%;box-sizing:border-box;min-height:72px;border:1px solid #cbd5e1;border-radius:8px;padding:8px;font:inherit}
.opts{display:flex;gap:8px}.opts label{font-weight:400;margin:0;display:flex;gap:6px;align-items:center}#st{margin-top:12px;color:#64748b;font-size:13px;min-height:18px}
@media (prefers-color-scheme:dark){body{background:#16181c;color:#e7e9ec}p,#st{color:#a7aeb8}textarea{background:#1f2228;color:#e7e9ec;border-color:#363b44}}</style>
<h1>${esc(text)}</h1><p>Revisa el cambio de temas. Tus cambios se guardan solos.</p>
<label>¿Aplicamos el tema de prueba?</label><div class="opts"><label><input type="radio" name="p1" value="Sí"> Sí</label><label><input type="radio" name="p1" value="No"> No</label></div>
<label for="p2">Comentarios</label><textarea id="p2"></textarea><div id="st"></div>
<script>window.__drafted=[];const st=document.getElementById('st');
addEventListener('message',(e)=>{if(e.source!==parent||!e.data||e.data.type!=='forja-page-drafted')return;window.__drafted.push(e.data);st.textContent=e.data.ok?'Guardado':'No se guardó';});
let t=null;const post=()=>{t=null;const v={p1:(document.querySelector('input[name=p1]:checked')||{}).value||'',p2:document.getElementById('p2').value};parent.postMessage({type:'forja-page-draft',text:JSON.stringify(v)},'*');};const save=()=>{clearTimeout(t);t=setTimeout(post,window.__debounce||300);};
addEventListener('message',(e)=>{if(e.source!==parent||e.data?.type!=='forja-page-flush')return;const saved=t!==null;if(saved){clearTimeout(t);post();}parent.postMessage({type:'forja-page-flushed',saved},'*');});
document.addEventListener('input',save);document.addEventListener('change',save);</script></html>`;
}

/** A stored decision page (iteration 8, `GET /pages/:questionId`): sandboxed, it answers its question through the board (postMessage). */
function decisionPage(qid, text) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  return `<!doctype html><html lang="es-MX"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Página para decidir</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:28px;color:#0f172a;background:#fff}h1{font-size:20px;margin:0 0 6px}p{color:#475569;margin:0 0 18px}
table{border-collapse:collapse;width:100%;max-width:720px}td{border-top:1px solid #e2e8f0;padding:12px 8px;vertical-align:top}button{height:36px;padding:0 14px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;font:inherit;cursor:pointer}
button.p{background:#2563eb;border-color:#2563eb;color:#fff}#ok{margin-top:18px;color:#16a34a;display:none}#toast{margin-top:12px;font-weight:600;min-height:22px}@media (prefers-color-scheme:dark){body{background:#16181c;color:#e7e9ec}p{color:#a7aeb8}td{border-color:#262a31}button{background:#1f2228;color:#e7e9ec;border-color:#363b44}}</style>
<h1>${esc(text)}</h1><p>Seis revisiones con parches propuestos. Marca las que se integran hoy.</p>
<table>${['Módulo Alfa', 'Módulo Norte', 'Módulo Gamma', 'Módulo Lumen', 'Módulo Delta', 'Módulo Órbita'].map((n, i) => `<tr><td><b>${n}</b><br>¿Pudiste revisar el cambio? Deja una nota en la tarea.</td><td style="white-space:nowrap"><button class="p">Sí</button> <button>No</button></td></tr>`).join('')}</table>
<p style="margin-top:18px"><button class="p" id="send">Enviar respuestas</button> <button id="copy">Copiar respuestas</button></p><div id="ok">Listo, respuestas enviadas.</div><div id="toast" role="status"></div>
<script>addEventListener('message',(e)=>{if(e.source===parent&&e.data&&e.data.type==='forja-page-answered'&&e.data.ok)document.getElementById('ok').style.display='block';});
document.getElementById('send').onclick=()=>parent.postMessage({type:'forja-page-answer',text:'Sí a los seis'},'*');
const toast=(t)=>{document.getElementById('toast').textContent=t;};
document.getElementById('copy').onclick=()=>{const txt='1. Módulo Alfa: Sí\\n2. Módulo Norte: Sí\\nGO: sí';(navigator.clipboard?navigator.clipboard.writeText(txt):Promise.reject()).then(()=>toast('Respuestas copiadas')).catch(()=>toast('No se pudo copiar'))};</script></html>`;
}

// ---------- http ----------
function send(res, status, body) {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req, limit = 26 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) reject(new Error('too large'));
      else chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJSON(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  return JSON.parse(raw.toString('utf8'));
}
const find = (id) => db.cards.find((c) => c.id === id);

/**
 * `/__mock/scenario {priority: true}`: Para ti by importance. Questions at every level with their reasons (a due date,
 * money, production, a customer), three questions about one customer in a row, a delivery between important and later,
 * a customer waiting with no question, and one question the owner put at the top.
 */
function seedPriority() {
  const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
  // `days` from now at noon of that day here, so "in 4 days" does not depend on the hour
  const day = (days) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(12, 0, 0, 0); return d.toISOString(); };
  for (const c of db.cards) {
    c.questions = [];
    if (['question', 'finished', 'done', 'customer'].includes(c.why)) Object.assign(c, { seenAt: new Date().toISOString(), why: 'stopped' });
  }
  db.engine.external.length = 0;
  db.engine.closed.length = 0;
  const ask = (id, q, patch = {}) => {
    const c = find(id);
    Object.assign(c, patch);
    c.questions = [...c.questions, { recommendation: 'Sí', ...q }];
  };
  // These questions have a customer waiting, so the sample puts their sessions on the customer board.
  // Acme's last message is unanswered since 14 h ago (a customer waits only then)
  const acme = { customer: { name: 'Acme', lastFrom: 'customer', lastAt: ago(14), lastText: '¿Me mandan la factura?', waitingSince: ago(14) }, board: 'clientes' };
  ask('prog-sync', { id: 'pp1', label: 'Contenido del 30 nov al 6 dic', text: '¿Publico el contenido de la semana?', askedAt: ago(5) });
  ask('prog-login', { id: 'pu1', label: 'Nadie puede entrar desde el celular', text: '¿Regreso la versión anterior del acceso?', askedAt: ago(2), impact: 'production' });
  ask('customer-001', { id: 'pu2', label: 'Factura urgente sin atender', text: '¿Le mando la factura corregida?', askedAt: ago(14) }, acme);
  ask('prog-metrics', { id: 'pu3', label: 'Tarjeta rechazada', text: '¿Le damos dos días más para pagar?', askedAt: ago(13), impact: 'customer' }, acme);
  ask('prog-tablero', { id: 'pu4', label: 'Datos fiscales incompletos', text: '¿Le pido la constancia otra vez?', askedAt: ago(12), impact: 'customer' }, { ...acme, closedAt: null, turn: 'you' });
  ask('prog-docs', { id: 'pi1', label: 'Cobro del 5 de diciembre, quiere cancelar', text: '¿Le ofrezco un mes a mitad de precio?', askedAt: ago(6), due: day(4) });
  ask('prog-agenda', { id: 'pi2', label: 'Devolver un pago doble', text: '¿Autorizas la devolución?', askedAt: ago(30), impact: 'money', amount: { value: 1200, currency: 'MXN' } });
  ask('prog-build-notes', { id: 'pl1', label: 'Nombre del reporte nuevo', text: '¿Le ponemos Resumen diario?', askedAt: ago(40) });
  Object.assign(find('prog-reporte'), { why: 'finished', seenAt: null });
  db.engine.placeInbox({ ids: ['c:prog-sync'], position: 'top' });
}
const reply = (res, c) => send(res, 200, out(c));

/**
 * `/__mock/scenario {cards: true}`: question cards (contract §5). A question with three answers, one recommended; one
 * whose answers are independent (`multi`); one with no answers (the box alone, Sí / No); one with a page and answers.
 * Every other question is cleared, so Para ti holds only these.
 */
function seedCards() {
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  for (const c of db.cards) {
    c.questions = [];
    if (['question', 'finished', 'done', 'customer'].includes(c.why)) Object.assign(c, { seenAt: new Date().toISOString(), why: 'stopped' });
  }
  db.engine.external.length = 0;
  db.engine.closed.length = 0;
  const ask = (id, q) => {
    const c = find(id);
    Object.assign(c, { turn: 'you', why: 'question', agentState: 'waiting', workActive: false });
    c.questions = [...c.questions, { via: 'board', ...q }];
    if (q.page?.state === 'tablero') db.pages.set(q.id, { question: q, state: 'open' });
  };
  ask('prog-theme', {
    id: 'qo1',
    text: '¿Pausamos el cobro escalonado con tarjeta?',
    askedAt: ago(12),
    recommendation: 'Pausar: hoy no hay ninguna cuenta con tarjeta y el código queda guardado.',
    context: 'Hoy no hay ninguna cuenta con tarjeta. El cambio lleva tres días y le faltan dos pasos más. Se retoma en días si llega la primera.',
    options: [
      { id: 'o1', label: 'Pausar hasta que exista la primera', consequence: 'El código queda guardado; se retoma en días.', recommended: true },
      { id: 'o2', label: 'Seguir partiéndolo en pasos chicos', consequence: 'Varios días más de trabajo.' },
      { id: 'o3', label: 'Terminarlo esta semana', consequence: 'Se frena el resto del trabajo del tablero.' },
    ],
    optionsBy: 'session',
  });
  ask('prog-docs', {
    id: 'qm1',
    text: '¿Qué ejemplos agrego a la documentación?',
    askedAt: ago(30),
    recommendation: 'Los tres primeros: son los que más preguntan.',
    multi: true,
    options: [
      { id: 'o1', label: 'Primeros pasos', consequence: 'Una página nueva.', recommended: true },
      { id: 'o2', label: 'Subir archivos grandes', consequence: 'Dos ejemplos con capturas.' },
      { id: 'o3', label: 'Atajos de teclado' },
      { id: 'o4', label: 'Varias máquinas', consequence: 'Necesita una segunda máquina de prueba.' },
    ],
  });
  // a question about sending a message: the chat, the exact text he can edit, Enviar / No enviar; the customer's last
  // message was answered (ours is the last one), so nobody but the session waits
  ask('customer-011', {
    id: 'qmsg1',
    text: '¿Le mando a Delta este seguimiento?',
    askedAt: ago(26 * 60),
    recommendation: 'Mandarlo: es corto, trae algo nuevo y abre la llamada.',
    context: 'Delta dijo que lo revisaría con su socio. La parte de cobranza ya está lista.',
    impact: 'customer',
    options: [
      { id: 'o1', label: 'Enviar', recommended: true },
      { id: 'o2', label: 'No enviar' },
    ],
    optionsBy: 'session',
    message: {
      to: 'Daniel de Módulo Delta',
      channel: 'whatsapp',
      sendAt: 'hoy 13:40',
      bubbles: ['Daniel, buenas tardes. Pudieron revisarlo con su socio? La parte de cobranza ya la tenemos lista, si quieres agendamos una llamada breve y se las enseño funcionando'],
      theirs: { text: 'Lo reviso con mi socio y te digo', at: new Date(Date.now() - 9 * 86400000).toISOString().slice(0, 10) },
      ours: { text: 'Te mando la propuesta con los dos planes.', at: new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 16) },
      attachments: ['Propuesta Módulo Delta.pdf'],
    },
  });
  ask('prog-agenda', { id: 'qn1', text: '¿Comparto la agenda con todo el equipo?', askedAt: ago(45), recommendation: 'Sí: ya la revisaron dos personas.', context: 'Hoy solo la ve quien la creó.' });
  ask('prog-sync', {
    id: 'qg1',
    label: 'Diseño del panel de mensajes',
    text: '¿Cuál de los dos diseños uso?',
    askedAt: ago(60),
    page: { url: '/pages/qg1', state: 'tablero' },
    options: [
      { id: 'o1', label: 'Diseño A, en dos columnas', recommended: true },
      { id: 'o2', label: 'Diseño B, en una columna' },
    ],
  });
}

/** Like the server: the tmux session and the resumed agent take a moment. */
function resume(c) {
  setTimeout(() => {
    if (!db.cards.includes(c) || c.session) return;
    if (typeof c.onWake === 'function') { const f = c.onWake; delete c.onWake; setTimeout(f, 0); }
    Object.assign(c, { session: c.id, sessionId: `$w${c.id.length}`, sessionCreated: String(Date.now()), size: BIG, agentState: 'busy', workActive: true, turn: 'working', why: null, line: '', since: iso(0), activityAt: iso(0), canWake: false, asleep: false, closedAt: null, woke: true });
    touch(c);
    emit();
  }, WAKE_MS).unref();
}

/** A new session with its task (POST /api/sessions); `fromNote` starts a note in it (it becomes the card's pending work).
 * `files`: the first message's saved uploads, typed before the task in one submission, as the server does. */
function createSession(body, files = []) {
  const first = [...files, ...(body.task ? [String(body.task)] : [])].join('\n');
  // what its conversation shows: each file by its name, then his text (the server's transcript keeps only the names)
  const shown = [...files.map((f) => f.split('/').at(-1).replace(/^nu-\d+-\d+-/, '')), ...(body.task ? [String(body.task)] : [])].join('\n');
  const name = String(body.name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
  if (!name) return { status: 400, error: 'bad name' };
  if (db.cards.some((c) => c.id === name || c.session === name) || db.others.some((o) => o.session === name)) return { status: 409, error: 'exists' };
  const agent = AGENTS.find((a) => a.id === body.agent) || AGENTS[0];
  const account = body.account === 'auto' || !body.account ? agent.accounts[6] || agent.accounts[0] : agent.accounts.find((a) => a.id === body.account) || agent.accounts[0];
  const note = body.fromNote ? db.cards.find((c) => c.id === body.fromNote && c.kind === 'note') : undefined;
  if (note) db.cards = db.cards.filter((c) => c !== note);
  const board = BOARDS.find((x) => x.id === body.board && !x.routines) || BOARDS[0];
  // a session the owner starts has its own conversation: his task, then what the agent says (mockFresh)
  const c = card({ id: name, board: board.id, agent: agent.id, model: body.model || agent.models[0], account: account.label, work: (body.task || '').split('\n')[0].slice(0, 120), turn: 'working', since: iso(0), mockFresh: shown, ...(body.transport === 'protocol' ? { transport: 'protocol' } : {}), host: body.host || db.lastHost });
  if (note) db.engine.addPending(c, note);
  db.cards.push(c);
  db.lastHost = c.host;
  if (first) db.logs.set(c.id, `${PROMPT}${first.replace(/\r?\n/g, '\r\n')}\r\n${ESC}[1;97m● Recibido. Empiezo con el encargo.${ESC}[0m\r\n\r\n`);
  // like the server's namer: after the first answer, a short automatic name replaces the provisional one, unless the
  // owner named it (P04/P05); `/__mock/scenario {autoNameMs}` sets when
  const words = String(body.task || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (words.length >= 3) setTimeout(() => {
    if (!db.cards.includes(c) || c.nameSource === 'owner') return;
    c.name = `${words.slice(-3).join(' ')}`.replace(/^./, (x) => x.toUpperCase());
    c.nameSource = 'auto';
    touch(c);
    emit();
  }, Number(db.autoNameMs ?? 2500));
  emit();
  return { status: 200, card: c };
}

/** docs/ref-api.md "Multiple hosts": one thread to another machine, as server/src/hosts.ts does it: refused unless it is
 * idle, asleep here, copied, awake there with its new id, then the source closed with `movedTo`. */
const later = (ms) => new Promise((r) => setTimeout(r, ms));
async function moveHost(c, to) {
  const no = (error, status = 409) => Object.assign(new Error(error), { status });
  if (!db.hosts.some((h) => h.id === to)) throw no('invalid host', 400);
  if ((c.host || 'local') === to) throw no('already on host');
  const shown = out(c);
  if (c.kind !== 'session' || c.movedTo) throw no('card not found', 404);
  if (shown.activity.state !== 'none' || c.workActive || ['busy', 'waiting'].includes(c.agentState) || c.background > 0 || shown.questionsOpen > 0) throw no('agent working');
  const before = { session: c.session, asleep: c.asleep, canWake: c.canWake, agentState: c.agentState };
  const was = db;
  if (c.session) {
    await later(db.move.sleepMs);
    Object.assign(c, { session: null, asleep: true, canWake: true, agentState: 'gone' });
    touch(c);
    emit();
  }
  await later(db.move.copyMs);
  if (db !== was) throw no('reset');
  if (db.move.fail[c.id]) {
    Object.assign(c, before);
    touch(c);
    emit();
    throw no(db.move.fail[c.id]);
  }
  const { movedTo: _m, closedAt: _c, ...rest } = c;
  const copy = { ...rest, id: `${c.id}-on-${to}`, title: `${c.id}-on-${to}`, host: to, session: null, asleep: true, canWake: true, closedAt: null, sessionId: `$m${c.id.length}`, sessionCreated: String(Date.now()) };
  db.cards.push(touch(copy));
  emit();
  await later(db.move.wakeMs);
  if (db !== was) throw no('reset');
  Object.assign(copy, { session: copy.id, asleep: false, canWake: false, size: BIG, agentState: 'idle', workActive: false });
  Object.assign(c, { session: null, asleep: true, movedTo: { host: to, id: copy.id }, closedAt: iso(0), closeReason: 'moved', links: [...(c.links || []), { title: `Moved to ${to}`, url: `/#/card/${copy.id}`, at: iso(0) }] });
  touch(copy);
  touch(c);
  emit();
  return { id: c.id, from: c.host || 'local', to, newId: copy.id, card: out(copy) };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock');
  const p = url.pathname;
  try {
    // test controls (not part of the contract)
    if (p === '/__mock/reset' && req.method === 'POST') {
      for (const set of termClients.values()) for (const ws of set) ws.close();
      for (const release of db.upload.waiting.splice(0)) release();
      chunked.clear();
      pageFiles.clear();
      newFiles.clear();
      db.autos.reset();
      for (const t of holds.values()) clearTimeout(t);
      holds.clear();
      db = boot();
      conv.reset();
      push = newPush();
      emit();
      return send(res, 200, { ok: true });
    }
    if (p === '/__mock/log') return send(res, 200, db.log);
    if (p === '/__mock/term') return send(res, 200, db.term);
    // what is open right now: board streams, conversation streams, terminal sockets
    if (p === '/__mock/live') {
      const count = (map) => [...map.values()].reduce((n, set) => n + set.size, 0);
      return send(res, 200, { sse: sseClients.size, conversation: count(convClients), terminals: count(termClients) });
    }
    if (p === '/__mock/push') {
      if (req.method === 'POST' && (await readJSON(req)).rotateKey) push.publicKey = vapidKey();
      return send(res, 200, { publicKey: push.publicKey, subscriptions: [...push.subscriptions.values()], posts: push.posts, tests: push.tests });
    }
    if (p === '/__mock/automations' && req.method === 'POST') {
      db.autos.control(await readJSON(req));
      return send(res, 200, { ok: true });
    }
    if (p === '/__mock/scenario' && req.method === 'POST') {
      const body = await readJSON(req);
      if ('unauth' in body) db.unauth = !!body.unauth;
      if ('toolName' in body) db.toolName = body.toolName;
      if ('publicUrl' in body) db.publicUrl = body.publicUrl || null; // the board's public address (config publicUrl)
      if ('draftDelayMs' in body) db.draftDelayMs = Number(body.draftDelayMs) || 0;
      if ('draftFail' in body) db.draftFail = !!body.draftFail;
      if (body.hosts) db.hosts = body.hosts;
      if (body.lastHost) db.lastHost = body.lastHost;
      if (body.move) db.move = { ...db.move, ...body.move };
      if ('autoNameMs' in body) db.autoNameMs = body.autoNameMs;
      // owner 2026-11-13: Salud → Atorados (`healthStuck: null` leaves it out, an object replaces it)
      if ('healthStuck' in body) db.healthStuck = body.healthStuck;
      // the "/" menu's skills (the 10 points, the owner's fourth item): `skills: {count}` adds that many extra skills to
      // every card, `skills: {fail: true}` answers 500, `skills: {delayMs}` holds the answer
      if (body.skills) db.skills = { ...db.skills, ...body.skills };
      if ('preflight' in body) db.preflight = body.preflight || null;
      // the published server before the switch-anytime work: no preflight route; a switch or a setting refused for the
      // session's state with the old reasons
      if ('oldServer' in body) db.oldServer = !!body.oldServer;
      if (body.dictation) Object.assign(db.dictation, body.dictation);
      // every terminal upgrade answered 503, like the server at its terminal limit
      if ('refuseTerminals' in body) db.refuseTerminals = !!body.refuseTerminals;
      if (body.dropTerminals) for (const set of termClients.values()) for (const ws of set) ws.terminate();
      // chunk uploads: `hold` keeps every chunk's answer until it is set false again; `fail` lists offsets answered 503 once
      if (body.upload) {
        if ('fail' in body.upload) db.upload.fail = new Set(body.upload.fail);
        if ('hold' in body.upload) {
          db.upload.hold = !!body.upload.hold;
          if (!db.upload.hold) for (const release of db.upload.waiting.splice(0)) release();
        }
      }
      if ('holdSaid' in body) {
        for (const say of db.holdSaid ?? []) say();
        db.holdSaid = body.holdSaid ? [] : null;
      }
      if (body.loseKeys) (db.sentKeys.clear(), db.refusedKeys.clear(), (db.keysSince = new Date().toISOString()));
      if (body.keepKeys) db.keysSince = iso(23 * 60);
      if (body.forgetUploads) pendingUploads.clear();
      if (body.priority) seedPriority();
      if (body.cards) seedCards();
      if (body.patch) {
        const target = find(body.patch.id);
        Object.assign(touch(target), body.patch);
        // the 10 points, 9: like the server, the conversation's status follows the card's activity (a turn runs or not)
        if (body.patch.activity && db.engine.hasConversation(target)) {
          const turn = body.patch.activity.state === 'turn';
          conv.setStatus(target, turn ? { phase: 'running', screen: { kind: 'running' }, working: { verb: 'Working', elapsedMs: 0, tokens: 0 } } : { phase: 'idle', screen: { kind: 'composer' }, working: null });
        }
        for (const q of target.questions ?? []) if (q.page?.state === 'tablero' && !db.pages.has(q.id)) db.pages.set(q.id, { question: q, state: 'open' });
      }
      emit();
      return send(res, 200, { ok: true });
    }
    if (p === '/__mock/conversation' && req.method === 'POST') {
      const body = await readJSON(req);
      const c = find(body.card);
      if (!c) return send(res, 404, { error: 'not found' });
      if ('menuOps' in body) conv.get(c).menuOps = !!body.menuOps;
      const appended = body.append ? conv.append(c, body.append) : [];
      if (body.status) conv.setStatus(c, body.status);
      if (body.tasks) {
        conv.get(c).tasks = body.tasks;
        for (const r of convClients.get(c.id) || []) r.write(`event: conversation-tasks\ndata: ${JSON.stringify({ cardId: c.id, ...conv.tasks(c, 0) })}\n\n`);
        emit();
      }
      // the session moved to another transcript: a reset frame, then the new one's tail
      if (body.switchTo) conv.switched(c, body.switchTo);
      if ('live' in body) conv.emit(c, [], body.live);
      // a protocol session writes an answer in deltas; `hold` leaves it half written until `finish`
      if (body.stream) conv.stream(c, String(body.stream.text || ''), { ms: body.stream.ms, words: body.stream.words, hold: !!body.stream.hold, otherId: !!body.stream.otherId, endless: !!body.stream.endless });
      if (body.finish) conv.finishStream(c);
      return send(res, 200, { ok: true, appended });
    }
    const pg = p.match(/^\/pages\/([^/]+)$/);
    if (pg && req.method === 'GET') {
      const qid = decodeURIComponent(pg[1]);
      // a migrated card or routine page (`/pages/walk-…`, no question): served while a card still points at it
      if (qid.startsWith('walk-')) {
        const url = `/pages/${qid}`;
        const known = db.autos.knows(url) || db.cards.some((c) => c.resultUrl === url || c.delivery?.result === url || (c.links ?? []).some((l) => l.url.endsWith(url)) || (c.history ?? []).some((h) => h.result === url));
        if (!known) return send(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; default-src 'self' 'unsafe-inline' data: blob:" });
        return res.end(`<!doctype html><html lang="es-MX"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Página migrada</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px}</style><h1 id="walk">Página migrada ${qid}</h1><p>Resultado de la rutina, copiado del ERP.</p></html>`);
      }
      const page = db.pages.get(qid);
      if (!page) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Forja-Page-State': page.state, 'Content-Security-Policy': "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; default-src 'self' 'unsafe-inline' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; frame-ancestors 'self'" });
      const question = page.question;
      // like the server, every stored page gets the copy script before its own (server/src/page-copy.mjs)
      const html = withCopyShim(question.page.drafts ? draftPage(question.text) : decisionPage(qid, question.text));
      const readOnly = `<script>addEventListener('DOMContentLoaded',()=>{document.querySelectorAll('input,textarea,select,button').forEach(el=>{el.disabled=true})});addEventListener('submit',e=>e.preventDefault(),true)</script>`;
      return res.end(page.state === 'open' ? html : html.replace(/<script\b/i, tag => readOnly + tag));
    }
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (db.unauth) return send(res, 401, { error: 'unauthorized' });

    // docs/ref-api.md "Dictation": raw audio in, its text out (a fixed sentence here); `/__mock/scenario {dictation}`
    // turns it off (503) or makes it fail with a status
    if (p === '/api/dictation' && req.method === 'POST') {
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const audio = await readBody(req);
      const entry = { method: 'POST', path: p, type, bytes: audio.length, seconds: Number(req.headers['x-audio-seconds']) || null, prompt: url.searchParams.get('prompt'), at: Date.now() };
      db.log.push(entry);
      if (!db.dictation.configured) return send(res, 503, { error: 'dictation not configured' });
      if (!['audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/ogg'].includes(type)) return send(res, 415, { error: 'unsupported audio' });
      if (db.dictation.fail) return send(res, db.dictation.fail, { error: db.dictation.fail === 413 ? 'too large' : 'transcription failed' });
      db.dictation.log.push(entry);
      await new Promise((r) => setTimeout(r, db.dictation.delayMs));
      return send(res, 200, { text: db.dictation.text, seconds: entry.seconds, language: 'es' });
    }
    let body = {};
    let logged = null;
    if (req.method !== 'GET' && !(req.method === 'PUT' && /^\/api\/(?:(cards|pages)\/[^/]+\/)?uploads\/[^/]+$/.test(p))) {
      body = await readJSON(req);
      logged = { method: req.method, path: p, body, at: Date.now() };
      db.log.push(logged);
    }

    if (p === '/api/me' && req.method === 'GET') return send(res, 200, { email: db.autos.isService() ? 'service:verify' : 'owner@example.com' });
    if (p.startsWith('/api/automations') && db.autos.route(req, p, body, url, send, res)) return;
    if (p === '/api/accounts' && req.method === 'GET') return send(res, 200, accounts());
    if (p === '/api/devices' && req.method === 'GET') return send(res, 200, { devices: db.devices });
    if (p === '/api/devices/pair' && req.method === 'POST') return send(res, 200, { code: 'AAAAAAAAAAAAAAAAAAAAAAAAAA', expiresAt: new Date(Date.now() + 300000).toISOString(), url: 'forge://pair?host=app.forge.example.test&code=AAAAAAAAAAAAAAAAAAAAAAAAAA' });
    const device = p.match(/^\/api\/devices\/([a-f0-9-]{36})$/);
    if (device && req.method === 'DELETE') { db.devices = db.devices.filter(item => item.id !== device[1]); res.writeHead(204); return res.end(); }
    if (p === '/api/hosts' && req.method === 'GET') return send(res, 200, { hosts: db.hosts, default: db.lastHost });
    if (p === '/api/deleted' && req.method === 'GET') return send(res, 200, { items: db.engine.deletedList() });
    if (p === '/api/health' && req.method === 'GET') return send(res, 200, { ...(db.healthStuck !== undefined ? (db.healthStuck ? { stuck: db.healthStuck } : {}) : { stuck: { today: { entered: 3, cleared: 2, nudges: 2, medianDetectMs: 95000 }, last7: Array.from({ length: 7 }, (_, i) => ({ day: new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10), entered: [1, 0, 2, 4, 1, 0, 3][i], nudges: [1, 0, 1, 3, 0, 0, 2][i] })) } }), state: { checkedAt: null, mismatches24h: 0 }, terminal: { opens7d: db.terminalOpens.filter((at) => Date.now() - at < 7 * 86400000).length }, dictation: { configured: db.dictation.configured, requests7d: db.dictation.log.length, seconds7d: db.dictation.log.reduce((n, x) => n + (x.seconds || 0), 0) } });
    if (p === '/api/metrics/terminal-open' && req.method === 'POST') { if (find(body.cardId)) db.terminalOpens.push(Date.now()); return send(res, 200, { ok: true }); }
    // what a switch between agents gave back (`status.held`): his own send or his discard takes the line away; one that may
    // have arrived is not sent when the conversation already shows it, and otherwise only with `again`
    const hl = p.match(/^\/api\/cards\/([^/]+)\/held$/);
    if (hl && req.method === 'POST') {
      const c = find(decodeURIComponent(hl[1]));
      const lines = () => (c ? conv.get(c).status.held : null) ?? [];
      await new Promise((r) => setTimeout(r, 150));
      const one = lines().find((x) => x.id === body.id);
      if (!one) return send(res, 404, { error: 'not held' });
      const there = one.state === 'uncertain' && conv.get(c).events.some((e) => e.k === 'user' && e.text === one.text);
      if (body.action === 'send' && one.state === 'uncertain' && !there && body.again !== true) return send(res, 409, { error: 'may have arrived' });
      if (body.action === 'send' && !there && !['composer', 'running'].includes(conv.get(c).status.screen?.kind)) return send(res, 409, { error: 'screen blocked' });
      const left = lines().filter((x) => x !== one);
      conv.setStatus(c, { held: left.length ? left : undefined });
      // (as it would have gone: with who wrote it, and its files)
      if (body.action === 'send' && !there) conv.said(c, one.from ? `[${one.from}] ${one.text}` : one.text, one.files?.map((name) => ({ kind: 'file', name })));
      return send(res, 200, { ok: true });
    }
    const pageDetail = p.match(/^\/api\/pages\/([^/]+)$/);
    if (pageDetail && req.method === 'GET') { const page = db.pages.get(decodeURIComponent(pageDetail[1])); return page ? send(res, 200, { questionId: page.question.id, state: page.state, label: page.question.label || null, text: page.question.text, pageUrl: `/pages/${page.question.id}`, drafts: !!page.question.page?.drafts }) : send(res, 404, { error: 'page not found' }); }
    if (p === '/api/state' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(stateJSON());
    }
    if (p === '/api/events' && req.method === 'GET') {
      const watch = url.searchParams.get('conversation');
      const wc = watch ? find(watch) : null;
      // like the server: a card without its conversation answers 409 before the stream starts
      if (watch && !(wc && db.engine.hasConversation(wc))) return send(res, wc ? 409 : 404, { error: 'conversation unavailable' });
      if (wc) {
        if (!convClients.has(wc.id)) convClients.set(wc.id, new Set());
        convClients.get(wc.id).add(res);
        req.on('close', () => convClients.get(wc.id)?.delete(res));
        // like the server: while a task detail is open its new output or steps are pushed as `conversation-task`
        // frames (the first one is the newest page, each later one only what is new since the previous `after`)
        const taskId = url.searchParams.get('task');
        if (taskId) {
          let after = null;
          let last = '';
          const tick = () => {
            const out = conv.task(wc, taskId, after);
            if (!out) return;
            const stable = JSON.stringify({ status: out.status, result: out.result ?? null });
            if (after === null || out.events?.length || out.chunk || stable !== last) res.write(`event: conversation-task\ndata: ${JSON.stringify({ cardId: wc.id, ...out })}\n\n`);
            after = out.after;
            last = stable;
          };
          const timer = setInterval(tick, 700);
          tick();
          req.on('close', () => clearInterval(timer));
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`event: state\ndata: ${stateJSON()}\n\n`);
      // a protocol session in the middle of an answer: the text so far, in one delta (like the server)
      if (wc) for (const d of conv.partialFrames(wc)) res.write(`event: conversation-delta\ndata: ${JSON.stringify(d)}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (p === '/api/options' && req.method === 'GET') {
      return send(res, 200, { agents: AGENTS, boards: BOARDS.filter((b) => !b.routines).map(({ id, name }) => ({ id, name })), transports: ['terminal', 'protocol'] });
    }
    if (p === '/api/push/key' && req.method === 'GET') return send(res, 200, { publicKey: push.publicKey });
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      if (!pushEndpointOk(body.endpoint) || typeof body.keys?.p256dh !== 'string' || typeof body.keys?.auth !== 'string') return send(res, 400, { error: 'bad subscription' });
      push.posts++;
      push.subscriptions.set(body.endpoint, body);
      return send(res, 204);
    }
    if (p === '/api/push/unsubscribe' && req.method === 'POST') {
      push.subscriptions.delete(body.endpoint);
      return send(res, 204);
    }
    if (p === '/api/push/test' && req.method === 'POST') {
      push.tests++;
      return send(res, 204);
    }
    const moveOne = p.match(/^\/api\/cards\/([^/]+)\/move$/);
    if (moveOne && req.method === 'POST' && body.host !== undefined) {
      const c = find(decodeURIComponent(moveOne[1]));
      const drop = db.move.drop;
      try {
        if (!c) throw Object.assign(new Error('card not found'), { status: 404 });
        const result = await moveHost(c, body.host);
        // (what a proxy does with an answer that took too long: its own page, not Forge's JSON)
        if (drop) return res.writeHead(504, { 'Content-Type': 'text/html' }).end('<h1>504</h1>');
        return send(res, 200, result);
      } catch (err) {
        return send(res, err.status || 400, { error: err.message });
      }
    }
    const moveAll = p.match(/^\/api\/hosts\/([^/]+)\/move-all$/);
    if (moveAll && req.method === 'POST') {
      const source = decodeURIComponent(moveAll[1]);
      if (!db.hosts.some((h) => h.id === source)) return send(res, 400, { error: 'invalid host' });
      const drop = db.move.drop;
      const results = [];
      for (const c of db.cards.filter((x) => x.kind === 'session' && !x.movedTo && (x.host || 'local') === source)) {
        // like the server: an archived thread stays where it is
        if (c.closedAt) {
          results.push({ id: c.id, ok: false, skipped: true, error: 'archived' });
          continue;
        }
        try {
          results.push({ id: c.id, ok: true, result: await moveHost(c, body.to) });
        } catch (err) {
          results.push({ id: c.id, ok: false, error: err.message });
        }
      }
      if (drop) return res.writeHead(504, { 'Content-Type': 'text/html' }).end('<h1>504</h1>');
      return send(res, 200, { results });
    }
    if (p === '/api/sessions' && req.method === 'POST') {
      // like the server: the first message's files (uploaded on /api/uploads) go with the task, each id once
      if (body.uploadIds !== undefined && (!Array.isArray(body.uploadIds) || body.uploadIds.length > 20 || new Set(body.uploadIds).size !== body.uploadIds.length)) return send(res, 400, { error: 'request failed' });
      const ids = body.uploadIds ?? [];
      if (ids.some((id) => !newFiles.has(id))) return send(res, 409, { error: 'stale upload' });
      const r = createSession(body, ids.map((id) => newFiles.get(id)));
      if (r.status === 200) for (const id of ids) newFiles.delete(id);
      return r.status === 200 ? reply(res, r.card) : send(res, r.status, { error: r.error });
    }
    // a file for a session that does not exist yet: the same chunks as a card's, finished without typing anything
    const nu = p.match(/^\/api\/uploads(?:\/([^/]+)(\/finish)?)?$/);
    if (nu) {
      const id = nu[1] && decodeURIComponent(nu[1]);
      if (req.method === 'POST' && !id) {
        const { name, status } = announced(body);
        if (status) return send(res, status, { error: 'request failed' });
        const uploadId = `nu-${++uploadSeq}-${Date.now()}`;
        chunked.set(uploadId, { owner: 'new', name, size: body.size, parts: new Map() });
        return send(res, 201, { uploadId, chunkSize: UPLOAD_CHUNK });
      }
      if (req.method === 'DELETE' && id && !nu[2]) {
        if (chunked.get(id)?.owner === 'new') chunked.delete(id);
        newFiles.delete(id);
        return send(res, 204);
      }
      const u = id && chunked.get(id);
      if (!u || u.owner !== 'new') return send(res, 404, { error: 'request failed' });
      if (req.method === 'PUT' && !nu[2]) return putPart(req, res, url, p, u);
      if (req.method === 'POST' && nu[2]) {
        if (!complete(u)) return send(res, 409, { error: 'request failed' });
        chunked.delete(id);
        const path = `/srv/forja/state/uploads/20261124/${id}-${u.name}`;
        newFiles.set(id, path);
        db.log.push({ method: 'POST', path: p, filename: u.name, bytes: u.size, sha256: sha256(u), at: Date.now() });
        return send(res, 200, { path, uploadId: id });
      }
      return send(res, 404, { error: 'not found' });
    }
    // iteration 10: the next card of Para ti after the given one
    // Iteration 13, "Cerradas sin ti" and Reabrir
    if (p === '/api/questions/closed' && req.method === 'GET') return send(res, 200, { items: db.engine.closedList() });
    const qr = p.match(/^\/api\/questions\/([\w:-]+)\/reopen$/);
    if (qr && req.method === 'POST') {
      const r = db.engine.reopen(qr[1]);
      return r.status === 200 ? send(res, 200, { ok: true }) : send(res, r.status, { error: r.status === 409 ? 'cannot reopen' : 'question not found' });
    }
    if (p === '/api/next' && req.method === 'GET') {
      const r = db.engine.next(url.searchParams.get('after') || '');
      return r.status === 200 ? send(res, 200, { cardId: r.cardId }) : send(res, r.status, { error: r.error });
    }
    if (p === '/api/cards' && req.method === 'POST') {
      if (!body.title) return send(res, 400, { error: 'title required' });
      const c = card({ id: `note-${++db.seq}`, kind: 'note', title: body.title, work: body.work || '', brief: body.work || body.title, board: body.board || BOARDS[0].id, createdBy: 'owner', createdAt: iso(0), since: iso(0), seenAt: iso(0) });
      db.cards.push(c);
      emit();
      return reply(res, c);
    }
    // like the server: the id is matched raw ([\w:-]+), an encoded colon is not found
    const qd = p.match(/^\/api\/questions\/([\w:-]+)\/dismiss$/);
    if (qd && req.method === 'POST') {
      const r = db.engine.dismissQuestion(qd[1]);
      if (r.status === 200 && db.pages.has(qd[1])) db.pages.get(qd[1]).state = 'closed';
      return r.status === 200 ? send(res, 200, { ok: true }) : send(res, r.status, { error: 'not found' });
    }
    // Contract §2: an answer from the question card is held for its Undo window, then delivered once and closed
    const qu = p.match(/^\/api\/questions\/([\w:-]+)\/undo$/);
    if (qu && req.method === 'POST') {
      const c = db.cards.find((x) => (x.questions ?? []).some((q) => q.id === qu[1]));
      const q = c?.questions.find((x) => x.id === qu[1]);
      if (!q) return send(res, 404, { error: 'question not found' });
      if (!q.answerUncertain && (!q.pendingAnswer || !holds.has(q.id))) return send(res, 409, { error: 'already delivered' });
      clearTimeout(holds.get(q.id));
      holds.delete(q.id);
      delete q.pendingAnswer;
      delete q.answerPending;
      delete q.answerUncertain;
      touch(c);
      emit();
      // the real server's reply: the question as it is now (open, nothing held)
      return send(res, 200, { question: q });
    }
    const held = p.match(/^\/api\/questions\/([\w:-]+)\/answer$/);
    const heldCard = held && req.method === 'POST' ? db.cards.find((x) => (x.questions ?? []).some((q) => q.id === held[1])) : null;
    if (heldCard) {
      const q = heldCard.questions.find((x) => x.id === held[1]);
      const optionIds = Array.isArray(body.optionIds) ? body.optionIds.map(String) : [];
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!optionIds.length && !text) return send(res, 400, { error: 'optionIds or text required' });
      if (optionIds.some((id) => !(q.options ?? []).some((o) => o.id === id)) || (optionIds.length > 1 && !q.multi)) return send(res, 400, { error: 'unknown option' });
      // like the server: his own version of a message question's text, only with Enviar, kept byte for byte
      const version = body.message;
      if (version !== undefined && (!q.message || !optionIds.includes('o1') || !Array.isArray(version) || !version.length || version.some((b) => typeof b !== 'string' || !b.trim()))) return send(res, 400, { error: 'invalid message version' });
      if (q.pendingAnswer && !q.answerUncertain) return send(res, 409, { error: 'already delivered' });
      // (one that may not have arrived goes again: this time it does)
      delete q.answerPending;
      delete q.answerUncertain;
      const at = Date.now();
      q.pendingAnswer = { optionIds, text, at: new Date(at).toISOString(), deliverAt: new Date(at + HOLD_MS).toISOString() };
      holds.set(
        q.id,
        setTimeout(() => {
          holds.delete(q.id);
          if (!(heldCard.questions ?? []).includes(q)) return;
          const labels = optionIds.map((id) => q.options.find((o) => o.id === id).label).join('; ');
          const mine = version && !(version.length === q.message.bubbles.length && version.every((b, i) => b === q.message.bubbles[i])) ? version : undefined;
          const words = q.message ? messageAnswerText(q.message, { optionIds, text, message: mine }) : [labels, text].filter(Boolean).join(' — ');
          delete q.pendingAnswer;
          db.engine.answer(heldCard.id, q.id, words);
          if (db.pages.has(q.id)) db.pages.get(q.id).state = 'answered';
          deliver(heldCard, words, q.label || q.text);
          db.log.push({ method: 'DELIVER', path: '/__mock/delivered', body: { cardId: heldCard.id, questionId: q.id, line: `[OWNER] Sobre «${q.label || q.text}»: ${words}` }, at: Date.now() });
          emit();
        }, HOLD_MS),
      );
      touch(heldCard);
      emit();
      // the real server's reply: `pendingAnswer` at the top level, and the question with it
      return send(res, 200, { ok: true, pendingAnswer: q.pendingAnswer, question: q });
    }
    const qa = p.match(/^\/api\/questions\/([\w:-]+)\/answer$/);
    if (qa && req.method === 'POST') {
      const r = db.engine.answerOutside(qa[1], String(body.text || ''));
      if (r.status === 200 && db.pages.has(qa[1])) db.pages.get(qa[1]).state = 'answered';
      return r.status === 200 ? send(res, 200, { ok: true }) : send(res, r.status, { error: 'not found' });
    }
    // a migrated walk page's autosave: kept as its draft, the question stays open (docs/ref-api.md §4)
    const pd = p.match(/^\/api\/pages\/([^/]+)\/draft$/);
    if (pd && req.method === 'POST') {
      const qid = decodeURIComponent(pd[1]);
      if (!db.cards.some((c) => (c.questions ?? []).some((x) => x.id === qid && x.page?.drafts))) return send(res, 404, { error: 'page not found' });
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim() || text.length > 65536) return send(res, 400, { error: 'text required' });
      let saved = text;
      try { saved = JSON.parse(text); } catch { /* a plain draft is valid */ }
      if (db.draftDelayMs) await new Promise((r) => setTimeout(r, db.draftDelayMs));
      if (db.draftFail) return send(res, 503, { error: 'request failed' });
      db.drafts.set(qid, saved);
      return send(res, 200, { ok: true });
    }
    const ps = p.match(/^\/api\/pages\/([^/]+)\/saved-answers$/);
    if (ps && req.method === 'GET') return send(res, 200, db.drafts.get(decodeURIComponent(ps[1])) ?? {});
    const pa = p.match(/^\/api\/pages\/([^/]+)\/answers$/);
    if (pa && req.method === 'POST') {
      const qid = decodeURIComponent(pa[1]);
      const text = String(body.text || '');
      // like the server: the page's attachments follow its text as their paths; a bad list answers nothing
      const said = body.uploads === undefined ? text : db.engine.attachments(qid, text, body.uploads, pageFiles);
      if (said === null) return send(res, 400, { error: 'bad uploads' });
      const r = db.engine.pageAnswer(qid, said);
      if (r.status !== 200) return send(res, r.status, { error: 'not found' });
      if (db.pages.has(qid)) db.pages.get(qid).state = 'answered';
      for (const u of body.uploads ?? []) pageFiles.delete(u.uploadId);
      logged.delivered = said;
      deliver(find(r.card.id), said, r.question.text);
      if (body.routes === undefined) return send(res, 200, { ok: true });
      // like the server: each route answers that open question as a board answer would; a bad shape routes nothing
      const valid = Array.isArray(body.routes) && body.routes.length <= 40 && body.routes.every((x) => x && typeof x.questionId === 'string' && typeof x.text === 'string' && x.text.length <= 2000);
      const routed = (valid ? body.routes : []).map(({ questionId, text }) => {
        const a = db.engine.pageAnswer(questionId, text);
        if (a.status !== 200) return { questionId, ok: false, reason: 'unknown' };
        deliver(find(a.card.id), text, a.question.text);
        return { questionId, ok: true };
      });
      return send(res, 200, { ok: true, routed });
    }
    if (p === '/api/inbox/place' && req.method === 'POST') {
      const r = db.engine.placeInbox(body);
      return send(res, r.status, r.status === 200 ? { inbox: r.inbox, inboxQuestionOrder: r.inboxQuestionOrder } : { error: r.error });
    }
    if (p === '/api/inbox/dismiss' && req.method === 'POST') {
      for (const id of body.ids || []) db.engine.dismissed.add(id);
      emit();
      return send(res, 204);
    }
    // iteración 16: a folder's sort mode
    const lm = p.match(/^\/api\/lists\/([^/]+)\/mode$/);
    if (lm && req.method === 'POST') {
      const r = db.engine.listMode(decodeURIComponent(lm[1]), body.mode, body.shown);
      return r.status === 200 ? send(res, 200, r.lists) : send(res, r.status, { error: r.error });
    }
    const ib = p.match(/^\/api\/inbox\/([^/]+)\/(answer|dismiss)$/);
    if (ib && req.method === 'POST') {
      const id = decodeURIComponent(ib[1]);
      const x = db.engine.external.find((e) => `x:${e.id}` === id);
      if (!x) return send(res, 404, { error: 'not found' });
      if (ib[2] === 'answer') db.engine.answerOutside(id, String(body.text || ''));
      else db.engine.dismissed.add(id);
      emit();
      return ib[2] === 'answer' ? send(res, 200, { ok: true }) : send(res, 204);
    }

    // iteration 9: the conversation and the parity contract
    const cv = p.match(/^\/api\/cards\/([^/]+)\/conversation(?:\/(.+))?$/);
    if (cv) {
      const c = find(decodeURIComponent(cv[1]));
      if (!c) return send(res, 404, { error: 'card not found' });
      const rest = cv[2] ? cv[2].split('/').map(decodeURIComponent) : [];
      if (!db.engine.hasConversation(c)) return send(res, 409, { error: 'conversation unavailable' });
      // a Codex card has status, tasks (none yet) and expand; the Claude task-detail and control routes answer 409
      if (c.agent === 'codex' && ((rest[0] === 'control' && !['model', 'effort', 'permissionMode'].includes(body.op)) || (rest[0] === 'tasks' && rest.length === 2))) return send(res, 409, { error: 'conversation unavailable' });
      if (!rest.length && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 60);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return send(res, 400, { error: 'invalid limit' });
        return send(res, 200, conv.page(c, url.searchParams.get('before'), limit));
      }
      if (rest[0] === 'status' && req.method === 'GET') return send(res, 200, conv.get(c).status);
      // docs/ref-api.md: the session's real skills for the "/" menu; `insert` is the exact text for that agent
      if (rest[0] === 'skills' && rest.length === 1 && req.method === 'GET') {
        const opt = db.skills || {};
        if (opt.delayMs) await new Promise((r) => setTimeout(r, opt.delayMs));
        if (opt.fail) return send(res, 500, { error: 'skills unavailable' });
        return send(res, 200, { skills: skillsFor(c, opt.count || 0), commands: [] });
      }
      if (rest[0] === 'tasks' && rest.length === 1 && req.method === 'GET') return send(res, 200, conv.tasks(c, Number(url.searchParams.get('page') || 0)));
      if (rest[0] === 'tasks' && rest.length === 3 && rest[2] === 'stop' && req.method === 'POST') {
        const r = conv.stopTask(c, decodeURIComponent(rest[1]));
        return send(res, r.status, r.body);
      }
      if (rest[0] === 'tasks' && rest.length === 2 && req.method === 'GET') {
        const out = conv.task(c, rest[1], url.searchParams.get('after'), url.searchParams.get('before'), Number(url.searchParams.get('limitEvents') || 60));
        return out ? send(res, 200, out) : send(res, 404, { error: 'not found' });
      }
      if (rest[0] === 'control' && req.method === 'POST') {
        if (db.oldServer && ['model', 'effort', 'permissionMode'].includes(body.op) && (!c.session || conv.get(c).status.screen?.kind !== 'composer')) return send(res, 409, { error: 'screen blocked' });
        const r = conv.control(c, body);
        return send(res, r.status, r.body);
      }
      if (rest.length === 2 && rest[1] === 'expand' && req.method === 'GET') {
        const out = conv.expand(c, rest[0]);
        return out ? send(res, 200, out) : send(res, 404, { error: 'not found' });
      }
      return send(res, 404, { error: 'not found' });
    }
    // a stored page's attachments (docs/ref-api.md §4): the same chunks on the question's own routes; finish keeps the
    // file for that page's answer and types nothing
    const pu = p.match(/^\/api\/pages\/([^/]+)\/uploads(?:\/([^/]+)(\/finish)?)?$/);
    if (pu) {
      const qid = decodeURIComponent(pu[1]);
      const id = pu[2] && decodeURIComponent(pu[2]);
      if (req.method === 'POST' && !id) {
        if (!db.engine.openPage(qid)) return send(res, 404, { error: 'page not found' });
        const { name, status } = announced(body);
        if (status) return send(res, status, { error: 'request failed' });
        const uploadId = `pg-${++uploadSeq}-${Date.now()}`;
        chunked.set(uploadId, { question: qid, name, size: body.size, parts: new Map() });
        return send(res, 201, { uploadId, chunkSize: UPLOAD_CHUNK });
      }
      if (req.method === 'DELETE' && id && !pu[3]) {
        if (chunked.get(id)?.question === qid) chunked.delete(id);
        if (pageFiles.get(id)?.question === qid) pageFiles.delete(id);
        return send(res, 204);
      }
      const u = id && chunked.get(id);
      if (!u || u.question !== qid) return send(res, 404, { error: 'request failed' });
      if (req.method === 'PUT' && !pu[3]) return putPart(req, res, url, p, u);
      if (req.method === 'POST' && pu[3]) {
        if (!complete(u)) return send(res, 409, { error: 'request failed' });
        chunked.delete(id);
        const path = `/srv/forja/state/uploads/20261028/${id}-${u.name}`;
        pageFiles.set(id, { question: qid, path });
        db.log.push({ method: 'POST', path: p, filename: u.name, bytes: u.size, sha256: sha256(u), at: Date.now() });
        return send(res, 200, { path, uploadId: id });
      }
      return send(res, 404, { error: 'not found' });
    }
    // Contract §4: a file or image he sent, by card, event and index (`?thumb=1` the same picture: no image library here)
    const at = p.match(/^\/api\/cards\/([^/]+)\/attachments\/([^/]+)\/(\d+)$/);
    if (at && req.method === 'GET') {
      const c = find(decodeURIComponent(at[1]));
      const ev = c && conv.get(c).events.find((e) => e.id === decodeURIComponent(at[2]));
      const a = ev?.attachments?.[Number(at[3])];
      if (!a || a.available === false) return send(res, 404, { error: 'not found' });
      db.log.push({ method: 'GET', path: p, thumb: url.searchParams.get('thumb') === '1', at: Date.now() });
      const raw = attachmentBytes(c, ev, Number(at[3]));
      const type = a.kind === 'image' ? (/\.jpe?g$/i.test(a.name) ? 'image/jpeg' : 'image/png') : /\.pdf$/i.test(a.name) ? 'application/pdf' : 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename="${a.name.replace(/[^\w.-]/g, '_')}"`, 'Content-Length': raw.length });
      return res.end(raw);
    }
    // like the server: a file is announced, sent in chunks (any order, several at once, a chunk may come again), then
    // finished, which types its path into the terminal or keeps its id for the composer's /send
    const um = p.match(/^\/api\/cards\/([^/]+)\/uploads(?:\/([^/]+)(\/finish)?)?$/);
    if (um) {
      const c = find(decodeURIComponent(um[1]));
      if (!c) return send(res, 404, { error: 'not found' });
      const id = um[2] && decodeURIComponent(um[2]);
      if (req.method === 'POST' && !id) {
        if (!c.session) return send(res, 404, { error: 'request failed' });
        const { name, status } = announced(body);
        if (status) return send(res, status, { error: 'request failed' });
        const uploadId = `ch-${++uploadSeq}-${Date.now()}`;
        chunked.set(uploadId, { card: c.id, name, size: body.size, composeOnly: body.composeOnly === true, parts: new Map() });
        return send(res, 201, { uploadId, chunkSize: UPLOAD_CHUNK });
      }
      const u = chunked.get(id);
      if (!u || u.card !== c.id) return send(res, 404, { error: 'request failed' });
      if (req.method === 'PUT' && !um[3]) return putPart(req, res, url, p, u);
      if (req.method === 'DELETE' && !um[3]) {
        chunked.delete(id);
        return send(res, 204);
      }
      if (req.method === 'POST' && um[3]) {
        if (!complete(u)) return send(res, 409, { error: 'request failed' });
        if (!c.session) return send(res, 404, { error: 'request failed' });
        chunked.delete(id);
        const path = `/srv/forja/state/uploads/20261017/0000-${u.name}`;
        db.log.push({ method: 'POST', path: p, filename: u.name, bytes: u.size, sha256: sha256(u), composeOnly: u.composeOnly, at: Date.now() });
        if (u.composeOnly) {
          pendingUploads.set(id, { card: c.id, path, name: u.name, bytes: Buffer.concat([...Array(u.parts.size).keys()].map((i) => u.parts.get(i))) });
          return send(res, 200, { path, uploadId: id, composed: false });
        }
        termWrite(c, `${path} `);
        return send(res, 200, { path, uploadId: id, composed: true });
      }
      return send(res, 404, { error: 'not found' });
    }
    // owner 2026-11-13: what switching now would stop (`/__mock/scenario {preflight}` overrides it)
    const pf = p.match(/^\/api\/cards\/([^/]+)\/switch\/preflight$/);
    if (pf && req.method === 'GET') {
      if (db.oldServer) return send(res, 404, { error: 'not found' });
      const c = find(decodeURIComponent(pf[1]));
      if (!c) return send(res, 404, { error: 'not found' });
      if (db.preflight) return send(res, 200, db.preflight);
      // asleep or closed: nothing runs, nothing is interrupted
      const running = !!c.session && db.engine.hasConversation(c) && conv.get(c).status.screen?.kind === 'running';
      const jobs = db.engine.hasConversation(c) ? (conv.tasks(c, 0).tasks || []).filter((t) => t.status === 'running').map((t) => ({ label: t.label, kind: t.kind, survives: t.kind !== 'shell' })) : [];
      return send(res, 200, { state: !c.session ? 'asleep' : running ? 'turn' : 'idle', interrupts: running, jobs: running ? jobs : [], queued: 0 });
    }
    // what became of a send, by its key
    const sm = req.method === 'GET' && !db.oldServer && p.match(/^\/api\/cards\/([^/]+)\/sends\/([^/]+)$/);
    if (sm) {
      const [id, key] = sm.slice(1).map(decodeURIComponent);
      const c = find(id);
      if (!c) return send(res, 404, { error: 'card not found' });
      const { keysSince } = db;
      if (db.engine.hasConversation(c) && (conv.get(c).status.held ?? []).some((x) => x.id === key)) return send(res, 200, { state: 'delivered', held: true, keysSince });
      return send(res, 200, { state: db.sentKeys.has(`${id}\n${key}`) ? 'delivered' : db.refusedKeys.has(`${id}\n${key}`) ? 'refused' : 'unknown', keysSince });
    }
    const cm = p.match(/^\/api\/cards\/([^/]+)(?:\/([a-z-]+))?$/);
    if (cm) {
      const c = find(decodeURIComponent(cm[1]));
      if (!c && !cm[2] && req.method === 'DELETE') return send(res, 204);
      if (cm[2] === 'restore' && req.method === 'POST') {
        const r = db.engine.restore(decodeURIComponent(cm[1]));
        return send(res, r.status, r.card ?? { error: r.error });
      }
      if (!c) return send(res, 404, { error: 'not found' });
      const action = cm[2];
      const destructive = (!action && req.method === 'DELETE') || req.method === 'POST' && (action === 'end' || action === 'close' || action === 'move' && body.to === 'archived');
      if (destructive && c.kind === 'session' && (body.sessionId !== c.sessionId || body.sessionCreated !== c.sessionCreated || !body.sessionId || !body.sessionCreated)) return send(res, 409, { error: 'stale session' });
      if (!action && req.method === 'PATCH') {
        // Iteration 7: the board places every card
        if ('column' in body || 'board' in body) return send(res, 400, { error: 'derived board' });
        for (const k of ['work', 'touches', 'title']) if (k in body) c[k] = body[k];
        if ('pinned' in body) { if (typeof body.pinned !== 'boolean') return send(res, 400, { error: 'invalid pinned' }); if (body.pinned !== !!c.pinned) db.engine.pinOrder(c, body.pinned); c.pinned = body.pinned; }
        if ('name' in body) { if (body.name !== null && typeof body.name !== 'string') return send(res, 400, { error: 'invalid name' }); if (typeof body.name === 'string' && /[\u0000-\u001f\u007f-\u009f]/u.test(body.name)) return send(res, 400, { error: 'invalid name' }); const name = body.name?.trim() || null; if (name && name.length > 80) return send(res, 400, { error: 'invalid name' }); if (body.provisional === true) { if (c.nameSource !== 'owner') { c.name = name; c.nameSource = 'first-words'; } } else { c.name = name; c.nameSource = 'owner'; } }
        touch(c);
        emit();
        return reply(res, c);
      }
      if (!action && req.method === 'DELETE') {
        // iteration 10: notes and sessions (Borrar); a routine is the board's own
        const r = db.engine.remove(c.id, body.force === true);
        return r.status === 204 ? send(res, 204) : send(res, r.status, { error: r.error });
      }
      if (action === 'give-options' && req.method === 'GET') {
        const r = db.engine.giveOptions(c.id);
        return r.status === 200 ? send(res, 200, r.options) : send(res, r.status, { error: 'not a note' });
      }
      if (action === 'screen' && req.method === 'GET') {
        if (!c.canWake && c.session) return send(res, 200, { text: '', at: null });
        return send(res, 200, { text: lastScreen(c), at: c.activityAt });
      }
      if (action === 'file' && req.method === 'GET') {
        const path = url.searchParams.get('path') || '';
        if (!(c.links || []).some((l) => l.url === path) && !db.autos.knows(path)) return send(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': 'sandbox allow-scripts' });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Entrega</title><h1>${c.work}</h1>`);
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      // its conversation file is missing: nothing can start it again
      if (c.sessionConflict && !c.session && ['wake', 'reopen', 'send', 'message'].includes(action)) return send(res, 409, { error: 'session name in use' });
      if (c.conversationKept === false && !c.session && ['wake', 'reopen', 'send', 'message'].includes(action)) return send(res, 409, { error: 'conversation gone' });
      if (action === 'unread') {
        db.engine.unread(c.id);
        return send(res, 200, { ok: true });
      }
      if (action === 'seen') {
        db.engine.seen(c.id);
        return send(res, 200, { ok: true });
      }
      // iteración 16: the owner's order of the list
      if (action === 'place' && req.method === 'POST') {
        const r = db.engine.place(c.id, body);
        return r.status === 200 ? reply(res, find(c.id)) : send(res, r.status, { error: r.error });
      }
      if (action === 'harness') {
        const target = AGENTS.find(agent => agent.id === body.agent);
        if (!target || body.model !== undefined && !target.models.includes(body.model)) return send(res, 400, { error: !target ? 'invalid agent' : 'invalid model' });
        // owner 2026-11-13: at any time, also asleep or closed (then the boundary shows when it wakes)
        if (target.id === c.agent) return send(res, 409, { error: 'same agent' });
        if (db.oldServer && !c.session) return send(res, 409, { error: 'no pane' });
        if (db.oldServer && ((db.engine.hasConversation(c) && conv.get(c).status.screen?.kind === 'running') || c.agentState === 'busy')) return send(res, 409, { error: 'agent working' });
        const endedAt = new Date().toISOString();
        // owner 2026-11-13: a running turn is interrupted; the boundary says so
        const interrupted = !!(db.engine.hasConversation(c) && conv.get(c).status.screen?.kind === 'running') || c.agentState === 'busy';
        c.segments = [...(c.segments || []), { agent: c.agent, home: `/mock/${c.agent}`, id: `mock-${c.id}-${c.segments?.length || 0}`, startedAt: c.segments?.at(-1)?.endedAt || c.createdAt || iso(120), endedAt, model: c.model }];
        c.agent = target.id; c.model = body.model || target.models[0]; c.limit = null; c.agentState = 'idle'; c.workActive = false;
        const boundary = () => conv.append(c, [{ id: `harness:${c.id}:${c.segments.length - 1}`, k: 'notice', kind: 'switched', text: `${c.segments.at(-1).agent} → ${c.agent}`, at: endedAt, from: c.segments.at(-1).agent, to: c.agent, model: c.model, interrupted }, { k: 'text', md: 'Listo para continuar.' }]);
        if (c.session) boundary();
        else c.onWake = boundary;
        conv.setStatus(c, { agent: c.agent, model: { configured: c.model, actual: c.model }, screen: { kind: 'composer' } });
        emit(); return reply(res, c);
      }
      if (action === 'message') {
        const text = String(body.text || '').trim();
        if (!text) return send(res, 400, { error: 'empty' });
        const r = db.engine.message(c.id, text);
        if (r.status !== 200) return send(res, r.status, { error: 'cannot message' });
        termLog(c, `${ESC}[33m[owner] ${text}${ESC}[0m\r\n${ESC}[1;97m● Lo veo y te contesto.${ESC}[0m\r\n\r\n`);
        takeWindow(c);
        return send(res, 200, r.card);
      }
      if (action === 'give') {
        const r = db.engine.give(c.id, String(body.cardId || ''));
        if (r.status !== 200) return send(res, r.status, { error: 'cannot give' });
        termLog(find(body.cardId), `${ESC}[33m[owner] ${c.brief || c.work || c.title}${ESC}[0m\r\n\r\n`);
        return send(res, 200, { ok: true });
      }
      if (action === 'wake') {
        // like the server: `ready` (the Conversación's composer on a sleeping card) answers once the session takes input
        if (body.ready === true) {
          if (c.session) return reply(res, c);
          if (!c.canWake) return send(res, 404, { error: 'cannot wake' });
          resume(c);
          await new Promise((r) => setTimeout(r, WAKE_MS + 50));
          return c.session ? reply(res, c) : send(res, 502, { error: 'agent did not start' });
        }
        if (c.session) return send(res, 409, { error: 'session running' });
        if (!c.canWake) return send(res, 404, { error: 'cannot wake' });
        resume(c);
        return reply(res, c);
      }
      // like the server: a key is delivered once; its first result is answered again
      const sentKey = action === 'send' && body.idempotencyKey !== undefined ? `${c.id}\n${body.idempotencyKey}` : null;
      if (sentKey && !/^[A-Za-z0-9._:-]{8,100}$/.test(body.idempotencyKey)) return send(res, 400, { error: 'invalid idempotencyKey' });
      // (it binds the words and what each file is, whatever its upload id; the first ids keep working)
      const fileOf = (id) => { const f = pendingUploads.get(id); return f?.card === c.id ? JSON.stringify([f.name, f.bytes?.length ?? 0, createHash('sha256').update(f.bytes ?? '').digest('hex')]) : null; };
      const took = sentKey && db.sentKeys.get(sentKey);
      const bound = sentKey ? { text: String(body.text ?? ''), files: (body.uploadIds ?? []).map((id) => [id, took?.files.find(([was]) => was === id)?.[1] ?? fileOf(id)]) } : null;
      if (took) {
        if (took.text !== bound.text || took.files.length !== bound.files.length) return send(res, 409, { error: 'key reused' });
        if (bound.files.some(([id, f], i) => f === null && took.files[i][0] !== id)) return send(res, 409, { error: 'stale upload' });
        if (bound.files.some(([, f], i) => took.files[i][1] !== f)) return send(res, 409, { error: 'key reused' });
        return send(res, 200, { ok: true });
      }
      if (sentKey) db.refusedKeys.add(sentKey);
      if (action === 'send') {
        if (!c.session) return send(res, 409, { error: 'no session' });
        // like the server: /model <x> and /effort <x> are never typed (they rewrite the home's default)
        if (/^\s*\/(?:model|effort)\s+\S/.test(String(body.text || ''))) return send(res, 400, { error: 'use the model control' });
        // a conversation client's send goes only into the input box, idle or running; any other screen is refused
        if (body.requireComposer === true && db.engine.hasConversation(c) && !['composer', 'running'].includes(conv.get(c).status.screen?.kind)) return send(res, 409, { error: 'screen blocked' });
        // round 4: text already in the terminal's box (a test control, `mockTermDraft`) refuses with what it says, unless
        // the owner chose to replace it
        if (body.requireComposer === true && c.mockTermDraft) {
          if (body.replaceDraft !== true) return send(res, 409, { error: 'draft in composer', draft: c.mockTermDraft });
          delete c.mockTermDraft;
        }
        let paths = [];
        let sentFiles = [];
        if (body.uploadIds !== undefined) {
          if (!Array.isArray(body.uploadIds) || body.uploadIds.some((id) => pendingUploads.get(id)?.card !== c.id)) return send(res, 409, { error: 'stale upload' });
          sentFiles = body.uploadIds.map((id) => pendingUploads.get(id));
          paths = sentFiles.map((f) => f.path);
          for (const id of body.uploadIds) pendingUploads.delete(id);
        }
        if (paths.length) termWrite(c, `${paths.join(' ')} `);
        termWrite(c, `${String(body.text || '').replace(/\r?\n/g, '\r\n')}\r\n${ESC}[1;97m● Recibido.${ESC}[0m\r\n\r\n${PROMPT}`);
        takeWindow(c);
        const say = () => db.engine.hasConversation(c) && conv.said(c, String(body.text || ''), sentFiles.map((f) => ({ kind: /\.(png|jpe?g|gif|webp)$/i.test(f.name) ? 'image' : 'file', name: f.name, bytes: f.bytes })));
        // `holdSaid`: taken, but the conversation does not show it until it is released
        if (db.holdSaid) db.holdSaid.push(say);
        else say();
        if (sentKey) (db.sentKeys.set(sentKey, bound), db.refusedKeys.delete(sentKey));
        return send(res, 200, { ok: true });
      }
      if (action === 'key') {
        if (!['Escape', 'Up', 'Down', 'Left', 'Right', 'Enter', 'Tab', 'C-c', 'BSpace'].includes(body.key)) return send(res, 400, { error: 'bad key' });
        if (!c.session) return send(res, 409, { error: 'no session' });
        termWrite(c, `${ESC}[90m[tecla ${body.key}]${ESC}[0m\r\n${PROMPT}`);
        takeWindow(c);
        if (db.engine.hasConversation(c)) conv.key(c, body.key);
        return send(res, 200, { ok: true });
      }
      if (action === 'answer') {
        const r = db.engine.answer(c.id, body.questionId, String(body.text || ''));
        if (r.status !== 200) return send(res, 409, { error: 'no such question' });
        deliver(c, String(body.text || ''), r.question.text);
        return send(res, 200, r.card);
      }
      // iteration 10: order, move (the column's action), end (Cerrar); iteration 11: a note is never moved to Trabajando
      if (action === 'order' || action === 'move' || action === 'end') {
        const before = body.before === undefined ? null : body.before;
        const r = action === 'order' ? db.engine.order(c.id, before) : action === 'move' ? db.engine.move(c.id, String(body.to || ''), before) : db.engine.end(c.id, body.force === true);
        return r.status === 200 ? send(res, 200, r.card) : send(res, r.status, { error: r.error });
      }
      if (action === 'close') {
        const r = db.engine.end(c.id, body.force === true);
        return r.status === 200 ? send(res, 200, r.card) : send(res, r.status, { error: r.error });
      }
      else if (action === 'reopen') {
        // like the server: a session Cerrar ended is resumed
        Object.assign(c, { closedAt: null, since: iso(0), seenAt: iso(0) });
        if (!c.session && c.canWake) resume(c);
      }
      else if (action === 'missing') Object.assign(c, { turn: 'working', why: null, line: '', since: iso(0) });
      else return send(res, 404, { error: 'not found' });
      touch(c);
      emit();
      return reply(res, c);
    }
    return send(res, 404, { error: 'not found' });
  } catch (err) {
    if (!QUIET) console.error('[mock]', err);
    if (!res.headersSent) send(res, 500, { error: 'mock error' });
  }
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://mock');
  const c = url.pathname === '/ws/term' ? db.cards.find((x) => x.id === (url.searchParams.get('card') || '')) : null;
  if (db.unauth || !c || !c.session || !c.size) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (db.refuseTerminals) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const bounded = (cols, rows) => Number.isInteger(cols) && Number.isInteger(rows) && cols >= 20 && cols <= 300 && rows >= 5 && rows <= 120;
  const q = url.searchParams;
  const want = { cols: Number(q.get('cols')), rows: Number(q.get('rows')) };
  const fit = q.get('fit') === '1' && bounded(want.cols, want.rows);
  db.term.connections.push({ card: c.id, fit, cols: q.get('cols'), rows: q.get('rows') });
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (!termClients.has(c.id)) termClients.set(c.id, new Set());
    termClients.get(c.id).add(ws);
    if (fit) {
      // attached without ignore-size: the window takes this client's size, for everyone
      ws.fitWant = want;
      db.fit.set(c.id, { ws, size: want });
      redraw(c);
    } else attach(ws, c);
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'input' && typeof msg.data === 'string') {
          onInput(ws, c, msg.data);
          takeWindow(c);
        }
        if (msg.type === 'claim') {
          // only a fit client can hold the window; from any other it changes nothing
          db.term.claims.push({ card: c.id, fit });
          if (fit) takeWindow(c, ws);
        }
        if (msg.type === 'resize') {
          if (!fit || !bounded(msg.cols, msg.rows)) return void db.term.ignored++;
          db.term.resizes.push({ card: c.id, cols: msg.cols, rows: msg.rows });
          // the pty follows; the window follows only while this client is the one that sizes it
          ws.fitWant = { cols: msg.cols, rows: msg.rows };
          if (db.fit.get(c.id)?.ws === ws) {
            db.fit.set(c.id, { ws, size: ws.fitWant });
            redraw(c);
          }
        }
      } catch {
        /* ignore malformed frames */
      }
    });
    ws.on('close', () => {
      termClients.get(c.id)?.delete(ws);
      lineBuffers.delete(ws);
      // tmux gives the window back to whoever is still attached
      if (db.fit.get(c.id)?.ws === ws) {
        db.fit.delete(c.id);
        redraw(c);
      }
    });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  if (!QUIET) console.log(`[mock] Forge API on http://127.0.0.1:${PORT}`);
});
