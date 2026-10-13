import { useEffect, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { api, ApiError } from '../api';
import { modelName } from '../format';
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

const NAME_OK = /^[a-z0-9-]+$/;
const slug = (s: string) => s.toLowerCase().replace(/\s+/g, '-');

export function NewSession({ options, reloadOptions, boards, defaultBoard, note, backHref, toast, upsert }: Props) {
  const [name, setName] = useState(() => (note ? slug(note.title) : ''));
  const [task, setTask] = useState(() => note?.work ?? '');
  const [agent, setAgent] = useState('');
  const [model, setModel] = useState('');
  const [account, setAccount] = useState('auto');
  const [board, setBoard] = useState(note?.board ?? defaultBoard);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!options) reloadOptions().catch(() => setFailed(true));
  }, [options, reloadOptions]);

  const ag = options?.agents.find((a) => a.id === agent) ?? options?.agents[0];
  const mo = ag?.models.includes(model) ? model : (ag?.models[0] ?? '');
  const ac = account === 'auto' || ag?.accounts.some((a) => a.id === account) ? account : 'auto';
  const bo = options?.boards.some((b) => b.id === board) ? board : (options?.boards[0]?.id ?? board);
  const firstColumn = boards.find((b) => b.id === bo)?.columns[0] ?? '';
  const accountLabel = ac === 'auto' ? m.accountAutoInline : (ag?.accounts.find((a) => a.id === ac)?.label ?? '');

  const validName = () => {
    if (!name.trim()) return setError(m.nameRequired), false;
    if (!NAME_OK.test(name)) return setError(m.nameRule), false;
    return true;
  };

  const create = async () => {
    if (!ag || busy || !validName()) return;
    setBusy(true);
    setError('');
    try {
      const card = await api.createSession({ name, task: task.trim(), agent: ag.id, model: mo, account: ac, board: bo, ...(note ? { fromNote: note.id } : {}) });
      upsert(card);
      go(href.card(card.id));
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.status === 409) setError(m.nameTaken);
      else if (!(err instanceof ApiError && err.status === 401)) toast(m.createFailed);
    }
  };

  const noteOnly = async () => {
    if (busy) return;
    if (!name.trim()) return setError(m.nameRequired);
    setBusy(true);
    try {
      upsert(await api.createNote({ title: name.trim(), work: task.trim(), board: bo }));
      toast(m.noted);
      go(href.board(bo));
    } catch (err) {
      setBusy(false);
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
            <div className="f">
              <label htmlFor="nName">{m.name}</label>
              <input
                id="nName"
                value={name}
                placeholder={m.namePlaceholder}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                aria-invalid={!!error}
                aria-describedby="nNameMsg"
                onChange={(e) => {
                  const v = slug(e.target.value);
                  setName(v);
                  setError(v && !NAME_OK.test(v) ? m.nameRule : '');
                }}
              />
              <div id="nNameMsg" className="ferr" role="alert">
                {error}
              </div>
            </div>
            <div className="f">
              <label htmlFor="nTask">{m.task}</label>
              <textarea id="nTask" value={task} placeholder={m.taskPlaceholder} onChange={(e) => setTask(e.target.value)} />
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
            <div className="two stack">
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
                  {options.boards.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="prev">
              <b>{m.previewLead}</b>
              {m.preview(name || m.noName, [ag?.label, modelName(mo)].filter(Boolean).join(' · '), accountLabel, firstColumn)}
            </div>
            <button type="submit" className="btn p wide" disabled={busy}>
              {busy ? m.creating : m.create}
            </button>
            <button type="button" className="linkb" disabled={busy} onClick={() => void noteOnly()}>
              {m.noteOnly}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
