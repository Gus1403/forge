// Iteration 9, parity contract (parity/report.md §1 P1 rows, §3 shapes): what the terminal shows around the
// conversation and what can be changed from it. The status strip above the composer (model · effort · context ·
// 5 h / 7 d · permission mode · working), its pickers, the background tasks with their live output, the "/" menu
// and the card for a prompt the pane is showing. Every control types into the same pane through the server.
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Bot, Check, ChevronDown, CircleAlert, Cpu, Eye, Layers, LoaderCircle, Radio, ShieldQuestion, Square, SquareTerminal, X } from 'lucide-react';
import { api, ApiError } from '../api';
import { cx, modelName } from '../format';
import { m } from '../messages';
import { supported, unsupported } from './feed';
import type { Slash } from './slash';
import { switchReason, type SwitchTarget } from '../components/harness';
import type { Card } from '../types';
import type { ConversationStatus, ScreenKind, Task, TaskChunk } from './types';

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
const kTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)} mil` : String(n));

/** A small menu anchored above its button; closes on Esc and on a click outside. The arrow keys, Home and End move
 * between its items (the checked one has the focus when it opens), like a native menu. */
function Popover({ label, onClose, children }: { label: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), onClose());
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [onClose]);
  const items = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
  useEffect(() => {
    const list = items();
    (list.find((b) => b.getAttribute('aria-checked') === 'true') ?? list[0])?.focus();
  }, []);
  const move = (e: React.KeyboardEvent) => {
    const list = items();
    if (!list.length || !['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : e.key === 'ArrowDown' || e.key === 'ArrowRight' ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
    list[next].focus();
  };
  return (
    <div ref={ref} className="cpop" role="menu" aria-label={label} onKeyDown={move}>
      {children}
    </div>
  );
}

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
  /** The effort levels, the permission mode and changing the model in place are Claude Code's (a Codex conversation
   * shows its model, checked, with none of them). */
  claude?: boolean;
  /** Increment 5: the agent this thread runs on now (the menu's first heading) and the ones it can switch to. */
  agentLabel?: string;
  harness?: Card['harness'];
  onSwitch?: (target: SwitchTarget) => void;
  /** The open picker, when the view controls it (the "/" menu's /model and /effort open the model picker). */
  menu?: 'model' | 'mode' | null;
  onMenu?: (menu: 'model' | 'mode' | null) => void;
}

/** The model the next turn uses: the status line's configured one; the last response's, then the card's, when it says none.
 * The model chip and the open card's header badge both show this one. */
export function nextModel(status: ConversationStatus | null, fallback: string | null): string | null {
  return status?.model?.configured || status?.model?.actual || fallback;
}

/** Context shows only as a warning from this much used on. */
export const CONTEXT_WARN = 80;

/**
 * Forge: the composer bar's controls, from the terminal's status line: the model and effort picker and the permission
 * mode (each that the CLI lets change opens its picker), the context only as a warning, what waits in the queue and the
 * background tasks.
 */
export function ComposerControls({ status, fallback, models, tasks, tasksOpen, onTasks, onControl, busy, claude = true, agentLabel, harness, onSwitch, menu: shown, onMenu }: StripProps) {
  const [own, setOwn] = useState<'model' | 'mode' | null>(null);
  const menu = onMenu ? (shown ?? null) : own;
  const setMenu = onMenu ?? setOwn;
  // the model the next turn uses (the status line's); the last response's own model is only a hint when it differs
  const model = nextModel(status, fallback.model);
  const actual = status?.model?.actual;
  const ctx = pctOf(status?.context?.usedPercent ?? fallback.contextPct);
  const mode = status?.permissionMode ?? null;
  const queued = status?.queuedCount ?? 0;
  const running = tasks?.filter((x) => x.status === 'running').length ?? 0;
  const close = () => setMenu(null);
  // the status line names a model by its label ("Opus 5.5"), the transcript by its id: compare what is shown
  const same = (id: string, other: string | null | undefined) => !!other && modelName(id) === modelName(other);
  const choices = [...models];
  if (model && !choices.some((id) => same(id, model))) choices.push(model);
  const lastUsed = actual && model && !same(actual, model) ? t.modelLastUsed(modelName(actual)) : null;
  return (
    <span className="csl" role="group" aria-label={t.stripLabel}>
        {(!busy || menu === 'model') && (
        <span className="cchip-w">
          <button className="cchip" aria-haspopup="menu" aria-expanded={menu === 'model'} data-slot="model" onClick={() => setMenu(menu === 'model' ? null : 'model')} title={lastUsed ? `${t.changeModel}. ${lastUsed}` : t.changeModel}>
            <span className="v">{modelName(model) || t.unknown}</span>
            {claude && status?.effort && <span className="e">· {effortName(status.effort)}</span>}
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          {menu === 'model' && (
            <Popover label={t.changeModel} onClose={close}>
              <div className="cph2">{agentLabel || t.model}</div>
              {lastUsed && <div className="cpnote">{lastUsed}</div>}
              {/* Claude changes its model in place; another agent's model is shown, its own choice is in its terminal */}
              {choices.map((id) => (
                <button key={id} role="menuitemradio" aria-checked={same(id, model)} disabled={!claude && !same(id, model)} title={!claude && !same(id, model) ? m.forge.harness.modelInTerminal : undefined} onClick={() => (close(), claude && !same(id, model) && onControl('model', id))}>
                  <span>{modelName(id)}</span>
                  {same(id, model) && <Check size={14} aria-hidden="true" />}
                </button>
              ))}
              {claude && (
                <>
                  <div className="cph2">{t.effortLabel}</div>
                  <div className="ceff">
                    {EFFORTS.map((e) => (
                      <button key={e} role="menuitemradio" aria-checked={status?.effort === e} className={cx(status?.effort === e && 'on')} onClick={() => (close(), onControl('effort', e))}>
                        {effortName(e)}
                      </button>
                    ))}
                  </div>
                </>
              )}
              {/* Increment 5: the same thread on the other agent; asks once, then keeps the whole conversation */}
              {onSwitch &&
                harness?.targets.map((tg) => (
                  <Fragment key={tg.agent}>
                    <div className="csep" role="separator" />
                    <div className="cph2">{m.forge.harness.switchTo(tg.label)}</div>
                    {!harness.canSwitch && <div className="cpnote" data-reason={harness.reason ?? ''}>{switchReason(harness.reason)}</div>}
                    <div className="csw" role="group" aria-label={m.forge.harness.switchTo(tg.label)}>
                      {tg.models.map((id) => (
                        <button key={id} role="menuitem" data-switch={`${tg.agent}:${id}`} disabled={!harness.canSwitch} onClick={() => (close(), onSwitch({ agent: tg.agent, label: tg.label, model: id }))}>
                          <span>{modelName(id)}</span>
                          <ArrowRightLeft size={14} aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  </Fragment>
                ))}
            </Popover>
          )}
        </span>
        )}
        {ctx !== null && ctx >= CONTEXT_WARN && (
          <span className="cchip static hi" data-slot="context" title={status?.context?.usedTokens && status.context.sizeTokens ? t.contextTokens(kTokens(status.context.usedTokens), kTokens(status.context.sizeTokens)) : m.contextUsed(ctx)}>
            <CircleAlert size={13} aria-hidden="true" />
            {m.forge.contextWarn(ctx)}
          </span>
        )}
        {!busy && claude && (mode || status) && (
          <span className="cchip-w">
            <button className={cx('cchip', mode === 'plan' && 'plan', mode === 'bypassPermissions' && 'warn')} aria-haspopup="menu" aria-expanded={menu === 'mode'} data-slot="permission-mode" onClick={() => setMenu(menu === 'mode' ? null : 'mode')} title={t.changeMode}>
              <span className="v">{modeName(mode) || t.modeUnknown}</span>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
            {menu === 'mode' && (
              <Popover label={t.changeMode} onClose={close}>
                <div className="cph2">{t.modeLabel}</div>
                {MODES.map((x) => {
                  // the CLI lets a session reach bypass only when it started with it
                  const locked = x === 'bypassPermissions' && mode !== x;
                  return (
                    <button key={x} role="menuitemradio" aria-checked={mode === x} disabled={locked} title={locked ? t.bypassLocked : undefined} onClick={() => (close(), onControl('permissionMode', x))}>
                      <span>{modeName(x)}</span>
                      {mode === x && <Check size={14} aria-hidden="true" />}
                    </button>
                  );
                })}
              </Popover>
            )}
          </span>
        )}
        {queued > 0 && (
          <span className="cchip static q" data-slot="queued">
            {t.queued(queued)}
          </span>
        )}
        {!!tasks?.length && (
          <button className={cx('cchip', running > 0 && 'run')} aria-expanded={tasksOpen} data-slot="tasks" onClick={onTasks}>
            {running > 0 ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <Layers size={13} aria-hidden="true" />}
            <span className="v">{running > 0 ? t.tasksRunning(running) : t.tasksAll(tasks.length)}</span>
          </button>
        )}
    </span>
  );
}

/** "Cogitating… 41 s · 1.2 mil tokens" and Detener (Esc), in the composer's footer while the session works. */
export function WorkingLine({ status, elapsed, onStop }: { status: ConversationStatus | null; elapsed: number | null; onStop: () => void }) {
  // the CLI's own verb ("Cogitating…") already ends in an ellipsis
  const verb = status?.working?.verb?.replace(/[.…]+$/, '');
  const tokens = status?.working?.tokens;
  return (
    <span className="csr">
      <span className="cwork" role="status">
        <LoaderCircle size={13} className="spin" aria-hidden="true" />
        {verb ? `${verb}…` : t.workingShort}
        {elapsed != null && elapsed >= 1000 && <span className="n"> {fmtElapsed(elapsed)}</span>}
        {!!tokens && <span className="n"> · {t.tokens(kTokens(tokens))}</span>}
      </span>
      <button className="cstop" onClick={onStop} title={t.interrupt} aria-label={t.interrupt}>
        <Square size={10} fill="currentColor" aria-hidden="true" />
        <span>{t.stop}</span>
      </button>
    </span>
  );
}

export function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min ${s % 60} s`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

