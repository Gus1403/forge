// The mock's `/api/automations` (docs/ref-api.md, "Automations (2026-11-12)"): seven real-looking automations (one
// running, one whose last run failed, one paused by three failures, one manual, one never run, one with a schedule no
// preset reads), their runs and notes, and the same answers as the server (201 create, 204 delete, 404 unknown id, 403
// for a service identity's writes). A manual run finishes by itself after RUN_MS. Test control: POST /__mock/automations
// { service, finish, patch, notes, fail }.
const RUN_MS = Number(process.env.MOCK_AUTO_RUN_MS || 2500);
const TZ = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
})();

export const presets = [
  { id: 'minutes', label: 'Cada N minutos', minMinutes: 5, cron: '*/{n} * * * *' },
  { id: 'hourly', label: 'Cada hora', cron: '0 * * * *' },
  { id: 'daily', label: 'Cada día', cron: '{minute} {hour} * * *' },
  { id: 'weekdays', label: 'Lunes a viernes', cron: '{minute} {hour} * * 1-5' },
  { id: 'chosen-weekdays', label: 'Días elegidos', cron: '{minute} {hour} * * {days}' },
  { id: 'twice-daily', label: 'Dos veces al día', cron: '{minute} {hour1},{hour2} * * *', sameMinute: true },
];

// ---- a small cron reader (lists, ranges, steps), enough for the next run ----
const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
function field(source, i) {
  const [lo, hi] = bounds[i];
  const out = new Set();
  for (const item of source.split(',')) {
    const mm = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(item);
    if (!mm) throw new Error('invalid cron');
    const step = mm[2] === undefined ? 1 : Number(mm[2]);
    if (!step) throw new Error('invalid cron');
    let [a, b] = mm[1] === '*' ? [lo, hi] : mm[1].includes('-') ? mm[1].split('-').map(Number) : [Number(mm[1]), mm[2] ? hi : Number(mm[1])];
    if (a < lo || b > hi || a > b) throw new Error('invalid cron');
    for (let v = a; v <= b; v += step) out.add(i === 4 && v === 7 ? 0 : v);
  }
  return out;
}
const parse = (cron) => {
  const p = String(cron).trim().split(/\s+/);
  if (p.length !== 5) throw new Error('invalid cron');
  return p.map(field);
};
const formats = new Map();
function local(t, tz) {
  let f = formats.get(tz);
  if (!f) formats.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' })));
  const o = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return [Number(o.minute), Number(o.hour), Number(o.day), Number(o.month), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday)];
}
export function nextRun(s, after = Date.now()) {
  if (s.kind === 'manual') return null;
  if (s.kind === 'once') return Date.parse(s.at) > after ? s.at : null;
  const [mi, ho, dom, mon, dow] = parse(s.cron);
  const pieces = s.cron.split(' ');
  const start = Math.floor(after / 60000) * 60000 + 60000;
  for (let t = start; t < start + 32 * 86400000; t += 60000) {
    const [m, h, d, mo, wd] = local(t, s.timezone);
    if (!mi.has(m) || !ho.has(h) || !mon.has(mo)) continue;
    const day = pieces[2] === '*' ? dow.has(wd) : pieces[4] === '*' ? dom.has(d) : dom.has(d) || dow.has(wd);
    if (day) return new Date(t).toISOString();
  }
  return null;
}
function validSchedule(v) {
  if (!v || typeof v !== 'object') throw new Error('invalid schedule');
  if (v.kind === 'manual') return { kind: 'manual' };
  if (v.kind === 'once' && typeof v.at === 'string' && Number.isFinite(Date.parse(v.at))) return { kind: 'once', at: new Date(v.at).toISOString() };
  if (v.kind === 'cron' && typeof v.cron === 'string' && typeof v.timezone === 'string') {
    parse(v.cron);
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: v.timezone });
    } catch {
      throw new Error('invalid timezone');
    }
    return { kind: 'cron', cron: v.cron.trim().replace(/\s+/g, ' '), timezone: v.timezone };
  }
  throw new Error('invalid schedule');
}

const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const H = 60;
const D = 24 * H;
const cron = (c, tz = TZ) => ({ kind: 'cron', cron: c, timezone: tz });

/** One finished run, `min` minutes ago, `took` minutes long. */
const ran = (n, min, status, summary, extra = {}) => ({ n, trigger: 'schedule', scheduledAt: ago(min), startedAt: ago(min), finishedAt: status === 'running' ? null : ago(min - (extra.took ?? 4)), status, summary, result: '', threadId: null, ...extra });

