import type { AccountsView, Card, ClosedQuestion, DeletedThread, GiveOption, HealthView, HostsView, InboxPlace, KeyName, ListMode, Lists, MoveAllRow, MoveResult, Options, Place, State, SwitchPreflight } from './types';
import type { ControlOp, ControlResult, ConversationFrame, ConversationPage, ConversationStatus, Expanded, SkillsPayload, TaskChunk, TasksPayload } from './chat/types';
import type { SendState } from './chat/outbox';
import { boardRoute, setPublicUrl, type Link } from './links';
import { m } from './messages';
import { setNamePrefixes } from './format';

export class ApiError extends Error {
  /** The server's short machine reason (`{ error }`), e.g. "has open questions"; `draft`: what the terminal's box
   * already holds, with a "draft in composer" refusal (round 4). */
  constructor(public status: number, public reason = '', public draft?: string) {
    super(`HTTP ${status}`);
  }
}
export interface DeviceView { id: string; name: string; platform: 'ios' | 'macos'; createdAt: string; lastSeenAt: string; push: boolean }
export const deviceApi = {
  list: () => request<{ devices: DeviceView[] }>('GET', '/api/devices'),
  pair: () => request<{ code: string; expiresAt: string; url: string }>('POST', '/api/devices/pair'),
  revoke: (id: string) => request<void>('DELETE', `/api/devices/${encodeURIComponent(id)}`),
};

let onUnauthorized: () => void = () => {};
const sessionIds = new Map<string, string>();
// A card without a session forgets its old identity, so a woken session never attaches with the one that ended.
function rememberSessions(state: State) {
  for (const card of state.cards) { if (card.sessionId) sessionIds.set(card.id, card.sessionId); else sessionIds.delete(card.id); }
  setPublicUrl(state.tool?.publicUrl);
  setNamePrefixes(state.boards, state.addon?.folders.flatMap((f) => f.prefixes) ?? []);
}
export function sessionIdFor(cardId: string) { return sessionIds.get(cardId); }
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

// Behind an access proxy an expired session does not answer 401: every call is redirected to a
// login page on another origin, which the browser reports as a plain network error. After three
// of those in a row while online, one probe that does not follow redirects tells the two apart.
let failures = 0;
let probing = false;
async function probeSession() {
  if (probing || ++failures < 3 || !navigator.onLine) return;
  failures = 0;
  probing = true;
  try {
    const res = await fetch('/api/me', { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
    if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) onUnauthorized();
  } catch {
    /* the server really is unreachable: the offline banner covers it */
  } finally {
    probing = false;
  }
}
async function call(path: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if ((err as Error | undefined)?.name !== 'AbortError') void probeSession();
    throw err;
  }
  failures = 0;
  return res;
}

async function request<T>(method: string, path: string, body?: unknown, raw?: { blob: Blob; headers: Record<string, string> }, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', signal };
  const cardId = path.match(/^\/api\/cards\/([^/]+)/)?.[1];
  if (raw) {
    init.body = raw.blob;
    init.headers = { 'Content-Type': raw.blob.type || 'application/octet-stream', ...raw.headers };
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  } else if (method !== 'GET' && method !== 'HEAD') {
    init.headers = { 'Content-Type': 'application/json' };
  }
  if (cardId && method !== 'GET' && method !== 'HEAD') {
    const sessionId = sessionIdFor(decodeURIComponent(cardId));
    if (sessionId) init.headers = { ...init.headers, 'X-Forja-Session-Id': sessionId };
  }
  const res = await call(path, init);
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401);
  }
  if (!res.ok) {
    const body = await res.json().then((b: { error?: unknown; draft?: unknown }) => b, () => null);
    throw new ApiError(res.status, typeof body?.error === 'string' ? body.error : '', typeof body?.draft === 'string' ? body.draft : undefined);
  }
  if (res.status === 204) return undefined as T;
  // some actions answer with an empty body
  const text = await res.text();
  const out = text ? JSON.parse(text) : undefined;
  // A card in an answer (wake, answer, message…) may carry a new session identity before the next state event does:
  // the terminal must attach with it, or the server refuses the old one (409).
  if (out && typeof out === 'object' && typeof out.id === 'string' && typeof out.sessionId === 'string') sessionIds.set(out.id, out.sessionId);
  return out as T;
}