export const TASK_ICON = { shell: SquareTerminal, monitor: Radio, agent: Bot, lane: Cpu } as const;

/** What a task is called in a list: a Codex agent's label is "<unit> · <cx name>", and the name is what it was given. */
export function taskName(task: Task): string {
  if (task.kind !== 'lane') return task.label;
  const at = task.label.indexOf(' · ');
  return at >= 0 ? task.label.slice(at + 3) : task.label;
}

/** The session's background commands, monitors, subagents and Codex agents: every running one, then the newest
 * finished ones, a page at a time (the server lists 50 finished per page). */
export function TasksPanel({ cardId, tasks, nextPage, onOpen, onClose }: { cardId: string; tasks: Task[]; nextPage: number | null; onOpen: (task: Task) => void; onClose: () => void }) {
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
  const order = { running: 0, unknown: 1, failed: 2, stopped: 3, done: 4 } as const;
  const live = new Set(tasks.map((x) => x.id));
  const sorted = [...tasks, ...more.tasks.filter((x) => !live.has(x.id))].sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || order[a.status] - order[b.status] || Date.parse(b.startedAt ?? '') - Date.parse(a.startedAt ?? ''));
  return (
    <div className="ctasks" role="dialog" aria-label={t.tasksTitle}>
      <div className="ctk-h">
        <span>{t.tasksTitle}</span>
        <button className="cmc" aria-label={m.close} onClick={onClose}>
          <X size={15} />
        </button>
      </div>
      <ul>
        {sorted.map((task) => {
          const Icon = TASK_ICON[task.kind] ?? SquareTerminal;
          return (
            <li key={task.id}>
              <button onClick={() => onOpen(task)} data-task={task.id} data-kind={task.kind}>
                <Icon size={15} aria-hidden="true" />
                <span className="l">
                  <span className="k">{t.taskKind[task.kind] ?? task.kind}</span>
                  <span className="n" title={task.label}>{taskName(task)}</span>
                </span>
                <TaskState task={task} />
              </button>
            </li>
          );
        })}
      </ul>
      {next != null && (
        <button className="btn quiet sm ctk-more" onClick={() => void loadMore()} disabled={more.busy}>
          {more.busy ? m.loading : t.tasksMore}
        </button>
      )}
    </div>
  );
}

