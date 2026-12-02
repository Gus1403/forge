// Para ti's importance (docs/ref-api.md, "Para ti computed priority"): the level as a badge (its word, with its colour)
// and why, written from the server's reason code with its date as this device reads it.
import { absolute, cx } from '../format';
import { m } from '../messages';
import { useNow } from '../store';
import type { ComputedPriority, Question } from '../types';

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** How long, in one unit: "25 min", "14 h", "3 días". */
function span(ms: number): string {
  const d = m.dates.prio;
  if (ms < HOUR) return m.dur.min(Math.max(1, Math.floor(ms / MIN)));
  if (ms < 2 * DAY) return d.hoursN(Math.floor(ms / HOUR));
  return d.daysN(Math.floor(ms / DAY));
}
const midnight = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** "en 5 h", "mañana", "en 4 días"; "hace 3 h", "ayer", "hace 2 días" (the days are this device's). */
export function dueWhen(due: string, now: number): string {
  const d = m.dates.prio;
  const at = Date.parse(due);
  const left = at - now;
  const days = Math.round((midnight(at) - midnight(now)) / DAY);
  if (Math.abs(left) >= DAY && days) {
    if (days === 1) return d.tomorrow;
    if (days === -1) return d.yesterday;
    return days > 0 ? d.inTime(d.daysN(days)) : d.agoTime(d.daysN(-days));
  }
  const time = span(Math.abs(left));
  return left > 0 ? d.inTime(time) : d.agoTime(time);
}

/** Why it is where it is. `waiting`: since when a customer waits, when the row says it nowhere else. */
export function reasonText(p: ComputedPriority, now: number, waiting?: string): string {
  const x = m.forge.prio;
  const d = m.dates.prio;
  const due = typeof p.reason.params?.due === 'string' && Number.isFinite(Date.parse(p.reason.params.due)) ? p.reason.params.due : null;
  const past = !!due && Date.parse(due) <= now;
  const dated = due ? (past ? d.overdue : d.dueSoon)(dueWhen(due, now)) : '';
  const tail = due ? (past ? d.overdueTail : d.dueSoonTail)(dueWhen(due, now)) : '';
  const join = (...parts: string[]) => parts.filter(Boolean).join(' · ');
  const wait = waiting ? d.customerFor(span(Math.max(0, now - Date.parse(waiting)))) : '';
  switch (p.reason.code) {
    case 'production':
      return join(x.production, tail);
    case 'due_overdue':
    case 'due_24h':
    case 'due_7d':
      return dated;
    case 'money_7d':
      return join(dated, x.money7d);
    case 'customer_waiting_now':
      return join(wait || x.customerNow, tail);
    case 'customer_waiting_long':
      return join(wait || x.customerLong, tail);
    case 'customer_reply':
      return x.customerReply;
    case 'customer_impact':
      return join(x.customerImpact, tail);
    case 'money_impact':
      return join(x.moneyImpact, tail);
    case 'card_waiting':
      return join(x.cardWaiting, tail);
    case 'no_deadline':
      return join(x.noDeadline, tail);
    default:
      // a code this page does not know yet: its date, if it has one
      return dated;
  }
}

export function LevelBadge({ p }: { p: ComputedPriority }) {
  return (
    <b className="lvl" data-level={p.level}>
      {m.forge.prio.level(p.level)}
    </b>
  );
}

/** The reason line; its date in full on hover. */
export function Reason({ p, q, className }: { p: ComputedPriority; q?: Question | null; className?: string }) {
  const now = useNow();
  const text = reasonText(p, now, q?.waits?.who === 'customer' ? q.waits.since : undefined);
  if (!text) return null;
  const due = p.reason.params?.due;
  return (
    <em className={cx('rsn', className)} title={typeof due === 'string' ? absolute(due) : undefined}>
      {text}
    </em>
  );
}

/** Both on one line: a decision shown alone, the question pinned in a thread. */
export function PriorityLine({ q }: { q: Pick<Question, 'priority'> }) {
  if (!q.priority) return null;
  return (
    <div className="prl">
      <LevelBadge p={q.priority} />
      <Reason p={q.priority} />
    </div>
  );
}
