// Automatizaciones (owner's GO 2026-11-12): the web side of `/api/automations` (docs/ref-api.md, "Automations"). One
// small store the list and the page share, the schedule read as words and built from the server's presets, and the
// few date words they show. Every write goes through these calls; a 403 (a service identity) turns the controls off.
import { useSyncExternalStore } from 'react';
import { ApiError } from './api';
import { m } from './messages';
import type { Card } from './types';
import { statusOf } from './format';

export type Schedule = { kind: 'cron'; cron: string; timezone: string } | { kind: 'once'; at: string } | { kind: 'manual' };
export type RunStatus = 'waiting' | 'running' | 'ok' | 'needs' | 'failed' | 'timeout' | 'skipped';
export interface AutomationRun {
  n: number;
  trigger: 'schedule' | 'manual' | 'agent';
  scheduledAt: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: RunStatus;
  summary: string;
  result: string;
  threadId: string | null;
}
export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  schedule: Schedule;
  agent: string;
  model: string;
  threadMode: 'same' | 'new';
  session: string;
  dir: string;
  createdBy: string;
  createdAt: string;
  nextRunAt: string | null;
  lastRun: AutomationRun | null;
  consecutiveFailures: number;
  pausedReason?: string;
  maxRunMinutes: number;
  instructionsLength?: number;
}
export interface AutomationDetail extends Automation {
  instructions: string;
  /** What its session wrote in notes.md (older servers do not send it). */
  notes?: string;
  runs: AutomationRun[];
}
export interface Preset {
  id: string;
  label: string;
  cron: string;
  minMinutes?: number;
  sameMinute?: boolean;
}
export interface AutomationInput {
  name?: string;
  enabled?: boolean;
  schedule?: Schedule;
  agent?: string;
  model?: string;
  threadMode?: 'same' | 'new';
  instructions?: string;
}

// ---------- calls ----------
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin' };
  if (body !== undefined || method !== 'GET') {
    init.headers = { 'Content-Type': 'application/json' };
    if (body !== undefined) init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (!res.ok) {
    const b = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (res.status === 403) setReadOnly();
    throw new ApiError(res.status, typeof b?.error === 'string' ? b.error : '');
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}
const one = (id: string) => `/api/automations/${encodeURIComponent(id)}`;
export const autoApi = {
  list: () => call<{ automations: Automation[]; presets: Preset[] }>('GET', '/api/automations'),
  detail: (id: string) => call<AutomationDetail>('GET', one(id)),
  runs: (id: string, before: number) => call<{ runs: AutomationRun[] }>('GET', `${one(id)}/runs?before=${before}`),
  create: (body: AutomationInput & { name: string; schedule: Schedule }) => call<AutomationDetail>('POST', '/api/automations', body),
  edit: (id: string, patch: AutomationInput) => call<AutomationDetail>('PATCH', one(id), patch),
  run: (id: string) => call<AutomationDetail>('POST', `${one(id)}/run`),
  pause: (id: string) => call<AutomationDetail>('POST', `${one(id)}/pause`),
  resume: (id: string) => call<AutomationDetail>('POST', `${one(id)}/resume`),
  remove: (id: string) => call<void>('DELETE', one(id)),
};

// ---------- the shared list ----------
let list: Automation[] = [];
let presets: Preset[] = [];
let loaded = false;
let failed = false;
let readOnly = false;
let version = 0;
let loading: Promise<void> | null = null;
let meAsked = false;
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  for (const fn of listeners) fn();
};
function setReadOnly() {
  if (readOnly) return;
  readOnly = true;
  bump();
}
/** Reads the list again (one at a time; a call while one runs waits for it). */
export function refreshAutomations(): Promise<void> {
  if (!meAsked) {
    meAsked = true;
    // a service identity reads but never writes: its controls show disabled from the start
    void fetch('/api/me', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((me: { email?: string } | null) => me?.email?.startsWith('service:') && setReadOnly())
      .catch(() => undefined);
  }
  loading ??= autoApi
    .list()
    .then(
      (r) => {
        list = r.automations;
        presets = r.presets;
        loaded = true;
        failed = false;
      },
      () => {
        failed = true;
      },
    )
    .finally(() => {
      loading = null;
      bump();
    });
  return loading;
}
export function useAutomations() {
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );
  return { list, presets, loaded, failed, readOnly };
}
/** What a write answered (or what it will answer, optimistically) replaces that automation in the list. */
export function putAutomation(a: Automation) {
  const { instructions: _i, notes: _n, runs: _r, ...plain } = a as AutomationDetail;
  const at = list.findIndex((x) => x.id === a.id);
  list = at < 0 ? [...list, plain] : list.map((x, i) => (i === at ? { ...x, ...plain } : x));
  bump();
}
export function dropAutomation(id: string) {
  list = list.filter((x) => x.id !== id);
  bump();
}
export const isReadOnly = () => readOnly;
/** The list answered once (or failed): until then the list cannot tell an automation's session card from a legacy routine. */
export const automationsSettled = () => loaded || failed;
/** The automation a routine card is the session of (`routine-<id>`), when the server has it. */
export function automationOf(card: Card | undefined): Automation | undefined {
  if (!card || card.kind !== 'routine' || !card.id.startsWith('routine-')) return undefined;
  const id = card.id.slice('routine-'.length);
  return list.find((a) => a.id === id);
}
export const cardOfAutomation = (cards: Card[], id: string) => cards.find((c) => c.id === `routine-${id}`);
export const isRunning = (a: Automation, card?: Card) => a.lastRun?.status === 'running' || !!card?.runningSince;
export const lastFailed = (a: Automation) => a.lastRun?.status === 'failed' || a.lastRun?.status === 'timeout';
/** Paused by the server after three failed runs in a row (not by the owner). */
export const pausedByFailures = (a: Automation) => !a.enabled && (a.consecutiveFailures >= 3 || a.pausedReason === 'Tres ejecuciones fallidas seguidas');