function seedAutomations() {
  const list = [];
  const add = (id, name, schedule, extra, runs, instructions, notes = '') => list.push({ item: { id, name, enabled: true, schedule, agent: 'claude', model: 'claude-opus-5-5', threadMode: 'same', session: `automation-${id}`, dir: `/srv/forge/automations/${id}`, createdBy: 'owner', createdAt: ago(40 * D), nextRunAt: null, lastRun: null, consecutiveFailures: 0, maxRunMinutes: 180, ...extra }, runs, instructions, notes });
  // Cambios del día: every day at 9:00, many runs (Ver más), results that are a page, a file and a link
  const cambios = Array.from({ length: 26 }, (_, i) => {
    const n = i + 1;
    const min = (26 - n) * D + 50;
    if (n === 26) return ran(n, min, 'ok', '3 cambios nuevos, 2 revisiones pendientes', { result: '/pages/walk-changes', took: 6 });
    if (n === 25) return ran(n, min, 'ok', 'Sin cambios nuevos', { result: 'https://example.com/result/changes', took: 3 });
    if (n === 23) return ran(n, min, 'needs', 'Dos cambios sin revisor: ¿se los asigno a Ada Demo?', { took: 5 });
    if (n === 20) return ran(n, min, 'failed', 'No pude entrar al issue tracker', { took: 1 });
    return ran(n, min, 'ok', `${(n % 4) + 2} cambios nuevos`, { took: 2 + (n % 5) });
  });
  add('changes', 'Cambios del día', cron('0 9 * * *'), {}, cambios, '# Cambios del día\n\nRevisa el issue tracker en cada ejecución:\n\n1. Cambios nuevos: módulo y estado de revisión.\n2. Revisiones pendientes: el texto que propones para cada uno.\n3. Deja el resumen en una página y marca los cambios que necesitan revisión.', 'Último corte: cambios hasta el 11 nov.\nAda Demo revisa la interfaz; Taro Sample revisa las pruebas.\nEl issue tracker tarda en responder antes de las 8:30, mejor después.');
  // Revisión de pruebas: its last run failed (still active)
  add('checks', 'Revisión de pruebas', cron('0 7 * * *'), { consecutiveFailures: 1 }, [ran(1, 2 * D + 58, 'ok', 'Sin errores nuevos'), ran(2, D + 58, 'ok', 'Un aviso de memoria en el worker, ya resuelto'), ran(3, 58, 'failed', 'No pude leer los resultados de ayer', { took: 1 })], 'Revisa los resultados de pruebas de las últimas 24 h y dime solo lo que requiera acción.');
  // Revisión de código: weekdays, its last run needs the owner
  add('review', 'Revisión de código', cron('30 8 * * 1-5'), { model: 'claude-sonnet-5-5' }, [ran(1, 2 * D, 'ok', 'Todo al día'), ran(2, 2 * H, 'needs', 'Hay 6 revisiones con parches propuestos', { took: 9 })], 'Prepara las revisiones del día con un cambio propuesto para cada una.');
  // Revisión de incidencias: every 30 minutes, running now
  add('issues', 'Revisión de incidencias', cron('*/30 * * * *'), { agent: 'codex', model: 'gpt-6-sol', threadMode: 'new' }, [ran(1, 78, 'ok', '2 incidencias actualizadas', { took: 3 }), ran(2, 48, 'skipped', 'La ejecución anterior sigue activa', { finishedAt: ago(48) }), ran(3, 18, 'running', '', { trigger: 'manual' })], 'Revisa las incidencias nuevas y prepara la primera nota de cada una.');
  // Artefactos: manual only (the owner runs it when he wants)
  add('artifacts', 'Artefactos', { kind: 'manual' }, {}, [ran(1, 5 * H, 'ok', 'Artefactos exportados, 12 archivos', { trigger: 'manual', took: 12, result: '/srv/artefactos/artefacto.html' })], 'Exporta los artefactos de la compilación y deja el enlace.');
  // Limpieza de entradas: a schedule no preset reads; paused by three failures in a row
  add('cleanup', 'Limpieza de entradas duplicadas en el índice de pruebas', cron('15 */6 * * *'), { enabled: false, consecutiveFailures: 3, pausedReason: 'Tres ejecuciones fallidas seguidas' }, [ran(1, 30 * H, 'ok', '14 duplicados unidos'), ran(2, 24 * H, 'failed', 'El issue tracker respondió 503'), ran(3, 18 * H, 'timeout', 'Empezó y no terminó', { took: 180 }), ran(4, 12 * H, 'failed', 'El issue tracker respondió 503')], 'Une entradas duplicadas por identificador de prueba.');
  // Releases: chosen days, never run
  add('releases', 'Publicaciones del mes', cron('0 10 * * 1,3,5'), { createdAt: ago(30) }, [], '');
  const autos = new Map();
  for (const { item, runs, instructions, notes } of list) {
    item.lastRun = runs.at(-1) ?? null;
    item.nextRunAt = item.enabled ? nextRun(item.schedule) : null;
    autos.set(item.id, { item, runs, instructions, notes });
  }
  return autos;
}

