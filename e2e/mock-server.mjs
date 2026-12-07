// In-memory mock of the iteration-6 API (docs/ref-api.md, "Iteration 6") that serves the built web
// (web/dist). For browser verification only: no tmux, no auth, no persistence.
//   node e2e/mock-server.mjs            (MOCK_PORT, default 4795)
// Test controls (not part of the contract): GET /__mock/log, POST /__mock/reset, POST /__mock/scenario.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer } from '../web/node_modules/ws/wrapper.mjs';

const PORT = Number(process.env.MOCK_PORT || 4795);
const DIST = resolve(import.meta.dirname, '..', 'web', 'dist');
const ESC = '\x1b';
const FILES = '/srv/forja/files';

const BOARDS = [
  { id: 'programas', name: 'Programas', columns: ['Por hacer', 'Trabajando', 'Lista para revisar', 'Cerrada'], defaultColumn: 1, reviewColumn: 2, closedColumn: 3, namePrefix: 'prog-' },
  { id: 'clientes', name: 'Clientes', columns: ['Te necesita', 'Por contestar', 'Esperando al cliente', 'Dormida'], derived: 'chat', namePrefix: 'customer-' },
  { id: 'rutinas', name: 'Rutinas', columns: ['Por hacer hoy', 'Corriendo', 'Hecha hoy'], routines: true },
];
const AGENTS = [{ id: 'claude', label: 'Claude Code', models: ['claude-opus-5-5'], accounts: [{ id: 'claude-1', label: 'cuenta 1' }] }];

