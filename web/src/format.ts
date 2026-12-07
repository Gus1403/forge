import { m } from './messages';
import type { AgentOption, Board, Card, Group, Question, StuckMark, Why } from './types';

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


export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

// ---------- time ----------
// the chosen language's clock: "14:05" in Spanish, "2:05 PM" in English
const clockTime = (d: Date) => (m.clock24 ? d.toLocaleTimeString(m.locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : d.toLocaleTimeString(m.locale, { hour: 'numeric', minute: '2-digit' }));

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
  return d.toLocaleDateString(m.locale, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }).replace('.', '');
}

/** When a message a session quotes was said: "27 nov" for a date alone (that calendar day, never shifted by the time
 * zone), with its time when it has one ("27 nov, 18:02"); an offset is read in this device's time. */
export function saidOn(at: string | undefined, now: number): string {
  if (!at) return '';
  const p = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?(.*)$/.exec(at);
  if (!p) return '';
  const zoned = !!p[6] && /(?:Z|[+-]\d{2}:\d{2})$/.test(p[6]);
  const d = zoned ? new Date(Date.parse(at)) : new Date(Number(p[1]), Number(p[2]) - 1, Number(p[3]), Number(p[4] ?? 0), Number(p[5] ?? 0));
  if (Number.isNaN(d.getTime())) return '';
  const day = shortDate(d, now);
  return p[4] ? `${day}, ${d.toLocaleTimeString(m.locale, { hour: '2-digit', minute: '2-digit' })}` : day;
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

/** When something comes back, for "vuelve …": "a las 14:00", "mañana a las 14:00", "el mié 18 nov a las 14:00". */
export function backAt(iso: string, now: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = (t: number) => new Date(t).toDateString();
  const at = m.dates.at(clockTime(d));
  if (day(d.getTime()) === day(now)) return at;
  if (day(d.getTime()) === day(now + 86400000)) return m.dates.tomorrowAt(at);
  const part = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString(m.locale, o).replace('.', '');
  return m.dates.onDayAt(m.dates.wdDayMonth(part({ weekday: 'short' }), d.getDate(), part({ month: 'short' })), at);
}

/** A routine's local day ("2026-10-15") as "Hoy", "Ayer" or "lun 13 oct". */
export function dayLabel(date: string, now: number): string {
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!ymd) return date;
  const d = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
  const day = (t: number) => new Date(t).toDateString();
  if (day(d.getTime()) === day(now)) return m.today;
  if (day(d.getTime()) === day(now - 86400000)) return m.yesterday;
  const part = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString(m.locale, o).replace('.', '');
  return m.dates.wdDayMonth(part({ weekday: 'short' }), d.getDate(), part({ month: 'short' }));
}

export function absolute(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleString(m.locale, { dateStyle: 'medium', timeStyle: 'short' });
}

// ---------- card state, order, search ----------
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

// The prefixes session names start with on this board set (each board's own, its literal `^word-` folder patterns, and
// routines'), longest first so "project-" goes before "pro-". Set from the state by api.ts.
let namePrefixes: string[] = ['routine-'];
export function setNamePrefixes(boards: { namePrefix?: string }[], folderPatterns: string[] = []): void {
  const literal = folderPatterns.map((p) => /^\^([a-z0-9]+(?:-[a-z0-9]+)*-)$/.exec(p)?.[1]);
  namePrefixes = [...new Set([...boards.map((b) => b.namePrefix), ...literal, 'routine-'].filter((p): p is string => !!p))].sort((a, b) => b.length - a.length);
}

