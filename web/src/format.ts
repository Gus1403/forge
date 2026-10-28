import { m } from './messages';
import type { AgentOption, Board, Card, Group, Question, Why } from './types';

/** "claude-opus-5-5" -> "Opus 5.5", "gpt-6-sol" -> "GPT-6 Sol". Labels that are already readable pass through. */
export function modelName(model: string | null): string {
  if (!model) return '';
  if (/[A-Z\s]/.test(model)) return model;
  const parts = model.replace(/^claude-/, '').split('-').filter((p) => !/^\d{6,}$/.test(p));
  let out = '';
  parts.forEach((p, i) => {
    const num = /^\d+$/.test(p);
    const prev = parts[i - 1];
    if (i === 0) out = p.length <= 3 ? p.toUpperCase() : cap(p);
    else if (num && /^\d+$/.test(prev)) out += `.${p}`;
    else if (num && i === 1 && prev.length <= 3) out += `-${p}`;
    else out += ` ${num ? p : cap(p)}`;
  });
  return out;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function agentLabel(agent: string | null, agents: AgentOption[]): string {
  if (!agent) return '';
  return agents.find((a) => a.id === agent)?.label ?? cap(agent);
}

/** Card tag: the model ("Opus 5.5"), or the agent name when the model is unknown. */
export function modelTag(card: Card, agents: AgentOption[]): string {
  return modelName(card.model) || agentLabel(card.agent, agents);
}

/** Header and side panel: full agent label, model, account. */
export function agentLine(card: Card, agents: AgentOption[]): string {
  return [agentLabel(card.agent, agents), modelName(card.model), card.account].filter(Boolean).join(' · ');
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

// ---------- time ----------
const clockTime = (d: Date) => d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** "ahora", "hace 2 min", "hace 31 h" (hours for two days: "ayer" would hide how long), "hace 4 días". */
export function relative(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, now - t) / 1000;
  if (s < 60) return m.ago.now;
  if (s < 3600) return m.ago.min(Math.floor(s / 60));
  if (s < 172800) return m.ago.hours(Math.floor(s / 3600));
  return m.ago.days(Math.floor(s / 86400));
}

/** "hace 3 h" for the last two days, then the date ("12 oct"). */
export function since(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  if (now - t < 172800000) return relative(iso, now);
  return shortDate(new Date(t), now);
}

function shortDate(d: Date, now: number): string {
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }).replace('.', '');
}

/** When a chat message arrived: "10:42" today, "ayer 18:20", then the date. */
export function chatTime(iso: string, now: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = (t: number) => new Date(t).toDateString();
  if (day(d.getTime()) === day(now)) return clockTime(d);
  if (day(d.getTime()) === day(now - 86400000)) return `${m.ago.yesterday} ${clockTime(d)}`;
  return shortDate(d, now);
}

/** A routine's local day ("2026-10-15") as "Hoy", "Ayer" or "lun 13 oct". */
export function dayLabel(date: string, now: number): string {
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!ymd) return date;
  const d = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
  const day = (t: number) => new Date(t).toDateString();
  if (day(d.getTime()) === day(now)) return m.today;
  if (day(d.getTime()) === day(now - 86400000)) return m.yesterday;
  const part = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString('es-MX', o).replace('.', '');
  return `${part({ weekday: 'short' })} ${d.getDate()} ${part({ month: 'short' })}`;
}

export function absolute(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' });
}

// ---------- card state, order, search ----------
export const hasLiveSession = (c: Card) => !!c.session && c.agentState !== 'gone';

/** What a column holds (iteration 7 `groups`); null for a server that does not say. */
export const groupOf = (board: Board | undefined, column: number): Group | null => board?.groups?.[column] ?? null;
/** Archived: the server placed it in the archived column, or the owner archived it. */
export const isArchived = (c: Card, board: Board | undefined) => groupOf(board, c.column) === 'archived' || !!c.closedAt;

/**
 * What the owner calls a session: what it works on, or the title its agent gave the terminal. ""
 * when nobody said; then the session name is all there is. Notes and routines already carry a
 * title a person wrote.
 */
export const humanTitle = (c: Card) => (c.kind === 'session' ? c.work || c.summary || '' : '');

/** How the owner names a card: the customer, the routine or note title, what a session works on, else its session name. */
export const cardName = (c: Card) => c.customer?.name || humanTitle(c) || c.title;

