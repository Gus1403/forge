// Automatizaciones (owner's GO 2026-11-12): an automation does one job by itself, when the owner says, in a session that
// owns it. The list's section (one row per automation: its name and one fact), the list page, an automation's page
// (Cuándo, Instrucciones, Sesión, its notes and its Historial; a draft of the same page creates one), and a run's result
// in the document panel. Every write is optimistic and rolls back with a toast; a service identity sees them disabled.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalendarClock, Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, ExternalLink, FileText, Minus, MessageSquareText, Pause, Play, Plus, Trash2 } from 'lucide-react';
import { ApiError, linkHref } from '../api';
import { boardRoute, linkAttrs, linkLabel } from '../links';
import { cx } from '../format';
import { m } from '../messages';
import { docs, go, href, isHiddenQuestion, useNow, type Doc } from '../store';
import type { Board, Card, Options } from '../types';
import { draft } from '../chat/Composer';
import { Spinner } from './Glyph';
import { Confirm } from './CardMenu';
import { ModelChip } from './NewSession';
import {
  autoApi,
  browserZone,
  cardOfAutomation,
  clock,
  dropAutomation,
  duration,
  fromLocalInput,
  isRunning,
  lastFailed,
  pausedByFailures,
  pickOf,
  putAutomation,
  refreshAutomations,
  scheduleOf,
  sentence,
  toLocalInput,
  useAutomations,
  whenWords,
  WEEK,
  zoneName,
  zoneOf,
  type Automation,
  type AutomationDetail,
  type AutomationRun,
  type Pick as SchedulePick,
  type Preset,
  type Schedule,
  needingYou,
} from '../automations';
import './automations.css';

const a = m.auto;
type Toast = (text: string) => void;

// ---------- keeping the list current ----------
/**
 * The list is read once, again whenever a routine card's run facts change in the board's stream (a run started or
 * ended), every minute (the next run moves on), and when the tab comes back.
 */
export function useAutomationSync(cards: Card[]) {
  const sig = cards
    .filter((c) => c.kind === 'routine')
    .map((c) => `${c.id}:${c.runningSince ?? ''}:${c.waitingSince ?? ''}:${c.lastStatus ?? ''}:${c.lastRunAt ?? ''}:${c.title ?? ''}`)
    .join('|');
  useEffect(() => {
    const t = window.setTimeout(() => void refreshAutomations(), 250);
    return () => window.clearTimeout(t);
  }, [sig]);
  useEffect(() => {
    const t = window.setInterval(() => document.visibilityState === 'visible' && void refreshAutomations(), 60000);
    const shown = () => document.visibilityState === 'visible' && void refreshAutomations();
    document.addEventListener('visibilitychange', shown);
    return () => {
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', shown);
    };
  }, []);
}

/** The one fact a row (or a list line) shows: running, paused, failed last time, else the next run in words. */
function Fact({ item, card, words }: { item: Automation; card?: Card; words?: boolean }) {
  const now = useNow();
  if (card?.waitingSince || item.lastRun?.status === 'waiting') return <span className="afact" data-fact="waiting">{a.waiting}</span>;
  if (isRunning(item, card))
    return (
      <span className="afact" data-fact="running">
        <Spinner size={13} label={a.running} />
        {words && <span>{a.running}</span>}
      </span>
    );
  if (!item.enabled)
    return (
      <span className={cx('afact', pausedByFailures(item) && 'bad')} data-fact="paused" title={pausedByFailures(item) ? a.pausedFailures : a.paused}>
        <Pause size={12} aria-label={pausedByFailures(item) ? a.pausedFailures : a.paused} role="img" />
        {words && <span>{pausedByFailures(item) ? a.pausedFailures : a.paused}</span>}
      </span>
    );
  if (lastFailed(item))
    return (
      <span className="afact bad" data-fact="failed" title={a.failed}>
        <i className="adot" role="img" aria-label={a.failed} />
        {words && <span>{a.failed}</span>}
      </span>
    );
  const next = item.nextRunAt ? whenWords(item.nextRunAt, zoneOf(item.schedule), now) : null;
  return (
    <span className="afact" data-fact={next ? 'next' : 'manual'}>
      {next ?? a.manualRow}
    </span>
  );
}

// ---------- their own screen (the 10 points, 8: an entry under Para ti; the phone reaches it from the top of the list)
/** Activas and En pausa, each automation one row (its name and one fact, as the list showed it), "+ Nueva", and its
 * page on a click (on a phone the page has a back arrow to this list). */