/** A technical name made readable: no board prefix ("project-", "routine-"), dashes as spaces, first letter capital. */
export function readableId(id: string): string {
  const prefix = namePrefixes.find((p) => id.startsWith(p) && id.length > p.length);
  const t = (prefix ? id.slice(prefix.length) : id).replace(/-s-whatsapp-net$/, '').replace(/[-_]+/g, ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : id;
}

/**
 * Forge: the name a thread shows. The owner's own name for it (`card.name`), else the customer, else a title a person
 * wrote (a routine's "Daily report"), else the technical name made readable ("project-board" -> "Board").
 */
export function cardName(c: Pick<Card, 'name' | 'customer' | 'title' | 'id' | 'host'>): string {
  if (c.name) return c.name;
  if (c.customer?.name) return c.customer.name;
  if (c.title && c.title !== c.id && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(c.title)) return c.title;
  let id = c.title || c.id;
  // a thread that moved has its first id plus "-on-<host>" per move: the same thread, the same name
  for (let host = c.host; host && id.endsWith(`-on-${host}`); host = [c.host!, 'local'].find((h) => id.endsWith(`-on-${h}`))) id = id.slice(0, -`-on-${host}`.length);
  return readableId(id);
}

/**
 * The card's readable address: its name label (the customer, else the title shown on the tile, e.g.
 * `project-board` for session `client-043`) as a URL-safe slug. Not what a session works on: that line
 * changes every turn and would break a copied link. "" when nothing readable is left (store.ts then uses the id).
 */
export const cardSlug = (c: Card) =>
  (c.customer?.name || c.title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');

/**
 * Forge: the one glyph a thread row carries. `ask` an open question (the blue ? ring), `work` the spinner, `done` the
 * blue dot (finished, or a customer waiting, and not seen), `sleep` the moon, `rest` only the time.
 */
export type ThreadStatus = 'work' | 'wait' | 'lost' | 'ask' | 'done' | 'sleep' | 'rest';
/** Every open question the owner has not just answered (old ones too: they still wait for him). */
export const openQuestions = (c: Pick<Card, 'questions'>, hidden: (id: string) => boolean = () => false) => (c.questions ?? []).filter((q) => !hidden(q.id) && !q.answerPending);
/** The agent is in a turn now (the ring): `activity` says so; an older server without it, its `turn`. */
export const inTurn = (c: Pick<Card, 'activity' | 'turn'>) => (c.activity ? c.activity.state === 'turn' : c.turn === 'working');
/** Owner 2026-11-13: the server's job marks (a job died, or finished with the session idle). 2026-12-07: a job that is
 * only quiet is waiting, never stuck; Forge tells the session itself and the warning waits for the mark's `showAt`. */
const STUCK_CODES = new Set(['job-died', 'job-finished-idle']);
/** The job mark whether or not its warning shows yet (the clock explains a held one). */
export const jobMark = (c: Pick<Card, 'stuck'>): StuckMark | null => (c.stuck && typeof c.stuck === 'object' && STUCK_CODES.has(c.stuck.code) ? c.stuck : null);
/** The job mark only once its warning shows: no `showAt`, or its moment passed without the session moving. */
export const stuckMark = (c: Pick<Card, 'stuck'>, now = Date.now()): StuckMark | null => {
  const s = jobMark(c);
  return s && (!s.showAt || Date.parse(s.showAt) <= now) ? s : null;
};
/** Whether a card counts in "Atorados" now: any server mark, a job mark only once it shows (the server counts the same). */
export const stuckShown = (c: Pick<Card, 'stuck'>, now = Date.now()) => !!c.stuck && (typeof c.stuck !== 'object' || !c.stuck.showAt || Date.parse(c.stuck.showAt) <= now);
/** "Se cayó npm test hace 20 min · Forge le avisó hace 3 min", "npm test terminó hace 12 min y la sesión no siguió". */
export function stuckLine(c: Pick<Card, 'stuck'>, now: number): string {
  const s = jobMark(c);
  if (!s) return '';
  const what = m.stuckSays[s.code](s.label ?? '', relative(s.since, now) || m.ago.now);
  const told = s.nudgedAt ? (s.nudgedBy === 'auto' ? m.nudgedAuto : m.nudgedOwner)(relative(s.nudgedAt, now) || m.ago.now) : s.showAt ? m.nudgeSoon : '';
  return [what, told].filter(Boolean).join(' · ');
}
/** WORKING (the ring in its row, its header and its folder's count): its turn, its own agents, or its command. */
export const isWorking = (c: Pick<Card, 'activity' | 'turn'>) => inTurn(c) || c.activity?.state === 'agents' || c.activity?.state === 'command';
/** What a session works or waits on besides a turn (agents, a command, a background job), when it says so. */
export const sideJob = (c: Pick<Card, 'activity'>) => (c.activity && c.activity.state !== 'turn' && c.activity.state !== 'none' ? c.activity.job : undefined);
/**
 * The 10 points, 9: the ring only while a turn runs; a session that only waits on its own background job shows a
 * clock (`wait`), or a warning when that job is gone without a result (`lost`); what needs the owner outranks all.
 */
export function statusOf(c: Card, hidden?: (id: string) => boolean): ThreadStatus {
  // its own open questions, or those of the cards it asked for work (pinned in its thread too)
  const waiting = (c.waiting ?? []).some((q) => !q.answerPending && !hidden?.(q.id));
  if (!c.closedAt && (openQuestions(c, hidden).length || waiting)) return 'ask';
  if (c.closedAt) return c.dot ? 'done' : c.asleep ? 'sleep' : 'rest';
  // a stuck mark (amber warning) outranks the clock and the ring, never "Te necesita"; a held one (Forge told the
  // session and it may still move) is the clock, saying so
  if (stuckMark(c) || (sideJob(c)?.alive === false && !jobMark(c))) return 'lost';
  if (isWorking(c)) return 'work';
  if (c.activity?.state === 'background' || jobMark(c)) return 'wait';
  if (c.dot) return 'done';
  if (c.asleep) return 'sleep';
  return 'rest';
}
/** The order inside a folder: what works, then what finished unread, then what waits on its own background work, then
 * what needs the owner, then the rest. */
export const STATUS_RANK: Record<ThreadStatus, number> = { work: 0, done: 1, wait: 1.5, lost: 1.5, ask: 2, sleep: 3, rest: 3 };

/** What a session does besides a turn, always with how long (live): "Sus agentes trabajan · revisar (y 2 más) · 5 min",
 * "Corriendo · npm test · 4 h", "Esperando a npm run dev · 3 h", "Se cayó npm test"; a command or a background job
 * quiet for 30 minutes or more adds "· sin salida hace 40 min". "" for a turn or nothing. */
export function waitLine(c: Pick<Card, 'activity' | 'stuck'>, now: number): string {
  const stuck = stuckLine(c, now);
  if (stuck) return stuck;
  const job = sideJob(c);
  if (!job) return '';
  const w = m.forge.wait;
  const st = c.activity!.state;
  if (job.alive === false) return w.lost(job.label);
  const what = st === 'agents' ? w.agents(job.label, Math.max(0, (c.activity!.count ?? 1) - 1)) : st === 'command' ? w.command(job.label) : w.on(job.label);
  const quiet = st !== 'agents' && job.quietMs != null && job.quietMs >= 30 * 60000 ? w.quiet(job.quietMs < 3600000 ? m.dur.min(Math.round(job.quietMs / 60000)) : m.dur.h(Math.round(job.quietMs / 3600000))) : '';
  return [what, shortAgo(job.since, now), quiet].filter(Boolean).join(' · ');
}
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) || 0 : 0);
/** When the card's current turn started: what orders the resting ones (it moves only when its state changes). */
export const turnAt = (c: Card) => ms(c.since ?? c.customer?.lastAt ?? c.activityAt);
export function compareThreads(a: Card, b: Card, sa: ThreadStatus, sb: ThreadStatus): number {
  const r = STATUS_RANK[sa] - STATUS_RANK[sb];
  if (r) return r;
  if (sa === 'work') return ms(a.workingSince ?? a.since) - ms(b.workingSince ?? b.since) || a.id.localeCompare(b.id);
  return turnAt(b) - turnAt(a) || a.id.localeCompare(b.id);
}