const card = (id: string) => `/api/cards/${encodeURIComponent(id)}`;
// the colon in "x:<id>" stays literal: the server matches the raw path against /api/inbox/x:<id>/…

// ---------- uploads ----------

export const UPLOAD_MAX = 2 * 1024 ** 3;
const UPLOAD_PARALLEL = 4;
const UPLOAD_TRIES = 4;
/** One page route's result (docs/ref-api.md §4): `reason` when that question was not answered. */
export interface PageRouted { questionId: string; ok: boolean; reason?: string }
export interface UploadOptions { composeOnly?: boolean; onProgress?: (sent: number, total: number) => void; signal?: AbortSignal }
export interface UploadResult { path: string; uploadId: string; composed: boolean }
/** A file a stored page attached to its answer, uploaded on the question's own routes (docs/ref-api.md §4). */
export interface PageUpload { uploadId: string; label?: string }
const aborted = () => new DOMException('Aborted', 'AbortError');
/** One chunk through XMLHttpRequest, the one browser API that reports how much of a request body went out. */
function putChunk(path: string, cardId: string | undefined, blob: Blob, onSent: (bytes: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    const done = () => signal.removeEventListener('abort', abort);
    xhr.open('PUT', path);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    const sessionId = cardId && sessionIdFor(cardId);
    if (sessionId) xhr.setRequestHeader('X-Forja-Session-Id', sessionId);
    xhr.upload.onprogress = (e) => onSent(e.loaded);
    xhr.onload = () => {
      done();
      if (xhr.status >= 200 && xhr.status < 300) { failures = 0; return resolve(); }
      if (xhr.status === 401) onUnauthorized();
      let reason = '';
      try { reason = String(JSON.parse(xhr.responseText)?.error ?? ''); } catch { /* no JSON */ }
      reject(new ApiError(xhr.status, reason));
    };
    xhr.onerror = () => { done(); void probeSession(); reject(new ApiError(0, 'network')); };
    xhr.onabort = () => { done(); reject(aborted()); };
    xhr.send(blob);
  });
}
// a cut connection, a server restart or a busy proxy may pass; a refusal (gone, changed session, too big) will not
const retryable = (err: unknown) => err instanceof ApiError && (err.status === 0 || err.status === 408 || err.status === 429 || (err.status >= 500 && err.status !== 507));
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(aborted()); }, { once: true });
});
/** Announces the file on `route` (a card's uploads, with its session header, or a page question's), sends its chunks a
 * few at a time (each retried a few times), then finishes it. A failure or a cancel drops what the server kept. */
async function uploadTo<T>(route: string, cardId: string | undefined, file: Blob, start: Record<string, unknown>, { onProgress, signal }: UploadOptions): Promise<T> {
  if (file.size > UPLOAD_MAX) throw new ApiError(413, 'file too large');
  const own = new AbortController();
  const cancel = () => own.abort();
  if (signal?.aborted) throw aborted();
  signal?.addEventListener('abort', cancel, { once: true });
  let uploadId = '';
  let reported = 0;
  let trailing: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  try {
    const started = await request<{ uploadId: string; chunkSize: number }>('POST', route, { ...start, size: file.size }, undefined, own.signal);
    uploadId = started.uploadId;
    const count = Math.ceil(file.size / started.chunkSize);
    const sent = new Array<number>(count).fill(0);
    // at most five times a second (the bar redraws its whole view), the last change always shown, and at once when a
    // chunk is done
    const emit = () => {
      trailing = undefined;
      reported = performance.now();
      onProgress?.(sent.reduce((a, b) => a + b, 0), file.size);
    };
    const report = (now = false) => {
      if (finished) return;
      const wait = 200 - (performance.now() - reported);
      if (now || wait <= 0) {
        clearTimeout(trailing);
        emit();
      } else trailing ??= setTimeout(emit, wait);
    };
    report(true);
    let next = 0;
    const worker = async () => {
      while (next < count) {
        const index = next++;
        const offset = index * started.chunkSize;
        const blob = file.slice(offset, offset + started.chunkSize);
        for (let attempt = 1; ; attempt++) {
          try {
            await putChunk(`${route}/${encodeURIComponent(uploadId)}?offset=${offset}`, cardId, blob, (bytes) => { sent[index] = bytes; report(); }, own.signal);
            sent[index] = blob.size;
            report(true);
            break;
          } catch (err) {
            sent[index] = 0;
            report(true);
            if (own.signal.aborted || attempt >= UPLOAD_TRIES || !retryable(err)) throw err;
            await pause(500 * 2 ** (attempt - 1), own.signal);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_PARALLEL, count) }, worker));
    return await request<T>('POST', `${route}/${encodeURIComponent(uploadId)}/finish`, {}, undefined, own.signal);
  } catch (err) {
    const wasCancelled = own.signal.aborted;
    own.abort();
    if (uploadId) void request('DELETE', `${route}/${encodeURIComponent(uploadId)}`).catch(() => {});
    throw wasCancelled && signal?.aborted ? aborted() : err;
  } finally {
    finished = true;
    clearTimeout(trailing);
    signal?.removeEventListener('abort', cancel);
  }
}
const uploadFile = (cardId: string, file: File, options: UploadOptions) =>
  uploadTo<UploadResult>(`${card(cardId)}/uploads`, cardId, file, { name: file.name || 'archivo', composeOnly: options.composeOnly ?? false }, options);
