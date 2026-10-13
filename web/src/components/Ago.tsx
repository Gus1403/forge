import { absolute, relative } from '../format';
import { useNow } from '../store';

/** A relative time that keeps itself current ("hace 2 min"); the absolute time is its tooltip. */
export function Ago({ at }: { at: string | null | undefined }) {
  const now = useNow();
  const text = relative(at, now);
  if (!text || !at) return null;
  return (
    <time dateTime={at} title={absolute(at)}>
      {text}
    </time>
  );
}
