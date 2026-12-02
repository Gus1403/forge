import type { ComputedPriority, QuestionFacts, QuestionWaits } from './types.js';

const DAY = 86_400_000;
const zones = new Map<string, Intl.DateTimeFormat>();
/** How far a zone's clock is ahead of UTC at an instant, in ms. */
function zoneOffset(at: number, timeZone: string) {
  let format = zones.get(timeZone);
  if (!format) zones.set(timeZone, format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
  const part = Object.fromEntries(format.formatToParts(new Date(at)).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) - Math.floor(at / 1000) * 1000;
}
/** The instant of a local time (written as if it were UTC). One that happens twice is the first; one the clock skips moves past the change. */
function zonedInstant(local: number, timeZone: string) {
  const [before, after] = [local - DAY, local + DAY].map(at => zoneOffset(at, timeZone));
  const real = [local - before, local - after].filter(at => zoneOffset(at, timeZone) === local - at);
  return real.length ? Math.min(...real) : local - before;
}
/** A date alone is due until that day ends for the owner; a time without an offset is his local time. */
function dueInstant(raw: string, timeZone: string) {
  if (raw.length === 10) return zonedInstant(Date.parse(`${raw}T00:00:00Z`) + DAY, timeZone) - 1;
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : zonedInstant(Date.parse(`${raw}Z`), timeZone);
}
export function parseQuestionFacts(input: Record<string, unknown>, timeZone: string, defaultCurrency: string, patch = false): QuestionFacts {
  const out: QuestionFacts = {};
  for (const key of ['due', 'amount', 'impact'] as const) {
    if (!(key in input)) continue;
    const raw = input[key];
    if (raw === undefined) continue;
    if (patch && (raw === null || raw === '')) continue;
    if (key === 'due') {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(raw)) throw new Error('invalid due: use ISO date-time or YYYY-MM-DD[THH:MM]');
      const local = new Date(raw.slice(0, 10) + (raw.length === 10 ? 'T00:00:00Z' : `T${raw.slice(11, 16)}:${/^\d{2}$/.test(raw.slice(17, 19)) ? raw.slice(17, 19) : '00'}Z`));
      if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, raw.length === 10 ? 10 : 16) !== raw.slice(0, raw.length === 10 ? 10 : 16)) throw new Error('invalid due: calendar date does not exist');
      const at = dueInstant(raw, timeZone);
      if (!Number.isFinite(at)) throw new Error('invalid due: calendar date does not exist');
      out.due = new Date(at).toISOString();
    } else if (key === 'amount') {
      let value: number, currency: string;
      if (typeof raw === 'string') {
        const match = raw.trim().match(/^(\d+(?:\.\d{1,2})?)(?:\s+([A-Za-z]{3}))?$/);
        if (!match) throw new Error('invalid amount: use a non-negative number and optional 3-letter currency');
        value = Number(match[1]); currency = (match[2] || defaultCurrency).toUpperCase();
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const amount = raw as Record<string, unknown>;
        if (Object.keys(amount).some(field => !['value', 'currency'].includes(field))) throw new Error('invalid amount');
        value = amount.value as number; currency = amount.currency as string;
      } else throw new Error('invalid amount');
      const cents = Math.round(value * 100);
      if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(cents) || Math.abs(value * 100 - cents) > 1e-8 || !/^[A-Z]{3}$/.test(currency)) throw new Error('invalid amount: use a non-negative number and ISO currency');
      out.amount = { value, currency };
    } else {
      if (!['customer', 'money', 'production', 'internal'].includes(raw as string)) throw new Error('invalid impact: use customer, money, production or internal');
      out.impact = raw as QuestionFacts['impact'];
    }
  }
  return out;
}

export function questionPriority(q: QuestionFacts & { waits?: QuestionWaits }, now: Date): ComputedPriority {
  const remaining = q.due ? Date.parse(q.due) - now.getTime() : Infinity;
  const params: Record<string, string | number> = q.due ? { due: q.due } : {};
  const result = (level: ComputedPriority['level'], code: string, extra: Record<string, string | number> = {}): ComputedPriority => ({ level, reason: { code, params: { ...params, ...extra } } });
  // A missed date is urgent for 48 h; after that it is important ("past due") and the stale re-check asks its session.
  const live = remaining > -2 * DAY;
  if (q.impact === 'production') return result('urgent', 'production');
  if (q.due && remaining <= DAY && live) return result('urgent', remaining <= 0 ? 'due_overdue' : 'due_24h');
  if (q.impact === 'money' && q.due && remaining <= 7 * DAY && live) return result('urgent', 'money_7d');
  if (q.waits?.who === 'customer' && now.getTime() - Date.parse(q.waits.since) < DAY) return result('urgent', 'customer_waiting_now');
  if (q.due && !live) return result('important', 'due_overdue');
  if (q.due && remaining <= 7 * DAY) return result('important', 'due_7d');
  if (q.waits?.who === 'customer') return result('important', 'customer_waiting_long');
  if (q.impact === 'customer') return result('important', 'customer_impact');
  if (q.impact === 'money') return result('important', 'money_impact');
  if (q.waits?.who === 'card') return result('important', 'card_waiting');
  return result('later', 'no_deadline');
}
