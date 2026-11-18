// Iteration 9, parity contract (parity/report.md §1 P1 rows, §3 shapes), redesigned with the composer (GO 2026-11-12):
// what the terminal shows around the conversation and what can be changed from it. The composer bar's pills (the model
// with its effort slider and the switch to the other agent, the permissions shield, the context ring, what waits in the
// CLI's queue, the background tasks), the background tasks with their live output, the "/" menu and the card for a
// prompt the pane is showing. Every control goes to the same session through the server.
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Spinner } from '../components/Glyph';
import { Bot, Box, Check, ChevronDown, ChevronLeft, CircleAlert, Cpu, Eye, Radio, Shield, ShieldQuestion, SquareTerminal, X } from 'lucide-react';
import { Menu } from './Menu';
import { api, ApiError } from '../api';
import { cx, modelName, relative } from '../format';
import { m } from '../messages';
import { supported, unsupported } from './feed';
import { useFollowEnd } from './follow';
import type { Slash } from './slash';
import { markMatch, skillLabel } from './skills';
import type { SwitchTarget } from '../components/harness';
import type { Card } from '../types';
import type { ConversationStatus, ScreenKind, Skill, Task, TaskChunk } from './types';

const t = m.chat;

/** The levels the /model picker offers (←/→), Claude Code 2.1.303; the server sets them there for this session only. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** The Claude models the fleet uses (coordinator 2026-10-19); the session's own model is added when it is another. */
export const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1'] as const;
/** Claude's permission modes in its Shift+Tab order; bypass is shown but only the CLI's own start can choose it. */
export const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const;
export const modeName = (mode: string | null | undefined) => (mode ? (t.modes[mode] ?? mode) : '');
export const effortName = (effort: string | null | undefined) => (effort ? (t.effort[effort] ?? effort) : '');

const pctOf = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null);
const kTokens = (n: number) => (n >= 1000 ? m.dur.k((n / 1000).toLocaleString(m.locale, { maximumFractionDigits: n >= 10000 ? 0 : 1, minimumFractionDigits: n >= 10000 ? 0 : 1 })) : String(n));

export interface StripProps {
  status: ConversationStatus | null;
  /** The card's own facts, used where the status does not say. */
  fallback: { model: string | null; contextPct: number | null };
  models: string[];
  tasks: Task[] | null;
  tasksOpen: boolean;
  onTasks: () => void;
  onControl: (op: 'model' | 'effort' | 'permissionMode' | 'interrupt', value?: string) => void;
  /** The session works: model, effort and mode change only when it does not (the CLI opens them over the turn). */
  busy?: boolean;
  /** Owner 2026-11-13: a setting he changed that applies later: `next-turn` or `on-wake`, by its op. */
  applies?: Partial<Record<'model' | 'effort' | 'permissionMode', string>>;
  /** The effort levels, the permission mode and changing the model in place are Claude Code's on the terminal
   * transport (a Codex terminal shows its model, checked, with none of them). */
  claude?: boolean;
  /** A protocol session (docs/ref-api.md "Protocol sessions"): model and effort change for either agent; there is no
   * permission mode to change. */
  protocol?: boolean;
  /** Increment 5: the agent this thread runs on now (the menu's first heading) and the ones it can switch to. */
  agentLabel?: string;
  harness?: Card['harness'];
  onSwitch?: (target: SwitchTarget) => void;
  /** The open picker, when the view controls it (the "/" menu's /model and /effort open the model picker). */
  menu?: 'model' | 'mode' | null;
  onMenu?: (menu: 'model' | 'mode' | null) => void;
  /** The box already lists what he queued: the CLI's own count shows only when it holds what the box does not list. */
  ownQueued?: number;
  /** Tasks running now, as the server counts them (the pill's number). */
  tasksRunning?: number;
  /** Finished tasks in all (finishedTotal): with nothing running they stay reachable from a quiet pill. */
  tasksFinished?: number;
}

/** The model the next turn uses: the status line's configured one; the last response's, then the card's, when it says none.
 * The model chip and the open card's header badge both show this one. */
export function nextModel(status: ConversationStatus | null, fallback: string | null): string | null {
  return status?.model?.configured || status?.model?.actual || fallback;
}

