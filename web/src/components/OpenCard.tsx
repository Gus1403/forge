import { useState } from 'react';
import { ChevronLeft, ExternalLink, TriangleAlert } from 'lucide-react';
import { api, ApiError } from '../api';
import { agentLine, cx } from '../format';
import { m } from '../messages';
import { go, href } from '../store';
import type { AgentOption, Board, Card, KeyName } from '../types';
import { Composer } from './Composer';
import { TerminalView } from './TerminalView';

interface Props {
  card: Card | undefined;
  cards: Card[];
  boards: Board[];
  agents: AgentOption[];
  phone: boolean;
  touch: boolean;
  backHref: string;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  onMove: (id: string, column: number) => void;
}

export function OpenCard({ card: c, cards, boards, agents, phone, touch, backHref, toast, upsert, onMove }: Props) {
  if (!c) {
    return (
      <div className="open">
        <Header backHref={backHref} title="" />
        <div className="full inner">
          <div className="bx plain">
            <p>{m.cardMissing}</p>
            <a className="btn" href={backHref}>
              {m.backToBoard}
            </a>
          </div>
        </div>
      </div>
    );
  }
  const board = boards.find((b) => b.id === c.board);
  const line = agentLine(c, agents);
  const requester = c.requestedBy ? cards.find((x) => x.id === c.requestedBy) : undefined;
  const hasTerminal = c.kind !== 'note' && !!c.session;

  const sendKey = async (key: KeyName) => {
    try {
      await api.key(c.id, key);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.keyFailed);
    }
  };

  return (
    <div className="open">
      <Header backHref={backHref} title={c.title} need={c.need} tag={phone ? '' : line} />
      <div className="ob">
        <div className="om">
          {c.question && <QuestionBox card={c} toast={toast} upsert={upsert} />}
          {hasTerminal ? (
            <>
              <TerminalView key={c.sessionId} cardId={c.id} title={c.title} touch={touch} fitHeight={!phone} />
              <div className="dock">
                {phone && (
                  <div className="keys" role="group" aria-label={m.terminalKeys}>
                    {m.keys.map(([label, key, name]) => (
                      <button key={key} aria-label={name} onClick={() => void sendKey(key)}>
                        {label}
                      </button>
                    ))}
                  </div>
                )}
                <Composer cardId={c.id} title={c.title} touch={touch} toast={toast} />
              </div>
            </>
          ) : c.kind === 'note' ? (
            <div className="note">
              <span className="tag">{m.notStarted}</span>
              <h2>{c.title}</h2>
              {c.work && <p>{c.work}</p>}
              <a className="btn p" href={href.create(c.id)}>
                {m.startSession}
              </a>
              <button className="linkb" onClick={() => {
                if (!window.confirm(m.deleteNoteConfirm)) return;
                void api.deleteNote(c.id).then(() => go(backHref)).catch(() => toast(m.deleteNoteFailed));
              }}>{m.deleteNote}</button>
            </div>
          ) : (
            <div className="note">
              <p className="muted">{c.kind === 'session' && c.agentState === 'gone' ? m.sessionEnded : m.noSession}</p>
            </div>
          )}
        </div>
        <aside className="oi">
          {board && (
            <>
              <div className="lab">{m.stage}</div>
              <div className="v">
                <select className="sel" value={c.column} aria-label={m.stage} onChange={(e) => onMove(c.id, Number(e.target.value))}>
                  {board.columns.map((name, i) => (
                    <option key={i} value={i}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
          {c.kind !== 'note' && c.work && (
            <>
              <div className="lab">{m.worksOn}</div>
              <div className="v">{c.work}</div>
            </>
          )}
          {c.touches.length > 0 && (
            <>
              <div className="lab">{m.touches}</div>
              <div className="v files">
                {c.touches.map((t) => (
                  <span key={t} className="tag">
                    {t}
                  </span>
                ))}
              </div>
            </>
          )}
          {c.crosses.length > 0 && (
            <>
              <div className="lab">{m.crosses}</div>
              <div className="v files">
                {c.crosses.map((t) => {
                  const other = cards.find((x) => x.title === t);
                  const inner = (
                    <>
                      <TriangleAlert size={11} />
                      {t}
                    </>
                  );
                  return other ? (
                    <a key={t} className="tag x" href={href.card(other.id)}>
                      {inner}
                    </a>
                  ) : (
                    <span key={t} className="tag x">
                      {inner}
                    </span>
                  );
                })}
              </div>
            </>
          )}
          {c.requestedBy && (
            <>
              <div className="lab">{m.requestedBy}</div>
              <div className="v">
                {requester ? (
                  <a className="lnk" href={href.card(requester.id)}>
                    {requester.title}
                  </a>
                ) : (
                  c.requestedBy
                )}
              </div>
            </>
          )}
          {line && (
            <>
              <div className="lab">{m.agent}</div>
              <div className="v">{line}</div>
            </>
          )}
          {c.needReason && (
            <>
              <div className="lab">{m.status}</div>
              <div className={cx('v', c.need && `why-${c.need}`)}>{c.needReason}</div>
            </>
          )}
          {c.resultUrl && (() => { try { return ['http:', 'https:'].includes(new URL(c.resultUrl).protocol); } catch { return false; } })() && (
            <a className="btn sm result" href={c.resultUrl} target="_blank" rel="noreferrer">
              {m.todayResult}
              <ExternalLink size={14} />
            </a>
          )}
        </aside>
      </div>
    </div>
  );
}

function Header({ backHref, title, need, tag }: { backHref: string; title: string; need?: Card['need']; tag?: string }) {
  return (
    <div className="oh">
      <a className="back" href={backHref} title={m.back} aria-label={m.back}>
        <ChevronLeft size={20} />
      </a>
      {title && <span className={cx('dot', need)} />}
      <span className="ti">{title}</span>
      <span className="sp" />
      {tag && <span className="tag">{tag}</span>}
    </div>
  );
}

function QuestionBox({ card: c, toast, upsert }: { card: Card; toast: (t: string) => void; upsert: (c: Card) => void }) {
  const q = c.question!;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const answer = async (value: string, affirm = false) => {
    const v = value.trim();
    if (!v || busy) return;
    setBusy(true);
    try {
      upsert(await api.answer(c.id, q.id, v, affirm));
      toast(m.answerSent(c.title));
    } catch (err) {
      setBusy(false);
      if (!(err instanceof ApiError && err.status === 401)) toast(m.answerFailed);
    }
  };
  return (
    <div className="qb">
      <div className="ql">{m.asksYou}</div>
      <div className="qq">{q.text}</div>
      {q.recommendation && <div className="qr">{q.recommendation}</div>}
      <form
        className="qa"
        onSubmit={(e) => {
          e.preventDefault();
          void answer(text);
        }}
      >
        <button type="button" className="btn sm" disabled={busy} onClick={() => void answer(m.yes, true)}>
          {m.yes}
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={() => void answer(m.no)}>
          {m.no}
        </button>
        <input className="inp" value={text} placeholder={m.otherAnswer} aria-label={m.otherAnswer} disabled={busy} onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="btn p sm" disabled={busy || !text.trim()}>
          {m.answer}
        </button>
      </form>
    </div>
  );
}