/** "3 min", "2 h", "4 d": the short time a resting row shows. */
export function shortAgo(iso: string | null | undefined, now: number): string {
  const t = ms(iso);
  if (!t) return '';
  const min = Math.max(0, (now - t) / 60000);
  if (min < 1) return m.ago.now;
  if (min < 60) return m.dur.min(Math.round(min));
  if (min < 1440) return m.dur.h(Math.round(min / 60));
  return m.dur.d(Math.round(min / 1440));
}

/** The thread's status in plain words: the header's sentence and the hover preview's. */
export function statusSentence(c: Card, status: ThreadStatus, running: { count: number; first: string | null }, now: number): string {
  const s = m.forge.status;
  const bg = running.count;
  if (status === 'ask') return bg ? s.askWhile(bg) : s.ask;
  if (status === 'work') {
    if (c.agentState !== 'busy' && bg) return bg === 1 && running.first ? s.waitingOn(running.first) : s.waitingMany(bg);
    return bg ? s.workingWith(bg) : s.working;
  }
  if (status === 'done') return c.why === 'customer' ? s.customer(relative(c.since, now)) : s.done;
  if (status === 'sleep') return c.canWake || c.canMessage ? s.asleep : s.asleepOnly;
  const ago = relative(c.closedAt ?? c.since ?? c.activityAt, now);
  if (c.closedAt) return s.archived(ago);
  if (c.kind === 'routine' && c.runningSince) return s.working;
  return ago ? s.rest(ago) : s.restNow;
}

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