const pageUploads = (questionId: string) => `/api/pages/${encodeURIComponent(questionId)}/uploads`;

/**
 * A link a session made: a board route (`/#/pagina/<id>` in this tab, `/pages/<id>` as a page, links/boardRoute) as
 * such, any other absolute path through the card's file endpoint, an https URL as it is (both in a new tab).
 */
/** `owner`: the card, so a file it links to that cannot be shown says why (`fileProblems`); a bare id when only that is known. */
export function linkHref(owner: string | Pick<Card, 'id' | 'fileProblems'>, url: string): Link | null {
  const route = boardRoute(url);
  if (route) return route;
  const cardId = typeof owner === 'string' ? owner : owner.id;
  const problem = typeof owner === 'string' ? undefined : owner.fileProblems?.[url];
  if (url.startsWith('/')) return problem ? { href: '', newTab: false, problem: m.fileProblem[problem] } : { href: `${card(cardId)}/file?path=${encodeURIComponent(url)}`, newTab: true };
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol) ? { href: url, newTab: true } : null;
  } catch {
    return null;
  }
}

export const api = {
  state: async () => { const state = await request<State>('GET', '/api/state'); rememberSessions(state); return state; },
  options: () => request<Options>('GET', '/api/options'),
  /** The machines threads run on and the last one used (docs/ref-api.md "Multiple hosts"). */
  hosts: () => request<HostsView>('GET', '/api/hosts'),
  /** Sleeps the thread, copies its folder and conversation, wakes it on the other host; answers when it is over. */
  moveCard: (id: string, host: string) => request<MoveResult>('POST', `${card(id)}/move`, { host }),
  /** Every session of `from`, one by one; a working one gets its own failed result. */
  moveAll: (from: string, to: string) => request<{ results: MoveAllRow[] }>('POST', `/api/hosts/${encodeURIComponent(from)}/move-all`, { to }),
  me: () => request<{ email: string }>('GET', '/api/me'),
  /** Iteración 15: Subswitch's accounts (read only, emails masked) and Forge's own health counters. */
  accounts: () => request<AccountsView>('GET', '/api/accounts'),
  health: () => request<HealthView>('GET', '/api/health'),
  /** Iteración 15: the owner opened a Terminal (counted, never gates anything). */
  terminalOpen: (cardId: string) => request<{ ok: true }>('POST', '/api/metrics/terminal-open', { cardId }),
  // Iteration 7: board and column are derived (the server answers 400 "derived board"). Iteración 15: `pinned` and
  // `name` are the owner's (an empty or null name clears it).
  /** `provisional`: a new session's first-words title, set only while the owner has not named it (P04/P05). */
  patchCard: (id: string, patch: { work?: string; touches?: string[]; title?: string; pinned?: boolean; name?: string | null; provisional?: boolean }) =>
    request<Card>('PATCH', card(id), patch),
  createNote: (body: { title: string; work?: string; board?: string }) => request<Card>('POST', '/api/cards', body),
  deleteNote: (id: string) => request<void>('DELETE', card(id)),
  /** `sendNow`: an Escape that only lets a queued message be read (Enviar ya): not a stop. */
  key: (id: string, key: KeyName, sendNow = false) => request<{ ok: true }>('POST', `${card(id)}/key`, sendNow ? { key, sendNow: true } : { key }),
  answer: (id: string, questionId: string, text: string, affirm = false) => request<Card>('POST', `${card(id)}/answer`, { questionId, text, affirm }),
  close: (c: Card, force = false) => request<Card>('POST', `${card(c.id)}/close`, { sessionId: c.sessionId, sessionCreated: c.sessionCreated, force }),
  reopen: (id: string) => request<Card>('POST', `${card(id)}/reopen`, {}),
  /** Iteración 16: a thread's place in the list (dropping in Fijados pins it, in its folder unpins it). */
  place: (id: string, place: Place) => request<Card>('POST', `${card(id)}/place`, place),
  listMode: (list: string, mode: ListMode, shown?: string[]) => request<Lists>('POST', `/api/lists/${encodeURIComponent(list)}/mode`, { mode, ...(shown ? { shown } : {}) }),
  /** Increment 5: the same thread on another agent (409/502 with a plain reason when it cannot now). */
  harness: (id: string, agent: string, model: string) => request<Card>('POST', `${card(id)}/harness`, { agent, model }),
  /** Owner 2026-11-13: what a switch would stop before it is asked (its turn, which background jobs end). */
  switchPreflight: (id: string, to: string, model: string) => request<SwitchPreflight>('GET', `${card(id)}/switch/preflight?to=${encodeURIComponent(to)}&model=${encodeURIComponent(model)}`),
  /** Iteration 10: Cerrar ends the session's CLI and archives the card; 409 `working` unless `force`. */
  end: (c: Card, force = false) => request<Card>('POST', `${card(c.id)}/end`, { sessionId: c.sessionId, sessionCreated: c.sessionCreated, force }),
  /** Borrar: the thread leaves every list and is kept 30 days (`deleted`, `restore`). */
  remove: (c: Card, force = false) => request<void>('DELETE', card(c.id), c.kind === 'session' ? { sessionId: c.sessionId, sessionCreated: c.sessionCreated, force } : {}),
  /** (one that hangs is given up, so the next one can go) */
  deleted: () => request<{ items: DeletedThread[] }>('GET', '/api/deleted', undefined, undefined, AbortSignal.timeout(15000)),
  restore: (id: string) => request<Card>('POST', `${card(id)}/restore`, {}),
  /** Its dot shows until he opens it (`seen`). */
  unread: (id: string) => request<unknown>('POST', `${card(id)}/unread`, {}),
  /** Iteration 7: the owner opened the card (clears its dot unless a question or a customer waits). */
  seen: (id: string) => request<{ ok: true }>('POST', `${card(id)}/seen`, {}),
  /** Starts the card's session again; 409 when it is running, 404 when it cannot be woken. */
  /** `ready`: answers once the session takes input (the composer of a sleeping card sends right after). */
  wake: (id: string, ready = false) => request<Card>('POST', `${card(id)}/wake`, ready ? { ready: true } : {}),
  /** The last screen the board saw for the session, kept after it closed. */
  screen: (id: string) => request<{ text: string; at: string | null }>('GET', `${card(id)}/screen`),
  /** Saves the file next to the session (in chunks, docs/ref-api.md §6) and types its path into the pane (no Enter), or
   * with `composeOnly` types nothing: its `uploadId` goes with the text in one guarded `/send`. */
  upload: (id: string, file: File, options: UploadOptions = {}) => uploadFile(id, file, options),
  /** Iteration 8: writes to the session without closing any question; the card shows "Pensando…" until it answers. */
  /** A message a switch gave back: `send` goes with its own key, so twice is once; `again`, one that may have arrived. */
  held: (id: string, line: string, action: 'send' | 'discard', again = false) => request<{ ok: true }>('POST', `${card(id)}/held`, { id: line, action, ...(again ? { again } : {}) }),
  message: (id: string, text: string) => request<unknown>('POST', `${card(id)}/message`, { text }),
  /** "Ya no aplica": closes a question without sending anything to the session. */
  // the colon of an outside ask ("x:<id>") stays literal: the server matches /api/questions/[\w:-]+/dismiss
  dismissQuestion: (questionId: string) => request<unknown>('POST', `/api/questions/${encodeURIComponent(questionId).replace(/%3A/gi, ':')}/dismiss`, {}),
  /** Iteration 13: "Cerradas sin ti" and its Reabrir. */
  closedQuestions: () => request<{ items: ClosedQuestion[] }>('GET', '/api/questions/closed'),
  reopenQuestion: (questionId: string) => request<unknown>('POST', `/api/questions/${encodeURIComponent(questionId).replace(/%3A/gi, ':')}/reopen`, {}),
  answerQuestion: (questionId: string, text: string) => request<unknown>('POST', `/api/questions/${encodeURIComponent(questionId).replace(/%3A/gi, ':')}/answer`, { text }),
  /** Contract §2: an answer from the question card (options, words or both), held for its Undo window; the reply
   * carries `pendingAnswer` (on the question, or alone). */
  answerCard: (questionId: string, body: { optionIds?: string[]; text?: string; message?: string[] }) => request<unknown>('POST', `/api/questions/${encodeURIComponent(questionId).replace(/%3A/gi, ':')}/answer`, body),
  /** Contract §2: takes a held answer back inside its window; the question is open again. */
  undoAnswer: (questionId: string) => request<unknown>('POST', `/api/questions/${encodeURIComponent(questionId).replace(/%3A/gi, ':')}/undo`, {}),
  /** A stored page's answer, relayed by the board from the page's postMessage (the page itself runs sandboxed). */
  /** `routes` (from the page) answer other sessions' open questions in the same call; the reply says which went through.
   * `uploads` (the page's files, already uploaded with `pageUpload`) go with the answer, in order. */
  answerPage: (questionId: string, text: string, routes?: unknown[], uploads?: PageUpload[]) =>
    request<{ ok: true; routed?: PageRouted[] }>('POST', `/api/pages/${encodeURIComponent(questionId)}/answers`, { text, ...(routes ? { routes } : {}), ...(uploads?.length ? { uploads } : {}) }),
  /** One file a stored page attached to its answer, on the question's own routes (same chunks as `upload`; no pane). */
  pageUpload: (questionId: string, file: Blob, options: Omit<UploadOptions, 'composeOnly'> = {}) =>
    uploadTo<{ path: string; uploadId: string }>(pageUploads(questionId), undefined, file, { name: file instanceof File && file.name ? file.name : 'archivo' }, options),
  /** Drops a page file that will not be sent (its answer failed); unknown ids are fine. */
  cancelPageUpload: (questionId: string, uploadId: string) => request<void>('DELETE', `${pageUploads(questionId)}/${encodeURIComponent(uploadId)}`),
  /** A migrated walk page autosaves drafts: stored with the page, the question stays open (docs/ref-api.md §4). */
  pageDraft: (questionId: string, text: string) => request<unknown>('POST', `/api/pages/${encodeURIComponent(questionId)}/draft`, { text }),
  /** What the page saved so far (its last draft); the board's own "Enviar respuestas" sends it as the answer. */
  pageSaved: (questionId: string) => request<unknown>('GET', `/api/pages/${encodeURIComponent(questionId)}/saved-answers`),
  /** Gives a note's brief to an existing session as a message; the note is archived. */
  give: (noteId: string, cardId: string) => request<unknown>('POST', `${card(noteId)}/give`, { cardId }),
  giveOptions: async (noteId: string): Promise<GiveOption[]> => {
    const out = await request<GiveOption[] | { options: GiveOption[] }>('GET', `${card(noteId)}/give-options`);
    return Array.isArray(out) ? out : (out?.options ?? []);
  },
  /** An outside question with no card (it has no session to write to). */
  /** Para ti: the owner moves items (or gives them back to the computed order); answers with the new order. */
  placeInbox: (place: InboxPlace, shown: string[]) => request<Pick<State, 'inbox' | 'inboxQuestionOrder'>>('POST', '/api/inbox/place', { ...place, shown }),
  dismissMany: (ids: string[]) => request<unknown>('POST', '/api/inbox/dismiss', { ids }),
  /** `transport: "protocol"` (docs/ref-api.md "Protocol sessions"): only when the owner turned on Texto en vivo.
   * `uploadIds`: the first message's files, already saved with `newUpload`, in the order he attached them. */
  createSession: (body: { name: string; task: string; agent: string; model: string; account: string; board: string; fromNote?: string; transport?: 'protocol'; uploadIds?: string[]; host?: string }) =>
    request<Card>('POST', '/api/sessions', body),
  /** A file for a session that does not exist yet (a new chat's first message; same chunks as `upload`, no pane). */
  newUpload: (file: File, options: Omit<UploadOptions, 'composeOnly'> = {}) =>
    uploadTo<{ path: string; uploadId: string }>('/api/uploads', undefined, file, { name: file.name || 'archivo' }, options),
  /** Dictation (docs/ref-api.md): the recording as raw bytes; the thread's name is the vocabulary hint. */
  dictate: (audio: Blob, seconds: number, prompt: string, peakDb?: number) =>
    request<{ text: string; seconds: number | null; language: string | null }>('POST', `/api/dictation${prompt ? `?prompt=${encodeURIComponent(prompt.slice(0, 400))}` : ''}`, undefined, {
      blob: audio,
      headers: {
        'X-Audio-Seconds': String(Math.max(0, Math.round(seconds * 10) / 10)),
        ...(peakDb !== undefined && Number.isFinite(peakDb) ? { 'X-Audio-Peak-Db': String(Math.round(peakDb * 10) / 10) } : {}),
      },
    }),
  pushKey: () => request<{ publicKey: string }>('GET', '/api/push/key'),
  pushSubscribe: (subscription: PushSubscriptionJSON) => request<void>('POST', '/api/push/subscribe', subscription),
  pushUnsubscribe: (endpoint: string) => request<void>('POST', '/api/push/unsubscribe', { endpoint }),
  pushTest: () => request<void>('POST', '/api/push/test', {}),
  /** Types the text into the pane as if typed there, then Enter (bracketed paste through the server's pane queue). */
  send: (id: string, text: string) => request<{ ok: true }>('POST', `${card(id)}/send`, { text }),
  /** Iteration 9, the composer: the uploads' paths, the text and Enter in one step, refused (409) while the pane shows a
   * dialog (Enter would pick one of its options). */
  /** `replaceDraft`: the owner chose to empty the terminal's box first (iteración 16); never sent on its own. */
  /** `idempotencyKey`: the message's own key (chat/outbox.ts); the server delivers it once however often it is sent. */
  compose: (id: string, text: string, uploadIds: string[], idempotencyKey: string, replaceDraft = false) => request<{ ok: true }>('POST', `${card(id)}/send`, { text, idempotencyKey, ...(uploadIds.length ? { uploadIds } : {}), requireComposer: true, ...(replaceDraft ? { replaceDraft: true } : {}) }),
  /** What became of the send with this key (docs/ref-api.md, "Retrying a send"); gives up after a few seconds. */
  sent: (id: string, key: string) => request<SendState>('GET', `${card(id)}/sends/${encodeURIComponent(key)}`, undefined, undefined, AbortSignal.timeout(5000)),
  /** Iteration 9: the card's own Conversación switch (owner only; 409 while the server's general switch is off). */
  /** Iteration 9: one page of the conversation, newest first page when `before` is empty (docs/ref-api.md). */
  conversation: (id: string, before: string | null, limit: number, signal?: AbortSignal) =>
    request<ConversationPage>('GET', `${card(id)}/conversation?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`, undefined, undefined, signal),
  // Parity contract (parity/report.md §3): what the terminal shows around the conversation.
  conversationStatus: (id: string, signal?: AbortSignal) => request<ConversationStatus>('GET', `${card(id)}/conversation/status`, undefined, undefined, signal),
  /** The session's real skills for the composer's "/" menu (`insert` is the exact text for that agent). */
  conversationSkills: (id: string, signal?: AbortSignal) => request<SkillsPayload>('GET', `${card(id)}/conversation/skills`, undefined, undefined, signal),
  conversationTasks: (id: string, signal?: AbortSignal, page = 0) => request<TasksPayload>('GET', `${card(id)}/conversation/tasks${page ? `?page=${page}` : ''}`, undefined, undefined, signal),
  /** One task's detail: `after` for what is new since that cursor, `before` for the page of older events. */
  conversationTask: (id: string, taskId: string, after: string | null, signal?: AbortSignal, before?: string | null) =>
    request<TaskChunk>('GET', `${card(id)}/conversation/tasks/${encodeURIComponent(taskId)}?limitBytes=32768${after ? `&after=${encodeURIComponent(after)}` : ''}${before ? `&before=${encodeURIComponent(before)}` : ''}`, undefined, undefined, signal),
  expand: (id: string, eventId: string) => request<Expanded>('GET', `${card(id)}/conversation/${encodeURIComponent(eventId)}/expand`),
  /** `sendNow: true`: Enviar ya (the interrupt only lets the queued message be read; the server records no stop). */
  control: (id: string, body: { op: ControlOp; value?: string; expectedSessionId: string | null; expectedScreenNonce: string | null; sendNow?: boolean }) =>
    request<ControlResult>('POST', `${card(id)}/conversation/control`, body),
  /** The 10 points, 4: ends one verified-live background shell or monitor of the session; 409 when it is not running. */
  stopTask: (id: string, taskId: string) => request<{ ok: boolean; status?: string }>('POST', `${card(id)}/conversation/tasks/${encodeURIComponent(taskId)}/stop`),
};

