import { cx, routineLine, routineTone } from '../format';
import { useNow } from '../store';
import type { Card } from '../types';

/** "Hoy 13:04 · Sin novedad": what the last run of a routine left, kept current as the day turns. */
export function RoutineLine({ card }: { card: Card }) {
  const now = useNow();
  const tone = routineTone(card);
  if (!tone) return null;
  return <div className={cx('rline', `t-${tone}`)}>{routineLine(card, now)}</div>;
}