/** Context shows only as a warning from this much used on. */
export const CONTEXT_WARN = 80;

/** The model pill: its name in bold and the effort beside it (hidden on a phone), one for every composer. */
export function ModelPill({ name, effort, open, onClick, title, anchor }: { name: string; effort?: string | null; open: boolean; onClick: () => void; title?: string; anchor?: React.Ref<HTMLButtonElement> }) {
  return (
    <button ref={anchor} className="cchip pill" aria-haspopup="menu" aria-expanded={open} data-slot="model" onClick={onClick} title={title}>
      <span className="v">{name}</span>
      {effort && (
        <>
          {' '}
          <span className="e lab">{effort}</span>
        </>
      )}
      <ChevronDown size={14} aria-hidden="true" />
    </button>
  );
}

/** Esfuerzo: five stops on a track; the arrows or a drag move it, it applies on release (the pointer or the key). */
export function EffortSlider({ value, onChange, disabled }: { value: string | null; onChange: (effort: string) => void; disabled?: boolean }) {
  // an effort the status line does not report has no stop until he picks one
  const at = value ? EFFORTS.indexOf(value as (typeof EFFORTS)[number]) : -1;
  const [shown, setShownState] = useState(at);
  // the stop under the finger or key now (a key's release may come before the redraw of its press)
  const now = useRef(at);
  const setShown = (i: number) => {
    now.current = i;
    setShownState(i);
  };
  const track = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  useEffect(() => {
    if (!held.current) setShown(at);
  }, [at]);
  const fromX = (x: number) => {
    const r = track.current!.getBoundingClientRect();
    const inner = r.width - 30;
    return Math.max(0, Math.min(EFFORTS.length - 1, Math.round(((x - r.left - 15) / inner) * (EFFORTS.length - 1))));
  };
  const commit = (i: number) => {
    held.current = false;
    if (i !== at && i >= 0) onChange(EFFORTS[i]);
  };
  const pct = (Math.max(0, shown) / (EFFORTS.length - 1)) * 100;
  return (
    <div className={cx('ceff', disabled && 'off')}>
      <div className="ceft">
        <span>{t.effortLabel}</span>
        <b>{shown >= 0 ? effortName(EFFORTS[shown]) : ''}</b>
      </div>
      <div
        ref={track}
        className="ctrack"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={t.effortLabel}
        aria-valuemin={0}
        aria-valuemax={EFFORTS.length - 1}
        aria-valuenow={shown >= 0 ? shown : undefined}
        aria-valuetext={shown >= 0 ? effortName(EFFORTS[shown]) : undefined}
        aria-disabled={disabled || undefined}
        data-effort={shown >= 0 ? EFFORTS[shown] : undefined}
        onPointerDown={(e) => {
          if (disabled) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          held.current = true;
          setShown(fromX(e.clientX));
        }}
        onPointerMove={(e) => held.current && setShown(fromX(e.clientX))}
        onPointerUp={(e) => held.current && commit(fromX(e.clientX))}
        onPointerCancel={() => {
          held.current = false;
          setShown(at);
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          const cur = now.current;
          const next = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? cur + 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? cur - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? EFFORTS.length - 1 : null;
          if (next === null) return;
          e.preventDefault();
          e.stopPropagation();
          held.current = true;
          setShown(Math.max(0, Math.min(EFFORTS.length - 1, next)));
        }}
        onKeyUp={(e) => {
          if (held.current && ['ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'Home', 'End'].includes(e.key)) commit(now.current);
        }}
      >
        {EFFORTS.map((x, i) => (
          <i key={x} className={cx(i === shown && 'on')} />
        ))}
        {shown >= 0 && <span className="knob" style={{ left: `calc(15px + (100% - 30px) * ${pct / 100})` }} />}
      </div>
    </div>
  );
}

/** The permission modes the CLI cycles through, in the owner's words; bypass only for a session that started in it,
 * "accept edits" only while it is the one on (the owner does not choose it). */
const PERMS = ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'] as const;
const permShown = (x: string, mode: string | null) => (x === 'bypassPermissions' || x === 'acceptEdits' ? mode === x : true);

/** A ring that fills with the context used (shown only from CONTEXT_WARN on). */
function Ring({ pct }: { pct: number }) {
  const r = 9;
  const c = 2 * Math.PI * r;
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r={r} fill="none" stroke="currentColor" strokeWidth="2.4" opacity=".25" />
      <circle cx="12" cy="12" r={r} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeDasharray={`${(c * pct) / 100} ${c}`} transform="rotate(-90 12 12)" />
    </svg>
  );
}

/**
 * Forge: the composer bar's controls, from the terminal's status line: the model pill (its menu: the agent's models, the
 * effort slider and the switch to the other agent), the permissions shield, the context ring only from 80 %, what waits
 * in the CLI's queue and the background tasks.
 */
export function ComposerControls({ status, fallback, models, tasks, tasksOpen, onTasks, onControl, applies = {}, claude = true, protocol = false, agentLabel, harness, onSwitch, menu: shown, onMenu, ownQueued = 0, tasksRunning, tasksFinished = 0 }: StripProps) {
  const [own, setOwn] = useState<'model' | 'mode' | null>(null);
  const menu = onMenu ? (shown ?? null) : own;
  const setMenu = onMenu ?? setOwn;
  const modelWrap = useRef<HTMLSpanElement>(null);
  const modeWrap = useRef<HTMLSpanElement>(null);
  // the model the next turn uses (the status line's); the last response's own model is only a hint when it differs
  const model = nextModel(status, fallback.model);
  const actual = status?.model?.actual;
  const ctx = pctOf(status?.context?.usedPercent ?? fallback.contextPct);
  const mode = status?.permissionMode ?? null;
  const queued = status?.queuedCount ?? 0;
  const running = tasksRunning ?? tasks?.filter((x) => x.status === 'running').length ?? 0;
  const close = () => setMenu(null);
  // the status line names a model by its label ("Opus 5.5"), the transcript by its id: compare what is shown
  const same = (id: string, other: string | null | undefined) => !!other && modelName(id) === modelName(other);
  const choices = [...models];
  if (model && !choices.some((id) => same(id, model))) choices.push(model);
  const lastUsed = actual && model && !same(actual, model) ? t.modelLastUsed(modelName(actual)) : null;
  // what this thread can change in place: Claude on the terminal (model, effort, mode), either agent on the protocol
  // (model and effort); a Codex terminal changes its model in its own Terminal
  const effortOk = true;
  const modes = claude && !protocol;
  return (
    <span className="csl" role="group" aria-label={t.stripLabel}>
      <span className="cchip-w" ref={modelWrap}>
        <ModelPill name={modelName(model) || t.unknown} effort={effortOk ? effortName(status?.effort ?? null) : null} open={menu === 'model'} onClick={() => setMenu(menu === 'model' ? null : 'model')} title={lastUsed ? `${t.changeModel}. ${lastUsed}` : t.changeModel} />
        {menu === 'model' && (
          <Menu label={t.changeModel} onClose={close} anchor={modelWrap} className="cmodel">
            <div className="cph2">{agentLabel || t.model}</div>
            {lastUsed && <div className="cpnote">{lastUsed}</div>}
            {(applies.model || applies.effort) && <div className="cpnote" data-note="applies">{t.applied[(applies.model || applies.effort)!]}</div>}
            {/* Claude changes its model in place; another agent's model is shown, its own choice is in its terminal */}
            {choices.map((id) => {
              // owner 2026-11-13: always enabled, on every agent and transport, in any state (applied now, from its next
              // turn or when it wakes)
              return (
                <button key={id} role="menuitemradio" aria-checked={same(id, model)} onClick={() => (close(), !same(id, model) && onControl('model', id))}>
                  <span>{modelName(id)}</span>
                  {same(id, model) && <Check size={16} className="ck" aria-hidden="true" />}
                </button>
              );
            })}
            {effortOk && <EffortSlider value={status?.effort ?? null} disabled={false} onChange={(e) => onControl('effort', e)} />}
            {/* Increment 5: the same thread on the other agent; asks once, then keeps the whole conversation */}
            {onSwitch &&
              harness?.targets.map((tg) => (
                <Fragment key={tg.agent}>
                  <div className="csep" role="separator" />
                  <div className="cph2">{m.forge.harness.switchThread(tg.label)}</div>
                  <div className="csw" role="group" aria-label={m.forge.harness.switchThread(tg.label)}>
                    {tg.models.map((id, i) => (
                      <button key={id} role="menuitem" data-switch={`${tg.agent}:${id}`} onClick={() => (close(), onSwitch({ agent: tg.agent, label: tg.label, model: id }))}>
                        <span>{modelName(id)}</span>
                        {i === 0 && <small>{m.forge.harness.sameThread}</small>}
                      </button>
                    ))}
                  </div>
                </Fragment>
              ))}
          </Menu>
        )}
      </span>
      {modes && (
        <span className="cchip-w" ref={modeWrap}>
          <button className={cx('cchip pill', mode === 'plan' && 'plan', mode === 'bypassPermissions' && 'warn')} aria-haspopup="menu" aria-expanded={menu === 'mode'} data-slot="permission-mode" onClick={() => setMenu(menu === 'mode' ? null : 'mode')} title={t.changeMode}>
            <Shield size={17} aria-hidden="true" />
            <span className="v lab">{modeName(mode) || t.modeUnknown}</span>
          </button>
          {menu === 'mode' && (
            <Menu label={t.changeMode} onClose={close} anchor={modeWrap} className="cperm">
              <div className="cph2">{t.modeLabel}</div>
              {applies.permissionMode && <div className="cpnote" data-note="applies">{t.applied[applies.permissionMode]}</div>}
              {PERMS.filter((x) => permShown(x, mode)).map((x) => (
                <button key={x} role="menuitemradio" className="two" aria-checked={mode === x} data-mode={x} onClick={() => (close(), mode !== x && onControl('permissionMode', x))}>
                  <span className="tl">
                    <b className={cx(x === 'bypassPermissions' && 'warn')}>{modeName(x)}</b>
                    <small>{t.modeHints[x]}</small>
                  </span>
                  {mode === x && <Check size={16} className="ck" aria-hidden="true" />}
                </button>
              ))}
            </Menu>
          )}
        </span>
      )}
      {ctx !== null && ctx >= CONTEXT_WARN && (
        <span className="cchip pill static hi" data-slot="context" title={status?.context?.usedTokens && status.context.sizeTokens ? t.contextTokens(kTokens(status.context.usedTokens), kTokens(status.context.sizeTokens)) : m.contextUsed(ctx)}>
          <Ring pct={ctx} />
          {ctx}%
        </span>
      )}
      {queued > 0 && !ownQueued && (
        <span className="cchip pill static q" data-slot="queued">
          {t.queued(queued)}
        </span>
      )}
      {/* what runs now, by its count (the panel lists exactly these); with nothing running, what finished stays one quiet
          pill away ("Terminados · N", no ring); nothing when there is neither */}
      {running > 0 ? (
        <button className="cchip pill run" aria-expanded={tasksOpen} data-slot="tasks" onClick={onTasks} title={t.tasksRunning(running)}>
          <Spinner size={14} />
          <span className="v">
            <TaskCount n={running} text={t.tasksRunning(running)} />
          </span>
        </button>
      ) : (
        (tasksFinished > 0 || tasksOpen) && (
          <button className="cchip pill quiet" aria-expanded={tasksOpen} data-slot="tasks" data-finished={tasksFinished} onClick={onTasks} title={t.tasksDone(tasksFinished)}>
            <span className="v">{t.tasksDone(tasksFinished)}</span>
          </button>
        )
      )}
    </span>
  );
}
/** "4 en segundo plano": the number always, the words hidden on a phone. */
function TaskCount({ n, text }: { n: number; text: string }) {
  const rest = text.startsWith(String(n)) ? text.slice(String(n).length) : ` ${text}`;
  return (
    <>
      {n}
      <span className="lab">{rest}</span>
    </>
  );
}

export function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  const u = m.dur;
  if (s < 60) return u.s(s);
  const min = Math.floor(s / 60);
  if (min < 60) return `${u.min(min)} ${u.s(s % 60)}`;
  return `${u.h(Math.floor(min / 60))} ${u.min(min % 60)}`;
}