/** The technical facts the ⋯ menu lists: agent, model and account. */
export const agentLine = (card: Card, agents: AgentOption[]) => [agentLabel(card.agent, agents), modelName(card.model), card.account].filter(Boolean).join(' · ');

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Every word of the query appears in the name, title, work, summary or touches (accents and case ignored). */
export function matchCard(c: Card, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fold([cardName(c), c.title, c.id, c.work, c.summary ?? '', ...c.touches].join(' '));
  return words.every((w) => hay.includes(w));
}

// ---------- session names ----------
/** What the server does to a name, applied while typing (a trailing dash stays so "project-" can be typed). */
export function normalizeName(text: string): string {
  return fold(text).replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 48);
}

/** "Export the contact list to Excel" with prefix "project-" -> "project-export-the-contact-list". Max 32 characters. */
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
  if (c.waitingSince) return 'run';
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
  const when = day(d.getTime()) === day(now) ? m.today : day(d.getTime()) === day(now - 86400000) ? m.yesterday : d.toLocaleDateString(m.locale, { day: 'numeric', month: 'short' }).replace('.', '');
  return `${when} ${clockTime(d)}`;
}

/** The one line a routine says about its last run. */
export function routineLine(c: Card, now: number): string {
  const tone = routineTone(c);
  if (!tone) return '';
  if (c.lastStatus === 'missed') return m.routineMissed(dueLocal(c.dueAt, now));
  if (c.waitingSince) return m.auto.waiting;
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

/** What a thread's glyph means, in words, for its hover and its tap (owner 2026-12-07: every mark explains itself). */
export function statusReason(c: Card, status: ThreadStatus, now: number, hidden?: (id: string) => boolean): string {
  const g = m.forge.glyph;
  if (status === 'lost' || status === 'wait') return waitLine(c, now) || (status === 'lost' ? g.lost : g.wait);
  if (status === 'work') {
    const side = waitLine(c, now);
    if (side && !inTurn(c)) return side;
    const for_ = shortAgo(c.workingSince ?? c.since, now);
    return for_ ? m.forge.reason.workingFor(for_) : g.work;
  }
  if (status === 'ask') {
    const n = openQuestions(c, hidden).length + (c.waiting ?? []).filter((q) => !q.answerPending && !hidden?.(q.id)).length;
    return n > 1 ? m.forge.reason.asks(n) : g.ask;
  }
  if (status === 'done') {
    const when = relative(c.closedAt ?? c.since ?? c.activityAt, now);
    return when ? m.forge.reason.doneAgo(when) : g.done;
  }
  if (status === 'sleep') return c.canWake ? m.forge.reason.sleepWakes : g.sleep;
  const last = relative(c.closedAt ?? c.since ?? c.customer?.lastAt ?? c.activityAt, now);
  return last ? m.forge.reason.restAgo(last) : '';
}
