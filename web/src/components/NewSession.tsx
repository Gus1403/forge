// Round 4: a new session is an empty conversation (like starting a new chat): one quiet line, "¿Qué hacemos en
// Programas?", and the same composer a thread has. Its bar: "+" (attach files or images, Guardar como nota), the folder,
// the agent and model (the account, rarely needed, at the foot of that menu), and send. Enter sends; the session opens
// at once as its thread (newSession.ts). Esc with nothing written goes back.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Folder } from 'lucide-react';
import { api, ApiError } from '../api';
import { cx, modelName, proposeName } from '../format';
import { m } from '../messages';
import { go, href } from '../store';
import { GiveControl } from './TeToca';
import { Composer, draft, type Attachment } from '../chat/ChatView';
import { Logo } from './Glyph';
import { clearRefused, lastFolder, newChoice, readableName, refusedStart, setNewChoice, startSession, useStarting } from './newSession';
import type { Board, Card, Options } from '../types';

interface Props {
  options: Options | null;
  reloadOptions: () => Promise<void>;
  boards: Board[];
  /** The folder the route names (a folder's own "Nueva sesión"), else the one he was looking at, else Programas. */
  board: string | null;
  cards: Card[];
  touch: boolean;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
}

const DRAFT = '__new__';
const NOTE_TITLE_MAX = 120;

export function NewSession({ options, reloadOptions, boards, board: wanted, cards, touch, toast, upsert }: Props) {
  useStarting();
  const s = m.forge.start;
  // the agent, model and account stay as he chose them last (also when a start was refused and he is back here)
  const [agent, setAgentState] = useState(() => newChoice().agent);
  const [model, setModelState] = useState(() => newChoice().model);
  const [account, setAccountState] = useState(() => newChoice().account);
  const setAgent = (v: string) => (setAgentState(v), setNewChoice({ agent: v }));
  const setModel = (v: string) => (setModelState(v), setNewChoice({ model: v }));
  const setAccount = (v: string) => (setAccountState(v), setNewChoice({ account: v }));
  // a routine folder holds routines, never a new session
  const choices = boards.filter((b) => !b.routines);
  const fallback = choices.find((b) => !b.customers)?.id ?? choices[0]?.id ?? '';
  const [board, setBoard] = useState(() => (choices.some((b) => b.id === wanted) ? wanted! : choices.some((b) => b.id === lastFolder()) ? lastFolder()! : fallback));
  useEffect(() => {
    if (wanted && choices.some((b) => b.id === wanted)) setBoard(wanted);
  }, [wanted]);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [failed, setFailed] = useState(false);
  const [keyN, setKeyN] = useState(0);
  const refused = refusedStart();
  const restore = useMemo(() => (refused ? { text: refused.text, seq: refused.seq } : null), [refused?.seq]);
  useEffect(() => {
    if (!options) reloadOptions().catch(() => setFailed(true));
  }, [options, reloadOptions]);
  const ag = options?.agents.find((a) => a.id === agent) ?? options?.agents[0];
  const mo = ag?.models.includes(model) ? model : (ag?.models[0] ?? '');
  const ac = account === 'auto' || ag?.accounts.some((a) => a.id === account) ? account : 'auto';
  const target = choices.find((b) => b.id === board) ?? choices[0];
  const folderName = (b: Board) => (b.customers ? m.forge.customersFolder : b.name);

  // Esc with nothing written goes back where he was
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.cpop, .cdlgbg')) return;
      const t = box.current?.querySelector<HTMLTextAreaElement>('.ccb textarea');
      if (t && t.value.trim()) return;
      e.preventDefault();
      if (window.history.length > 1) window.history.back();
      else go(href.home);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  const send = (text: string) => {
    if (!ag || !target || !text.trim()) return false;
    clearRefused();
    const picked = files.map((f) => f.file);
    for (const f of files) if (f.url) URL.revokeObjectURL(f.url);
    setFiles([]);
    void startSession({ text: text.trim(), files: picked, agent: ag.id, model: mo, account: ac, board: target, taken: new Set(cards.map((c) => c.id)), upsert, toast });
    return true;
  };

  // Guardar como nota: today's note (it asks at once who does it)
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
  const saveNote = async (text: string) => {
    const [first, ...rest] = text.trim().split('\n');
    if (!first) return toast(s.noteEmpty);
    const short = first.length <= NOTE_TITLE_MAX;
    try {
      const note = await api.createNote({ title: short ? first : `${first.slice(0, NOTE_TITLE_MAX - 1)}…`, work: short ? rest.join('\n').trim() : text.trim(), board: target?.id });
      unstarted.current = note.id;
      setWritten(note);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.noteFailed);
    }
  };
  // the note is taken (given, or started in a new session): what he wrote leaves the empty conversation
  const taken = () => {
    unstarted.current = null;
    draft.set(DRAFT, '');
    setKeyN((n) => n + 1);
  };
  const startFromNote = async (note: Card) => {
    if (!ag || !target) return;
    const prefix = target.customers ? 'customer-' : 'prog-';
    const ids = new Set(cards.map((c) => c.id));
    const base = proposeName(note.title, prefix) || `${prefix}nota`;
    let name = base;
    for (let n = 2; ids.has(name); n++) name = `${base}-${n}`;
    try {
      const card = await api.createSession({ name, task: '', agent: ag.id, model: mo, account: ac, board: target.id, fromNote: note.id });
      taken();
      upsert(card);
      // like any new session: its readable name is the note's first words (and its address follows)
      const named = await api.patchCard(card.id, { name: readableName(note.title) || m.forge.start.fallbackName }).catch(() => null);
      if (named) upsert(named);
      go(href.card(card.id));
    } catch (err) {
      await dropNote().catch(() => undefined);
      if (!(err instanceof ApiError && err.status === 401)) toast(m.createFailed);
    }
  };

  const heading = target ? (
    <h1 className="nsq">
      {s.askIn}
      <FolderChip boards={choices} value={target.id} name={folderName} onPick={setBoard} inline />
      ?
    </h1>
  ) : (
    <h1 className="nsq">{s.ask}</h1>
  );

  return (
    <div className="chatv newv" ref={box}>
      <div className="nsempty">
        <span className="nsg" aria-hidden="true">
          <Logo />
        </span>
        {heading}
        {!options && (failed ? <button className="linkb" onClick={() => { setFailed(false); reloadOptions().catch(() => setFailed(true)); }}>{m.optionsFailed} · {m.retry}</button> : <p className="muted small">{m.loading}</p>)}
      </div>
      <Composer
        key={keyN}
        cardId={DRAFT}
        name=""
        files={files}
        setFiles={setFiles}
        disabled={!ag}
        blocked={null}
        onTerminal={() => undefined}
        queue={false}
        controls={
          ag && target ? (
            <span className="csl">
              <FolderChip boards={choices} value={target.id} name={folderName} onPick={setBoard} />
              <ModelChip options={options!} agent={ag.id} model={mo} account={ac} onPick={(a, mm) => { setAgent(a); setModel(mm); setAccount('auto'); }} onAccount={setAccount} />
            </span>
          ) : undefined
        }
        above={refused ? <p className="nserr" role="alert">{refused.error}</p> : undefined}
        placeholder={s.placeholder}
        slashes={false}
        onSend={send}
        onPicker={() => undefined}
        restore={restore}
        active
        touch={touch}
        uploading={null}
        onCancelUpload={() => undefined}
        plus={[{ label: s.saveNote, act: 'note', run: (text) => void saveNote(text) }]}
      />
      {written && (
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
      )}
    </div>
  );
}

