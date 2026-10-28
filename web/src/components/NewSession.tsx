import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, LoaderCircle } from 'lucide-react';
import { api, ApiError } from '../api';
import { modelName, normalizeName, proposeName } from '../format';
import { m } from '../messages';
import { go, href } from '../store';
import { GiveControl } from './TeToca';
import type { Board, Card, Options } from '../types';

interface Props {
  options: Options | null;
  reloadOptions: () => Promise<void>;
  boards: Board[];
  defaultBoard: string;
  backHref: string;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
}

// Proposed names follow the installation's convention: work on the default board, clients elsewhere.
const PREFIX_DEFAULT = 'prog-';
const PREFIX_OTHER = 'customer-';
// The server answers once the agent took the task; these are the moments the owner is waiting through.
const STEP_AT_MS = [1500, 4500];
const NOTE_TITLE_MAX = 120;

export function NewSession({ options, reloadOptions, boards, defaultBoard, backHref, toast, upsert }: Props) {
  const [task, setTask] = useState('');
  // Until the owner types a name, it follows the first words of the task.
  const [name, setName] = useState('');
  const [named, setNamed] = useState(false);
  const [agent, setAgent] = useState('');
  const [model, setModel] = useState('');
  const [account, setAccount] = useState('auto');
  const [board, setBoard] = useState(defaultBoard);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'session' | 'note' | null>(null);
  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const timers = useRef<number[]>([]);
  const stopSteps = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };
  useEffect(() => stopSteps, []);
  // Iteration 11: the note just written, while the owner says who does it; never left behind (see `dropNote`).
  const [written, setWritten] = useState<Card | null>(null);
  const unstarted = useRef<string | null>(null);
  const dropNote = async () => {
    const id = unstarted.current;
    if (id) await api.deleteNote(id);
    unstarted.current = null;
    setWritten(null);
  };
  // leaving the page with the dialog open (the browser's back) takes the note with it
  useEffect(
    () => () => {
      if (unstarted.current) void api.deleteNote(unstarted.current).catch(() => undefined);
    },
    [],
  );

  useEffect(() => {
    if (!options) reloadOptions().catch(() => setFailed(true));
  }, [options, reloadOptions]);

  // A routine board holds routines, never a new session.
  const choices = (options?.boards ?? []).filter((b) => !boards.find((x) => x.id === b.id)?.routines);
  const ag = options?.agents.find((a) => a.id === agent) ?? options?.agents[0];
  const mo = ag?.models.includes(model) ? model : (ag?.models[0] ?? '');
  const ac = account === 'auto' || ag?.accounts.some((a) => a.id === account) ? account : 'auto';
  const bo = choices.some((b) => b.id === board) ? board : (choices[0]?.id ?? board);
  const target = boards.find((b) => b.id === bo);
  // a new session starts working: its card appears in the board's working column
  const working = target?.groups?.indexOf('working') ?? -1;
  const startColumn = target?.columns[working >= 0 ? working : 0] ?? '';
  const accountLabel = ac === 'auto' ? m.accountAuto : (ag?.accounts.find((a) => a.id === ac)?.label ?? '');
  const shown = named ? name : proposeName(task, bo === choices[0]?.id ? PREFIX_DEFAULT : PREFIX_OTHER);
  const finalName = shown.replace(/-+$/, '');
  const agentText = [ag?.label, modelName(mo)].filter(Boolean).join(' · ');

  const needName = () => {
    if (finalName) return false;
    setOpen(true);
    setError(m.nameRequired);
    return true;
  };

  /** `fromNote`: the note just written, started in this new session (it leaves with the session's card). */
  const create = async (fromNote?: string) => {
    if (!ag || (busy && !fromNote) || needName()) return;
    const text = task.trim();
    setBusy('session');
    setError('');
    setStep(0);
    stopSteps();
    timers.current = STEP_AT_MS.slice(0, text ? 2 : 1).map((ms, i) => window.setTimeout(() => setStep(i + 1), ms));
    try {
      const card = await api.createSession({ name: finalName, task: text, agent: ag.id, model: mo, account: ac, board: bo, ...(fromNote ? { fromNote } : {}) });
      unstarted.current = null;
      upsert(card);
      go(href.card(card.id));
    } catch (err) {
      // Everything typed stays where it is; a note written for this session goes away with the dialog.
      setBusy(null);
      if (fromNote) await dropNote().catch(() => undefined);
      if (err instanceof ApiError && err.status === 409) {
        setOpen(true);
        setError(m.nameTaken);
      } else if (!(err instanceof ApiError && err.status === 401)) toast(m.createFailed);
    } finally {
      stopSteps();
    }
  };

  // Iteration 11: "Nueva nota" writes the note and asks at once who does it; nothing waits in a column.
  const writeNote = async () => {
    if (busy || needName()) return;
    setBusy('note');
    try {
      // the note reads as its task (the card that takes it lists it under "Pendiente aprobado"); the name only without one
      const [first, ...rest] = task.trim().split('\n');
      const short = first.length <= NOTE_TITLE_MAX;
      const title = !first ? finalName : short ? first : `${first.slice(0, NOTE_TITLE_MAX - 1)}…`;
      const note = await api.createNote({ title, work: short ? rest.join('\n').trim() : task.trim(), board: bo });
      unstarted.current = note.id;
      setWritten(note);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.noteFailed);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="open newv">
      <div className="oh">
        <a className="back" href={backHref} title={m.back} aria-label={m.back}>
          <ChevronLeft size={20} />
        </a>
        <span className="ti">{m.newSession}</span>
      </div>
      <div className="formscroll">
        {!options ? (
          <div className="form">
            {failed ? (
              <>
                <p className="muted">{m.optionsFailed}</p>
                <button
                  className="btn"
                  onClick={() => {
                    setFailed(false);
                    reloadOptions().catch(() => setFailed(true));
                  }}
                >
                  {m.retry}
                </button>
              </>
            ) : (
              <p className="muted">{m.loading}</p>
            )}
          </div>
        ) : (
          <form
            className="form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <div className="f big">
              <label htmlFor="nTask">{m.task}</label>
              <textarea id="nTask" value={task} placeholder={m.taskPlaceholder} autoFocus readOnly={!!busy} onChange={(e) => setTask(e.target.value)} />
            </div>
            <div className="setup">
              <p id="nSummary">
                <span className="k">{m.name}:</span> <b className={shown ? undefined : 'none'}>{shown || m.noName}</b>
                <span className="rest">
                  {' · '}
                  {agentText} · {accountLabel} · {choices.find((b) => b.id === bo)?.name}
                </span>
              </p>
              <button type="button" className="btn sm" aria-expanded={open} aria-controls="nSetup" disabled={!!busy} onClick={() => setOpen((o) => !o)}>
                {open ? m.changeDone : m.change}
              </button>
            </div>
            {open && (
              <fieldset id="nSetup" className="setupf" disabled={!!busy} aria-label={m.setup}>
                <div className="f">
                  <label htmlFor="nName">{m.name}</label>
                  <input
                    id="nName"
                    value={shown}
                    placeholder={m.namePlaceholder}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={!!error}
                    aria-describedby="nNameMsg"
                    onChange={(e) => {
                      setNamed(true);
                      setName(normalizeName(e.target.value));
                      setError('');
                    }}
                  />
                  <div id="nNameMsg" className="ferr" role="alert">
                    {error}
                  </div>
                </div>
                <div className="two">
                  <div className="f">
                    <label htmlFor="nAg">{m.agent}</label>
                    <select
                      id="nAg"
                      value={ag?.id ?? ''}
                      onChange={(e) => {
                        setAgent(e.target.value);
                        setModel('');
                        setAccount('auto');
                      }}
                    >
                      {options.agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="f">
                    <label htmlFor="nMo">{m.model}</label>
                    <select id="nMo" value={mo} onChange={(e) => setModel(e.target.value)}>
                      {ag?.models.map((x) => (
                        <option key={x} value={x}>
                          {modelName(x)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="two">
                  <div className="f">
                    <label htmlFor="nAc">{m.account}</label>
                    <select id="nAc" value={ac} onChange={(e) => setAccount(e.target.value)}>
                      <option value="auto">{m.accountAuto}</option>
                      {ag?.accounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="f">
                    <label htmlFor="nB">{m.board}</label>
                    <select id="nB" value={bo} onChange={(e) => setBoard(e.target.value)}>
                      {choices.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </fieldset>
            )}
            <div className="prev">
              <b>{m.previewLead}</b>
              {m.preview(finalName || m.noName, agentText, ac === 'auto' ? m.accountAutoInline : accountLabel, startColumn)}
            </div>
            <button type="submit" className="btn p wide" disabled={!!busy} aria-busy={busy === 'session'}>
              {busy === 'session' ? (
                <>
                  <LoaderCircle size={16} className="spin" />
                  <span role="status">{m.creatingSteps[step]}</span>
                </>
              ) : (
                m.create
              )}
            </button>
            <button type="button" className="linkb" disabled={!!busy} aria-busy={busy === 'note'} onClick={() => void writeNote()}>
              {m.noteOnly}
            </button>
          </form>
        )}
      </div>
      {written && (
        <GiveDialog
          note={written}
          toast={toast}
          onDone={(cardId) => {
            unstarted.current = null;
            go(href.card(cardId));
          }}
          onNewSession={() => create(written.id)}
          onCancel={dropNote}
        />
      )}
    </div>
  );
}

/** The give dialog over the form: who does the note just written. Escape and a tap outside are Cancelar. */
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