/** Reads one SSE response: every complete frame goes to `onFrame`, every chunk (heartbeats too) to `onAlive`. */
async function readStream(res: Response, onFrame: (event: string, data: string) => void, onAlive: () => void): Promise<void> {
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401);
  }
  if (!res.ok || !res.body) throw new ApiError(res.status);
  onAlive();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    onAlive();
    buffer += decoder.decode(value, { stream: true });
    for (let end = buffer.search(/\r?\n\r?\n/); end >= 0; end = buffer.search(/\r?\n\r?\n/)) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '');
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) onFrame(event, data.join('\n'));
    }
  }
}

/**
 * GET /api/events as a stream. `onAlive` fires on every chunk, heartbeat comments included,
 * so the caller can tell a quiet stream from a dead one. Resolves when the server ends it.
 */
export async function events(signal: AbortSignal, onState: (state: State) => void, onAlive: () => void): Promise<void> {
  const res = await call('/api/events', { headers: { Accept: 'text/event-stream' }, credentials: 'same-origin', cache: 'no-store', signal });
  await readStream(res, (event, data) => {
    if (event !== 'state') return;
    const state = JSON.parse(data) as State;
    rememberSessions(state);
    onState(state);
  }, onAlive);
}

/**
 * Iteration 9: GET /api/events?conversation=<card> — the card's new and updated conversation blocks (replace by id)
 * and the in-progress text. `onOpen` fires once the server answered: from then on nothing written is missed, so the
 * caller fetches the newest page after it. Rejects with ApiError(409) when the card has no conversation.
 */
