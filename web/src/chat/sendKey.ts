// One key per message he sends (docs/ref-api.md, `idempotencyKey`): the server delivers a key once and answers its
// first result again, so a message whose answer was lost can be sent again without arriving twice. The key is kept with
// the message (also across a reload) until the server takes it; an edit forgets it, so what he edited is a new message.
import { kept } from '../kept';
import type { ChatEvent } from './types';

export interface SentMessage {
  key: string;
  text: string;
  /** Which files went with it (name, size, date). */
  files: string;
  /** The last message of his in the transcript when he first sent it (`null`: none; absent: not read yet). */
  after?: string | null;
  /** Why it was not sent, as the composer says it; absent while it is on its way. */
  why?: string;
}
const at = (cardId: string) => `forge.send.${cardId}`;
/** The ones this page is sending now. */
export const onTheirWay = new Set<string>();

export const newKey = (): string => crypto.randomUUID?.() ?? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
export const filesOf = (files: File[]) => files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join('|');

export const sentMessage = {
  get(cardId: string): SentMessage | null {
    try {
      const v = JSON.parse(kept.get(at(cardId)) || 'null') as SentMessage | null;
      return v && typeof v.key === 'string' && typeof v.text === 'string' && typeof v.files === 'string' ? v : null;
    } catch {
      return null;
    }
  },
  keep: (cardId: string, v: SentMessage) => kept.set(at(cardId), JSON.stringify(v)),
  /** `key`: only that one (a later message may be on its way already). */
  forget(cardId: string, key?: string) {
    if (!key || sentMessage.get(cardId)?.key === key) kept.set(at(cardId), '');
  },
  /** He changed what the composer holds: the message that came back to it is no longer that one. */
  edited(cardId: string) {
    const was = sentMessage.get(cardId);
    if (was && !onTheirWay.has(was.key)) sentMessage.forget(cardId);
  },
  /** The message he sends now: the one that came back, when neither its words nor its files changed (the same words
   * while the first ones are still on their way are a second message). */
  next(cardId: string, text: string, files: string, events: ChatEvent[] | null): { message: SentMessage; again: boolean } {
    const was = sentMessage.get(cardId);
    const again = !!was && !onTheirWay.has(was.key) && was.text === text && was.files === files;
    const message: SentMessage = again ? { ...was, why: undefined } : { key: newKey(), text, files, ...(events ? { after: events.filter((e) => e.k === 'user').at(-1)?.id ?? null } : {}) };
    return { message, again };
  },
};

const words = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The transcript has it: a message of his with its words, after the last one there was when he sent it. */
export function landed(s: SentMessage, events: ChatEvent[]): boolean {
  if (s.after === undefined) return false;
  const from = s.after === null ? 0 : events.findIndex((e) => e.id === s.after) + 1;
  if (s.after !== null && !from) return false;
  return events.slice(from).some((e) => e.k === 'user' && (words(e.text) === words(s.text) || (!!s.files && words(e.text).includes(words(s.text)))));
}