/** Why an automation needs the owner, one reason each (its thread asks him, it failed or paused itself, or its
 * result waits unseen); the Automatizaciones screen's first group, and the one number on its entry. */
export type NeedWhy = 'question' | 'failed' | 'paused' | 'unseen';
export function needingYou(list: Automation[], cards: Card[], hidden?: (id: string) => boolean): { item: Automation; why: NeedWhy; card?: Card }[] {
  const out: { item: Automation; why: NeedWhy; card?: Card }[] = [];
  for (const item of list) {
    const card = cardOfAutomation(cards, item.id);
    const st = card && !card.closedAt ? statusOf(card, hidden) : null;
    const why: NeedWhy | null = st === 'ask' ? 'question' : pausedByFailures(item) ? 'paused' : item.enabled && lastFailed(item) ? 'failed' : st === 'done' ? 'unseen' : null;
    if (why) out.push({ item, why, card });
  }
  return out;
}
/** The entry's badge is red only when something in that group failed. */
export const needBad = (need: { why: NeedWhy }[]) => need.some((x) => x.why === 'failed' || x.why === 'paused');

// ---------- the schedule in words ----------
export type Pick =
  | { kind: 'minutes'; n: number }
  | { kind: 'hourly' }
  | { kind: 'daily'; h: number; m: number }
  | { kind: 'weekdays'; h: number; m: number }
  | { kind: 'days'; days: number[]; h: number; m: number }
  | { kind: 'twice'; h1: number; h2: number; m: number }
  | { kind: 'once'; at: string }
  | { kind: 'manual' }
  | { kind: 'custom'; cron: string };

