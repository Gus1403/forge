// "Guardar como nota" (the composer's "+"): what is written becomes today's note, and it asks at once who does it (give it
// to a session, start a new session with it, or cancel, which deletes it). One flow for a new session and for a thread.
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { normalizeName, proposeName } from '../format';
import { m } from '../messages';
import { go, href } from '../store';
import { GiveControl } from './TeToca';
import { readableName } from './newSession';
import type { Card } from '../types';

const NOTE_TITLE_MAX = 120;

export interface NoteStart {
  agent: string;
  model: string;
  account: string;
  /** The folder the note and a session started from it go to. */
  board: { id: string; namePrefix?: string; customers?: boolean } | null;
}

/** `save(text)` writes the note and opens the dialog; `dialog` is drawn by the caller. `onTaken` runs once the note
 * went to a session (the written text can leave the box). */
export function useSaveNote({ start, cards, toast, upsert, onTaken }: { start: () => NoteStart | null; cards: Card[]; toast: (t: string) => void; upsert?: (c: Card) => void; onTaken: () => void }) {
  const [written, setWritten] = useState<Card | null>(null);
  const unstarted = useRef<string | null>(null);
  const dropNote = async () => {
    const id = unstarted.current;
    if (id) await api.deleteNote(id);
    unstarted.current = null;
    setWritten(null);
  };
  useEffect(
    () => () => {
      if (unstarted.current) void api.deleteNote(unstarted.current).catch(() => undefined);
    },
    [],
  );
  const save = async (text: string): Promise<boolean> => {
    const [first, ...rest] = text.trim().split('\n');
    if (!first) {
      toast(m.forge.start.noteEmpty);
      return false;
    }
    const short = first.length <= NOTE_TITLE_MAX;
    try {
      const note = await api.createNote({ title: short ? first : `${first.slice(0, NOTE_TITLE_MAX - 1)}…`, work: short ? rest.join('\n').trim() : text.trim(), board: start()?.board?.id });
      unstarted.current = note.id;
      setWritten(note);
      return true;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.noteFailed);
      return false;
    }
  };
  const taken = () => {
    unstarted.current = null;
    setWritten(null);
    onTaken();
  };
  const startFromNote = async (note: Card) => {
    const s = start();
    if (!s?.board) return;
    const prefix = s.board.namePrefix ?? '';
    const ids = new Set(cards.map((c) => c.id));
    const base = proposeName(note.title, prefix) || `${prefix}${normalizeName(m.forge.start.noteFallbackName)}`;
    let name = base;
    for (let n = 2; ids.has(name); n++) name = `${base}-${n}`;
    try {
      const card = await api.createSession({ name, task: '', agent: s.agent, model: s.model, account: s.account, board: s.board.id, fromNote: note.id });
      taken();
      upsert?.(card);
      // like any new session: its readable name is the note's first words (and its address follows)
      const named = await api.patchCard(card.id, { name: readableName(note.title) || m.forge.start.fallbackName }).catch(() => null);
      if (named) upsert?.(named);
      go(href.card(card.id));
    } catch (err) {
      await dropNote().catch(() => undefined);
      if (!(err instanceof ApiError && err.status === 401)) toast(m.createFailed);
    }
  };
  const dialog = written ? (
    <GiveDialog
      note={written}
      toast={toast}
      onDone={(cardId) => {
        taken();
        go(href.card(cardId));
      }}
      onNewSession={() => startFromNote(written)}
      onCancel={dropNote}
    />
  ) : null;
  return { save, dialog };
}

/** The give dialog over the composer: who does the note just saved. Escape and a tap outside are Cancelar. */
function GiveDialog({ note, toast, onDone, onNewSession, onCancel }: { note: Card; toast: (t: string) => void; onDone: (cardId: string) => void; onNewSession: () => Promise<unknown>; onCancel: () => Promise<unknown> }) {
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  const quit = () => void cancel.current().catch(() => toast(m.actionFailed));
  useEffect(() => {
    box.current?.querySelector<HTMLButtonElement>('.give button:not(:disabled)')?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // nothing else takes this Escape (the page's own goes back to the list)
      e.preventDefault();
      // an open session list closes first (its own Escape)
      if (box.current?.querySelector('.give .menu')) return;
      e.stopPropagation();
      quit();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, []);
  return (
    <div
      className="cdlgbg"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) quit();
      }}
    >
      <div ref={box} className="cdlg givedlg" role="dialog" aria-modal="true" aria-labelledby="gdlg-t" aria-describedby="gdlg-b">
        <h2 id="gdlg-t">{m.giveTitle}</h2>
        <p id="gdlg-b">{note.title}</p>
        <GiveControl note={note} toast={toast} onDone={onDone} onNewSession={onNewSession} onCancel={onCancel} />
      </div>
    </div>
  );
}