export function AutomationsIndex({ cards, phone }: { cards: Card[]; phone: boolean }) {
  const { list, loaded, failed, readOnly } = useAutomations();
  useEffect(() => void refreshAutomations(), []);
  const rows = [...list].sort((x, y) => x.name.localeCompare(y.name, m.locale));
  // owner 2026-11-13: what needs him first, each with its reason (and then not again under Activas / En pausa)
  const need = needingYou(rows, cards, isHiddenQuestion);
  const needs = new Set(need.map((x) => x.item.id));
  const sections = [
    { id: 'active', label: a.activeSection, items: rows.filter((x) => x.enabled && !needs.has(x.id)) },
    { id: 'paused', label: a.pausedSection, items: rows.filter((x) => !x.enabled && !needs.has(x.id)) },
  ].filter((x) => x.items.length);
  return (
    <div className="autov" data-autos="index">
      <div className="oh">
        {phone && (
          <a className="ib back" href={href.home} title={m.back} aria-label={m.back}>
            <ChevronLeft size={20} />
          </a>
        )}
        <div className="tt">
          <h1>{a.title}</h1>
        </div>
        {!readOnly && (
          <a className="b" href={href.newAutomation} data-act="new-automation">
            <Plus size={14} aria-hidden="true" />
            {phone ? a.newShort : a.new}
          </a>
        )}
      </div>
      <div className="autob">
        <div className="autoc">
          {!loaded && <p className="muted small">{failed ? a.loadFailed : m.loading}</p>}
          {loaded && !rows.length && (
            <div className="aempty">
              <CalendarClock size={22} aria-hidden="true" />
              <p>{a.noneHint}</p>
              {!readOnly && (
                <a className="b p" href={href.newAutomation}>
                  {a.new}
                </a>
              )}
            </div>
          )}
          {need.length > 0 && (
            <section className="asec" data-section="need" aria-label={a.needSection}>
              <h2 className="ash">
                {a.needSection} <span>· {need.length}</span>
              </h2>
              <ul className="alist">
                {need.map(({ item, why, card }) => (
                  <li key={item.id}>
                    {/* a question or an unseen result is read in its thread; a failure on its page */}
                    <a href={card && (why === 'question' || why === 'unseen') ? href.card(card.id) : href.automation(item.id)} data-auto={item.id} data-why={why}>
                      <span className="an">
                        <b>{item.name}</b>
                      </span>
                      <span className={cx('afact', (why === 'failed' || why === 'paused') && 'bad')} data-fact={why}>
                        <i className="adot" aria-hidden="true" />
                        <span>{a.why[why]}</span>
                      </span>
                      <ChevronRight size={15} className="chev" aria-hidden="true" />
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {sections.map((sec) => (
            <section key={sec.id} className="asec" data-section={sec.id} aria-label={sec.label}>
              <h2 className="ash">
                {sec.label} <span>· {sec.items.length}</span>
              </h2>
              <ul className="alist">
                {sec.items.map((item) => (
                  <li key={item.id}>
                    <a href={href.automation(item.id)} data-auto={item.id}>
                      <span className="an">
                        <b>{item.name}</b>
                      </span>
                      <Fact item={item} card={cardOfAutomation(cards, item.id)} words />
                      <ChevronRight size={15} className="chev" aria-hidden="true" />
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------- the automation's page ----------
interface PageProps {
  /** null: a new one (the draft). */
  id: string | null;
  cards: Card[];
  boards: Board[];
  options: Options | null;
  reloadOptions: () => Promise<void>;
  phone: boolean;
  toast: Toast;
}

/** What a draft or an automation holds while the owner edits it. */
interface Form {
  name: string;
  schedule: Schedule;
  instructions: string;
  threadMode: 'same' | 'new';
  agent: string;
  model: string;
}

const reasonText = (err: unknown) => (err instanceof ApiError && err.status === 403 ? a.readOnly : null);

export function AutomationPage(props: PageProps) {
  // a new one and an existing one are different pages (their state never carries over)
  return props.id ? <Existing key={props.id} {...props} id={props.id} /> : <Draft {...props} />;
}

function Existing({ id, cards, options, reloadOptions, phone, toast }: PageProps & { id: string }) {
  const { list, presets, readOnly } = useAutomations();
  const [detail, setDetail] = useState<AutomationDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [older, setOlder] = useState<AutomationRun[]>([]);
  const [noMore, setNoMore] = useState(false);
  const [starting, setStarting] = useState(false);
  const [asking, setAsking] = useState(false);
  const live = useRef<AutomationDetail | null>(null);
  live.current = detail;
  const card = cardOfAutomation(cards, id);

  const load = useCallback(async () => {
    try {
      const d = await autoApi.detail(id);
      setDetail(d);
      setLoadFailed(false);
      putAutomation(d);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setMissing(true);
      else setLoadFailed(true);
    }
  }, [id]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    if (!options) void reloadOptions().catch(() => undefined);
  }, [options, reloadOptions]);
  // a run's result in the panel belongs to this page
  useEffect(() => () => void (docs.get()?.kind === 'run' && docs.close()), []);

  // the list's copy changed (a run started or ended, the next run moved, its session edited it): read it again
  const entry = list.find((x) => x.id === id);
  const key = (x: Automation | null | undefined) => (x ? [x.enabled, x.nextRunAt, x.lastRun?.n, x.lastRun?.status, x.consecutiveFailures, x.name, x.instructionsLength ?? ''].join('|') : '');
  const entryKey = entry ? key({ ...entry, instructionsLength: undefined }) : '';
  useEffect(() => {
    if (entry && live.current && entryKey !== key({ ...live.current, instructionsLength: undefined })) void load();
  }, [entryKey]);
  const running = !!detail && isRunning(detail, card);
  // while it runs, its page follows it
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => void load(), 4000);
    return () => window.clearInterval(t);
  }, [running, load]);

  /** Optimistic: what the owner did shows at once; a refusal puts it back and says why. */
  const mutate = async (shown: Partial<AutomationDetail>, send: () => Promise<AutomationDetail>, failText = a.failedSave) => {
    const before = live.current;
    if (!before || readOnly) return false;
    const next = { ...before, ...shown };
    setDetail(next);
    putAutomation(next);
    try {
      const got = await send();
      setDetail((now) => ({ ...got, instructions: now?.instructions ?? got.instructions }));
      putAutomation(got);
      return true;
    } catch (err) {
      setDetail(before);
      putAutomation(before);
      toast(reasonText(err) ?? failText);
      return false;
    }
  };

  if (missing)
    return (
      <div className="autov">
        <div className="empty">
          <p>{a.missing}</p>
          <a className="b" href={href.automations}>
            {a.backToList}
          </a>
        </div>
      </div>
    );
  if (!detail)
    return (
      <div className="autov" aria-busy={!loadFailed}>
        <div className="oh">
          {phone && (
            <a className="ib back" href={href.automations} title={a.backToList} aria-label={a.backToList}>
              <ChevronLeft size={20} />
            </a>
          )}
          <div className="tt">{loadFailed ? <h1>{a.failedLoad}</h1> : <span className="sk" style={{ width: 180, height: 14, display: 'block' }} />}</div>
        </div>
        {loadFailed && (
          <div className="empty small">
            <button className="b" onClick={() => void load()}>
              {m.retry}
            </button>
          </div>
        )}
      </div>
    );

  const run = async () => {
    if (readOnly || running || starting) return;
    setStarting(true);
    const at = new Date().toISOString();
    const shown: AutomationRun = { n: (detail.runs[0]?.n ?? detail.lastRun?.n ?? 0) + 1, trigger: 'manual', scheduledAt: null, startedAt: at, finishedAt: null, status: 'running', summary: '', result: '', threadId: null };
    const ok = await mutate({ lastRun: shown, runs: [shown, ...detail.runs] }, () => autoApi.run(id), a.failedRun);
    setStarting(false);
    if (ok) toast(a.started);
    // a refused start is a failed run in its history: read it
    else void load();
  };
  const setEnabled = (on: boolean) =>
    void mutate(on ? { enabled: true, pausedReason: undefined, consecutiveFailures: 0 } : { enabled: false, nextRunAt: null }, () => (on ? autoApi.resume(id) : autoApi.pause(id))).then((ok) => ok && toast(on ? a.resumed : a.pausedToast));
  const runs = [...detail.runs, ...older.filter((r) => !detail.runs.some((x) => x.n === r.n))];
  const moreRuns = async () => {
    const last = runs.at(-1);
    if (!last) return;
    try {
      const got = await autoApi.runs(id, last.n);
      setOlder((o) => [...o, ...got.runs]);
      if (got.runs.length < 20) setNoMore(true);
    } catch {
      toast(a.failedLoad);
    }
  };
  const canMore = !noMore && runs.length >= 20 && (runs.at(-1)?.n ?? 1) > 1;

  return (
    <div className="autov" data-auto-page={id}>
      <div className="oh ahead">
        {phone && (
          <a className="ib back" href={href.automations} title={a.backToList} aria-label={a.backToList}>
            <ChevronLeft size={20} />
          </a>
        )}
        <div className="tt">
          <NameField value={detail.name} disabled={readOnly} onSave={(name) => void mutate({ name }, () => autoApi.edit(id, { name }))} />
        </div>
        {!phone && <HeadControls detail={detail} running={running || starting} readOnly={readOnly} onEnabled={setEnabled} onRun={() => void run()} />}
      </div>
      <div className="autob">
        <div className="autoc">
          {phone && <HeadControls detail={detail} running={running || starting} readOnly={readOnly} onEnabled={setEnabled} onRun={() => void run()} />}
          {readOnly && <p className="aro">{a.readOnly}</p>}
          {pausedByFailures(detail) && (
            <div className="abanner" role="status">
              <CircleAlert size={16} aria-hidden="true" />
              <p>{a.banner}</p>
              <button className="b" disabled={readOnly} onClick={() => setEnabled(true)}>
                {a.resume}
              </button>
            </div>
          )}
          <When detail={detail} presets={presets} disabled={readOnly} onSave={(schedule) => mutate({ schedule }, () => autoApi.edit(id, { schedule }))} />
          <Instructions id={id} initial={detail.instructions} disabled={readOnly} />
          <SessionSection
            form={{ threadMode: detail.threadMode, agent: detail.agent, model: detail.model }}
            options={options}
            card={card}
            disabled={readOnly}
            busy={running}
            onChange={(patch) => void mutate(patch, () => autoApi.edit(id, patch))}
          />
          <Notes text={detail.notes ?? ''} />
          <History id={id} name={detail.name} runs={runs} more={canMore} onMore={() => void moreRuns()} cards={cards} />
          <div className="afoot">
            <button className="b quiet danger" data-act="delete-automation" disabled={readOnly} onClick={() => (running ? toast(a.removeRunning) : setAsking(true))}>
              <Trash2 size={14} aria-hidden="true" />
              {a.remove}
            </button>
          </div>
        </div>
      </div>
      {asking && (
        <Confirm
          title={a.removeTitle(detail.name)}
          body={a.removeBody}
          action={a.removeAction}
          danger
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            const before = live.current!;
            dropAutomation(id);
            go(href.automations);
            autoApi.remove(id).then(
              () => toast(a.removed),
              (err) => {
                putAutomation(before);
                toast(reasonText(err) ?? (err instanceof ApiError && err.status === 409 ? a.removeRunning : a.failedSave));
              },
            );
          }}
        />
      )}
    </div>
  );
}

/** Activa / Pausada and Ejecutar ahora: in the header on a desk, first in the page on a phone. */
function HeadControls({ detail, running, readOnly, onEnabled, onRun }: { detail: AutomationDetail; running: boolean; readOnly: boolean; onEnabled: (on: boolean) => void; onRun: () => void }) {
  return (
    <div className="actl">
      <Switch on={detail.enabled} disabled={readOnly} onChange={onEnabled} />
      <button className="b arun" data-act="run-now" disabled={readOnly || running} onClick={onRun} aria-busy={running}>
        {running ? <Spinner size={13} /> : <Play size={13} aria-hidden="true" />}
        {running ? a.runningNow : a.runNow}
      </button>
    </div>
  );
}

/** Activa / Pausada. */
function Switch({ on, disabled, onChange }: { on: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  return (
    <button className={cx('aswitch', on && 'on')} role="switch" aria-checked={on} disabled={disabled} onClick={() => onChange(!on)} data-act="enabled">
      <span className="trk" aria-hidden="true">
        <i />
      </span>
      <span className="lbl">{on ? a.active : a.pausedWord}</span>
    </button>
  );
}

/** The name: a click renames it in place (Enter or leaving saves, Esc cancels). */
function NameField({ value, disabled, onSave }: { value: string; disabled: boolean; onSave: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value);
  const done = useRef(false);
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!editing) return;
    box.current?.focus();
    box.current?.select();
  }, [editing]);
  if (!editing)
    return (
      <h1>
        <button className="aname" disabled={disabled} title={disabled ? value : a.rename} onClick={() => (setText(value), (done.current = false), setEditing(true))} data-act="rename">
          {value}
        </button>
      </h1>
    );
  const save = () => {
    if (done.current) return;
    done.current = true;
    setEditing(false);
    const next = text.trim();
    if (next && next !== value) onSave(next.slice(0, 120));
  };
  return (
    <input
      ref={box}
      className="rename h1"
      value={text}
      maxLength={120}
      aria-label={a.nameLabel}
      onChange={(e) => setText(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          save();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          done.current = true;
          setEditing(false);
        }
      }}
    />
  );
}

// ---------- Cuándo ----------
function When({ detail, presets, disabled, onSave }: { detail: AutomationDetail; presets: Preset[]; disabled: boolean; onSave: (s: Schedule) => Promise<boolean> }) {
  const now = useNow();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const tz = zoneOf(detail.schedule);
  const next = !detail.enabled ? a.when.pausedNext : detail.nextRunAt ? a.when.next(whenWords(detail.nextRunAt, tz, now)) : detail.schedule.kind === 'manual' ? null : a.when.noNext;
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => opener.current?.focus());
  };
  return (
    <section className="asec" aria-labelledby="a-when">
      <h2 id="a-when">{a.when.label}</h2>
      <button ref={opener} className={cx('awhen', open && 'on')} aria-expanded={open} disabled={disabled} onClick={() => (open ? close() : setOpen(true))} data-act="when">
        <CalendarClock size={16} aria-hidden="true" />
        <span className="ws">{sentence(detail.schedule)}</span>
        <ChevronDown size={15} className="chev" aria-hidden="true" />
      </button>
      {next && !open && <p className="anext">{next}</p>}
      {open && (
        <ScheduleEditor
          value={detail.schedule}
          presets={presets}
          onCancel={close}
          onSave={(s) => {
            close();
            void onSave(s);
          }}
        />
      )}
    </section>
  );
}

const KINDS = ['minutes', 'hourly', 'daily', 'weekdays', 'days', 'twice', 'once', 'manual'] as const;
const PRESET_OF: Record<string, string> = { minutes: 'minutes', hourly: 'hourly', daily: 'daily', weekdays: 'weekdays', days: 'chosen-weekdays', twice: 'twice-daily' };
const MINUTE_STEPS = [5, 10, 15, 20, 30, 45];
const ZONES = ['America/Mexico_City', 'America/Monterrey', 'America/Cancun', 'America/Tijuana', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Bogota', 'America/Lima', 'America/Santiago', 'America/Argentina/Buenos_Aires', 'America/Sao_Paulo', 'Europe/Madrid', 'Europe/London', 'UTC'];
const hhmm = (h: number, mi: number) => `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
const fromTime = (v: string) => {
  const [h, mi] = v.split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(mi) ? { h, m: mi } : null;
};
/** The time a preset carries over when the owner switches to another one. */
const timeOf = (p: SchedulePick) => ('h' in p ? { h: p.h, m: p.m } : 'h1' in p ? { h: p.h1, m: p.m } : { h: 9, m: 0 });

/** What a pick lacks before it can be saved (a day, a future date, a cron the server reads). */
function problemOf(p: SchedulePick): string | null {
  if (p.kind === 'days' && !p.days.length) return a.when.pickDay;
  if (p.kind === 'once' && !(Date.parse(p.at) > Date.now())) return a.when.pickDate;
  if (p.kind === 'custom' && p.cron.trim().split(/\s+/).length !== 5) return a.when.cronBad;
  return null;
}

/**
 * The small editor under the sentence, built from the server's presets: how often (chips), its values, the zone; and,
 * only for a schedule no preset reads, its cron under Avanzado. `live`: the new-automation form applies every change
 * at once (no Guardar).
 */
function ScheduleEditor({ value, presets, onSave, onCancel, live }: { value: Schedule; presets: Preset[]; onSave: (s: Schedule) => void; onCancel?: () => void; live?: boolean }) {
  const [pick, setPick] = useState<SchedulePick>(() => pickOf(value));
  const [tz, setTz] = useState(() => (value.kind === 'cron' ? value.timezone : browserZone()));
  const box = useRef<HTMLDivElement>(null);
  const custom = pickOf(value).kind === 'custom' || pick.kind === 'custom';
  const problem = problemOf(pick);
  const apply = (p: SchedulePick, zone = tz) => {
    setPick(p);
    if (live && !problemOf(p)) onSave(scheduleOf(p, zone));
  };
  useEffect(() => {
    if (!live) box.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus();
  }, []);
  const minMinutes = presets.find((x) => x.id === 'minutes')?.minMinutes ?? 5;
  // the catalogue's words in the chosen language; the server's own label only for a kind the catalogue does not name
  const label = (k: string) => a.when.kinds[k] ?? presets.find((x) => x.id === PRESET_OF[k])?.label ?? k;
  const choose = (k: (typeof KINDS)[number] | 'custom') => {
    if (k === pick.kind) return;
    const t = timeOf(pick);
    const next: SchedulePick =
      k === 'minutes' ? { kind: 'minutes', n: 15 } : k === 'hourly' ? { kind: 'hourly' } : k === 'daily' ? { kind: 'daily', ...t } : k === 'weekdays' ? { kind: 'weekdays', ...t } : k === 'days' ? { kind: 'days', days: [1, 3, 5], ...t } : k === 'twice' ? { kind: 'twice', h1: t.h, h2: Math.min(23, t.h + 9 > 23 ? t.h - 9 : t.h + 9), m: t.m } : k === 'once' ? { kind: 'once', at: new Date(Math.ceil((Date.now() + 3600000) / 3600000) * 3600000).toISOString() } : k === 'manual' ? { kind: 'manual' } : { kind: 'custom', cron: value.kind === 'cron' ? value.cron : '0 9 * * *' };
    apply(next);
  };
  const save = () => {
    if (problem) return;
    onSave(scheduleOf(pick, tz));
  };
  return (
    <div
      ref={box}
      className={cx('aed', live && 'live')}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && onCancel) {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        } else if (e.key === 'Enter' && !live && !(e.target instanceof HTMLSelectElement) && !(e.target instanceof HTMLButtonElement)) {
          e.preventDefault();
          save();
        }
      }}
    >
      <div className="achips" role="radiogroup" aria-label={a.when.repeat}>
        {[...KINDS, ...(custom ? (['custom'] as const) : [])].map((k) => (
          <button key={k} role="radio" aria-checked={pick.kind === k} className={cx('achip', pick.kind === k && 'on')} data-kind={k} onClick={() => choose(k)}>
            {label(k)}
          </button>
        ))}
      </div>
      <div className="aparams">
        {pick.kind === 'minutes' && (
          <label className="afield">
            <span>{a.when.every}</span>
            <select className="asel" value={pick.n} onChange={(e) => apply({ kind: 'minutes', n: Number(e.target.value) })} data-field="minutes">
              {[...new Set([...MINUTE_STEPS.filter((n) => n >= minMinutes), pick.n])].sort((x, y) => x - y).map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <span>{a.when.minutesWord}</span>
          </label>
        )}
        {pick.kind === 'days' && (
          <div className="adays" role="group" aria-label={a.when.on}>
            {WEEK.map((d) => {
              const on = pick.days.includes(d);
              return (
                <button key={d} className={cx('aday', on && 'on')} aria-pressed={on} aria-label={a.when.dayName[d]} title={a.when.dayName[d]} data-day={d} onClick={() => apply({ ...pick, days: on ? pick.days.filter((x) => x !== d) : [...pick.days, d] })}>
                  {a.when.dayShort[d]}
                </button>
              );
            })}
          </div>
        )}
        {(pick.kind === 'daily' || pick.kind === 'weekdays' || pick.kind === 'days') && (
          <label className="afield">
            <span>{a.when.at}</span>
            <input className="atime" type="time" step={60} value={hhmm(pick.h, pick.m)} onChange={(e) => { const t = fromTime(e.target.value); if (t) apply({ ...pick, ...t }); }} data-field="time" />
          </label>
        )}
        {pick.kind === 'twice' && (
          <div className="afield">
            <label className="afield">
              <span>{a.when.at}</span>
              <input className="atime" type="time" step={60} value={hhmm(pick.h1, pick.m)} onChange={(e) => { const t = fromTime(e.target.value); if (t) apply({ ...pick, h1: t.h, h2: t.h === pick.h2 ? (t.h + 12) % 24 : pick.h2, m: t.m }); }} data-field="time" aria-label={a.when.at} />
            </label>
            <label className="afield">
              <span>{a.when.and}</span>
              <select className="asel" value={pick.h2} onChange={(e) => apply({ ...pick, h2: Number(e.target.value) })} data-field="time2" aria-label={a.when.and}>
                {Array.from({ length: 24 }, (_, h) => h)
                  .filter((h) => h !== pick.h1)
                  .map((h) => (
                    <option key={h} value={h}>
                      {clock(h, pick.m)}
                    </option>
                  ))}
              </select>
            </label>
          </div>
        )}
        {pick.kind === 'once' && (
          <label className="afield">
            <span>{a.when.date}</span>
            <input className="atime" type="datetime-local" value={toLocalInput(pick.at)} onChange={(e) => { const at = fromLocalInput(e.target.value); if (at) apply({ kind: 'once', at }); }} data-field="once" />
          </label>
        )}
        {pick.kind !== 'once' && pick.kind !== 'manual' && (
          <label className="afield">
            <span>{a.when.zone}</span>
            <select
              className="asel"
              value={tz}
              onChange={(e) => {
                setTz(e.target.value);
                apply(pick, e.target.value);
              }}
              data-field="zone"
            >
              {[...new Set([tz, browserZone(), ...ZONES])].map((z) => (
                <option key={z} value={z}>
                  {zoneName(z)}
                </option>
              ))}
            </select>
          </label>
        )}
        {pick.kind === 'custom' && (
          <div className="aadv">
            <span className="h">{a.when.advanced}</span>
            <label className="afield col">
              <span>{a.when.cron}</span>
              <input className="acron" spellCheck={false} autoCapitalize="off" autoCorrect="off" value={pick.cron} onChange={(e) => apply({ kind: 'custom', cron: e.target.value })} data-field="cron" />
              <small>{a.when.cronHint}</small>
            </label>
          </div>
        )}
      </div>
      {problem && <p className="aprob">{problem}</p>}
      {!live && (
        <div className="aedf">
          <span className="prev">{problem ? '' : sentence(scheduleOf(pick, tz))}</span>
          <button className="b quiet" onClick={onCancel}>
            {a.when.cancel}
          </button>
          <button className="b p" disabled={!!problem} onClick={save} data-act="save-when">
            {a.when.save}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- Instrucciones ----------
/** Grows with its text; the page scrolls, never the box. */
function useAutoGrow(ref: React.RefObject<HTMLTextAreaElement | null>, value: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value, ref]);
}

/** Saved 1 s after he stops typing and when he leaves the box, with a quiet mark; a refusal keeps his text and offers Reintentar. */
function Instructions({ id, initial, disabled }: { id: string; initial: string; disabled: boolean }) {
  const [text, setText] = useState(initial);
  const [mark, setMark] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const saved = useRef(initial);
  const timer = useRef<number | undefined>(undefined);
  const box = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(text);
  latest.current = text;
  useAutoGrow(box, text);
  // its session may edit the file too: while the owner is not editing, the page shows the file as it is now
  useEffect(() => {
    if (document.activeElement !== box.current && latest.current === saved.current && initial !== saved.current) {
      saved.current = initial;
      setText(initial);
    }
  }, [initial]);
  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    const value = latest.current;
    if (value === saved.current) return;
    setMark('saving');
    try {
      const got = await autoApi.edit(id, { instructions: value });
      saved.current = value;
      putAutomation(got);
      setMark(latest.current === value ? 'saved' : 'idle');
    } catch {
      setMark('failed');
    }
  }, [id]);
  // leaving the page saves what is pending
  useEffect(() => () => void (latest.current !== saved.current && save()), [save]);
  return (
    <section className="asec" aria-labelledby="a-ins">
      <div className="ash">
        <h2 id="a-ins">{a.instructions}</h2>
        <span className={cx('amark', mark)} role="status" aria-live="polite">
          {mark === 'saving' && a.saving}
          {mark === 'saved' && (
            <>
              <Check size={12} aria-hidden="true" />
              {a.saved}
            </>
          )}
          {mark === 'failed' && (
            <>
              {a.notSaved} ·{' '}
              <button className="linkb inl" onClick={() => void save()}>
                {a.retry}
              </button>
            </>
          )}
        </span>
      </div>
      <textarea
        ref={box}
        className="ains"
        value={text}
        disabled={disabled}
        placeholder={a.instructionsPlaceholder}
        aria-label={a.instructions}
        spellCheck
        onChange={(e) => {
          setText(e.target.value);
          if (mark !== 'failed') setMark('idle');
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => void save(), 1000);
        }}
        onBlur={() => void save()}
        data-field="instructions"
      />
    </section>
  );
}

// ---------- Sesión ----------
function SessionSection({ form, options, card, disabled, busy, onChange }: { form: Pick3; options: Options | null; card: Card | undefined; disabled: boolean; busy: boolean; onChange: (patch: Partial<Pick3>) => void }) {
  return (
    <section className="asec" aria-labelledby="a-ses">
      <h2 id="a-ses">{a.session}</h2>
      <div className="aradio" role="radiogroup" aria-labelledby="a-ses">
        {(['same', 'new'] as const).map((k) => (
          <button key={k} role="radio" aria-checked={form.threadMode === k} className={cx('aopt', form.threadMode === k && 'on')} disabled={disabled || (busy && form.threadMode !== k)} onClick={() => form.threadMode !== k && onChange({ threadMode: k })} data-mode={k}>
            <span className="dot" aria-hidden="true" />
            <span className="ml">
              {k === 'same' ? a.same : a.fresh}
              <small>{k === 'same' ? a.sameHint : a.freshHint}</small>
            </span>
          </button>
        ))}
      </div>
      <div className="arow2">
        <span className="k">{a.runsOn}</span>
        {options ? (
          <span className={cx('amodel', disabled && 'off')}>
            <ModelChip options={options} agent={form.agent} model={form.model} account="auto" onPick={(agent, model) => (agent !== form.agent || model !== form.model) && onChange({ agent, model })} />
          </span>
        ) : (
          <span className="muted small">{m.loading}</span>
        )}
        <span className="sp" />
        {card && (
          <a className="b quiet" href={href.card(card.id)} data-act="open-session">
            <MessageSquareText size={14} aria-hidden="true" />
            {a.openSession}
          </a>
        )}
      </div>
    </section>
  );
}
type Pick3 = Pick<Form, 'threadMode' | 'agent' | 'model'>;

// ---------- Notas ----------
function Notes({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const shown = text.trim();
  if (!shown) return null;
  const long = shown.split('\n').length > 10 || shown.length > 900;
  return (
    <section className="asec" aria-labelledby="a-notes">
      <h2 id="a-notes">{a.notes}</h2>
      <div className={cx('anotes', long && !all && 'clip')} data-field="notes">
        {shown}
      </div>
      {long && (
        <button className="linkb more" onClick={() => setAll((x) => !x)} aria-expanded={all}>
          {all ? a.showLess : a.showAll}
        </button>
      )}
    </section>
  );
}

// ---------- Historial ----------
function RunGlyph({ status }: { status: AutomationRun['status'] }) {
  const word = a.status[status];
  if (status === 'running' || status === 'waiting') return <Spinner size={13} label={word} />;
  if (status === 'ok') return <Check size={14} className="rok" role="img" aria-label={word} />;
  if (status === 'needs')
    return (
      <span className="fq" role="img" aria-label={word}>
        ?
      </span>
    );
  if (status === 'skipped') return <Minus size={14} className="rskip" role="img" aria-label={word} />;
  return <i className="adot" role="img" aria-label={word} />;
}

/** The runs a run panel can show, by automation and number (filled when a row opens it). */
const shownRuns = new Map<string, { run: AutomationRun; name: string }>();

function History({ id, name, runs, more, onMore, cards }: { id: string; name: string; runs: AutomationRun[]; more: boolean; onMore: () => void; cards: Card[] }) {
  const now = useNow();
  const card = cardOfAutomation(cards, id);
  return (
    <section className="asec" aria-labelledby="a-hist">
      <h2 id="a-hist">{a.history}</h2>
      {!runs.length && <p className="muted small">{a.historyEmpty}</p>}
      {runs.length > 0 && (
        <ul className="ahist">
          {runs.map((r) => {
            const open = () => {
              shownRuns.set(`${id}:${r.n}`, { run: r, name });
              docs.open({ kind: 'run', cardId: null, automationId: id, n: r.n, title: `${name} · ${whenWords(r.startedAt, null, now)}` });
            };
            const hasResult = !!r.result && (!!boardRoute(r.result) || !!(card && linkHref(card, r.result)) || /^https?:/i.test(r.result));
            return (
              <li key={r.n} data-status={r.status} data-n={r.n}>
                <span className="g">
                  <RunGlyph status={r.status} />
                </span>
                <div className="hb">
                  <div className="hl">
                    <span>{whenWords(r.startedAt, null, now)}</span>
                    <span className={cx('st', `s-${r.status}`)}>{a.status[r.status]}</span>
                    {r.status !== 'skipped' && <span>{duration(r.startedAt, r.finishedAt, now)}</span>}
                  </div>
                  {r.summary && <p>{r.summary}</p>}
                </div>
                {hasResult && (
                  <button className="b sm quiet" onClick={open} data-act="result">
                    <FileText size={13} aria-hidden="true" />
                    {a.viewResult}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {more && (
        <button className="linkb more" onClick={onMore} data-act="more-runs">
          {a.more}
        </button>
      )}
    </section>
  );
}

/** A run's result in the document panel: a board page inside it, a file or a link as one line that opens it. */
export function RunDoc({ doc, cards }: { doc: Extract<Doc, { kind: 'run' }>; cards: Card[] }) {
  const now = useNow();
  const got = shownRuns.get(`${doc.automationId}:${doc.n}`);
  if (!got) return <p className="muted small">{a.noResult}</p>;
  const { run: r } = got;
  const card = cardOfAutomation(cards, doc.automationId);
  const route = r.result ? boardRoute(r.result) : null;
  const link = r.result ? (route ?? (card ? linkHref(card, r.result) : /^https?:/i.test(r.result) ? { href: r.result, newTab: true } : null)) : null;
  const page = route?.newTab ? route.href : null;
  return (
    <div className="sec arund" data-n={r.n}>
      <div className="hl">
        <RunGlyph status={r.status} />
        <span className={cx('st', `s-${r.status}`)}>{a.status[r.status]}</span>
        <span>{whenWords(r.startedAt, null, now)}</span>
        {r.status !== 'skipped' && <span>{duration(r.startedAt, r.finishedAt, now)}</span>}
        <span>{a.trigger[r.trigger]}</span>
      </div>
      {r.summary && <p className="sum">{r.summary}</p>}
      {page && <iframe className="aframe" src={page} title={a.resultHere} sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads" />}
      {link && (
        <a className="b" {...linkAttrs(link)} data-act="open-result">
          {link.newTab ? <ExternalLink size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
          {linkLabel(link, page ? a.openNewTab : a.viewResult)}
        </a>
      )}
      {!link && <p className="muted small">{a.noResult}</p>}
    </div>
  );
}

// ---------- a new automation (the same page, as a draft) ----------
function Draft({ boards, options, reloadOptions, phone, toast }: PageProps) {
  const { presets, readOnly } = useAutomations();
  useEffect(() => {
    if (!options) void reloadOptions().catch(() => undefined);
  }, [options, reloadOptions]);
  useEffect(() => void refreshAutomations(), []);
  const first = options?.agents[0];
  const [form, setForm] = useState<Form>(() => ({ name: '', schedule: { kind: 'cron', cron: '0 9 * * *', timezone: browserZone() }, instructions: '', threadMode: 'same', agent: '', model: '' }));
  const agent = form.agent || first?.id || '';
  const model = form.model || first?.models[0] || '';
  const [busy, setBusy] = useState(false);
  const nameBox = useRef<HTMLInputElement>(null);
  const ins = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ins, form.instructions);
  useEffect(() => nameBox.current?.focus(), []);
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const programs = boards.find((b) => !b.routines && !b.customers) ?? boards.find((b) => !b.routines);
  const talk = () => {
    // the new session's composer starts with the request (he finishes and sends it himself)
    draft.set('__new__', a.talkPrompt);
    go(href.create(programs?.id));
  };
  const ok = !!form.name.trim() && !!agent && !!model && !busy && !readOnly;
  const create = async () => {
    if (!ok) return;
    setBusy(true);
    try {
      const got = await autoApi.create({ name: form.name.trim(), schedule: form.schedule, instructions: form.instructions, threadMode: form.threadMode, agent, model });
      putAutomation(got);
      toast(a.created);
      go(href.automation(got.id));
    } catch (err) {
      setBusy(false);
      toast(reasonText(err) ?? (err instanceof ApiError && err.status === 409 ? a.nameTaken : a.failedSave));
    }
  };
  return (
    <div className="autov" data-auto-page="new">
      <div className="oh ahead">
        {phone && (
          <a className="ib back" href={href.automations} title={a.backToList} aria-label={a.backToList}>
            <ChevronLeft size={20} />
          </a>
        )}
        <div className="tt">
          <h1>{a.new}</h1>
        </div>
        {!phone && (
          <button className="b p" disabled={!ok} onClick={() => void create()} data-act="create">
            {busy ? a.creating : a.create}
          </button>
        )}
      </div>
      <div className="autob">
        <div className="autoc">
          {readOnly && <p className="aro">{a.readOnly}</p>}
          <button className="atalk" onClick={talk} disabled={readOnly} data-act="talk">
            <MessageSquareText size={15} aria-hidden="true" />
            <span>{a.talk}</span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
          <section className="asec" aria-labelledby="a-name">
            <h2 id="a-name">{a.nameLabel}</h2>
            <input
              ref={nameBox}
              id="a-name-in"
              className="inp aninp"
              value={form.name}
              maxLength={120}
              placeholder={a.namePlaceholder}
              aria-labelledby="a-name"
              disabled={readOnly}
              onChange={(e) => set({ name: e.target.value })}
              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && void create()}
              data-field="name"
            />
          </section>
          <section className="asec" aria-labelledby="a-when">
            <h2 id="a-when">{a.when.label}</h2>
            <p className="awhen static">
              <CalendarClock size={16} aria-hidden="true" />
              <span className="ws">{sentence(form.schedule)}</span>
            </p>
            <ScheduleEditor value={form.schedule} presets={presets} onSave={(schedule) => set({ schedule })} live />
          </section>
          <section className="asec" aria-labelledby="a-ins">
            <div className="ash">
              <h2 id="a-ins">{a.instructions}</h2>
            </div>
            <textarea ref={ins} className="ains" value={form.instructions} placeholder={a.instructionsPlaceholder} aria-label={a.instructions} disabled={readOnly} onChange={(e) => set({ instructions: e.target.value })} data-field="instructions" />
            <p className="ahint">{a.instructionsHint}</p>
          </section>
          <SessionSection form={{ threadMode: form.threadMode, agent, model }} options={options} card={undefined} disabled={readOnly} busy={false} onChange={(patch) => set(patch)} />
          <div className="acreate">
            <button className="b p" disabled={!ok} onClick={() => void create()} data-act="create">
              {busy ? a.creating : a.create}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