export const TASK_ICON = { shell: SquareTerminal, monitor: Radio, agent: Bot, lane: Cpu } as const;

/** What a task is called in a list: a Codex agent's label is "<unit> · <cx name>", and the name is what it was given. */
export function taskName(task: Task): string {
  if (task.kind !== 'lane') return task.label;
  const at = task.label.indexOf(' · ');
  return at >= 0 ? task.label.slice(at + 3) : task.label;
}

/** What a task is called for him: the server's human title (the call's description, command or child name; a task
 * without one is not sent). Null hides the row. */
export function taskTitle(task: Task): string | null {
  return taskName(task).trim() || null;
}

/** "Terminó · hace 3 min · duró 12 s": a finished task says when it ended and how long it ran, never a growing time. */
function endedLine(task: Task, now: number): string {
  const took = task.durationMs;
  return t.taskEnded(t.taskStatus[task.status] ?? t.taskStatus.ended, task.endedAt ? relative(task.endedAt, now) : '', took != null && took >= 1000 ? fmtElapsed(took) : '');
}

/**
 * The 10 points, 6 (the Codex app's Subagents panel): En segundo plano, the thread's background work in the side panel
 * (a full-screen sheet on a phone): "En curso · N" then "Terminados · N", subagents, commands, monitors and Codex agents
 * together, each with its mark, its name, its kind and state, and its time (elapsed while it runs, "hace N min" once it
 * finished). A row opens its live text or output in the same panel, with a back arrow to this list.
 */