/**
 * The card's readable address: its name label (the customer, else the title shown on the tile, e.g.
 * `prog-tablero` for session `customer-a`) as a URL-safe slug. Not what a session works on: that line
 * changes every turn and would break a copied link. "" when nothing readable is left (store.ts then uses the id).
 */
export const cardSlug = (c: Card) =>
  (c.customer?.name || c.title || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');

/** The signal on a card: a spinner while the session works, the blue dot while it is the owner's turn, nothing at rest. */
export type Signal = 'working' | 'dot' | null;
export const signalOf = (c: Pick<Card, 'turn' | 'dot'>): Signal => (c.dot ? 'dot' : c.turn === 'working' ? 'working' : null);

/**
 * The line under the title, from `why` and `line` (docs/ref-api.md, "Iteration 7"). `quote` is a
 * second line in the customer's own words. Empty when the card has nothing to say beyond its title.
 */
export function whyText(why: Why | null | undefined, line: string | undefined, since: string | null | undefined, now: number): { text: string; quote: string } {
  const said = (line ?? '').replace(/\s+/g, ' ').trim();
  const join = (prefix: string) => ({ text: said ? `${prefix}: ${said}` : prefix, quote: '' });
  switch (why) {
    case 'question':
      return join(m.why.question);
    case 'replied':
      return join(m.why.replied);
    case 'finished':
      return join(m.why.finished);
    case 'stopped':
      return join(m.why.stopped);
    case 'closed':
      return join(m.why.closed);
    case 'failed':
      return join(m.why.failed);
    case 'done':
      return join(m.why.done);
    case 'customer': {
      const ago = relative(since, now);
      return { text: ago ? `${m.why.customer} · ${ago}` : m.why.customer, quote: said };
    }
    case 'missed':
      return { text: m.why.missed, quote: '' };
    case 'note':
      return { text: m.why.note, quote: '' };
    default:
      return { text: said, quote: '' };
  }
}

/**
 * Iteration 10: the one line a tile says. What the card needs from the owner ("Te pregunta: …", "Terminó: …", a
 * customer waiting), else what it works on. Nothing else: the name and the age are the tile's other two things.
 */
export function tileLine(c: Card): string {
  const said = (c.line ?? '').replace(/\s+/g, ' ').trim();
  const join = (prefix: string) => (said ? `${prefix}: ${said}` : prefix);
  const yours = c.turn === 'you' && !c.closedAt;
  if (yours && c.why === 'question') return join(m.why.question);
  if (yours && (c.why === 'finished' || c.why === 'done')) return join(m.why.finished);
  if (yours && c.why === 'customer') return join(m.why.customer);
  if (yours && c.why === 'replied') return join(m.why.replied);
  if (c.kind === 'routine') return c.why === 'missed' ? m.why.missed : said;
  return humanTitle(c);
}

/** The time a tile shows: when its turn started; none while it works (the spinner says it). */
export function tileAge(c: Card): string | null {
  if (c.turn === 'working' && !c.closedAt) return null;
  return c.since ?? c.customer?.lastAt ?? c.activityAt;
}

/** The column a card shows in: the archived one as soon as the owner closed it, even before the server moved it. */
export const groupOfCard = (c: Card, board: Board | undefined): Group | null => (c.closedAt && board?.groups?.includes('archived') ? 'archived' : groupOf(board, c.column));

/**
 * Iteration 10: why a card cannot be dropped in a column (docs/ref-api.md, "move"); null when it can. The same column
 * reorders; Para ti and Trabajando are the session's to decide; En reposo takes what the owner has seen.
 */
export type DropNo = 'working' | 'questions' | 'you' | 'customer' | 'waiting' | 'other';
export function dropRefusal(c: Card, board: Board, to: Group | null): DropNo | null {
  const from = groupOfCard(c, board);
  if (!to || !from) return 'other';
  if (to === from) return null;
  if (to === 'you') return 'you';
  if (to === 'working') return 'working';
  if (to === 'archived') {
    if (c.kind !== 'session' || board.routines) return 'other';
    return board.customers ? 'customer' : null;
  }
  if (to === 'rest' && from === 'you') {
    if ((c.questions?.length ?? 0) > 0 || (c.questionsOpen ?? 0) > 0) return 'questions';
    return c.why === 'customer' ? 'waiting' : null;
  }
  return 'other';
}

/**
 * Iteration 11: the atoradas, by the server's rule (docs/ref-api.md, "Iteración 11" §3): approved work pending, not
 * working, no open question to the owner, and its session gone or closed, a customer asleep, or nothing moved for 48 h.
 * The server sends only the count (`State.stuck`); this names the cards.
 */
const STUCK_IDLE_MS = 48 * 3600000;
export function isStuck(c: Card, now: number): boolean {
  const pending = c.pending ?? [];
  if (!pending.length || c.turn === 'working' || (c.questionsOpen ?? 0) > 0 || c.why === 'question') return false;
  if (c.closedAt || c.asleep || c.agentState === 'gone' || (!c.session && c.kind === 'session')) return true;
  const last = Date.parse(c.activityAt ?? pending[pending.length - 1].at);
  return now - last >= STUCK_IDLE_MS;
}

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Every word of the query appears in the title, work, summary or touches (accents and case ignored). */
export function matchCard(c: Card, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fold([c.title, c.work, c.summary ?? '', ...c.touches].join(' '));
  return words.every((w) => hay.includes(w));
}

// ---------- session names ----------
/** What the server does to a name, applied while typing (a trailing dash stays so "prog-" can be typed). */
export function normalizeName(text: string): string {
  return fold(text).replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 48);
}

