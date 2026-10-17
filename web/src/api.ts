import type { Card, GiveOption, KeyName, Options, State } from './types';

export class ApiError extends Error {
  constructor(public status: number) {
    super(`HTTP ${status}`);
  }
}

let onUnauthorized: () => void = () => {};
const sessionIds = new Map<string, string>();
// A card without a session forgets its old identity, so a woken session never attaches with the one that ended.
function rememberSessions(state: State) { for (const card of state.cards) { if (card.sessionId) sessionIds.set(card.id, card.sessionId); else sessionIds.delete(card.id); } }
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

async function request<T>(method: string, path: string, body?: unknown, raw?: { blob: Blob; headers: Record<string, string> }): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin' };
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
  if (!res.ok) throw new ApiError(res.status);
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

/** A link a session made: an https URL as it is, an absolute path through the card's file endpoint. */
export function linkHref(cardId: string, url: string): string | null {
  if (url.startsWith('/')) return `${card(cardId)}/file?path=${encodeURIComponent(url)}`;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol) ? url : null;
  } catch {
    return null;
  }
}

export const api = {
  state: async () => { const state = await request<State>('GET', '/api/state'); rememberSessions(state); return state; },
  options: () => request<Options>('GET', '/api/options'),
  // Iteration 7: board and column are derived (the server answers 400 "derived board").
  patchCard: (id: string, patch: Partial<Pick<Card, 'work' | 'touches' | 'title'>>) =>
    request<Card>('PATCH', card(id), patch),
  createNote: (body: { title: string; work?: string; board?: string }) => request<Card>('POST', '/api/cards', body),
  deleteNote: (id: string) => request<void>('DELETE', card(id)),
  key: (id: string, key: KeyName) => request<{ ok: true }>('POST', `${card(id)}/key`, { key }),
  answer: (id: string, questionId: string, text: string, affirm = false) => request<Card>('POST', `${card(id)}/answer`, { questionId, text, affirm }),
  close: (id: string) => request<Card>('POST', `${card(id)}/close`, {}),
  reopen: (id: string) => request<Card>('POST', `${card(id)}/reopen`, {}),
  /** Iteration 7: the owner opened the card (clears its dot unless a question or a customer waits). */
  seen: (id: string) => request<{ ok: true }>('POST', `${card(id)}/seen`, {}),
  /** Starts the card's session again; 409 when it is running, 404 when it cannot be woken. */
  wake: (id: string) => request<Card>('POST', `${card(id)}/wake`, {}),
  /** The last screen the board saw for the session, kept after it closed. */
  screen: (id: string) => request<{ text: string; at: string | null }>('GET', `${card(id)}/screen`),
  /** Saves the file next to the session and types its path into the pane (no Enter). */
  upload: (id: string, file: File) =>
    request<{ path: string }>('POST', `${card(id)}/upload`, undefined, { blob: file, headers: { 'X-Filename': encodeURIComponent(file.name || 'archivo') } }),
  /** Iteration 8: writes to the session without closing any question; the card shows "Pensando…" until it answers. */
  message: (id: string, text: string) => request<unknown>('POST', `${card(id)}/message`, { text }),
  /** "Ya no aplica": closes a question without sending anything to the session. */
  // the colon of an outside ask ("x:<id>") stays literal: the server matches /api/questions/[\w:-]+/dismiss
  dismissQuestion: (questionId: string) => request<unknown>('POST', `/api/questions/${encodeURIComponent(questionId).replace(/%3A/gi, ':')}/dismiss`, {}),
  answerQuestion: (questionId: string, text: string) => request<unknown>('POST', `/api/questions/${encodeURIComponent(questionId).replace(/%3A/gi, ':')}/answer`, { text }),
  /** A stored page's answer, relayed by the board from the page's postMessage (the page itself runs sandboxed). */
  answerPage: (questionId: string, text: string) => request<unknown>('POST', `/api/pages/${encodeURIComponent(questionId)}/answers`, { text }),
  /** Gives a note's brief to an existing session as a message; the note is archived. */
  give: (noteId: string, cardId: string) => request<unknown>('POST', `${card(noteId)}/give`, { cardId }),
  giveOptions: async (noteId: string): Promise<GiveOption[]> => {
    const out = await request<GiveOption[] | { options: GiveOption[] }>('GET', `${card(noteId)}/give-options`);
    return Array.isArray(out) ? out : (out?.options ?? []);
  },
  /** An outside question with no card (it has no session to write to). */
  dismissMany: (ids: string[]) => request<unknown>('POST', '/api/inbox/dismiss', { ids }),
  createSession: (body: { name: string; task: string; agent: string; model: string; account: string; board: string; fromNote?: string }) =>
    request<Card>('POST', '/api/sessions', body),
  pushKey: () => request<{ publicKey: string }>('GET', '/api/push/key'),
  pushSubscribe: (subscription: PushSubscriptionJSON) => request<void>('POST', '/api/push/subscribe', subscription),
  pushUnsubscribe: (endpoint: string) => request<void>('POST', '/api/push/unsubscribe', { endpoint }),
  pushTest: () => request<void>('POST', '/api/push/test', {}),
};

/**
 * GET /api/events as a stream. `onAlive` fires on every chunk, heartbeat comments included,
 * so the caller can tell a quiet stream from a dead one. Resolves when the server ends it.
 */
export async function events(signal: AbortSignal, onState: (state: State) => void, onAlive: () => void): Promise<void> {
  const res = await call('/api/events', { headers: { Accept: 'text/event-stream' }, credentials: 'same-origin', cache: 'no-store', signal });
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
      if (event === 'state' && data.length) { const state = JSON.parse(data.join('\n')) as State; rememberSessions(state); onState(state); }
    }
  }
}
