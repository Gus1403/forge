// Forge's few marks: the spinner (a turn runs), the clock (it waits on its own background job), the warning (that job
// is gone), the blue ? ring (it needs a decision), the blue dot (it finished, not seen), the moon (asleep). One accent
// colour; nothing else carries status.
import { createElement, useLayoutEffect, useRef, useState } from 'react';
import { Clock, Moon, TriangleAlert } from 'lucide-react';
import { m } from '../messages';
import type { ThreadStatus } from '../format';
import { ANVIL_D } from '../anvil';

/** The one spinner (the owner's ask 2026-11-13, like the Codex app): a thin ring, a quarter of it open, turning
 * smoothly; every place that says "it works" draws this one. */
export function Spinner({ size = 14, label, className }: { size?: number; label?: string; className?: string }) {
  // a 1.5 px stroke at any size: the view box is the size itself
  const r = (size - 1.5) / 2;
  const c = 2 * Math.PI * r;
  return (
    <svg className={['fspin', className].filter(Boolean).join(' ')} width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="none" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <circle cx={size / 2} cy={size / 2} r={r} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeDasharray={`${(c * 0.75).toFixed(2)} ${c.toFixed(2)}`} />
    </svg>
  );
}

/** The one glyph of a thread; `rest` draws nothing (the row shows its time instead). `label`: what it means here, in
 * words (owner 2026-12-07), else the status's own name. */
export function Glyph({ status, label }: { status: ThreadStatus; label?: string }) {
  const g = m.forge.glyph;
  if (status === 'work') return <Spinner label={label || g.work} />;
  if (status === 'wait') return <Clock className="fclock" size={13} role="img" aria-label={label || g.wait} />;
  if (status === 'lost') return <TriangleAlert className="fwarn" size={13} role="img" aria-label={label || g.lost} />;
  if (status === 'ask')
    return (
      <span className="fq" role="img" aria-label={label || g.ask} title={label || g.ask}>
        ?
      </span>
    );
  if (status === 'done') return <span className="fdot" role="img" aria-label={label || g.done} title={label || g.done} />;
  if (status === 'sleep') return <Moon className="fmoon" size={13} role="img" aria-label={label || g.sleep} />;
  return null;
}

/** The brand mark: an anvil on a blue tile. */
/** Forge's mark (owner 2026-11-13): the anvil alone, in the text's colour (no tile). */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg className="flogo" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d={ANVIL_D} fill="currentColor" />
    </svg>
  );
}

/** The mark and the wordmark, for the screens without the sidebar (signed out, an error). */
export function Brand() {
  return (
    <div className="fbrand" aria-hidden="true">
      <Logo size={28} />
      <b>Forge</b>
    </div>
  );
}

/**
 * The 10 points, 10: a name the server gave by itself (`nameSource: 'auto'`) changes in place with a 150 ms cross-fade:
 * the old words fade out under the new ones, in the same box (no layout jump). Without `fade` (the owner renamed it),
 * or under reduced motion, it changes at once.
 */
export function CrossFade({ as = 'span', text, fade, className, ...rest }: { as?: 'span' | 'h1'; text: string; fade: boolean; className?: string } & React.HTMLAttributes<HTMLElement>) {
  const last = useRef(text);
  const [prev, setPrev] = useState<{ text: string; n: number } | null>(null);
  useLayoutEffect(() => {
    if (last.current === text) return;
    const was = last.current;
    last.current = text;
    if (!fade || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return setPrev(null);
    setPrev((p) => ({ text: was, n: (p?.n ?? 0) + 1 }));
    const t = window.setTimeout(() => setPrev(null), 170);
    return () => window.clearTimeout(t);
  }, [text, fade]);
  if (!prev) return createElement(as, { className, ...rest }, text);
  return createElement(
    as,
    { className: [className, 'xfw'].filter(Boolean).join(' '), ...rest },
    <span key={`o${prev.n}`} className="xo" aria-hidden="true">
      {prev.text}
    </span>,
    <span key={`i${prev.n}`} className="xi">
      {text}
    </span>,
  );
}
