import type { ComputedPriority, QuestionFacts, QuestionWaits } from './types.js';

const DAY = 86_400_000;
export function parseQuestionFacts(input: Record<string, unknown>, patch = false): QuestionFacts {
  const out: QuestionFacts = {};
  for (const key of ['due', 'amount', 'impact'] as const) {
    if (!(key in input)) continue;
    const raw = input[key];
    if (raw === undefined) continue;
    if (patch && (raw === null || raw === '')) continue;
    if (key === 'due') {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(raw)) throw new Error('invalid due: use ISO date-time or YYYY-MM-DD[THH:MM]');
      const date = new Date(raw.length === 10 ? `${raw}T00:00:00Z` : /(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? raw : `${raw}Z`);
      const local = new Date(raw.slice(0, 10) + (raw.length === 10 ? 'T00:00:00Z' : `T${raw.slice(11, 16)}:${/^\d{2}$/.test(raw.slice(17, 19)) ? raw.slice(17, 19) : '00'}Z`));
      if (!Number.isFinite(date.getTime()) || !Number.isFinite(local.getTime()) || local.toISOString().slice(0, raw.length === 10 ? 10 : 16) !== raw.slice(0, raw.length === 10 ? 10 : 16)) throw new Error('invalid due: calendar date does not exist');
      out.due = date.toISOString();
    } else if (key === 'amount') {
      let value: number, currency: string;
      if (typeof raw === 'string') {
        const match = raw.trim().match(/^(\d+(?:\.\d{1,2})?)(?:\s+([A-Za-z]{3}))?$/);
        if (!match) throw new Error('invalid amount: use a non-negative number and optional 3-letter currency');
        value = Number(match[1]); currency = (match[2] || 'MXN').toUpperCase();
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
  if (q.impact === 'production') return result('urgent', 'production');
  if (q.due && remaining <= DAY) return result('urgent', remaining <= 0 ? 'due_overdue' : 'due_24h');
  if (q.impact === 'money' && q.due && remaining <= 7 * DAY) return result('urgent', 'money_7d');
  if (q.waits?.who === 'customer' && now.getTime() - Date.parse(q.waits.since) < DAY) return result('urgent', 'customer_waiting_now');
  if (q.impact === 'customer' && !q.due) return result('urgent', 'customer_reply');
  if (q.due && remaining <= 7 * DAY) return result('important', 'due_7d');
  if (q.waits?.who === 'customer') return result('important', 'customer_waiting_long');
  if (q.impact === 'customer') return result('important', 'customer_impact');
  if (q.impact === 'money') return result('important', 'money_impact');
  if (q.waits?.who === 'card') return result('important', 'card_waiting');
  return result('later', 'no_deadline');
}
