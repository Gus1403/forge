import type { Card, KeyName, Options, State } from './types';

export class ApiError extends Error {
  constructor(public status: number) {
    super(`HTTP ${status}`);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(method: string, path: string, body?: unknown, raw?: Blob): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin' };
  if (raw) {
    init.body = raw;
    init.headers = { 'Content-Type': raw.type || 'audio/webm' };
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  const res = await fetch(path, init);
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401);
  }
  if (!res.ok) throw new ApiError(res.status);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const card = (id: string) => `/api/cards/${encodeURIComponent(id)}`;

export const api = {
  state: () => request<State>('GET', '/api/state'),
  options: () => request<Options>('GET', '/api/options'),
  patchCard: (id: string, patch: Partial<Pick<Card, 'board' | 'column' | 'work' | 'touches' | 'need' | 'needReason' | 'title'>>) =>
    request<Card>('PATCH', card(id), patch),
  createNote: (body: { title: string; work?: string; board?: string }) => request<Card>('POST', '/api/cards', body),
  deleteNote: (id: string) => request<void>('DELETE', card(id)),
  send: (id: string, text: string) => request<{ ok: true }>('POST', `${card(id)}/send`, { text }),
  key: (id: string, key: KeyName) => request<{ ok: true }>('POST', `${card(id)}/key`, { key }),
  answer: (id: string, questionId: string, text: string) => request<Card>('POST', `${card(id)}/answer`, { questionId, text }),
  createSession: (body: { name: string; task: string; agent: string; model: string; account: string; board: string; fromNote?: string }) =>
    request<Card>('POST', '/api/sessions', body),
  transcribe: (audio: Blob) => request<{ text: string }>('POST', '/api/transcribe', undefined, audio),
};

/**
 * GET /api/events as a stream. `onAlive` fires on every chunk, heartbeat comments included,
 * so the caller can tell a quiet stream from a dead one. Resolves when the server ends it.
 */
export async function events(signal: AbortSignal, onState: (state: State) => void, onAlive: () => void): Promise<void> {
  const res = await fetch('/api/events', { headers: { Accept: 'text/event-stream' }, credentials: 'same-origin', cache: 'no-store', signal });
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
      if (event === 'state' && data.length) onState(JSON.parse(data.join('\n')) as State);
    }
  }
}
