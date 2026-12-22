// The maqueta's API: the same exports as ../api.ts, answered in the browser by the shared mock engine
// (sample/engine.mjs) over data generated at build time (maqueta-seed.json). Nothing leaves the page.
import { createEngine, type Engine, type Result } from '../../sample/engine.mjs';
import type { AccountsView, Card, DeletedThread, GiveOption, HealthView, HostsView, InboxItem, InboxPlace, KeyName, MoveAllRow, MoveResult, ListMode, Lists, Options, Place, State } from '../types';
import type { ConversationHandlers, PageRouted, PageUpload } from '../api';
import { boardRoute, type Link } from '../links';
import type { ControlOp, ControlResult, ConversationPage, ConversationStatus, Expanded, TaskChunk, TasksPayload } from '../chat/types';

type PageRoute = { questionId: string; text: string };

export class ApiError extends Error {
  constructor(public status: number, public reason = '') {
    super(`HTTP ${status}`);
  }
}

export const UPLOAD_MAX = 2 * 1024 ** 3;
// a page's finished attachments waiting for its answer (uploadId → {question, path}), as the server keeps them
const pageFiles = new Map<string, { question: string; path: string }>();
let pageFileSeq = 0;

export function setUnauthorizedHandler(_fn: () => void) {}
export function sessionIdFor(_cardId: string): string | undefined {
  return undefined;
}
/** A link a session made: a board page route as such, https as it is; local files do not exist in the maqueta. */
export function linkHref(_owner: string | { id: string }, url: string): Link | null {
  const route = boardRoute(url);
  if (route) return route.newTab ? null : route;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol) ? { href: url, newTab: true } : null;
  } catch {
    return null;
  }
}

interface Seed {
  now: string;
  boards: State['boards'];
  cards: Card[];
  external: unknown[];
  others: State['others'];
  tool: State['tool'];
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
/** The snapshot was taken earlier today: every time in it moves forward so "hace 3 h" still reads true. */
function shift<T>(value: T, by: number): T {
  if (typeof value === 'string') return (ISO.test(value) ? new Date(Date.parse(value) + by).toISOString() : value) as T;
  if (Array.isArray(value)) return value.map((v) => shift(v, by)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shift(v, by)])) as T;
  return value;
}

const listeners = new Set<() => void>();
let extra: { others: State['others']; tool: State['tool'] } = { others: [], tool: { name: 'Forge' } };
let booted: Promise<Engine> | null = null;
function boot(): Promise<Engine> {
  booted ??= fetch(`${import.meta.env.BASE_URL}maqueta-seed.json`, { cache: 'no-store' })
    .then((r) => {
      if (!r.ok) throw new ApiError(r.status);
      return r.json() as Promise<Seed>;
    })
    .then((raw) => {
      const seed = shift(raw, Date.now() - Date.parse(raw.now));
      extra = { others: seed.others, tool: seed.tool };
      examplePending(seed);
      return createEngine({ boards: seed.boards, cards: seed.cards, external: seed.external, replyMs: 3000, onChange: () => listeners.forEach((fn) => fn()) });
    });
  return booted;
}
/**
 * Iteration 11: a snapshot taken before the server kept `pending` shows none; two program cards get approved work they
 * still owe, one of them atorada (its session is gone), so "Pendiente aprobado" and "Atorados" can be seen.
 */
function examplePending(seed: Seed) {
  if (seed.cards.some((c) => c.pending?.length)) return;
  const board = seed.boards.find((b) => !b.customers && !b.routines)?.id;
  const sessions = seed.cards.filter((c) => c.kind === 'session' && c.board === board && !c.closedAt);
  const ago = (h: number) => new Date(Date.now() - h * 3600000).toISOString();
  const gone = sessions.find((c) => !c.session && !c.questions?.length);
  const working = sessions.find((c) => c.session && c.turn === 'working');
  if (gone) gone.pending = [{ noteId: 'maqueta-nota-1', title: 'Terminar lo que quedó aprobado', at: ago(6), by: 'owner' }];
  if (working) working.pending = [{ noteId: 'maqueta-nota-2', title: 'Agregar la prueba que faltó', at: ago(1), by: 'owner' }];
}
const snapshot = (e: Engine) => e.state(extra) as State;
const changed = () => listeners.forEach((fn) => fn());
function ok(r: Result): Card {
  if (r.status !== 200) throw new ApiError(r.status, r.error);
  return r.card as Card;
}
async function card(id: string): Promise<{ e: Engine; c: Card & Record<string, unknown> }> {
  const e = await boot();
  const c = e.find(id);
  if (!c) throw new ApiError(404);
  return { e, c };
}
const nowIso = () => new Date().toISOString();

