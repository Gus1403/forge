export type Schedule = { kind: 'cron'; cron: string; timezone: string } | { kind: 'once'; at: string } | { kind: 'manual' };

const bounds: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const formatter = new Map<string, Intl.DateTimeFormat>();
function localParts(date: Date, timezone: string) {
  let fmt = formatter.get(timezone);
  if (!fmt) { fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' }); formatter.set(timezone, fmt); }
  const parts = Object.fromEntries(fmt.formatToParts(date).map(part => [part.type, part.value]));
  return [Number(parts.minute), Number(parts.hour), Number(parts.day), Number(parts.month), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday), Number(parts.year)] as const;
}
function field(source: string, index: number) {
  const [low, high] = bounds[index];
  const values = new Set<number>();
  for (const item of source.split(',')) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(item);
    if (!match) throw new Error('invalid cron');
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (!step || step > high) throw new Error('invalid cron');
    let start: number, end: number;
    if (match[1] === '*') { start = low; end = high; }
    else if (match[1].includes('-')) { [start, end] = match[1].split('-').map(Number); }
    else { start = Number(match[1]); end = match[2] ? high : start; }
    if (start < low || end > high || start > end) throw new Error('invalid cron');
    for (let value = start; value <= end; value += step) values.add(index === 4 && value === 7 ? 0 : value);
  }
  return values;
}
export function parseCron(cron: string) {
  const pieces = cron.trim().split(/\s+/);
  if (pieces.length !== 5) throw new Error('invalid cron');
  return pieces.map(field);
}
export function validateSchedule(value: unknown): Schedule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid schedule');
  const input = value as Record<string, unknown>;
  if (input.kind === 'manual' && Object.keys(input).length === 1) return { kind: 'manual' };
  if (input.kind === 'once' && Object.keys(input).length === 2 && typeof input.at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(input.at) && Number.isFinite(Date.parse(input.at))) return { kind: 'once', at: new Date(input.at).toISOString() };
  if (input.kind === 'cron' && Object.keys(input).length === 3 && typeof input.cron === 'string' && typeof input.timezone === 'string') {
    parseCron(input.cron);
    try { new Intl.DateTimeFormat('en-US', { timeZone: input.timezone }); } catch { throw new Error('invalid timezone'); }
    return { kind: 'cron', cron: input.cron.trim().replace(/\s+/g, ' '), timezone: input.timezone };
  }
  throw new Error('invalid schedule');
}
export function nextRunAt(schedule: Schedule, after: Date): string | null {
  if (schedule.kind === 'manual') return null;
  if (schedule.kind === 'once') return Date.parse(schedule.at) > after.getTime() ? schedule.at : null;
  const fields = parseCron(schedule.cron);
  const [minute, hour, day, month, weekday] = fields;
  const pieces = schedule.cron.trim().split(/\s+/);
  // Explicit times are appointments. Wildcards and steps count real minutes.
  const appointments = !/[*\/]/.test(pieces[0] + pieces[1]);
  const localTime = (at: number) => {
    const [m, h, d, mo, , y] = localParts(new Date(at), schedule.timezone);
    return Date.UTC(y, mo - 1, d, h, m);
  };
  const start = Math.floor(after.getTime() / 60000) * 60000 + 60000;
  const end = start + 366 * 24 * 60 * 60000;
  let previous = appointments ? localTime(start - 60000) : 0;
  for (let at = start; at < end; at += 60000) {
    const [m, h, d, mo, wd, y] = localParts(new Date(at), schedule.timezone);
    const dayMatch = pieces[2] === '*' ? weekday.has(wd) : pieces[4] === '*' ? day.has(d) : day.has(d) || weekday.has(wd);
    if (appointments) {
      const now = Date.UTC(y, mo - 1, d, h, m);
      const last = previous;
      previous = now;
      if (!month.has(mo) || !dayMatch) continue;
      // Only scan missing minutes on a forward jump. Catch up at the first
      // real minute without losing later appointments on the same day.
      if (now > last + 60000) {
        const midnight = Date.UTC(y, mo - 1, d);
        for (let slot = Math.max(midnight, last + 60000); slot < now; slot += 60000) {
          const index = (slot - midnight) / 60000;
          if (hour.has(Math.floor(index / 60)) && minute.has(index % 60)) return new Date(at).toISOString();
        }
      }
      if (!minute.has(m) || !hour.has(h)) continue;
      // Try yesterday's offset too, even when the search began in the fold.
      const earlier = at - 86400000 + now - localTime(at - 86400000);
      if (earlier < at && localTime(earlier) === now) continue;
      return new Date(at).toISOString();
    }
    if (minute.has(m) && hour.has(h) && month.has(mo) && dayMatch) return new Date(at).toISOString();
  }
  return null;
}
export const automationPresets = [
  { id: 'minutes', label: 'Cada N minutos', minMinutes: 5, cron: '*/{n} * * * *' },
  { id: 'hourly', label: 'Cada hora', cron: '0 * * * *' },
  { id: 'daily', label: 'Cada día', cron: '{minute} {hour} * * *' },
  { id: 'weekdays', label: 'Lunes a viernes', cron: '{minute} {hour} * * 1-5' },
  { id: 'chosen-weekdays', label: 'Días elegidos', cron: '{minute} {hour} * * {days}' },
  { id: 'twice-daily', label: 'Dos veces al día', cron: '{minute} {hour1},{hour2} * * *', sameMinute: true },
] as const;