export interface ConversationHandlers {
  /** The server answered: from then on nothing written is missed, so the caller reads the newest page after it. */
  open: () => void;
  frame: (frame: ConversationFrame) => void;
  /** `conversation-reset`: what is on screen no longer matches (another transcript, or a cursor out of the window). */
  reset?: () => void;
  status?: (status: ConversationStatus) => void;
  tasks?: (tasks: TasksPayload) => void;
  task?: (chunk: TaskChunk) => void;
  /** Protocol sessions: `conversation-delta` (partial text of one event, docs/ref-api.md "Protocol sessions"). */
  delta?: (delta: { eventId: string; seq: number; k: string; append: string }) => void;
  alive: () => void;
}

/**
 * Iteration 9: GET /api/events?conversation=<card> — the card's new and updated conversation blocks (replace by id),
 * the in-progress text, and (parity contract) its status, tasks and the output of a watched task.
 * Rejects with ApiError(409) when the card has no conversation.
 */
export async function conversationEvents(cardId: string, signal: AbortSignal, on: ConversationHandlers, task?: string | null): Promise<void> {
  // only=conversation: this stream needs no board state (the main stream has it); task: the open task detail's chunks.
  // A server without either ignores the parameter.
  const res = await call(`/api/events?conversation=${encodeURIComponent(cardId)}&only=conversation${task ? `&task=${encodeURIComponent(task)}` : ''}`, { headers: { Accept: 'text/event-stream' }, credentials: 'same-origin', cache: 'no-store', signal });
  if (res.ok) on.open();
  await readStream(res, (event, data) => {
    if (!event.startsWith('conversation')) return;
    const value = JSON.parse(data) as { cardId?: string };
    if (value.cardId !== undefined && value.cardId !== cardId) return;
    if (event === 'conversation') on.frame(value as ConversationFrame);
    else if (event === 'conversation-reset') on.reset?.();
    else if (event === 'conversation-status') on.status?.(value as ConversationStatus);
    else if (event === 'conversation-tasks') on.tasks?.(value as TasksPayload);
    else if (event === 'conversation-task') on.task?.(value as TaskChunk);
    else if (event === 'conversation-delta') on.delta?.(value as { eventId: string; seq: number; k: string; append: string });
  }, on.alive);
}
