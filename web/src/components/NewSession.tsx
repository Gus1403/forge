// Round 4: a new session is an empty conversation (like starting a new chat): one quiet line, "¿Qué hacemos en
// Programas?", and the same composer a thread has. Its bar: "+" (attach files or images, Guardar como nota), the folder,
// the agent and model (the account, rarely needed, at the foot of that menu), and send. Enter sends; the session opens
// at once as its thread (newSession.ts). Esc with nothing written goes back. Files attach as in a thread (the "+",
// a paste, a drop anywhere on it) and go in the first message; files alone start it too.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Folder, Monitor } from 'lucide-react';
import { cx, modelName } from '../format';
import { m } from '../messages';
import { go, href, stored } from '../store';
import { Menu } from '../chat/Menu';
import { ModelPill } from '../chat/Controls';
import { useSaveNote } from './saveNote';
import { attach, Composer, draft, type Attachment } from '../chat/Composer';
import { useFileDrop } from '../chat/drop';
import { Logo } from './Glyph';
import { clearRefused, lastFolder, newChoice, refusedStart, setNewChoice, startSession, takeRefusedFiles, useStarting } from './newSession';
import { defaultHost, refreshHosts, useHosts } from '../hosts';
import type { Board, Card, Host, Options } from '../types';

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
const LIVE_KEY = 'forja.newSession.liveText';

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
  // a start that did not happen gives its files back too, ahead of anything attached since
  useEffect(() => {
    const back = takeRefusedFiles();
    if (back.length) setFiles((f) => [...back, ...f]);
  }, [refused?.seq]);
  const drop = useFileDrop((list) => setFiles((f) => [...f, ...list.map(attach)]));
  useEffect(() => {
    if (!options) reloadOptions().catch(() => setFailed(true));
  }, [options, reloadOptions]);
  const ag = options?.agents.find((a) => a.id === agent) ?? options?.agents[0];
  const mo = ag?.models.includes(model) ? model : (ag?.models[0] ?? '');
  const ac = account === 'auto' || ag?.accounts.some((a) => a.id === account) ? account : 'auto';
  const target = choices.find((b) => b.id === board) ?? choices[0];
  const folderName = (b: Board) => (b.customers ? m.forge.customersFolder : b.name);
  // where it runs (only with more than one machine): the one he picked here, else the last one used
  const hosts = useHosts();
  const [hostPick, setHostPickState] = useState(() => newChoice().host);
  const setHostPick = (v: string) => (setHostPickState(v), setNewChoice({ host: v }));
  useEffect(() => void refreshHosts(), []);
  const host = hosts.length ? (hosts.find((h) => h.id === hostPick && h.online)?.id ?? defaultHost(hosts)) : null;
  // Texto en vivo (beta): offered when the server creates protocol sessions for this agent; on unless this browser
  // turned it off (owner GO 2026-11-30), and remembered in this browser
  const liveOffered = !!options?.transports?.includes('protocol') && (ag?.id === 'claude' || ag?.id === 'codex');
  const [live, setLiveState] = useState(() => stored.get(LIVE_KEY) !== '0');
  const setLive = (on: boolean) => (setLiveState(on), stored.set(LIVE_KEY, on ? '1' : '0'));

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
    if (!ag || !target || (!text.trim() && !files.length)) return false;
    clearRefused();
    // the thumbnails go with the first message's bubble (it lets them go once the transcript has it)
    const picked = files;
    setFiles([]);
    void startSession({ text: text.trim(), files: picked, agent: ag.id, model: mo, account: ac, board: target, taken: new Set(cards.map((c) => c.id)), upsert, toast, ...(liveOffered && live ? { transport: 'protocol' as const } : {}), ...(host ? { host } : {}) });
    return true;
  };

  // Guardar como nota: today's note (it asks at once who does it); taken, what he wrote leaves the empty conversation
  const note = useSaveNote({
    start: () => (ag && target ? { agent: ag.id, model: mo, account: ac, board: target } : null),
    cards,
    toast,
    upsert,
    onTaken: () => {
      draft.set(DRAFT, '');
      setKeyN((n) => n + 1);
    },
  });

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
    <div className="chatv newv" ref={box} {...drop.handlers}>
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
        working={false}
        controls={
          ag && target ? (
            <span className="csl">
              <FolderChip boards={choices} value={target.id} name={folderName} onPick={setBoard} />
              <ModelChip options={options!} agent={ag.id} model={mo} account={ac} live={liveOffered ? live : null} onLive={setLive} onPick={(a, mm) => { setAgent(a); setModel(mm); setAccount('auto'); }} onAccount={setAccount} />
              {host && <HostChip hosts={hosts} value={host} onPick={setHostPick} />}
            </span>
          ) : undefined
        }
        above={refused?.error ? <p className="nserr" role="alert">{refused.error}</p> : undefined}
        placeholder={s.placeholder}
        slashes={false}
        onSend={send}
        onPicker={() => undefined}
        restore={restore}
        active
        touch={touch}
        uploading={null}
        onCancelUpload={() => undefined}
        plus={[{ label: s.saveNote, act: 'note', run: (text) => void note.save(text) }]}
      />
      {note.dialog}
      {drop.overlay}
    </div>
  );
}