const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const localDay = (daysAgo) => {
  const d = new Date(Date.now() - daysAgo * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const todayAt = (h, mi) => {
  const d = new Date();
  d.setHours(h, mi, 0, 0);
  return d.toISOString();
};

function card(p) {
  const kind = p.kind || 'session';
  const live = kind !== 'note' && p.agentState !== 'gone' && p.session !== null;
  return {
    kind,
    session: live ? p.session ?? p.id : null,
    sessionId: live ? `$${p.id.length}` : undefined,
    column: 0,
    work: '',
    summary: '',
    touches: [],
    crosses: [],
    requestedBy: null,
    agent: kind === 'note' ? null : 'claude',
    model: kind === 'note' ? null : 'claude-opus-5-5',
    account: kind === 'note' ? null : 'cuenta 1',
    agentState: kind === 'note' ? null : 'busy',
    stalledMinutes: null,
    contextPct: 34,
    need: null,
    needReason: '',
    question: null,
    delivery: null,
    closedAt: null,
    quiet: null,
    customer: null,
    links: [],
    activityAt: kind === 'note' ? null : ago(3),
    size: live ? { cols: 110, rows: 32 } : null,
    updatedAt: new Date().toISOString(),
    // like the server: a session card is titled by its tmux session name
    title: p.id,
    ...p,
  };
}

function seed() {
  const cards = [
    // ---- programas
    card({ id: 'prog-theme', board: 'programas', column: 1, work: 'Nuevo tema de colores en la interfaz', activityAt: ago(170), agentState: 'waiting', need: 'ask', question: { id: 'q1', text: '¿Publico el tema de colores nuevo hoy o espero al lunes?', recommendation: 'Hoy: ya está revisada, el sitio no tiene tráfico a esta hora y si algo sale mal el tema anterior se puede volver a poner en un minuto desde el panel, sin tocar las tareas que ya están en camino ni los temas que ya están en las capturas revisadas.', askedAt: ago(180) } }),
    card({ id: 'prog-build', board: 'programas', column: 1, work: 'Compilaciones de octubre', activityAt: ago(38), agentState: 'waiting', need: 'ask', question: { id: 'q2', text: '¿Uso el perfil de compilación de pruebas o el estable para esta ejecución?', askedAt: ago(40) } }),
    card({ id: 'prog-navigation', board: 'programas', column: 0, work: 'Página de navegación del proyecto', activityAt: ago(9), agentState: 'waiting', need: 'ask', question: { id: 'q3', text: '¿El botón principal dice «Abrir tarea» o «Ver cambios»?', askedAt: ago(10) } }),
    card({
      id: 'prog-reporte', board: 'programas', column: 2, work: 'Reporte semanal de pruebas', agentState: 'idle', activityAt: ago(125),
      delivery: { reason: 'Reporte semanal de pruebas listo, con la gráfica por canal y la comparación contra septiembre', result: 'https://reports.example.test/semana-41', at: ago(120) },
      links: [{ title: 'semana-41', url: 'https://reports.example.test/semana-41', at: ago(120) }],
    }),
    card({
      id: 'prog-docs', board: 'programas', column: 2, work: 'Importar la documentación del módulo', agentState: 'idle', activityAt: ago(185),
      delivery: { reason: 'Documentación importada: 312 páginas con ejemplos', result: `${FILES}/catalogo/entrega.html`, at: ago(180) },
      touches: ['documentación', 'módulos'],
      links: [
        { title: 'Tablero de tareas', url: 'https://app.example.test/tasks', at: ago(20) },
        { title: 'entrega.html', url: `${FILES}/catalogo/entrega.html`, at: ago(180) },
        { title: 'docs-october.pdf', url: `${FILES}/catalogo/docs-october.pdf`, at: ago(200) },
        { title: 'portada.png', url: `${FILES}/catalogo/portada.png`, at: ago(240) },
      ],
    }),
    card({ id: 'prog-calendario', board: 'programas', column: 1, work: 'Recordatorios de revisiones de código', agentState: 'idle', activityAt: ago(130), quiet: { since: ago(125), reason: 'idle' } }),
    card({ id: 'prog-queue', board: 'programas', column: 1, work: 'Alertas de cola de compilación', agentState: 'gone', session: null, activityAt: ago(300), quiet: { since: ago(300), reason: 'gone' } }),
    card({ id: 'prog-search', board: 'programas', column: 1, work: 'Búsqueda de archivos más rápida', activityAt: ago(1), contextPct: 61 }),
    card({ id: 'prog-tests', board: 'programas', column: 1, work: 'Pruebas de interfaz en el panel', activityAt: ago(4), delivery: { reason: 'Pruebas de interfaz listas en el panel', result: 'https://app.example.test/test-results', at: ago(60 * 26) } }),
    card({ id: 'note-idea', kind: 'note', board: 'programas', column: 0, title: 'Exportar resultados a CSV', work: 'Que se pueda bajar la lista con filtros.' }),
    card({ id: 'prog-correos', board: 'programas', column: 3, work: 'Plantillas de correo nuevas', agentState: 'gone', session: null, closedAt: ago(60 * 20), delivery: { reason: 'Seis plantillas nuevas, probadas en Gmail y Outlook', result: 'https://app.example.test/plantillas', at: ago(60 * 30) } }),
    card({ id: 'prog-login', board: 'programas', column: 3, work: 'Arreglar el inicio de sesión en iPhone', agentState: 'gone', session: null, closedAt: ago(60 * 50), delivery: { reason: 'Inicio de sesión arreglado y verificado en iPhone', at: ago(60 * 52) } }),
    // ---- clientes (column computed by the derived rule below)
    card({ id: 'customer-006', board: 'clientes', title: 'customer-006', customer: { name: 'Ada Demo · Editor', lastFrom: 'customer', lastAt: ago(70), lastText: 'Pide ejecutar la compilación con otro perfil, ¿lo usamos?' } }),
    card({ id: 'customer-030', board: 'clientes', title: 'customer-030', customer: { name: 'Taro Sample · Parser', lastFrom: 'customer', lastAt: ago(62), lastText: '¿Quedó programada la revisión del jueves a las 10?' } }),
    card({ id: 'customer-022', board: 'clientes', title: 'customer-022', customer: { name: 'Mira Example · Search', lastFrom: 'customer', lastAt: ago(25), lastText: '¿Está disponible el parche para la rama de prueba?' } }),
    card({ id: 'customer-024', board: 'clientes', title: 'customer-024', customer: { name: 'Niko Demo · Build', lastFrom: 'us', lastAt: todayAt(new Date().getHours() >= 1 ? new Date().getHours() - 1 : 0, 5), lastText: 'Subo el parche en un momento' } }),
    card({ id: 'customer-034', board: 'clientes', title: 'customer-034', customer: { name: 'Luma Sample · UI', lastFrom: 'us', lastAt: ago(60 * 24 + 30), lastText: 'Quedó lista la vista de calendario para revisar' } }),
    card({ id: 'customer-019', board: 'clientes', title: 'customer-019', agentState: 'gone', session: null, customer: { name: 'Pax Example · Docs', lastFrom: 'us', lastAt: ago(60 * 24 * 5), lastText: '¿Pudiste revisar el cambio?' } }),
    // ---- rutinas
    card({
      id: 'routine-seo', kind: 'routine', board: 'rutinas', column: 2, title: 'Oportunidades SEO', session: 'rutina-seo', cadence: 'Diaria', dueAt: '13:00', agentState: 'idle',
      lastStatus: 'ok', lastRunAt: ago(90), lastSummary: 'Sin cambios importantes en posiciones', resultUrl: 'https://reports.example.test/seo/hoy', runningSince: null,
      history: [
        { date: localDay(0), status: 'ok', summary: 'Sin cambios importantes en posiciones', result: 'https://reports.example.test/seo/hoy', startedAt: ago(100), endedAt: ago(90) },
        { date: localDay(1), status: 'needs', summary: 'Tres páginas bajaron de la primera página de resultados', result: 'https://reports.example.test/seo/ayer', startedAt: ago(1540), endedAt: ago(1530) },
        { date: localDay(2), status: 'ok', summary: 'Dos páginas nuevas ya aparecen en Google', result: null, startedAt: ago(2980), endedAt: ago(2970) },
        { date: localDay(3), status: 'missed', summary: '', result: null, startedAt: null, endedAt: null },
        { date: localDay(4), status: 'failed', summary: 'No se pudo leer Search Console', result: null, startedAt: ago(5860), endedAt: ago(5850) },
      ],
    }),
    card({
      id: 'routine-changes', kind: 'routine', board: 'rutinas', column: 2, title: 'Cambios del día', session: null, agentState: null, cadence: 'Diaria', dueAt: '14:00',
      lastStatus: 'needs', lastRunAt: ago(50), lastSummary: 'Dos cambios sin revisión desde hace 5 días', resultUrl: 'https://reports.example.test/changes/today', runningSince: null,
      need: 'ask', needReason: 'Dos cambios sin revisión desde hace 5 días',
      history: [{ date: localDay(0), status: 'needs', summary: 'Dos cambios sin revisión desde hace 5 días', result: 'https://reports.example.test/changes/today', startedAt: ago(55), endedAt: ago(50) }],
    }),
  ];
  const external = [
    { id: 'e1', session: 'customer-030', label: 'Taro Sample · Parser', text: '¿Confirmo la revisión del jueves a las 10?', recommendation: 'Sí, hay lugar a esa hora.', since: ago(60) },
    { id: 'e2', session: 'customer-006', label: 'Ada Demo · Editor', text: 'Pide ejecutar la compilación con otro perfil, ¿lo usamos?', since: ago(300) },
    { id: 'e5', session: 'prog-theme', label: 'walk-theme', text: 'walk-theme: https://docs.example.test/pages/Xb12-temas_otono', recommendation: 'Contesta en la página: Sí / No / Cambiar y comentarios; se guardan solos.', url: 'https://docs.example.test/pages/Xb12-temas_otono', since: ago(30) },
    { id: 'e3', session: null, label: 'Pruebas', text: '¿Asignamos las tres incidencias pendientes del proyecto?', since: ago(60 * 26) },
    { id: 'e4', session: null, label: 'Lotes', text: '¿Reactivo el lote de pruebas de octubre?', since: ago(60 * 24 * 9) },
  ];
  return { cards, external, dismissed: new Set(), log: [], failNext: null };
}

let db = seed();
const sse = new Set();

function derive() {
  const extBySession = new Set(db.external.filter((x) => !db.dismissed.has(`x:${x.id}`) && x.session).map((x) => x.session));
  for (const c of db.cards) {
    if (c.board !== 'clientes') continue;
    const cu = c.customer;
    const age = cu ? Date.now() - Date.parse(cu.lastAt) : 0;
    c.column = c.question || extBySession.has(c.session ?? c.id) ? 0 : cu?.lastFrom === 'customer' && age > 10 * 60000 ? 1 : age > 3 * 86400000 || !c.session ? 3 : 2;
    if (cu?.name) c.title = cu.name;
  }
}

function inbox() {
  const items = [];
  for (const c of db.cards) {
    const title = c.title;
    if (c.kind === 'routine' && c.lastStatus === 'needs') items.push({ id: `r:${c.id}`, kind: 'routine', cardId: c.id, title: c.title, text: c.lastSummary, since: c.lastRunAt, url: c.resultUrl });
    else if (c.question || c.need === 'ask') items.push({ id: `q:${c.id}`, kind: 'question', cardId: c.id, title, text: c.question?.text || c.needReason, recommendation: c.question?.recommendation, since: c.question?.askedAt || c.updatedAt });
    if (c.board === 'programas' && c.column === 2 && c.delivery) items.push({ id: `v:${c.id}`, kind: 'review', cardId: c.id, title, text: c.delivery.reason, since: c.delivery.at, url: c.delivery.result || undefined });
    if (c.quiet) items.push({ id: `z:${c.id}`, kind: 'quiet', cardId: c.id, title, text: c.quiet.reason === 'gone' ? 'El programa se cerró' : 'Sin decir qué sigue', since: c.quiet.since });
  }
  for (const x of db.external) {
    const id = `x:${x.id}`;
    if (db.dismissed.has(id)) continue;
    const owner = x.session && db.cards.find((c) => c.session === x.session || c.id === x.session);
    items.push({ id, kind: 'external', cardId: owner ? owner.id : null, title: x.label, text: x.text, recommendation: x.recommendation, since: x.since, ...(x.url ? { url: x.url } : {}), ...(Date.now() - Date.parse(x.since) > 7 * 86400000 ? { old: true } : {}) });
  }
  return items.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

function stateJSON() {
  derive();
  return JSON.stringify({ boards: BOARDS, cards: db.cards, inbox: inbox(), others: [], tool: { name: 'Forge' }, now: new Date().toISOString() });
}
function emit() {
  const data = `event: state\ndata: ${stateJSON()}\n\n`;
  for (const res of sse) res.write(data);
}
const touch = (c) => ((c.updatedAt = new Date().toISOString()), c);

function send(res, status, body) {
  if (body === undefined) return void res.writeHead(status).end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((ok, fail) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', fail);
  });
}
const json = async (req) => {
  const raw = await readBody(req);
  return raw.length ? JSON.parse(raw.toString('utf8')) : {};
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.woff2': 'font/woff2', '.pdf': 'application/pdf' };
// 1x1 grey PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN8+P9/PQAJYwPJVfXwnQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

async function serveStatic(res, path) {
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST)) return send(res, 404, { error: 'not found' });
  try {
    if (!(await stat(file)).isFile()) throw new Error('dir');
  } catch {
    file = join(DIST, 'index.html');
  }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
  res.end(await readFile(file));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock');
  const p = url.pathname;
  try {
    if (p === '/__mock/log') return send(res, 200, db.log);
    if (p === '/__mock/reset' && req.method === 'POST') {
      db = seed();
      emit();
      return send(res, 200, { ok: true });
    }
    if (p === '/__mock/scenario' && req.method === 'POST') {
      const b = await json(req);
      if ('failNext' in b) db.failNext = b.failNext;
      // bytes the session writes to its terminal (e.g. an OSC 52 copy from tmux)
      if (b.routineOk) Object.assign(db.cards.find((c) => c.id === b.routineOk), { lastStatus: 'ok', need: null, needReason: '' });
      if (b.term) termWrite(db.cards.find((c) => c.id === b.term.card), b.term.data);
      emit();
      return send(res, 200, { ok: true });
    }
    if (!p.startsWith('/api/')) return serveStatic(res, p);

    if (req.method !== 'GET' && !p.endsWith('/upload')) {
      // body recorded for the flow script
      const raw = await readBody(req);
      req.parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      db.log.push({ method: req.method, path: p, body: req.parsed, session: req.headers['x-forja-session-id'] || null });
    }
    if (db.failNext && req.method !== 'GET' && p.startsWith(db.failNext)) {
      db.failNext = null;
      return send(res, 500, { error: 'mock failure' });
    }

    if (p === '/api/me') return send(res, 200, { email: 'owner@example.com' });
    if (p === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(stateJSON());
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: state\ndata: ${stateJSON()}\n\n`);
      sse.add(res);
      const beat = setInterval(() => res.write(': hb\n\n'), 20000);
      req.on('close', () => {
        clearInterval(beat);
        sse.delete(res);
      });
      return;
    }
    if (p === '/api/options') return send(res, 200, { agents: AGENTS, boards: BOARDS.filter((b) => !b.routines).map(({ id, name }) => ({ id, name })) });
    if (p === '/api/push/key') return send(res, 200, { publicKey: 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });

    if (p === '/api/inbox/dismiss' && req.method === 'POST') {
      for (const id of req.parsed.ids || []) db.dismissed.add(id);
      emit();
      return send(res, 204);
    }
    const ib = p.match(/^\/api\/inbox\/([^/]+)\/(answer|dismiss)$/);
    if (ib && req.method === 'POST') {
      const id = decodeURIComponent(ib[1]);
      const x = db.external.find((e) => `x:${e.id}` === id);
      if (!x) return send(res, 404, { error: 'not found' });
      if (ib[2] === 'answer') db.external = db.external.filter((e) => e !== x);
      else db.dismissed.add(id);
      emit();
      return send(res, ib[2] === 'answer' ? 200 : 204, ib[2] === 'answer' ? { ok: true } : undefined);
    }

    const cm = p.match(/^\/api\/cards\/([^/]+)(?:\/([a-z]+))?$/);
    if (cm) {
      const c = db.cards.find((x) => x.id === decodeURIComponent(cm[1]));
      if (!c) return send(res, 404, { error: 'not found' });
      const action = cm[2];
      const board = BOARDS.find((b) => b.id === c.board);
      if (!action && req.method === 'PATCH') {
        if ('column' in req.parsed && board.derived) return send(res, 400, { error: 'derived board' });
        for (const k of ['board', 'column', 'work', 'touches', 'need', 'needReason', 'title']) if (k in req.parsed) c[k] = req.parsed[k];
        touch(c);
        emit();
        return send(res, 200, c);
      }
      if (action === 'file' && req.method === 'GET') {
        const path = url.searchParams.get('path') || '';
        if (!(c.links || []).some((l) => l.url === path)) return send(res, 404, { error: 'not found' });
        const ext = extname(path);
        const body = ext === '.png' ? PNG : ext === '.pdf' ? PDF : Buffer.from(`<!doctype html><meta charset="utf-8"><title>Entrega</title><h1>Entrega de ${c.work}</h1>`);
        res.writeHead(200, { 'Content-Type': TYPES[ext] || 'text/plain; charset=utf-8', ...(ext === '.html' ? { 'Content-Security-Policy': 'sandbox allow-scripts' } : {}) });
        return res.end(body);
      }
      if (action === 'upload' && req.method === 'POST') {
        const raw = await readBody(req);
        const filename = decodeURIComponent(String(req.headers['x-filename'] || ''));
        db.log.push({ method: 'POST', path: p, filename, contentType: req.headers['content-type'] || '', bytes: raw.toString('base64'), session: req.headers['x-forja-session-id'] || null });
        if (db.failNext && p.startsWith(db.failNext)) {
          db.failNext = null;
          return send(res, 413, { error: 'too large' });
        }
        const path = `/srv/forja/state/uploads/20261015/0000-${filename.replace(/[^\w.-]+/g, '-')}`;
        termWrite(c, `${path} `);
        return send(res, 200, { path });
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      const b = req.parsed;
      if (action === 'answer') {
        if (!c.question || c.question.id !== b.questionId) return send(res, 409, { error: 'no such question' });
        c.question = null;
        if (c.need === 'ask') ((c.need = null), (c.needReason = ''));
        c.agentState = 'busy';
        if (c.column === 0 && b.affirm === true && !board.routines) c.column = 1;
      } else if (action === 'close') {
        if (board.closedColumn === undefined) return send(res, 400, { error: 'no closed column' });
        Object.assign(c, { column: board.closedColumn, closedAt: new Date().toISOString(), need: null, needReason: '', quiet: null });
      } else if (action === 'reopen') {
        Object.assign(c, { column: board.defaultColumn ?? 0, closedAt: null });
      } else if (action === 'missing') {
        c.column = board.defaultColumn ?? 0;
      } else if (action === 'nudge') {
        c.quiet = null;
      } else if (action === 'send' || action === 'key') {
        return send(res, 200, { ok: true });
      } else return send(res, 404, { error: 'not found' });
      touch(c);
      emit();
      return send(res, 200, c);
    }
    return send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('[mock]', err);
    if (!res.headersSent) send(res, 500, { error: 'mock error' });
  }
});

// ---------- a small fake terminal, so the card view shows a real screen ----------
const terms = new Map();
function termWrite(c, text) {
  if (!c) return;
  for (const ws of terms.get(c.id) || []) if (ws.readyState === 1) ws.send(Buffer.from(text, 'utf8'));
}
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://mock');
  const c = url.pathname === '/ws/term' ? db.cards.find((x) => x.id === url.searchParams.get('card')) : null;
  if (!c || !c.session) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (!terms.has(c.id)) terms.set(c.id, new Set());
    terms.get(c.id).add(ws);
    const fit = url.searchParams.get('fit') === '1';
    const size = fit ? { cols: Number(url.searchParams.get('cols')) || 100, rows: Number(url.searchParams.get('rows')) || 30 } : c.size;
    ws.send(JSON.stringify({ type: 'size', ...size }));
    const dim = (s) => `${ESC}[90m${s}${ESC}[0m`;
    const lines = [
      dim(`❯ ${c.work || c.title}`),
      '',
      `${ESC}[1;97m● Leo el flujo completo antes de cambiar nada.${ESC}[0m`,
      dim('  ⎿  Read 6 files'),
      '',
      `${ESC}[32m● Update(src/…)${ESC}[0m`,
      dim('  ⎿  Updated with 14 additions and 3 removals'),
      '',
      `${ESC}[34m● Bash(npm test)${ESC}[0m`,
      dim('  ⎿  41 passed in 12.4s'),
      '',
      c.question ? `${ESC}[33m● Pregunta enviada a mi tarjeta.${ESC}[0m` : c.delivery ? `${ESC}[1;97m● Entregué: ${c.delivery.reason}${ESC}[0m` : '',
      '',
    ];
    ws.send(Buffer.from(`${ESC}[2J${ESC}[H${lines.join('\r\n')}\r\n${ESC}[1;97m❯${ESC}[0m `, 'utf8'));
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'input') db.log.push({ ws: c.id, input: msg.data });
        if (msg.type === 'input') ws.send(Buffer.from(msg.data.replace(/\r/g, '\r\n'), 'utf8'));
        if (msg.type === 'resize' && fit) ws.send(JSON.stringify({ type: 'size', cols: msg.cols, rows: msg.rows }));
      } catch {
        /* ignore */
      }
    });
    ws.on('close', () => terms.get(c.id)?.delete(ws));
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`[mock] Forge it6 on http://127.0.0.1:${PORT}`));
