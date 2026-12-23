// A message of his that did not go: its own line over the composer, with why and what to do. The ones this page sent
// (outbox.ts) and the ones a switch between Claude and Codex could not hand over, which the server gives back
// (`held` in the conversation's status, docs/ref-api.md), look and act the same.
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api, ApiError } from '../api';
import { m } from '../messages';
import { noAnswer, quiet } from '../components/actions';
import { queuedText } from '../../../shared/transcript.mjs';
import type { HeldLine } from './types';

export function UnsentLine({ id, text, files = [], author, say, action, disabled, busy = false, onSend, onDiscard }: { id: string; text: string; files?: string[]; /** Who wrote it, when it was not him. */ author?: string; say: string; /** Its button, when sending it again can help. */ action: string | null; disabled: boolean; busy?: boolean; onSend: () => void; onDiscard: () => void }) {
  const t = m.chat;
  return (
    <div className="cdraft cnosent own" role="alert" data-key={id}>
      <p>
        {author && <span className="fn">{author}</span>}
        <b>{text || files.join(', ')}</b>
        {text && files.length > 0 && <span className="fn">{files.join(', ')}</span>}
        {say}
      </p>
      {action && (
        <button className="b" data-act="resend" disabled={disabled || busy} onClick={onSend}>
          {action}
        </button>
      )}
      <button className="ib" data-act="discard" aria-label={t.sendDiscard} title={t.sendDiscard} disabled={busy} onClick={onDiscard}>
        <X size={14} />
      </button>
    </div>
  );
}

/** How long one the server took stays away: a status read just before cannot bring it back. */
const TAKEN_MS = 5000;

/** The ones the server gave back, and what he does with each. */
export function useHeldLines(cardId: string, lines: HeldLine[] | undefined, o: { /** The session, awake. */ ready: () => Promise<void>; refused: string; failed: string; toast: (text: string) => void }) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [taken, setTaken] = useState<ReadonlySet<string>>(new Set());
  const [says, setSays] = useState<ReadonlyMap<string, string>>(new Map());
  // the ones the server found doubtful at his press, before its status says so
  const [doubtful, setDoubtful] = useState<ReadonlySet<string>>(new Set());
  const unsure = (x: HeldLine) => x.state === 'uncertain' || doubtful.has(x.id);
  // (pressed twice before it is drawn again: once)
  const now = useRef(new Set<string>());
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((x) => window.clearTimeout(x)), []);
  const say = (id: string, text?: string) =>
    setSays((was) => {
      const next = new Map(was);
      if (text) next.set(id, text);
      else next.delete(id);
      return next;
    });
  const run = async (id: string, action: 'send' | 'discard') => {
    if (now.current.has(id)) return;
    const one = (lines ?? []).find((x) => x.id === id);
    if (!one) return;
    now.current.add(id);
    setBusy(new Set(now.current));
    say(id);
    const over = () => {
      setTaken((was) => new Set(was).add(id));
      timers.current.push(window.setTimeout(() => setTaken((was) => new Set([...was].filter((x) => x !== id))), TAKEN_MS));
    };
    let awake = false;
    try {
      if (action === 'send') await o.ready();
      awake = true;
      // (one that may have arrived goes again only because he says so, and its line says what that can do)
      await api.held(cardId, id, action, action === 'send' && unsure(one));
      over();
    } catch (err) {
      const { status, reason } = err instanceof ApiError ? err : { status: 0, reason: '' };
      const t = m.chat;
      // (another tab, or the session's own record, was first)
      if (status === 404 && reason === 'not held') over();
      else if (quiet(err)) say(id);
      // (it never left)
      else if (!awake) say(id, reason === 'conversation gone' ? m.forge.conversationLost : status === 404 ? m.wakeCannot : t.wakeFailed);
      else if (action === 'discard') o.toast(noAnswer(err) ? m.forge.notDone.unknown(short(one.text)) : status === 409 && reason === 'sending' ? t.heldSending : m.actionFailed);
      else if ((status === 409 && reason === 'may have arrived') || (unsure(one) && noAnswer(err))) setDoubtful((was) => new Set(was).add(id));
      else say(id, noAnswer(err) ? t.sendUnknown : reason === 'delivery uncertain' ? t.sendUncertain : reason === 'text not confirmed' ? t.sendUnconfirmed : status === 409 ? o.refused : o.failed);
    } finally {
      now.current.delete(id);
      setBusy(new Set(now.current));
    }
  };
  return (lines ?? [])
    .filter((x) => !taken.has(x.id))
    .map((x) => ({
      id: x.id,
      // (a file goes by its path: he sees its name)
      text: x.text.includes('/uploads/') ? queuedText(x.text) || x.text : x.text,
      files: x.files,
      author: x.from && m.chat.fromSession(x.from),
      say: says.get(x.id) ?? (unsure(x) ? m.chat.heldUncertain : m.chat.heldNotSent),
      action: unsure(x) ? m.chat.sendAnyway : m.forge.card.send,
      busy: busy.has(x.id),
      send: () => void run(x.id, 'send'),
      discard: () => void run(x.id, 'discard'),
    }));
}
const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
