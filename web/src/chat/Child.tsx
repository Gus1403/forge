// A subagent's or Codex agent's own conversation, in the task drawer (docs/ref-api.md, "child agents and owned Codex
// lanes"): what it was asked, its steps drawn with the same blocks as the Conversación, live, and its result. The
// steps come by page (the newest 60, older ones on scroll up with the `before` cursor), then only what is new with
// the `after` cursor; frames pushed on the `&task=` stream are merged by event id too, so a step is never shown twice
// and a reconnection loses nothing (the drawer's own cursor reads whatever the stream missed).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ChevronLeft, ChevronRight, CircleAlert, SquareTerminal, X } from 'lucide-react';
import { api, ApiError } from '../api';
import { cx } from '../format';
import { m } from '../messages';
import { TASK_ICON, TaskState, taskName } from './Controls';
import { upsert } from './feed';
import { useFollowEnd } from './follow';
import { Markdown } from './Markdown';
import type { ChatEvent, Task, TaskChunk, TaskStatus } from './types';

const t = m.chat;
const DONE: TaskStatus[] = ['done', 'failed', 'stopped'];

interface Detail {
  events: ChatEvent[];
  header: string | null;
  result: string | null;
  status: TaskStatus;
  hasMore: boolean;
  phase: 'loading' | 'ready' | 'gone' | 'failed';
}

/** "Se le pidió:": the prompt, three lines until it is opened. */
function Asked({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [text, open]);
  return (
    <div className="chask">
      <div className="lab">{t.asked}</div>
      <div ref={box} className={cx('chq', !open && 'clamp')}>
        {text}
      </div>
      {(long || open) && (
        <button className="chmore" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? t.showLess : t.showAll}
        </button>
      )}
    </div>
  );
}

