// Forge's few marks: the spinner (it works), the blue ? ring (it needs a decision), the blue dot (it finished, not
// seen), the moon (asleep). One accent colour; nothing else carries status.
import { Moon } from 'lucide-react';
import { m } from '../messages';
import type { ThreadStatus } from '../format';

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

/** The one glyph of a thread; `rest` draws nothing (the row shows its time instead). */
export function Glyph({ status }: { status: ThreadStatus }) {
  const g = m.forge.glyph;
  if (status === 'work') return <Spinner label={g.work} />;
  if (status === 'ask')
    return (
      <span className="fq" role="img" aria-label={g.ask} title={g.ask}>
        ?
      </span>
    );
  if (status === 'done') return <span className="fdot" role="img" aria-label={g.done} title={g.done} />;
  if (status === 'sleep') return <Moon className="fmoon" size={13} role="img" aria-label={g.sleep} />;
  return null;
}

/** The brand mark: an anvil on a blue tile. */
export function Logo() {
  return (
    <span className="flogo" aria-hidden="true">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 20h16M6 20l2-9h8l2 9M9 11V7a3 3 0 0 1 6 0v4" />
      </svg>
    </span>
  );
}