/** A small menu above a chip in the composer's bar (closes on Esc and a click outside). */
function Pop({ label, onClose, children }: { label: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.parentElement?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), onClose());
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    (ref.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? ref.current?.querySelector<HTMLElement>('button'))?.focus();
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="cpop" role="menu" aria-label={label}>
      {children}
    </div>
  );
}

/** The folder the session goes to; in the heading it is the changeable word ("¿Qué hacemos en Programas?"). */
function FolderChip({ boards, value, name, onPick, inline }: { boards: Board[]; value: string; name: (b: Board) => string; onPick: (id: string) => void; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const cur = boards.find((b) => b.id === value);
  return (
    <span className={cx('cchip-w', inline && 'nsin')}>
      <button className={cx(inline ? 'nsfold' : 'cchip')} data-slot={inline ? 'folder-word' : 'folder'} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {!inline && <Folder size={13} aria-hidden="true" />}
        <span className="v">{cur ? name(cur) : ''}</span>
        <ChevronDown size={inline ? 16 : 13} aria-hidden="true" />
      </button>
      {open && (
        <Pop label={m.forge.start.folder} onClose={() => setOpen(false)}>
          <div className="cph2">{m.forge.start.folder}</div>
          {boards.map((b) => (
            <button key={b.id} role="menuitemradio" aria-checked={b.id === value} onClick={() => (setOpen(false), onPick(b.id))}>
              <span>{name(b)}</span>
              {b.id === value && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
        </Pop>
      )}
    </span>
  );
}

/** The agent and model, the same choices a thread's menu offers; the account at its foot ("Cuenta: automática ▸"). */
export function ModelChip({ options, agent, model, account, onPick, onAccount }: { options: Options; agent: string; model: string; account: string; onPick: (agent: string, model: string) => void; onAccount?: (account: string) => void }) {
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState(false);
  const ag = options.agents.find((a) => a.id === agent);
  const accountLabel = account === 'auto' ? m.forge.start.accountAuto : (ag?.accounts.find((a) => a.id === account)?.label ?? account);
  return (
    <span className="cchip-w">
      <button className="cchip" data-slot="model" aria-haspopup="menu" aria-expanded={open} onClick={() => (setOpen((o) => !o), setAccounts(false))}>
        <span className="v">{modelName(model)}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <Pop label={m.chat.changeModel} onClose={() => setOpen(false)}>
          {options.agents.map((a) => (
            <div key={a.id} className="csw" role="group" aria-label={a.label}>
              <div className="cph2">{a.label}</div>
              {a.models.map((x) => (
                <button key={x} role="menuitemradio" aria-checked={a.id === agent && x === model} data-model={`${a.id}:${x}`} onClick={() => (setOpen(false), onPick(a.id, x))}>
                  <span>{modelName(x)}</span>
                  {a.id === agent && x === model && <Check size={14} aria-hidden="true" />}
                </button>
              ))}
            </div>
          ))}
          {onAccount && <div className="csep" role="separator" />}
          {onAccount && <button role="menuitem" data-act="account" aria-expanded={accounts} onClick={() => setAccounts((v) => !v)}>
            <span className="muted">{m.forge.start.accountIs(accountLabel)}</span>
            <ChevronRight size={14} aria-hidden="true" />
          </button>}
          {onAccount && accounts && ag && (
            <div className="csw" role="group" aria-label={m.account}>
              {[{ id: 'auto', label: m.forge.start.accountAuto }, ...ag.accounts].map((a) => (
                <button key={a.id} role="menuitemradio" aria-checked={a.id === account} onClick={() => (setOpen(false), onAccount(a.id))}>
                  <span>{a.label}</span>
                  {a.id === account && <Check size={14} aria-hidden="true" />}
                </button>
              ))}
            </div>
          )}
        </Pop>
      )}
    </span>
  );
}

/** The give dialog over the empty conversation: who does the note just saved. Escape and a tap outside are Cancelar. */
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