export function BackgroundPanel({ cardId, tasks, nextPage, running, finished, onOpen, onClose, phone }: { cardId: string; tasks: Task[] | null; nextPage: number | null; /** Running tasks (the page's count). */ running: number; /** Finished tasks in all (finishedTotal). */ finished: number; onOpen: (task: Task) => void; onClose: () => void; phone: boolean }) {
  const [more, setMore] = useState<{ tasks: Task[]; next: number | null; busy: boolean }>({ tasks: [], next: null, busy: false });
  const next = more.tasks.length ? more.next : nextPage;
  const loadMore = async () => {
    if (next == null || more.busy) return;
    setMore((m0) => ({ ...m0, busy: true }));
    try {
      const page = await api.conversationTasks(cardId, undefined, next);
      setMore((m0) => ({ tasks: [...m0.tasks, ...page.tasks], next: page.nextPage ?? null, busy: false }));
    } catch {
      setMore((m0) => ({ ...m0, busy: false }));
    }
  };
  const live = new Set((tasks ?? []).map((x) => x.id));
  const named = [...(tasks ?? []), ...more.tasks.filter((x) => !live.has(x.id))].map((task) => ({ task, title: taskTitle(task) })).filter((x): x is { task: Task; title: string } => !!x.title);
  const now = named.filter((x) => x.task.status === 'running').sort((a, b) => Date.parse(a.task.startedAt ?? '') - Date.parse(b.task.startedAt ?? ''));
  const done = named.filter((x) => x.task.status !== 'running').sort((a, b) => Date.parse(b.task.endedAt ?? b.task.startedAt ?? '') - Date.parse(a.task.endedAt ?? a.task.startedAt ?? ''));
  const row = ({ task, title }: { task: Task; title: string }) => (
    <li key={task.id}>
      <button onClick={() => onOpen(task)} data-task={task.id} data-kind={task.kind}>
        <span className="dot">
          <TaskDot status={task.status} />
        </span>
        <span className="l">
          <span className="n" title={title}>
            {title}
          </span>
          <span className="k">{task.status === 'running' ? t.bgWorking(t.taskKind[task.kind] ?? task.kind) : [t.taskKind[task.kind] ?? task.kind, t.taskStatus[task.status] || t.taskStatus.ended].join(' · ')}</span>
        </span>
        <BgTime task={task} />
      </button>
    </li>
  );
  return (
    <div className="cdraw cbg" role="dialog" aria-label={t.tasksTitle} data-panel="background">
      <div className="cdh">
        {phone && (
          <button className="cmc back" aria-label={m.back} onClick={onClose}>
            <ChevronLeft size={18} />
          </button>
        )}
        <span className="l">
          <span className="n">{t.tasksTitle}</span>
        </span>
        {!phone && (
          <button className="cmc" aria-label={m.close} onClick={onClose}>
            <X size={16} />
          </button>
        )}
      </div>
      <div className="cdb">
        {tasks === null ? (
          <p className="cenone">{m.loading}</p>
        ) : (
          <>
            <h3 className="cbgh" data-section="running">{t.bgRunning(Math.max(running, now.length))}</h3>
            <ul>{now.length ? now.map(row) : <li className="ctk-none">{t.tasksNone}</li>}</ul>
            {finished > 0 && (
              <>
                <h3 className="cbgh" data-section="done">{t.tasksDone(finished)}</h3>
                <ul>{done.map(row)}</ul>
                {next != null && (
                  <button className="btn quiet sm ctk-more" onClick={() => void loadMore()} disabled={more.busy}>
                    {more.busy ? m.loading : t.tasksMore}
                  </button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** A task's mark (the panel's rows, a subagent in its turn's line): the ring while it works, a check when done, a mark
 * when it failed. */
export function TaskDot({ status, size = 14 }: { status: Task['status']; size?: number }) {
  if (status === 'running') return <Spinner size={size} className="tdot run" label={t.taskStatus.running} />;
  if (status === 'failed') return <CircleAlert size={size} className="tdot bad" role="img" aria-label={t.taskStatus.failed} />;
  return <Check size={size} className="tdot ok" role="img" aria-label={t.taskStatus[status] || t.taskStatus.ended} />;
}

/** Elapsed while it runs ("2 min 4 s"), "hace 3 min" once it finished (never a growing time for what ended). */
function BgTime({ task }: { task: Task }) {
  const live = useTicking(task.status === 'running' ? task : null);
  const [now] = useState(() => Date.now());
  const text = task.status === 'running' ? (live != null && live >= 1000 ? fmtElapsed(live) : '') : task.endedAt ? relative(task.endedAt, now) : '';
  return <span className={cx('cts', task.status)}>{text}</span>;
}

export function TaskState({ task }: { task: Task }) {
  const live = useTicking(task.status === 'running' ? task : null);
  const [now] = useState(() => Date.now());
  return (
    <span className={cx('cts', task.status)}>
      {task.status === 'failed' && <CircleAlert size={13} aria-hidden="true" />}
      {task.status === 'running' ? `${t.taskStatus.running}${live != null && live >= 1000 ? ` · ${fmtElapsed(live)}` : ''}` : endedLine(task, now)}
    </span>
  );
}

/** A running task's elapsed time, ticking each second from when it started. */
export function useTicking(task: Task | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!task) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [task]);
  if (!task) return null;
  const at = Date.parse(task.startedAt ?? '');
  return Number.isFinite(at) ? Math.max(0, now - at) : task.elapsedMs;
}

const TAIL_MAX = 200_000;

/**
 * A background command's or monitor's live output as it grows. Read by page with its cursor while it runs (a pushed
 * chunk only asks for the next page sooner, so no text is applied twice). Subagents and Codex agents open ChildDrawer.
 */
export function TaskDrawer({ cardId, task, onClose, onBack, onTerminal, subscribe, watch, title }: { cardId: string; task: Task; onClose: () => void; /** Back to En segundo plano (opened from it). */ onBack?: () => void; onTerminal: () => void; subscribe: (fn: ((chunk: TaskChunk) => void) | null) => void; watch: (taskId: string | null) => void; /** What it did (taskTitle). */ title?: string | null }) {
  const [text, setText] = useState('');
  const [state, setState] = useState<{ status: Task['status']; eof: boolean; truncated: boolean; gone: boolean; failed: boolean; runs: number }>({ status: task.status, eof: false, truncated: false, gone: false, failed: false, runs: 0 });
  const body = useRef<HTMLDivElement>(null);
  // its output follows while he stays at its end; up by any amount, it stays where he reads (follow.ts)
  const { follow, setTop, scrolled, handlers } = useFollowEnd(body);
  useEffect(() => {
    let off = false;
    let after: string | null = null;
    let timer: number | undefined;
    let busy = false;
    let runs = 0;
    const read = async () => {
      if (off || busy) return;
      busy = true;
      window.clearTimeout(timer);
      try {
        const page = await api.conversationTask(cardId, task.id, after);
        if (off) return;
        const first = after === null;
        after = page.after ?? after;
        // the server sends the last run only; a new run started while open replaces what was shown
        const newRun = (page.truncatedRuns ?? 0) > runs && !first;
        runs = Math.max(runs, page.truncatedRuns ?? 0);
        if (newRun) setText((page.chunk ?? '').slice(-TAIL_MAX));
        else if (page.chunk) setText((x) => (x + page.chunk).slice(-TAIL_MAX));
        setState((s) => ({ ...s, status: page.status, eof: page.eof, truncated: s.truncated || page.truncated, runs }));
        if (page.status === 'running' || !page.eof) timer = window.setTimeout(read, page.eof ? 1000 : 50);
      } catch (err) {
        if (off) return;
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 404 || status === 410) setState((s) => ({ ...s, gone: true }));
        else if (status !== 401) {
          setState((s) => ({ ...s, failed: true }));
          timer = window.setTimeout(read, 3000);
        }
      } finally {
        busy = false;
      }
    };
    void read();
    subscribe((chunk) => chunk.taskId === task.id && void read());
    watch(task.id);
    return () => {
      off = true;
      window.clearTimeout(timer);
      subscribe(null);
      watch(null);
    };
  }, [cardId, task.id, subscribe, watch]);
  useLayoutEffect(() => {
    const el = body.current;
    if (el && follow.current) setTop(el, el.scrollHeight);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);
  const Icon = TASK_ICON[task.kind] ?? SquareTerminal;
  return (
    <div className="cdraw" role="dialog" aria-label={task.label}>
      <div className="cdh">
        {onBack && (
          <button className="cmc back" aria-label={t.tasksTitle} title={t.tasksTitle} onClick={onBack} data-act="back-to-background">
            <ChevronLeft size={18} />
          </button>
        )}
        <Icon size={16} aria-hidden="true" />
        <span className="l">
          <span className="k">{t.taskKind[task.kind] ?? task.kind}</span>
          <span className="n">{title || taskName(task)}</span>
        </span>
        <TaskState task={{ ...task, status: state.status }} />
        <button className="cmc" aria-label={m.close} onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div
        className="cdb"
        ref={body}
        onScroll={(e) => scrolled(e.currentTarget)}
        {...handlers}
      >
        {state.truncated && <p className="cenone">{t.taskTruncated}</p>}
        {state.runs > 0 && <p className="cenone">{t.taskLastRun(state.runs)}</p>}
        {text ? <pre className="out tail">{text}</pre> : <p className="cenone">{state.gone ? t.taskGone : state.failed ? t.taskFailedRead : state.eof && state.status !== 'running' ? t.taskNoOutput : m.loading}</p>}
      </div>
      <div className="cdf">
        <button className="btn quiet sm" onClick={onTerminal}>
          <SquareTerminal size={14} />
          {t.permTerminal}
        </button>
      </div>
    </div>
  );
}

/** The "/" menu (owner 2026-11-13, like the Codex app): the session's skills, then the CLI's commands (only for a
 * message that is just the command), one listbox with a group each; the composer keeps the focus and points at the
 * selected row (`aria-activedescendant`). */
export function SlashMenu({ id, skills, cmds, query, index, onPickSkill, onPick, onHover }: { id: string; skills: Skill[]; cmds: Slash[]; query: string; index: number; onPickSkill: (s: Skill) => void; onPick: (s: Slash) => void; onHover: (i: number) => void }) {
  const list = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index, skills, cmds]);
  const origin = (s: Skill) => (s.scope === 'plugin' ? t.skillFrom(s.origin ?? '') : s.scope === 'personal' || !s.origin ? t.skillPersonal : s.origin);
  return (
    <ul className={cx('cslash', skills.length > 0 && 'cskills')} role="listbox" id={id} aria-label={skills.length ? t.slashMenu : t.slashLabel} ref={list}>
      {skills.length > 0 && (
        <li role="presentation">
          <div className="sec" id={`${id}-s`} role="presentation">
            {t.skillsLabel}
          </div>
          <ul role="group" aria-labelledby={`${id}-s`}>
            {skills.map((s, i) => {
              const label = skillLabel(s);
              const hit = markMatch(label, query);
              return (
                <li key={s.name} id={`${id}-${i}`} role="option" data-kind="skill" data-name={s.name} aria-selected={i === index} onPointerDown={(e) => (e.preventDefault(), onPickSkill(s))} onPointerEnter={() => onHover(i)}>
                  <Box size={14} className="ic" aria-hidden="true" />
                  <span className={cx('n', query && 'q')}>{hit ? <>{hit.before}<mark>{hit.hit}</mark>{hit.after}</> : label}</span>
                  <span className="d">{s.description}</span>
                  <span className="o">{origin(s)}</span>
                </li>
              );
            })}
          </ul>
        </li>
      )}
      {cmds.length > 0 && (
        <li role="presentation">
          {skills.length > 0 && (
            <div className="sec" id={`${id}-c`} role="presentation">
              {t.slashLabel}
            </div>
          )}
          <ul role="group" aria-labelledby={skills.length ? `${id}-c` : undefined} aria-label={skills.length ? undefined : t.slashLabel}>
            {cmds.map((s, k) => {
              const i = skills.length + k;
              return (
                <li key={s.cmd} id={`${id}-${i}`} role="option" data-kind="cmd" aria-selected={i === index} onPointerDown={(e) => (e.preventDefault(), onPick(s))} onPointerEnter={() => onHover(i)}>
                  <span className="c">{s.cmd}</span>
                  <span className="d">{s.desc}</span>
                  {s.pane && <Eye size={13} className="p" aria-label={t.slashPane} />}
                </li>
              );
            })}
          </ul>
        </li>
      )}
    </ul>
  );
}

/**
 * The pane is showing a prompt the transcript does not hold yet. A tool permission gets Sí / No when the screen
 * confirms it (the same keys the terminal takes, checked against the screen right before they go); every other
 * menu, a plan approval included, stays in the terminal (parity/report.md §4).
 */
export function PromptCard({ kind, label, onYes, onNo, onTerminal }: { kind: ScreenKind; label: string | null; onYes?: () => void; onNo?: () => void; onTerminal: () => void }) {
  const permission = kind === 'permission' && onYes && onNo;
  return (
    <div className="cp live" data-kind={kind} role="group" aria-labelledby="cp-title">
      <div className="cph">
        <ShieldQuestion size={16} aria-hidden="true" />
        <span id="cp-title">{kind === 'permission' ? t.permTitle : kind === 'planApproval' ? t.planTitle : t.menuTitle}</span>
      </div>
      {label && <p className="cpl">{label}</p>}
      {!permission && <p className="cpl">{t.menuInTerminal}</p>}
      <div className="cpa">
        {permission && (
          <>
            <button className="btn p sm" onClick={onYes}>
              {m.yes}
            </button>
            <button className="btn sm" onClick={onNo}>
              {m.no}
            </button>
          </>
        )}
        <button className={cx('btn sm', permission && 'quiet')} onClick={onTerminal}>
          <SquareTerminal size={14} />
          {t.permTerminal}
        </button>
      </div>
    </div>
  );
}

/** The full command and output of one tool call, read once when it is opened (null while unknown). */
const expanded = new Map<string, Promise<{ command?: string; output?: string; truncated: boolean } | null>>();
export function useExpand(cardId: string, eventId: string, open: boolean) {
  const [value, setValue] = useState<{ command?: string; output?: string; truncated: boolean } | null | undefined>(undefined);
  useEffect(() => {
    if (!open || !supported('expand')) return;
    const key = `${cardId}\0${eventId}`;
    let p = expanded.get(key);
    if (!p) {
      p = api.expand(cardId, eventId).then(
        (x) => ({ command: x.command, output: x.output, truncated: x.truncated }),
        (err) => {
          unsupported('expand', err);
          expanded.delete(key);
          return null;
        },
      );
      expanded.set(key, p);
    }
    let off = false;
    void p.then((x) => !off && setValue(x));
    return () => {
      off = true;
    };
  }, [cardId, eventId, open]);
  return value;
}