/** "Exportar la lista de contactos a Excel" -> "prog-exportar-lista-contactos". Max 32 characters. */
export function proposeName(task: string, prefix: string): string {
  const words = normalizeName(task).split('-').filter((w) => w.length > 2);
  let out = '';
  for (const w of words.slice(0, 4)) {
    const next = out ? `${out}-${w}` : w;
    if (prefix.length + next.length > 32) break;
    out = next;
  }
  if (!out && words[0]) out = words[0].slice(0, 32 - prefix.length);
  return out ? prefix + out : '';
}

// ---------- daily routines (docs/ref-api.md, "Iteration 4") ----------
export type RoutineTone = 'ok' | 'needs' | 'bad' | 'run' | 'none';

const overran = (c: Card) => !!c.runningSince && c.lastStatus === 'failed' && c.need === 'stuck';

/** How the last run went, as a color; null for other cards and for a server that does not report runs yet. */
export function routineTone(c: Card): RoutineTone | null {
  if (c.kind !== 'routine' || (c.lastStatus === undefined && c.runningSince === undefined)) return null;
  if (c.lastStatus === 'missed' || overran(c)) return 'bad';
  if (c.runningSince) return 'run';
  if (!c.lastStatus) return 'none';
  return c.lastStatus === 'ok' ? 'ok' : c.lastStatus === 'needs' ? 'needs' : 'bad';
}

/** `dueAt` is "HH:MM" in UTC; the owner reads it in the time zone of the screen. "" when unknown. */
export function dueLocal(dueAt: string | undefined, now: number): string {
  const hm = /^(\d{1,2}):(\d{2})$/.exec(dueAt ?? '');
  if (!hm) return '';
  const d = new Date(now);
  d.setUTCHours(Number(hm[1]), Number(hm[2]), 0, 0);
  return clockTime(d);
}

/** "Hoy 13:04", "Ayer 13:04", "10 oct 13:04". */
export function dayTime(iso: string, now: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = (t: number) => new Date(t).toDateString();
  const when = day(d.getTime()) === day(now) ? m.today : day(d.getTime()) === day(now - 86400000) ? m.yesterday : d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short' }).replace('.', '');
  return `${when} ${clockTime(d)}`;
}

/** The one line a routine says about its last run. */
export function routineLine(c: Card, now: number): string {
  const tone = routineTone(c);
  if (!tone) return '';
  if (c.lastStatus === 'missed') return m.routineMissed(dueLocal(c.dueAt, now));
  if (c.runningSince) {
    const since = clockTime(new Date(c.runningSince));
    return overran(c) ? m.routineSince(c.needReason || m.routineOverrun, since) : m.routineRunning(since);
  }
  if (tone === 'none') return m.routineNever;
  const said = c.lastSummary || (tone === 'ok' ? m.routineQuiet : tone === 'needs' ? c.needReason || m.routineNeeds : c.needReason || m.routineFailed);
  return c.lastRunAt ? `${dayTime(c.lastRunAt, now)} · ${said}` : said;
}

// ---------- questions (docs/ref-api.md, "Iteration 8") ----------
// The server sends a "name: link" question already as "Página para decidir: <name>" with the link as its `page`.

/** The page's name, for the message that asks the session to publish it again. */
export function pageName(q: Pick<Question, 'text'>): string {
  return q.text.replace(/^Página para decidir:\s*/, '');
}

/** The board can show a page inside itself only when it comes from the board's own origin. */
export function framable(url: string): boolean {
  try {
    return new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}