const num = (s: string, lo: number, hi: number) => (/^\d{1,2}$/.test(s) && +s >= lo && +s <= hi ? +s : null);
/** Monday first: 1..6 then 0. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0];
const weekSort = (days: number[]) => [...new Set(days.map((d) => d % 7))].sort((a, b) => WEEK.indexOf(a) - WEEK.indexOf(b));

/** Which preset a schedule is (else Personalizado, its cron kept). */
export function pickOf(s: Schedule): Pick {
  if (s.kind === 'manual') return { kind: 'manual' };
  if (s.kind === 'once') return { kind: 'once', at: s.at };
  const p = s.cron.trim().split(/\s+/);
  const custom = { kind: 'custom' as const, cron: s.cron };
  if (p.length !== 5) return custom;
  const [mi, ho, dom, mon, dow] = p;
  if (dom !== '*' || mon !== '*') return custom;
  const every = /^\*\/(\d{1,2})$/.exec(mi);
  if (every && ho === '*' && dow === '*' && +every[1] >= 5 && +every[1] <= 59) return { kind: 'minutes', n: +every[1] };
  if (mi === '0' && ho === '*' && dow === '*') return { kind: 'hourly' };
  const minute = num(mi, 0, 59);
  if (minute === null) return custom;
  const two = /^(\d{1,2}),(\d{1,2})$/.exec(ho);
  if (two && dow === '*') {
    const h1 = num(two[1], 0, 23);
    const h2 = num(two[2], 0, 23);
    if (h1 !== null && h2 !== null && h1 !== h2) return { kind: 'twice', h1: Math.min(h1, h2), h2: Math.max(h1, h2), m: minute };
    return custom;
  }
  const hour = num(ho, 0, 23);
  if (hour === null) return custom;
  if (dow === '*') return { kind: 'daily', h: hour, m: minute };
  if (dow === '1-5') return { kind: 'weekdays', h: hour, m: minute };
  if (/^[0-7](,[0-7])*$/.test(dow)) {
    const days = weekSort(dow.split(',').map(Number));
    if (days.length === 7) return { kind: 'daily', h: hour, m: minute };
    if (days.join() === '1,2,3,4,5') return { kind: 'weekdays', h: hour, m: minute };
    return { kind: 'days', days, h: hour, m: minute };
  }
  return custom;
}

/** A preset and its values as the schedule the server stores (cron in the zone, once, or manual). */
export function scheduleOf(p: Pick, timezone: string): Schedule {
  switch (p.kind) {
    case 'manual':
      return { kind: 'manual' };
    case 'once':
      return { kind: 'once', at: p.at };
    case 'minutes':
      return { kind: 'cron', cron: `*/${p.n} * * * *`, timezone };
    case 'hourly':
      return { kind: 'cron', cron: '0 * * * *', timezone };
    case 'daily':
      return { kind: 'cron', cron: `${p.m} ${p.h} * * *`, timezone };
    case 'weekdays':
      return { kind: 'cron', cron: `${p.m} ${p.h} * * 1-5`, timezone };
    case 'days':
      return { kind: 'cron', cron: `${p.m} ${p.h} * * ${weekSort(p.days).join(',')}`, timezone };
    case 'twice':
      return { kind: 'cron', cron: `${p.m} ${Math.min(p.h1, p.h2)},${Math.max(p.h1, p.h2)} * * *`, timezone };
    case 'custom':
      return { kind: 'cron', cron: p.cron.trim().replace(/\s+/g, ' '), timezone };
  }
}

/** "9:00" (Spanish), "9:00 AM" (English). */
export const clock = (h: number, mi: number) => (m.clock24 ? `${h}:${String(mi).padStart(2, '0')}` : new Date(2000, 0, 1, h, mi).toLocaleTimeString(m.locale, { hour: 'numeric', minute: '2-digit' }));
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const listWords = (words: string[]) => new Intl.ListFormat(m.locale, { type: 'conjunction' }).format(words);
export const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};
/** "Ciudad de México", "Nueva York", else the zone's city as it is written. */
export const zoneName = (tz: string) => m.auto.zones[tz] ?? tz.split('/').at(-1)!.replaceAll('_', ' ');

