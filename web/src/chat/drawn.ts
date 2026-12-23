// Which message of the conversation a bubble became, so that the same one is not drawn twice. This is only about drawing:
// the server has said by then that it took it, and what he wrote is kept or let go of by the server's word (outbox.ts).
import { redact } from '../../../shared/transcript.mjs';
import { CLOCKS_MS } from './outbox';
import type { ChatEvent } from './types';

const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
/** The server takes these out of his words, and counts them as pictures. */
const MARK = /\[Image #\d+\]/g;
/** A long one is cut (shared/transcript.mjs): from about here, what is there is only its beginning. */
const CUT = { user: 23_900, event: 3_900 };
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
/** His words as the conversation shows them, on one line. */
const words = (text: string) => flat(redact(text.replace(MARK, ' ')));

type Said = Extract<ChatEvent, { k: 'user' | 'event' }>;
export const isSaid = (e: ChatEvent): e is Said => e.k === 'user' || e.k === 'event';

/** The conversation shows this message: all its words, and as many pictures and files. */
export function shows(e: Said, { text, files }: { text: string; files: string[] }): boolean {
  const listed = (e.k === 'user' && e.attachments) || [];
  const pictures = files.filter((n) => PICTURE.test(n)).length;
  const marks = text.match(MARK)?.length ?? 0;
  const seen = (e.k === 'user' && e.images) || listed.filter((a) => a.kind === 'image').length;
  if (seen !== pictures && !(marks && (seen === Math.max(marks, pictures) || seen === pictures + marks))) return false;
  if (listed.filter((a) => a.kind !== 'image').length !== files.length - pictures) return false;
  // (the lines that Forge wrote for its files are not his words)
  const names = listed.map((a) => a.name);
  const rest = flat(
    e.text
      .split('\n')
      .filter((line) => {
        const at = names.indexOf(line.trim().replace(/^Attached file:\s*/, ''));
        if (at >= 0) names.splice(at, 1);
        return at < 0;
      })
      .join('\n'),
  );
  let his = words(text);
  // (a long paste that the agent kept apart: his words without it are the rest)
  for (const p of (e.k === 'user' && e.pasted) || []) {
    const block = flat(p.text);
    const at = his.indexOf(block);
    if (at < 0) return false;
    his = flat(`${his.slice(0, at)} ${his.slice(at + block.length)}`);
  }
  return his === rest || (e.text.length >= CUT[e.k] && his.startsWith(rest));
}

/** A bubble: what it shows, and from where on the conversation can have it. */
export interface Drawn {
  text: string;
  files: { name: string }[];
  /** The last thing said when it first went, if this page sent it then (`null`: nothing). */
  after?: string | null;
  /** When it first went: what decides when `after` is not known (sent before a reload). */
  at: number;
}
/** What was said since it first went. */
export function since(p: Drawn, events: ChatEvent[], slack = CLOCKS_MS): Said[] {
  const from = p.after ? events.findIndex((e) => e.id === p.after) + 1 : 0;
  return events.slice(from).filter(isSaid).filter((e) => p.after !== undefined || !(Date.parse(e.at ?? '') < p.at - slack));
}
/** The message a bubble became; `taken`: the ones other bubbles became. */
export const landed = (p: Drawn, events: ChatEvent[], taken: ReadonlySet<string>) => since(p, events).find((e) => !taken.has(e.id) && shows(e, { text: p.text, files: p.files.map((f) => f.name) }));
