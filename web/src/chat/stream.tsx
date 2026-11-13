// Live text (owner's GO 2026-11-12): what the session writes appears word by word. A protocol session streams partial
// text (`conversation-delta` frames, docs/ref-api.md "Protocol sessions"); the final `conversation` event with the same
// id replaces it in the same block, so nothing flickers or jumps. A terminal session has no deltas: each new text event
// is revealed the same way. The reveal runs at a steady pace (about 50 words a second, faster when much is waiting),
// each word fading in, with a soft caret at the end; it is instant under prefers-reduced-motion. Markdown renders as
// it completes: finished blocks are formatted, the open one (an unclosed code fence, a list being written) is plain.
// Only the streaming block re-renders: deltas go to a small store each block subscribes to by its own id.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { cx } from '../format';
import { onCopyClick, renderMarkdown } from './Markdown';

interface Partial {
  k: 'text' | 'thinking';
  text: string;
  seq: number;
}

/** The partial text of each event a protocol session is writing now, by event id. */
export class Partials {
  private byId = new Map<string, Partial>();
  private each = new Map<string, Set<() => void>>();
  private all = new Set<() => void>();
  private idList: string[] = [];
  private thinkingNow = false;
  // what a (re)connection's first frames carry is text written before this view looked: it shows at once
  private openedAt = 0;
  private before = new Set<string>();
  /** The stream (re)opened: the partials that arrive right now were written before. */
  opened() {
    this.openedAt = performance.now();
  }
  /** Written before this view was watching (its first delta came with the stream's opening). */
  wasBefore = (id: string) => this.before.has(id);
  private bump(id?: string) {
    if (id) for (const fn of this.each.get(id) ?? []) fn();
    for (const fn of this.all) fn();
  }
  /** One `conversation-delta` frame: its `append` goes after what that event already has (a reconnect's first frame
   * carries everything so far, after `clear`). */
  apply(d: { eventId: string; seq: number; k: string; append: string }) {
    const k = d.k === 'thinking' ? 'thinking' : 'text';
    const was = this.byId.get(d.eventId);
    if (was && d.seq <= was.seq) return;
    if (!was && performance.now() - this.openedAt < 250) this.before.add(d.eventId);
    this.byId.set(d.eventId, { k, text: (was?.text ?? '') + d.append, seq: d.seq });
    const ids = [...this.byId].filter(([, p]) => p.k === 'text').map(([id]) => id);
    if (ids.join() !== this.idList.join()) this.idList = ids;
    this.thinkingNow = [...this.byId.values()].some((p) => p.k === 'thinking');
    this.bump(d.eventId);
  }
  /** The final events arrived: their partials are done. */
  finish(ids: string[]) {
    let changed = false;
    for (const id of ids)
      if (this.byId.delete(id)) {
        changed = true;
        for (const fn of this.each.get(id) ?? []) fn();
      }
    if (!changed) return;
    this.idList = [...this.byId].filter(([, p]) => p.k === 'text').map(([id]) => id);
    this.thinkingNow = [...this.byId.values()].some((p) => p.k === 'thinking');
    for (const fn of this.all) fn();
  }
  clear() {
    if (!this.byId.size) return;
    const ids = [...this.byId.keys()];
    this.byId.clear();
    this.idList = [];
    this.thinkingNow = false;
    for (const id of ids) for (const fn of this.each.get(id) ?? []) fn();
    for (const fn of this.all) fn();
  }
  /** Something (text or thinking) is still being written under this id. */
  has = (id: string) => this.byId.has(id);
  text(id: string): string | null {
    const p = this.byId.get(id);
    return p && p.k === 'text' ? p.text : null;
  }
  ids = () => this.idList;
  thinking = () => this.thinkingNow;
  subscribe = (fn: () => void) => {
    this.all.add(fn);
    return () => this.all.delete(fn);
  };
  subscribeId(id: string, fn: () => void) {
    let set = this.each.get(id);
    if (!set) this.each.set(id, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (!set!.size) this.each.delete(id);
    };
  }
}

export const usePartialIds = (p: Partials) => useSyncExternalStore(p.subscribe, p.ids);
export const usePartialThinking = (p: Partials) => useSyncExternalStore(p.subscribe, p.thinking);
export function usePartialText(p: Partials | null, id: string): string | null {
  return useSyncExternalStore(
    (fn) => (p ? p.subscribeId(id, fn) : () => undefined),
    () => (p ? p.text(id) : null),
  );
}

const reduced = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const BASE_WPS = 50;
const CATCH_UP_S = 0.8;
const FADE_MS = 280;

/** Words (with the spaces after them) in order. */
const split = (text: string) => text.match(/\S+\s*|\s+/g) ?? [];
export const wordCount = (text: string) => split(text).length;