/**
 * The routes. `cards()` is the board's card array (an automation's session card is `routine-<id>`), `emit()` sends
 * a state frame, `log` records writes like the rest of the mock.
 */
export function createAutomations({ cards, emit }) {
  let autos = seedAutomations();
  let service = false;
  const timers = new Set();
  const card = (id) => cards().find((c) => c.id === `routine-${id}`);
  const detail = (a) => ({ ...a.item, instructions: a.instructions, notes: a.notes, runs: a.runs.slice(-20).reverse() });
  const listed = () => ({ automations: [...autos.values()].map((a) => ({ ...a.item, instructionsLength: a.instructions.length })), presets });
  const finish = (a, status = 'ok', summary = 'Listo: revisé lo pendiente', result = '') => {
    const run = [...a.runs].reverse().find((r) => r.status === 'running');
    if (!run) return false;
    Object.assign(run, { status, summary, result, finishedAt: new Date().toISOString() });
    a.item.lastRun = run;
    if (status === 'ok' || status === 'needs') a.item.consecutiveFailures = 0;
    if (status === 'failed' || status === 'timeout') {
      a.item.consecutiveFailures++;
      if (a.item.consecutiveFailures >= 3) Object.assign(a.item, { enabled: false, pausedReason: 'Tres ejecuciones fallidas seguidas', nextRunAt: null });
    }
    const c = card(a.item.id);
    // like the server's routine done: the result is the owner's to look at (Para ti), unseen
    if (c) Object.assign(c, { runningSince: null, lastStatus: status === 'timeout' ? 'failed' : status, lastRunAt: run.finishedAt, lastSummary: summary, turn: 'you', why: status === 'ok' || status === 'needs' ? 'done' : 'failed', line: summary, workActive: false, since: run.finishedAt, seenAt: null });
    emit();
    return true;
  };
  // the seeded running one keeps its spinner (its session works); its card says so
  const syncCards = () => {
    for (const a of autos.values()) {
      const c = card(a.item.id);
      if (c && a.item.lastRun?.status === 'running') c.runningSince = a.item.lastRun.startedAt;
    }
  };
  syncCards();
  const validate = (body, old) => {
    const allowed = ['name', 'enabled', 'schedule', 'agent', 'model', 'threadMode', 'session', 'instructions', 'maxRunMinutes'];
    if (!body || typeof body !== 'object' || Object.keys(body).some((k) => !allowed.includes(k))) throw new Error('invalid automation field');
    const name = body.name === undefined ? old?.name : String(body.name).trim();
    if (!name || name.length > 120) throw new Error('invalid name');
    const schedule = body.schedule === undefined ? old?.schedule : validSchedule(body.schedule);
    if (!schedule) throw new Error('schedule required');
    if (body.threadMode !== undefined && !['same', 'new'].includes(body.threadMode)) throw new Error('invalid threadMode');
    if (body.instructions !== undefined && (typeof body.instructions !== 'string' || body.instructions.length > 60000)) throw new Error('invalid instructions');
    return { name, schedule };
  };
  return {
    reset() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      autos = seedAutomations();
      service = false;
      syncCards();
    },
    isService: () => service,
    /** POST /__mock/automations */
    control(body) {
      if ('service' in body) service = !!body.service;
      if (body.finish) finish(autos.get(body.finish.id), body.finish.status, body.finish.summary, body.finish.result);
      if (body.patch) Object.assign(autos.get(body.patch.id).item, body.patch);
      if (body.run) { const a = autos.get(body.run.id); a.runs.push(body.run.row); a.item.lastRun = body.run.row; }
      if (body.notes) autos.get(body.notes.id).notes = body.notes.text;
      emit();
    },
    /** Answers an `/api/automations…` request; false when the path is not one. */
    route(req, p, body, url, send, res) {
      if (p === '/api/automations') {
        if (req.method === 'GET') return send(res, 200, listed()), true;
        if (service) return send(res, 403, { error: 'forbidden' }), true;
        if (req.method === 'POST') {
          try {
            const { name, schedule } = validate(body);
            const base = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'automation';
            let id = base;
            for (let n = 2; autos.has(id); n++) id = `${base}-${n}`;
            const item = { id, name, enabled: body.enabled ?? true, schedule, agent: body.agent || 'claude', model: body.model || 'claude-opus-5-5', threadMode: body.threadMode || 'same', session: `automation-${id}`, dir: `/srv/forge/automations/${id}`, createdBy: 'owner', createdAt: new Date().toISOString(), nextRunAt: null, lastRun: null, consecutiveFailures: 0, maxRunMinutes: 180 };
            item.nextRunAt = item.enabled ? nextRun(schedule) : null;
            const a = { item, runs: [], instructions: String(body.instructions || ''), notes: '' };
            autos.set(id, a);
            return send(res, 201, detail(a)), true;
          } catch (err) {
            return send(res, 400, { error: err.message }), true;
          }
        }
        return false;
      }
      const mm = p.match(/^\/api\/automations\/([a-z0-9-]+)(?:\/(runs|run|pause|resume))?$/);
      if (!mm) return false;
      const [, id, action] = mm;
      const a = autos.get(id);
      if (!a) return send(res, 404, { error: 'automation not found' }), true;
      if (req.method === 'GET' && !action) return send(res, 200, detail(a)), true;
      if (req.method === 'GET' && action === 'runs') {
        const before = Number(url.searchParams.get('before'));
        return send(res, 200, { runs: a.runs.filter((r) => !before || r.n < before).slice(-20).reverse() }), true;
      }
      if (service) return send(res, 403, { error: 'forbidden' }), true;
      const running = a.runs.some((r) => r.status === 'running');
      if (req.method === 'PATCH' && !action) {
        try {
          const { name, schedule } = validate(body, a.item);
          if (running && body.threadMode !== undefined && body.threadMode !== a.item.threadMode) return send(res, 409, { error: 'automation running' }), true;
          if (body.instructions !== undefined) a.instructions = body.instructions;
          const changed = body.schedule !== undefined || body.enabled !== undefined;
          Object.assign(a.item, { name, schedule, ...(body.agent ? { agent: body.agent } : {}), ...(body.model ? { model: body.model } : {}), ...(body.threadMode ? { threadMode: body.threadMode } : {}), ...(body.enabled !== undefined ? { enabled: body.enabled } : {}) });
          if (changed) a.item.nextRunAt = a.item.enabled ? nextRun(a.item.schedule) : null;
          const c = card(id);
          if (c && body.name) c.title = name;
          emit();
          return send(res, 200, detail(a)), true;
        } catch (err) {
          return send(res, 400, { error: err.message }), true;
        }
      }
      if (req.method === 'DELETE' && !action) {
        if (running) return send(res, 409, { error: 'automation running' }), true;
        autos.delete(id);
        // its session card leaves with it (the server's deletedAutomations)
        const list = cards();
        const at = list.findIndex((c) => c.id === `routine-${id}`);
        if (at >= 0) list.splice(at, 1);
        emit();
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method === 'POST' && action === 'pause') {
        Object.assign(a.item, { enabled: false, pausedReason: 'Pausada por el usuario', nextRunAt: null });
        return send(res, 200, detail(a)), true;
      }
      if (req.method === 'POST' && action === 'resume') {
        Object.assign(a.item, { enabled: true, pausedReason: undefined, consecutiveFailures: 0, nextRunAt: nextRun(a.item.schedule) });
        return send(res, 200, detail(a)), true;
      }
      if (req.method === 'POST' && action === 'run') {
        if (running) return send(res, 409, { error: 'automation already running' }), true;
        const run = { n: (a.runs.at(-1)?.n ?? 0) + 1, trigger: 'manual', scheduledAt: null, startedAt: new Date().toISOString(), finishedAt: null, status: 'running', summary: '', result: '', threadId: null };
        a.runs.push(run);
        a.item.lastRun = run;
        const c = card(id);
        if (c) Object.assign(c, { runningSince: run.startedAt, turn: 'working', workActive: true });
        emit();
        const t = setTimeout(() => {
          timers.delete(t);
          if (autos.get(id) === a) finish(a);
        }, RUN_MS);
        t.unref?.();
        timers.add(t);
        return send(res, 200, detail(a)), true;
      }
      return false;
    },
    /** A result page `/pages/walk-…` an automation run points at is served like a migrated routine page. */
    knows: (url) => [...autos.values()].some((a) => a.runs.some((r) => r.result === url)),
  };
}
