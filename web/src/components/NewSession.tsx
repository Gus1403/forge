import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, LoaderCircle } from 'lucide-react';
import { api, ApiError } from '../api';
import { modelName, normalizeName, proposeName } from '../format';
import { m } from '../messages';
import { go, href } from '../store';
import type { Board, Card, Options } from '../types';

interface Props {
  options: Options | null;
  reloadOptions: () => Promise<void>;
  boards: Board[];
  defaultBoard: string;
  note: Card | undefined;
  backHref: string;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
}

// Proposed names follow the installation's convention: work on the default board, clients elsewhere.
const PREFIX_DEFAULT = 'prog-';
const PREFIX_OTHER = 'customer-';
// The server answers once the agent took the task; these are the moments the owner is waiting through.
const STEP_AT_MS = [1500, 4500];

export function NewSession({ options, reloadOptions, boards, defaultBoard, note, backHref, toast, upsert }: Props) {
  // A note carries the full text a new session receives (`brief`); an older server only has `work`.
  const [task, setTask] = useState(() => note?.brief ?? note?.work ?? '');
  // Until the owner types a name, it follows the first words of the task.
  const [name, setName] = useState(() => (note ? normalizeName(note.title) : ''));
  const [named, setNamed] = useState(!!note);
  const [agent, setAgent] = useState('');
  const [model, setModel] = useState('');
  const [account, setAccount] = useState('auto');
  const [board, setBoard] = useState(note?.board ?? defaultBoard);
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

  const create = async () => {
    if (!ag || busy || needName()) return;
    const text = task.trim();
    setBusy('session');
    setError('');
    setStep(0);
    stopSteps();
    timers.current = STEP_AT_MS.slice(0, text ? 2 : 1).map((ms, i) => window.setTimeout(() => setStep(i + 1), ms));
    try {
      const card = await api.createSession({ name: finalName, task: text, agent: ag.id, model: mo, account: ac, board: bo, ...(note ? { fromNote: note.id } : {}) });
      upsert(card);
      go(href.card(card.id));
    } catch (err) {
      // Everything typed stays where it is.
      setBusy(null);
      if (err instanceof ApiError && err.status === 409) {
        setOpen(true);
        setError(m.nameTaken);
      } else if (!(err instanceof ApiError && err.status === 401)) toast(m.createFailed);
    } finally {
      stopSteps();
    }
  };

  const noteOnly = async () => {
    if (busy || needName()) return;
    setBusy('note');
    try {
      upsert(await api.createNote({ title: finalName, work: task.trim(), board: bo }));
      toast(m.noted);
      go(href.board(bo));
    } catch (err) {
      setBusy(null);
      if (!(err instanceof ApiError && err.status === 401)) toast(m.noteFailed);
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
            <button type="button" className="linkb" disabled={!!busy} onClick={() => void noteOnly()}>
              {m.noteOnly}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
