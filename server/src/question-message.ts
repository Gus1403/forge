// A question about sending a message (docs/ref-api.md, "Message questions"): the asking session gives who gets it, the
// channel, when it would go out, the exact text and the last message on each side; the owner sends it as is, sends his
// own version of it, or not. Forge reads none of the words: it validates the shape and passes the text back byte for byte.
import type { PendingQuestionAnswer, QuestionMessage, QuestionOption } from './types.js';

const SEND = 'o1';
const SKIP = 'o2';
const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function line(value: unknown, field: string, max: number, required = false): string | undefined {
  if (value === undefined || value === null || value === '') { if (required) throw new Error(`message question needs ${field}`); return undefined; }
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n]/.test(value)) throw new Error(`invalid message ${field}`);
  return value.trim();
}
function said(value: unknown, field: string): { text: string; at?: string } | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid message ${field}`);
  const { text, at, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length) throw new Error(`invalid message ${field}`);
  if (typeof text !== 'string' || !text.trim() || text.length > 2000) throw new Error(`invalid message ${field}`);
  if (at !== undefined && (typeof at !== 'string' || !DATE.test(at) || !Number.isFinite(Date.parse(at)))) throw new Error(`invalid message ${field} date: use YYYY-MM-DD or an ISO date-time`);
  return { text, ...(at ? { at } : {}) };
}
/** The exact text: one bubble or several, each kept byte for byte (never trimmed), none blank. */
export function parseBubbles(value: unknown): string[] {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || !list.length || list.length > 6 || list.some(item => typeof item !== 'string' || !item.trim() || item.length > 4000)) throw new Error('message question needs the exact text: 1 to 6 non-empty bubbles of at most 4000 characters');
  return list as string[];
}

/** The message of `forge ask --to … --channel … --message …`; undefined when the question is not about a message. */
export function parseQuestionMessage(value: unknown): QuestionMessage | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid message');
  const input = value as Record<string, unknown>;
  const known = ['to', 'channel', 'sendAt', 'bubbles', 'theirs', 'ours', 'attachments'];
  if (Object.keys(input).some(key => !known.includes(key))) throw new Error('invalid message');
  const to = line(input.to, 'to (who gets it)', 120, true)!;
  const channel = line(input.channel, 'channel', 40, true)!;
  const bubbles = parseBubbles(input.bubbles);
  const sendAt = line(input.sendAt, 'send time', 120);
  const theirs = said(input.theirs, 'last message from them');
  const ours = said(input.ours, 'last message from us');
  let attachments: string[] | undefined;
  if (input.attachments !== undefined) {
    if (!Array.isArray(input.attachments) || input.attachments.length > 8) throw new Error('invalid message attachments');
    attachments = input.attachments.map(name => line(name, 'attachment', 200, true)!);
    if (!attachments.length) attachments = undefined;
  }
  return { to, channel, ...(sendAt ? { sendAt } : {}), bubbles, ...(theirs ? { theirs } : {}), ...(ours ? { ours } : {}), ...(attachments ? { attachments } : {}) };
}

/** A message question always offers the same two answers: send it, or not; the session recommends one of them. */
export function messageOptions(recommended: unknown): QuestionOption[] {
  if (recommended !== undefined && recommended !== 1 && recommended !== 2) throw new Error('invalid recommended: a message question recommends 1 (send) or 2 (do not send)');
  return recommended === 2
    ? [{ id: SEND, label: 'Enviar' }, { id: SKIP, label: 'No enviar', recommended: true }]
    : [{ id: SEND, label: 'Enviar', recommended: true }, { id: SKIP, label: 'No enviar' }];
}

export const sendsMessage = (optionIds: string[] | undefined) => !!optionIds?.includes(SEND);
export const sameBubbles = (a: string[], b: string[]) => a.length === b.length && a.every((text, i) => text === b[i]);

const block = (bubbles: string[]) => bubbles.map(text => `<<<\n${text}\n>>>`).join('\n');

/** What the session reads after "Sobre «…»:" for a message question: what to do, and the exact text to send. */
export function messageAnswerText(message: QuestionMessage, pending: Pick<PendingQuestionAnswer, 'optionIds' | 'text' | 'message' | 'deliveredText'>): string {
  const words = (pending.deliveredText ?? pending.text ?? '').trim();
  const also = words ? `\nAdemás: ${words}` : '';
  const many = (bubbles: string[]) => (bubbles.length > 1 ? ` (${bubbles.length} mensajes, en este orden)` : '');
  if (sendsMessage(pending.optionIds)) {
    const edited = pending.message && !sameBubbles(pending.message, message.bubbles);
    if (edited) return `Enviar mi versión. Lo edité: manda exactamente este texto${many(pending.message!)}, byte por byte, en lugar del tuyo:\n${block(pending.message!)}${also}`;
    return `Enviar. Mándalo exactamente como está${many(message.bubbles)}, sin cambiar nada:\n${block(message.bubbles)}${also}`;
  }
  if (pending.optionIds?.includes(SKIP)) return `No enviar.${words ? ` ${words}` : ''}`;
  return `${words}\n(Esto es sobre el mensaje que propusiste:\n${block(message.bubbles)}\n)`;
}