/** The folder the session goes to; in the heading it is the changeable word ("¿Qué hacemos en Programas?"). */
function FolderChip({ boards, value, name, onPick, inline }: { boards: Board[]; value: string; name: (b: Board) => string; onPick: (id: string) => void; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const cur = boards.find((b) => b.id === value);
  return (
    <span className={cx('cchip-w', inline && 'nsin')} ref={wrap}>
      <button className={cx(inline ? 'nsfold' : 'cchip pill')} data-slot={inline ? 'folder-word' : 'folder'} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {!inline && <Folder size={15} aria-hidden="true" />}
        <span className={cx('v', !inline && 'lab')}>{cur ? name(cur) : ''}</span>
        <ChevronDown size={inline ? 16 : 14} aria-hidden="true" />
      </button>
      {open && (
        <Menu label={m.forge.start.folder} onClose={() => setOpen(false)} anchor={wrap}>
          <div className="cph2">{m.forge.start.folder}</div>
          {boards.map((b) => (
            <button key={b.id} role="menuitemradio" aria-checked={b.id === value} onClick={() => (setOpen(false), onPick(b.id))}>
              <span>{name(b)}</span>
              {b.id === value && <Check size={16} className="ck" aria-hidden="true" />}
            </button>
          ))}
        </Menu>
      )}
    </span>
  );
}

/** The machine the session runs on, beside the model; one that does not answer cannot be picked and says so. */
function HostChip({ hosts, value, onPick }: { hosts: Host[]; value: string; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const label = hosts.find((h) => h.id === value)?.label ?? value;
  return (
    <span className="cchip-w" ref={wrap}>
      <button className="cchip pill" data-slot="host" aria-haspopup="menu" aria-expanded={open} title={m.forge.hosts.runsOn(label)} aria-label={m.forge.hosts.runsOn(label)} onClick={() => (setOpen((o) => !o), void refreshHosts())}>
        <Monitor size={15} aria-hidden="true" className="lab" />
        <span className="v">{label}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <Menu label={m.forge.hosts.choose} onClose={() => setOpen(false)} anchor={wrap}>
          <div className="cph2">{m.forge.hosts.choose}</div>
          {hosts.map((h) => (
            <button key={h.id} role="menuitemradio" aria-checked={h.id === value} data-host={h.id} disabled={!h.online} onClick={() => (setOpen(false), onPick(h.id))}>
              <span>{h.label}</span>
              {!h.online && <small>{m.forge.hosts.offline}</small>}
              {h.id === value && <Check size={16} className="ck" aria-hidden="true" />}
            </button>
          ))}
        </Menu>
      )}
    </span>
  );
}

/** The agent and model, the same pill and menu a thread has; the account at its foot ("Cuenta: automática ▸") and, when
 * the server offers it, Texto en vivo (beta): the session is created on the protocol transport. */
export function ModelChip({ options, agent, model, account, live, onLive, onPick, onAccount }: { options: Options; agent: string; model: string; account: string; live?: boolean | null; onLive?: (on: boolean) => void; onPick: (agent: string, model: string) => void; onAccount?: (account: string) => void }) {
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const ag = options.agents.find((a) => a.id === agent);
  const accountLabel = account === 'auto' ? m.forge.start.accountAuto : (ag?.accounts.find((a) => a.id === account)?.label ?? account);
  return (
    <span className="cchip-w" ref={wrap}>
      <ModelPill name={modelName(model)} open={open} onClick={() => (setOpen((o) => !o), setAccounts(false))} />
      {open && (
        <Menu label={m.chat.changeModel} onClose={() => setOpen(false)} anchor={wrap} className="cmodel">
          {options.agents.map((a) => (
            <div key={a.id} className="csw" role="group" aria-label={a.label}>
              <div className="cph2">{a.label}</div>
              {a.models.map((x) => (
                <button key={x} role="menuitemradio" aria-checked={a.id === agent && x === model} data-model={`${a.id}:${x}`} onClick={() => (setOpen(false), onPick(a.id, x))}>
                  <span>{modelName(x)}</span>
                  {a.id === agent && x === model && <Check size={16} className="ck" aria-hidden="true" />}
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
                  {a.id === account && <Check size={16} className="ck" aria-hidden="true" />}
                </button>
              ))}
            </div>
          )}
          {live != null && onLive && (
            <button role="menuitemcheckbox" className="two clive" aria-checked={live} data-act="live-text" onClick={() => onLive(!live)}>
              <span className="tl">
                <b>{m.chat.liveText}</b>
                <small>{m.chat.liveTextHint}</small>
              </span>
              <span className={cx('tog', live && 'on')} aria-hidden="true" />
            </button>
          )}
        </Menu>
      )}
    </span>
  );
}