/** The text up to `upto` split into finished markdown (the head) and the block still being written (the tail). */
function cut(text: string): { head: string; tail: string; code: boolean } {
  let fence: string | null = null;
  let fenceAt = 0;
  let boundary = 0;
  let pos = 0;
  for (const line of text.split('\n')) {
    const open = /^\s{0,3}(```+|~~~+)/.exec(line);
    if (open) {
      if (!fence) {
        fence = open[1][0];
        fenceAt = pos;
      } else if (line.trim().startsWith(fence)) {
        fence = null;
      }
    } else if (!fence && !line.trim()) boundary = pos + line.length + 1;
    pos += line.length + 1;
  }
  if (fence) return { head: text.slice(0, fenceAt), tail: text.slice(fenceAt), code: true };
  return { head: text.slice(0, Math.min(boundary, text.length)), tail: text.slice(Math.min(boundary, text.length)), code: false };
}

/**
 * Text that is (or was just) being written: `streaming` while partial text still comes, `animate` when it arrived live
 * (the first page and older pages show at once). The final text renders exactly as a finished message does.
 */
export function StreamText({ text, streaming, animate, from = 0, className, onGrow }: { text: string; streaming: boolean; animate: boolean; /** Words already shown elsewhere (a block it takes over, text written before this view watched): shown at once. */ from?: number; className?: string; /** Called after each paint-ready growth (the view keeps its end in view in the same frame). */ onGrow?: () => void }) {
  const words = useMemo(() => split(text), [text]);
  const [shown, setShown] = useState(() => (reduced() || !animate ? words.length : Math.min(from, words.length)));
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const wasStreaming = useRef(streaming);
  const marks = useRef<{ at: number; from: number }[]>([]);
  const target = useRef(words.length);
  target.current = words.length;
  // the final text arrived while it streamed: what is left keeps flowing at the catch-up pace (a fast model's whole
  // answer can arrive within a second; it still reads word by word), finishing within about 0.8 s; at once only
  // under reduced motion
  useLayoutEffect(() => {
    if (wasStreaming.current && !streaming && reduced()) setShown(words.length);
    wasStreaming.current = streaming;
  }, [streaming, words.length]);
  const behind = shown < words.length;
  useEffect(() => {
    if (!behind) return;
    if (reduced()) {
      setShown(target.current);
      return;
    }
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const tick = (now: number) => {
      // (a frame's time can be a little before the moment the effect started: never a step back)
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000));
      last = now;
      const n = shownRef.current;
      const left = target.current - n;
      if (left <= 0) return;
      acc += Math.max(BASE_WPS, left / CATCH_UP_S) * dt;
      const step = Math.floor(acc);
      if (step > 0) {
        acc -= step;
        const next = Math.min(target.current, n + step);
        marks.current.push({ at: now, from: n });
        shownRef.current = next;
        setShown(next);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [behind]);
  const live = streaming || shown < words.length;
  const visible = live ? words.slice(0, shown).join('') : text;
  // what grew is laid out before the browser paints: the view follows its end in the same frame
  const grow = useRef(onGrow);
  grow.current = onGrow;
  useLayoutEffect(() => grow.current?.(), [visible]);
  const { head, tail, code } = useMemo(() => (live ? cut(visible) : { head: visible, tail: '', code: false }), [live, visible]);
  const html = useMemo(() => (head ? renderMarkdown(head) : ''), [head]);
  if (!live) return <div className={className ?? 'md'} onClick={(e) => onCopyClick(e)} dangerouslySetInnerHTML={{ __html: html }} />;
  // the words revealed in the last 280 ms fade in; the rest of the open block is plain text
  const now = performance.now();
  marks.current = marks.current.filter((x) => now - x.at < FADE_MS);
  const recentFrom = marks.current.length ? marks.current[0].from : shown;
  const headWords = split(head).length;
  const tailWords = split(tail);
  const plainUpTo = Math.max(0, Math.min(tailWords.length, recentFrom - headWords));
  const Tail = code ? 'pre' : 'p';
  return (
    <div className={cx(className ?? 'md', 'streaming')} onClick={(e) => onCopyClick(e)}>
      {html && <div className="mdh" dangerouslySetInnerHTML={{ __html: html }} />}
      <Tail className={cx('mdt', code && 'code')}>
        {tailWords.slice(0, plainUpTo).join('')}
        {tailWords.slice(plainUpTo).map((w, i) => (
          <span key={plainUpTo + i + headWords} className="w">
            {w}
          </span>
        ))}
        <i className="caret" aria-hidden="true" />
      </Tail>
    </div>
  );
}