export const api = {
  // one machine: nothing about hosts shows
  hosts: async (): Promise<HostsView> => ({ hosts: [], default: 'local' }),
  moveCard: async (_id: string, _host: string): Promise<MoveResult> => {
    throw new ApiError(404);
  },
  moveAll: async (_from: string, _to: string): Promise<{ results: MoveAllRow[] }> => {
    throw new ApiError(404);
  },
  state: async () => snapshot(await boot()),
  options: async (): Promise<Options> => ({
    agents: [
      { id: 'claude', label: 'Claude Code', models: ['claude-opus-5-5', 'claude-sonnet-5-5'], accounts: [1, 2, 3].map((n) => ({ id: `claude-${n}`, label: `cuenta ${n}` })) },
      { id: 'codex', label: 'Codex', models: ['gpt-6-sol', 'gpt-6-astra'], accounts: [1, 2].map((n) => ({ id: `codex-${n}`, label: `cuenta ${n}` })) },
    ],
    boards: (await boot()).state().boards.filter((b: State['boards'][number]) => !b.routines).map((b: State['boards'][number]) => ({ id: b.id, name: b.name })),
  }),
  me: async () => ({ email: 'maqueta@example.test' }),
  accounts: async (): Promise<AccountsView> => ({ observedAt: null, providers: [], autoResumes: 0 }),
  health: async (): Promise<HealthView> => ({ state: { checkedAt: null, mismatches24h: 0 }, terminal: { opens7d: 0 } }),
  terminalOpen: async (_cardId: string) => ({ ok: true as const }),
  patchCard: async (id: string, patch: { work?: string; touches?: string[]; title?: string; pinned?: boolean; name?: string | null }) => {
    const { e, c } = await card(id);
    if (typeof patch.pinned === 'boolean' && patch.pinned !== !!c.pinned) e.pinOrder(c, patch.pinned);
    Object.assign(c, patch);
    e.touch(c);
    changed();
    return e.out(c) as Card;
  },
  createNote: async (body: { title: string; work?: string; board?: string }) => {
    const e = await boot();
    const c = { id: `note-${Date.now()}`, kind: 'note', session: null, board: body.board || 'programas', column: 0, title: body.title, work: body.work || '', brief: body.work || body.title, touches: [], crosses: [], requestedBy: null, agent: null, model: null, account: null, agentState: null, need: null, needReason: '', createdBy: 'owner', createdAt: nowIso(), since: nowIso(), seenAt: nowIso(), activityAt: null, size: null, updatedAt: nowIso(), turn: 'rest', why: null, line: '' };
    e.cards.push(c);
    changed();
    return e.out(c) as Card;
  },
  deleteNote: async (id: string) => {
    const { e, c } = await card(id);
    e.cards.splice(e.cards.indexOf(c), 1);
    changed();
  },
  key: async (_id: string, _key: KeyName) => ({ ok: true as const }),
  answer: async (id: string, questionId: string, text: string, _affirm = false) => ok((await boot()).answer(id, questionId, text)),
  close: async (id: string) => {
    const { e, c } = await card(id);
    c.closedAt = nowIso();
    changed();
    return e.out(c) as Card;
  },
  reopen: async (id: string) => {
    const { e, c } = await card(id);
    Object.assign(c, { closedAt: null, since: nowIso(), seenAt: nowIso() });
    changed();
    return e.out(c) as Card;
  },
  seen: async (id: string) => {
    (await boot()).seen(id);
    return { ok: true as const };
  },
  // Iteration 10: the same engine as the mock API (iteration 11: nothing is dropped on Trabajando).
  end: async (id: string, force = false) => ok((await boot()).end(id, force)),
  remove: async (id: string) => {
    const r = (await boot()).remove(id);
    if (r.status !== 204) throw new ApiError(r.status, r.error);
  },
  deleted: async () => ({ items: (await boot()).deletedList() as DeletedThread[] }),
  restore: async (id: string) => ok((await boot()).restore(id)),
  unread: async (id: string) => {
    (await boot()).unread(id);
    return { ok: true as const };
  },
  // Iteración 16: the same engine as the mock API
  place: async (id: string, place: Place) => {
    const r = (await boot()).place(id, place);
    if (r.status !== 200) throw new ApiError(r.status, r.error);
    return r.card as Card;
  },
  listMode: async (list: string, mode: ListMode, shown?: string[]) => {
    const r = (await boot()).listMode(list, mode, shown);
    if (r.status !== 200) throw new ApiError(r.status, r.error);
    return r.lists as Lists;
  },
  // Increment 5: the maqueta switches in place (no pane, no handoff)
  harness: async (id: string, agent: string, model: string) => {
    const { e, c } = await card(id);
    Object.assign(c, { agent, model, limit: null });
    e.touch(c);
    changed();
    return e.out(c) as Card;
  },
  wake: async (id: string) => {
    const { e, c } = await card(id);
    if (!c.canWake) throw new ApiError(404);
    setTimeout(() => {
      Object.assign(c, { session: c.id, sessionId: `$m${c.id.length}`, size: { cols: 120, rows: 40 }, agentState: 'busy', turn: 'working', why: null, line: '', since: nowIso(), canWake: false, asleep: false, closedAt: null });
      e.touch(c);
      changed();
    }, 1200);
    return e.out(c) as Card;
  },
  screen: async (id: string) => {
    const { c } = await card(id);
    const said = String(c.lastSaid || c.line || '');
    return { text: `${fakeScreen(String(c.title))}\n● ${said}\n\n❯ `, at: (c.activityAt as string | null) ?? null };
  },
  upload: async (_id: string, file: File) => ({ path: `/maqueta/${file.name}` }),
  message: async (id: string, text: string) => ok((await boot()).message(id, text)),
  dismissQuestion: async (questionId: string) => {
    const r = (await boot()).dismissQuestion(questionId);
    if (r.status !== 200) throw new ApiError(r.status);
    return { ok: true };
  },
  answerPage: async (questionId: string, text: string, routes?: unknown[], uploads?: PageUpload[]) => {
    const engine = await boot();
    const said = uploads?.length ? engine.attachments(questionId, text, uploads, pageFiles) : text;
    if (said === null) throw new ApiError(400, 'bad uploads');
    const r = engine.pageAnswer(questionId, said);
    if (r.status !== 200) throw new ApiError(r.status);
    for (const u of uploads ?? []) pageFiles.delete(u.uploadId);
    if (!routes) return { ok: true as const };
    const valid = routes.length <= 40 && routes.every((x) => !!x && typeof x === 'object' && typeof (x as PageRoute).questionId === 'string' && typeof (x as PageRoute).text === 'string' && (x as PageRoute).text.length <= 2000);
    const routed: PageRouted[] = (valid ? (routes as PageRoute[]) : []).map(({ questionId: id, text: said }) => (engine.pageAnswer(id, said).status === 200 ? { questionId: id, ok: true } : { questionId: id, ok: false, reason: 'unknown' }));
    return { ok: true as const, routed };
  },
  /** A page's attachment stays in the browser: only its id and a stand-in path, kept for that page's answer. */
  pageUpload: async (questionId: string, file: Blob, { onProgress }: { onProgress?: (sent: number, total: number) => void; signal?: AbortSignal } = {}) => {
    if (!(await boot()).openPage(questionId)) throw new ApiError(404, 'page not found');
    if (file.size > UPLOAD_MAX) throw new ApiError(413, 'file too large');
    const uploadId = `pg-${++pageFileSeq}`;
    const path = `/maqueta/${uploadId}-${file instanceof File && file.name ? file.name : 'archivo'}`;
    pageFiles.set(uploadId, { question: questionId, path });
    onProgress?.(file.size, file.size);
    return { path, uploadId };
  },
  cancelPageUpload: async (questionId: string, uploadId: string) => {
    if (pageFiles.get(uploadId)?.question === questionId) pageFiles.delete(uploadId);
  },
  // the maqueta serves no migrated walk page: no drafts to keep
  pageDraft: async (_questionId: string, _text: string) => ({ ok: true }),
  pageSaved: async (_questionId: string): Promise<unknown> => ({}),
  give: async (noteId: string, cardId: string) => {
    const r = (await boot()).give(noteId, cardId);
    if (r.status !== 200) throw new ApiError(r.status);
    return { ok: true };
  },
  giveOptions: async (noteId: string): Promise<GiveOption[]> => {
    const r = (await boot()).giveOptions(noteId);
    if (r.status !== 200) throw new ApiError(r.status);
    return r.options ?? [];
  },
  answerExternal: async (id: string, text: string) => {
    const r = (await boot()).answerOutside(id, text);
    if (r.status !== 200) throw new ApiError(r.status);
    return { ok: true };
  },
  placeInbox: async (place: InboxPlace, shown: string[]) => {
    const r = (await boot()).placeInbox({ ...place, shown });
    if (r.status !== 200) throw new ApiError(r.status, r.error);
    return { inbox: r.inbox as InboxItem[], inboxQuestionOrder: r.inboxQuestionOrder };
  },
  dismissMany: async (ids: string[]) => {
    const e = await boot();
    for (const id of ids) e.dismissed.add(id);
    changed();
    return { ok: true };
  },
  createSession: async (body: { name: string; task: string; agent: string; model: string; account: string; board: string; fromNote?: string }) => {
    const e = await boot();
    const name = body.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    if (!name) throw new ApiError(400);
    if (e.find(name)) throw new ApiError(409);
    const note = body.fromNote ? e.find(body.fromNote) : undefined;
    if (note) e.cards.splice(e.cards.indexOf(note), 1);
    const c: Record<string, unknown> = { id: name, kind: 'session', session: name, sessionId: `$n${name.length}`, board: body.board, column: 0, title: name, work: body.task.split('\n')[0].slice(0, 120), touches: [], crosses: [], requestedBy: null, agent: body.agent, model: body.model, account: body.account, agentState: 'busy', need: null, needReason: '', questions: [], thread: [], activityAt: nowIso(), size: { cols: 120, rows: 40 }, updatedAt: nowIso(), turn: 'working', why: null, line: '', since: nowIso() };
    // the note started in it is approved work this card owes (iteration 11)
    if (note) e.addPending(c, note);
    e.cards.push(c);
    changed();
    return e.out(c) as Card;
  },
  pushKey: async (): Promise<{ publicKey: string }> => {
    throw new ApiError(404);
  },
  pushSubscribe: async (_s: PushSubscriptionJSON) => {
    throw new ApiError(404);
  },
  pushUnsubscribe: async (_endpoint: string) => {},
  pushTest: async () => {
    throw new ApiError(404);
  },
  // Iteration 9: the maqueta's cards have no live conversation (its own chat view lives on branch `chat`); these
  // answer like a server whose general conversation switch is off, so the real view never opens here.
  send: async (_id: string, _text: string) => ({ ok: true as const }),
  conversation: async (_id: string, _before: string | null, _limit: number, _signal?: AbortSignal): Promise<ConversationPage> => {
    throw new ApiError(409);
  },
  conversationStatus: async (_id: string, _signal?: AbortSignal): Promise<ConversationStatus> => {
    throw new ApiError(404);
  },
  conversationTasks: async (_id: string, _signal?: AbortSignal): Promise<TasksPayload> => {
    throw new ApiError(404);
  },
  conversationTask: async (_id: string, _taskId: string, _after: string | null, _signal?: AbortSignal): Promise<TaskChunk> => {
    throw new ApiError(404);
  },
  expand: async (_id: string, _eventId: string): Promise<Expanded> => {
    throw new ApiError(404);
  },
  control: async (_id: string, _body: { op: ControlOp; value?: string; expectedSessionId: string | null; expectedScreenNonce: string | null }): Promise<ControlResult> => {
    throw new ApiError(404);
  },
};

/** Iteration 9: no conversation stream in the maqueta (its cards' switch is off). */
export async function conversationEvents(_cardId: string, _signal: AbortSignal, _on: ConversationHandlers, _task?: string | null): Promise<void> {
  throw new ApiError(409);
}

/** The state stream: the first state at once, then one on every change, until the page leaves. */
export async function events(signal: AbortSignal, onState: (state: State) => void, onAlive: () => void): Promise<void> {
  const e = await boot();
  onAlive();
  onState(snapshot(e));
  const push = () => onState(snapshot(e));
  listeners.add(push);
  const alive = window.setInterval(onAlive, 15000);
  await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  window.clearInterval(alive);
  listeners.delete(push);
}

export function fakeScreen(title: string): string {
  return [
    `❯ ${title}`,
    '',
    '● Leo el tablero antes de empezar.',
    '  Nadie más declaró estas partes.',
    '',
    '● Plan',
    '  1. Leer el flujo completo',
    '  2. Cambiar lo mínimo',
    '  3. Prueba que lo habría detectado',
    '',
    '● Bash(npm test)',
    '  ⎿  41 passed in 12.4s',
    '',
  ].join('\n');
}