export function ChildDrawer({ cardId, task, prompt, onClose, onBack, onTerminal, subscribe, watch, renderSteps }: { cardId: string; task: Task; prompt?: string | null; onClose: () => void; /** Back to En segundo plano (opened from it). */ onBack?: () => void; onTerminal: () => void; subscribe: (fn: ((chunk: TaskChunk) => void) | null) => void; watch: (taskId: string | null) => void; renderSteps: (events: ChatEvent[], running: boolean) => React.ReactNode }) {
  const [d, setD] = useState<Detail>({ events: [], header: null, result: null, status: task.status, hasMore: false, phase: 'loading' });
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [unseen, setUnseen] = useState<string[]>([]);
  const [far, setFar] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  // its steps follow while he stays at their end; up by any amount, they stay where he reads (follow.ts)
  const { follow, setTop, scrolled, handlers } = useFollowEnd(body);
  const before = useRef<string | null>(null);
  const olderBusy = useRef(false);
  const prevHeight = useRef<number | null>(null);
  const ready = useRef(false);

  /** Ids already shown: a step that is not among them, arriving while the owner reads further up, is unseen. */
  const known = useRef(new Set<string>());
  /** One page or pushed frame into what is shown: events by id, the newest prompt, result and status. */
  const apply = useCallback((page: TaskChunk) => {
    const incoming = page.events ?? [];
    const added = incoming.filter((e) => !known.current.has(e.id)).map((e) => e.id);
    for (const id of added) known.current.add(id);
    if (ready.current && added.length && !follow.current) setUnseen((u) => [...u, ...added]);
    setD((s) => ({
      events: upsert(s.events, incoming),
      header: page.header ?? s.header,
      result: page.result !== undefined ? page.result : s.result,
      status: page.status ?? s.status,
      hasMore: s.hasMore,
      phase: 'ready',
    }));
  }, []);

  useEffect(() => {
    let off = false;
    let after: string | null = null;
    let timer: number | undefined;
    let busy = false;
    let status: TaskStatus = task.status;
    let eof = false;
    let pushedAt = 0;
    const later = () => {
      window.clearTimeout(timer);
      if (off) return;
      // pushed frames carry the steps while the stream is up: the drawer's own read then only catches up slowly
      if (status === 'running' || !eof) timer = window.setTimeout(read, Date.now() - pushedAt < 3000 ? 4000 : eof ? 1000 : 50);
      else if (status === 'unknown') timer = window.setTimeout(read, 2500);
    };
    const read = async () => {
      if (off || busy) return;
      busy = true;
      window.clearTimeout(timer);
      try {
        const page = await api.conversationTask(cardId, task.id, after);
        if (off) return;
        if (after === null) {
          before.current = page.before ?? null;
          setD((s) => ({ ...s, hasMore: !!page.hasMore && !!page.before }));
        }
        after = page.after ?? after;
        status = page.status;
        eof = page.eof;
        apply(page);
        ready.current = true;
        later();
      } catch (err) {
        if (off) return;
        const code = err instanceof ApiError ? err.status : 0;
        if (code === 404 || code === 410) setD((s) => ({ ...s, phase: s.events.length ? s.phase : 'gone' }));
        else if (code !== 401) {
          setD((s) => ({ ...s, phase: s.events.length ? s.phase : 'failed' }));
          timer = window.setTimeout(read, 3000);
        }
      } finally {
        busy = false;
      }
    };
    void read();
    subscribe((chunk) => {
      if (chunk.taskId !== task.id || off) return;
      pushedAt = Date.now();
      const changed = chunk.status !== status;
      if (ready.current) apply(chunk);
      // a finished or restarted task: one read with the drawer's own cursor settles it
      if (changed) {
        status = chunk.status;
        void read();
      }
    });
    watch(task.id);
    return () => {
      off = true;
      window.clearTimeout(timer);
      subscribe(null);
      watch(null);
    };
  }, [cardId, task.id, subscribe, watch, apply]);

  const loadOlder = useCallback(async () => {
    const from = before.current;
    if (!from || olderBusy.current) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    try {
      const page = await api.conversationTask(cardId, task.id, null, undefined, from);
      if (before.current !== from) return;
      before.current = page.before ?? null;
      prevHeight.current = body.current?.scrollHeight ?? null;
      setD((s) => {
        const have = new Set(s.events.map((e) => e.id));
        const older = (page.events ?? []).filter((e) => !have.has(e.id));
        for (const e of older) known.current.add(e.id);
        return { ...s, events: older.length ? [...older, ...s.events] : s.events, hasMore: !!page.hasMore && !!page.before };
      });
    } catch {
      /* asked again on the next scroll */
    } finally {
      olderBusy.current = false;
      setLoadingOlder(false);
    }
  }, [cardId, task.id]);

  // what it was asked opens the drawer, so its own first message is not repeated; its result closes it, so the last
  // text that says the same is not either
  const header = d.header ?? prompt ?? null;
  const status = d.phase === 'loading' ? task.status : d.status;
  const finished = DONE.includes(status);
  const result = finished ? d.result : null;
  const steps = useMemo(
    () =>
      d.events.filter((e) => {
        if (e.k === 'user' && header && e.text.trim() === header.trim()) return false;
        if (e.k === 'text' && result && e.md.trim() === result.trim()) return false;
        return true;
      }),
    [d.events, header, result],
  );
  const hasError = steps.some((e) => e.k === 'error');

  const measure = useCallback(() => {
    const el = body.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (follow.current) setUnseen((u) => (u.length ? [] : u));
    setFar(bottom > 300);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // new steps at the end: followed while the owner is at the end; older steps put before: what is shown stays put
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    if (prevHeight.current != null) {
      setTop(el, el.scrollTop + el.scrollHeight - prevHeight.current);
      prevHeight.current = null;
    } else if (follow.current) setTop(el, el.scrollHeight);
    measure();
  }, [steps, result, d.phase, measure]);

  const onScroll = () => {
    const el = body.current;
    if (!el) return;
    scrolled(el);
    if (el.scrollTop < 200 && d.hasMore) void loadOlder();
    measure();
  };
  /** To the first step that arrived while the owner was reading further up. */
  const toUnseen = () => {
    const el = body.current;
    if (!el || !unseen.length) return;
    const order = new Map(steps.map((e, i) => [e.id, i]));
    const want = Math.min(...unseen.map((id) => order.get(id) ?? Infinity));
    let target: HTMLElement | null = null;
    for (const n of el.querySelectorAll<HTMLElement>('[data-id]')) if ((order.get(n.dataset.id ?? '') ?? Infinity) <= want) target = n;
    setUnseen([]);
    if (!target) return toEnd();
    follow.current = false;
    el.scrollTo({ top: el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - 12, behavior: 'smooth' });
  };

  const toEnd = () => {
    follow.current = true;
    body.current?.scrollTo({ top: body.current.scrollHeight, behavior: 'smooth' });
  };

  const Icon = TASK_ICON[task.kind];
  const running = status === 'running';
  return (
    <div className="cdraw child" role="dialog" aria-label={`${t.taskKind[task.kind]}: ${taskName(task)}`} data-task={task.id}>
      <div className="cdh">
        {onBack && (
          <button className="cmc back" aria-label={t.tasksTitle} title={t.tasksTitle} onClick={onBack} data-act="back-to-background">
            <ChevronLeft size={18} />
          </button>
        )}
        <Icon size={16} aria-hidden="true" />
        <span className="l">
          <span className="k">{t.taskKind[task.kind]}</span>
          <span className="n" title={task.label}>
            {taskName(task)}
          </span>
        </span>
        <TaskState task={{ ...task, status }} />
        <button className="cmc" aria-label={m.close} onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className="cdbw">
        <div className="cdb" ref={body} onScroll={onScroll} {...handlers} aria-busy={loadingOlder}>
          <div className="ccol in">
            {header && <Asked text={header} />}
            {d.hasMore && <div className="cmore">{loadingOlder ? m.loading : t.olderSteps}</div>}
            {renderSteps(steps, running)}
            {!steps.length && !result && !(status === 'failed' && d.phase === 'ready') && (
              <p className="cenone">{d.phase === 'loading' ? m.loading : d.phase === 'gone' ? t.childGone : d.phase === 'failed' ? t.taskFailedRead : finished ? t.childNoSteps : t.childWaiting}</p>
            )}
            {status === 'failed' && !hasError && !result && d.phase !== 'loading' && (
              <div className="cerr" role="note">
                <CircleAlert size={15} aria-hidden="true" />
                <span>{t.childFailed}</span>
              </div>
            )}
            {result && (
              <div className="cres">
                <div className="lab">{t.result}</div>
                <Markdown text={result} className="md" />
              </div>
            )}
          </div>
        </div>
        <div className="cnav">
          {far && !unseen.length && (
            <button className="cnb round" aria-label={t.toEnd} title={t.toEnd} onClick={toEnd}>
              <ArrowDown size={16} />
            </button>
          )}
          <span className="sp" />
          {unseen.length > 0 && (
            <button className="cnb" onClick={toUnseen}>
              {t.newSteps(unseen.length)}
              <ChevronRight size={15} />
            </button>
          )}
        </div>
      </div>
      {task.kind === 'agent' && (
        <div className="cdf">
          <button className="btn quiet sm" onClick={onTerminal}>
            <SquareTerminal size={14} />
            {t.permTerminal}
          </button>
        </div>
      )}
    </div>
  );
}
