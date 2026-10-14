import { m } from './messages';
import type { AgentOption, Card } from './types';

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
/** "ahora", "hace 2 min", "hace 3 h", "ayer", "hace 4 días". */
export function relative(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, now - t) / 1000;
  if (s < 60) return m.ago.now;
  if (s < 3600) return m.ago.min(Math.floor(s / 60));
  if (s < 86400) return m.ago.hours(Math.floor(s / 3600));
  if (s < 172800) return m.ago.yesterday;
  return m.ago.days(Math.floor(s / 86400));
}

export function absolute(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' });
}

// ---------- card state, order, search ----------
export const hasLiveSession = (c: Card) => !!c.session && c.agentState !== 'gone';
export const isStalled = (c: Card) => typeof c.stalledMinutes === 'number';

/**
 * What the owner calls a session: what it works on, or the title its agent gave the terminal. ""
 * when nobody said; then the session name is all there is. Notes and routines already carry a
 * title a person wrote.
 */
export const humanTitle = (c: Card) => (c.kind === 'session' ? c.work || c.summary || '' : '');

/** One word for what the session is doing; "" when there is nothing to say (a routine nobody started). */
export function stateWord(c: Card): string {
  if (c.kind === 'note') return m.notStarted;
  if (!hasLiveSession(c)) return c.kind === 'routine' ? '' : m.gone;
  if (c.agentState === 'busy') return m.state.busy;
  if (c.agentState === 'idle' || c.agentState === 'waiting') return m.state.waiting;
  return '';
}

const LIVE_MS = 120000;
/**
 * Cards that need the owner (questions and closed programs before finished work), then stalled ones, then the most recently active. Sessions active in
 * the last two minutes count as equally recent (by name), so a busy column does not reshuffle on
 * every snapshot.
 */
export function sortCards(cards: Card[], now: number): Card[] {
  // a finished card needs a look, not an answer: after the ones that are waiting for one
  const rank = (c: Card) => (c.need ? (c.need === 'done' ? 1 : 0) : isStalled(c) ? 2 : 3);
  const at = (c: Card) => {
    const t = c.activityAt ? Date.parse(c.activityAt) : NaN;
    if (Number.isNaN(t)) return -Infinity;
    return t >= now - LIVE_MS ? Infinity : t;
  };
  return cards.slice().sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    const ta = at(a);
    const tb = at(b);
    if (ta !== tb) return tb > ta ? 1 : -1;
    return a.title.localeCompare(b.title, 'es');
  });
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

export function safeUrl(url: string | undefined): string | null {
  try {
    return url && ['http:', 'https:'].includes(new URL(url).protocol) ? url : null;
  } catch {
    return null;
  }
}

// ---------- daily routines (docs/ref-api.md, "Iteration 4") ----------
export type RoutineTone = 'ok' | 'needs' | 'bad' | 'run' | 'none';

const clockTime = (d: Date) => d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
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