/** "Todos los días a las 9:00 · Ciudad de México", "Cada hora · UTC", "Solo cuando la ejecutes". */
export function sentence(s: Schedule, withZone = true): string {
  const a = m.auto.when;
  const p = pickOf(s);
  let words: string;
  switch (p.kind) {
    case 'manual':
      return a.manual;
    case 'once':
      return a.once(dayWords(p.at, null, Date.now(), true), timeIn(p.at, null));
    case 'minutes':
      words = a.minutes(p.n);
      break;
    case 'hourly':
      words = a.hourly;
      break;
    case 'daily':
      words = a.daily(clock(p.h, p.m));
      break;
    case 'weekdays':
      words = a.weekdays(clock(p.h, p.m));
      break;
    case 'days':
      words = p.days.length === 1 ? a.oneDay(a.dayName[p.days[0]], clock(p.h, p.m)) : a.days(cap(listWords(p.days.map((d) => a.dayName[d]))), clock(p.h, p.m));
      break;
    case 'twice':
      words = a.twice(clock(p.h1, p.m), clock(p.h2, p.m));
      break;
    case 'custom':
      words = a.custom;
      break;
  }
  return withZone && s.kind === 'cron' ? `${words} · ${zoneName(s.timezone)}` : words;
}

// ---------- dates in words ----------
const parts = (t: number, tz: string | null) => {
  const f = new Intl.DateTimeFormat('en-CA', { ...(tz ? { timeZone: tz } : {}), year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const o = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { day: `${o.year}-${o.month}-${o.day}`, h: Number(o.hour), mi: Number(o.minute), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday), month: Number(o.month) - 1, date: Number(o.day) };
};
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
const timeIn = (iso: string, tz: string | null) => {
  const p = parts(Date.parse(iso), tz);
  return clock(p.h, p.mi);
};
/** "hoy", "mañana", "ayer", "lun" (within a week), else "14 nov"; `full`: "jue 14 nov". */
function dayWords(iso: string, tz: string | null, now: number, full = false) {
  const p = parts(Date.parse(iso), tz);
  const today = parts(now, tz);
  const d = dayDiff(p.day, today.day);
  const w = m.auto.date;
  if (!full) {
    if (d === 0) return w.today;
    if (d === 1) return w.tomorrow;
    if (d === -1) return w.yesterday;
    if (Math.abs(d) < 7) return w.wd[p.wd];
  }
  return full ? m.dates.wdDayMonth(w.wd[p.wd], p.date, w.month[p.month]) : m.dates.dayMonth(p.date, w.month[p.month]);
}
/** When something runs or ran, in words: "hoy 16:00", "mañana 9:00", "lun 9:00", "14 nov 9:00". */
export const whenWords = (iso: string, tz: string | null, now: number) => `${dayWords(iso, tz, now)} ${timeIn(iso, tz)}`;
/** The zone the schedule reads in (its own for cron), so the next run agrees with the sentence. */
export const zoneOf = (s: Schedule) => (s.kind === 'cron' ? s.timezone : null);
/** "menos de 1 min", "4 min", "1 h 5 min". */
export function duration(from: string, to: string | null, now: number): string {
  const ms = (to ? Date.parse(to) : now) - Date.parse(from);
  const mins = Math.floor(ms / 60000);
  if (!Number.isFinite(mins) || mins < 1) return m.auto.lessThanMin;
  if (mins < 60) return m.dur.min(mins);
  return `${m.dur.h(Math.floor(mins / 60))}${mins % 60 ? ` ${m.dur.min(mins % 60)}` : ''}`;
}
/** The local "YYYY-MM-DDTHH:MM" a datetime-local field shows, and back to ISO. */
export const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export const fromLocalInput = (v: string) => {
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** The prompt a new session starts with when the owner prefers to say it in words (it is not sent until he sends it). */
export const TALK_PROMPT = () => m.auto.talkPrompt;
