import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextRunAt } from '../src/automation-schedule.js';

for (const [timezone, hour, first, tomorrow, nextSunday] of [
  ['Europe/Berlin', 2, '2026-03-29T01:00', '2026-03-30T00:30', '2026-04-05T00:30'],
  ['Europe/Berlin', 2, '2026-10-25T00:30', '2026-10-26T01:30', '2026-11-01T01:30'],
  ['America/New_York', 2, '2026-03-08T07:00', '2026-03-09T06:30', '2026-03-15T06:30'],
  ['America/New_York', 1, '2026-11-01T05:30', '2026-11-02T06:30', '2026-11-08T06:30'],
  ['America/New_York', 2, '2026-11-01T07:30', '2026-11-02T07:30', '2026-11-08T07:30'],
  ['America/Mexico_City', 2, '2026-03-08T08:30', '2026-03-09T08:30', '2026-03-15T08:30'],
  ['America/Mexico_City', 2, '2026-11-01T08:30', '2026-11-02T08:30', '2026-11-08T08:30'],
] as const) for (const weekday of ['*', '0']) {
  test(`${timezone} ${first} ${weekday === '*' ? 'daily' : 'weekly'} runs once on its local date`, () => {
    const schedule = { kind: 'cron', timezone, cron: `30 ${hour} * * ${weekday}` } as const;
    const at = new Date(first + 'Z');
    assert.equal(nextRunAt(schedule, new Date(+at - 7200000)), at.toISOString());
    assert.equal(nextRunAt(schedule, at), new Date((weekday === '*' ? tomorrow : nextSunday) + 'Z').toISOString());
  });
}

for (const [day, first, afternoon] of [
  ['2026-03-29', '01:00', '12:30'],
  ['2026-10-25', '00:30', '13:30'],
]) test('Berlin multiple times on ' + day, () => {
  const schedule = { kind: 'cron', timezone: 'Europe/Berlin', cron: '30 2,14 * * *' } as const;
  const time = (hm: string) => new Date(day + 'T' + hm + 'Z');
  assert.equal(nextRunAt(schedule, time('00:00')), time(first).toISOString());
  assert.equal(nextRunAt(schedule, time(first)), time(afternoon).toISOString());
});

test('Berlin interval schedules still match real minutes', () => {
  const next = (cron: string, after: string) => nextRunAt({ kind: 'cron', timezone: 'Europe/Berlin', cron }, new Date(after));
  assert.equal(next('0 */6 * * *', '2026-03-28T23:00Z'), '2026-03-29T04:00:00.000Z');
  assert.equal(next('30 */2 * * *', '2026-10-25T00:30Z'), '2026-10-25T01:30:00.000Z');
});
