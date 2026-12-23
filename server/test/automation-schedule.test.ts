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