export function TaskState({ task }: { task: Task }) {
  const live = useTicking(task.status === 'running' ? task : null);
  return (
    <span className={cx('cts', task.status)}>
      {task.status === 'running' && <LoaderCircle size={13} className="spin" aria-hidden="true" />}
      {task.status === 'failed' && <CircleAlert size={13} aria-hidden="true" />}
      {t.taskStatus[task.status]}
      {live != null && live >= 1000 && ` · ${fmtElapsed(live)}`}
      {task.status !== 'running' && task.elapsedMs != null && task.elapsedMs >= 1000 && ` · ${fmtElapsed(task.elapsedMs)}`}
    </span>
  );
}

/** A running task's elapsed time, ticking each second from when it started. */
function useTicking(task: Task | null): number | null {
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
export function TaskDrawer({ cardId, task, onClose, onTerminal, subscribe, watch }: { cardId: string; task: Task; onClose: () => void; onTerminal: () => void; subscribe: (fn: ((chunk: TaskChunk) => void) | null) => void; watch: (taskId: string | null) => void }) {
  const [text, setText] = useState('');
  const [state, setState] = useState<{ status: Task['status']; eof: boolean; truncated: boolean; gone: boolean; failed: boolean }>({ status: task.status, eof: false, truncated: false, gone: false, failed: false });
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    let off = false;
    let after: string | null = null;
    let timer: number | undefined;
    let busy = false;
    const read = async () => {
      if (off || busy) return;
      busy = true;
      window.clearTimeout(timer);
      try {
        const page = await api.conversationTask(cardId, task.id, after);
        if (off) return;
        after = page.after ?? after;
        if (page.chunk) setText((x) => (x + page.chunk).slice(-TAIL_MAX));
        setState((s) => ({ ...s, status: page.status, eof: page.eof, truncated: s.truncated || page.truncated }));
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
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  const Icon = TASK_ICON[task.kind] ?? SquareTerminal;
  return (
    <div className="cdraw" role="dialog" aria-label={task.label}>
      <div className="cdh">
        <Icon size={16} aria-hidden="true" />
        <span className="l">
          <span className="k">{t.taskKind[task.kind] ?? task.kind}</span>
          <span className="n">{taskName(task)}</span>
        </span>
        <TaskState task={{ ...task, status: state.status }} />
        <button className="cmc" aria-label={m.close} onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div
        className="cdb"
        ref={body}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {state.truncated && <p className="cenone">{t.taskTruncated}</p>}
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

/** The "/" menu: what the CLI offers, filtered by what is typed. */
export function SlashMenu({ items, index, onPick, onHover }: { items: Slash[]; index: number; onPick: (s: Slash) => void; onHover: (i: number) => void }) {
  const list = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index]);
  return (
    <ul className="cslash" role="listbox" aria-label={t.slashLabel} ref={list}>
      {items.map((s, i) => (
        <li key={s.cmd} role="option" aria-selected={i === index} onPointerDown={(e) => (e.preventDefault(), onPick(s))} onPointerEnter={() => onHover(i)}>
          <span className="c">{s.cmd}</span>
          <span className="d">{s.desc}</span>
          {s.pane && <Eye size={13} className="p" aria-label={t.slashPane} />}
        </li>
      ))}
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
