// Forge's few marks: the spinner (it works), the blue ? ring (it needs a decision), the blue dot (it finished, not
// seen), the moon (asleep). One accent colour; nothing else carries status.
import { Moon } from 'lucide-react';
import { m } from '../messages';
import type { ThreadStatus } from '../format';

export function Spinner({ size = 14, label }: { size?: number; label?: string }) {
  return (
    <svg className="fspin" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" />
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
