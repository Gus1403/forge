// A session as its thread shows it: its Conversación with the Terminal one tap away when the card has a conversation
// (live or asleep: a sleeping session shows its saved conversation, and writing to it wakes it), else its live
// terminal, else its last screen and Despertar.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Spinner } from './Glyph';
import { api, ApiError } from '../api';
import { cannotStart, relative, whyText } from '../format';
import { m } from '../messages';
import { href, parseRoute, useNow } from '../store';
import { useMoving } from './move';
import type { AgentOption, Card } from '../types';
// Iteration 9: in the same bundle on purpose. A separate chunk imports the entry chunk by name, so a tab that outlived
// a deploy (or a renamed entry) would load the app twice or fail to load the chunk and go blank.
import Conversation from '../chat/Conversation';

/** The card has something for SessionView to show: a running session, a conversation (live or saved), or a way to wake it. */
export const hasSessionView = (c: Card) => !!c.session || !!c.conversation || !!c.canWake;
/** A thread shows the conversation view (tabs, composer, the question pinned to it) when it has a conversation, and also
 * when a Claude or Codex session runs whose transcript is not readable yet: it shows up there once it is (the owner
 * 2026-11-13: an automation's thread never falls back to the terminal with a box under it). `enabled`: the server's
 * conversation feature (off, every thread is its terminal). */
export const showsConversation = (c: Card, enabled = true) => !!c.conversation || (enabled && !!c.session && c.agentState !== 'gone' && (c.agent === 'claude' || c.agent === 'codex'));

interface Props {
  card: Card;
  /** The live terminal, as each place builds it; `hidden` while Conversación is shown. */
  terminal: (hidden: boolean) => React.ReactNode;
  seenAtOpen: string | null;
  models: string[];
  touch: boolean;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  /** The card's open question, pinned above the composer (Conversación). */
  bottom?: React.ReactNode;
  /** While a question is pinned, the composer's words answer it. */
  answerWith?: ((text: string) => Promise<boolean>) | null;
  /** The composer's placeholder while a question is pinned (answer or message mode). */
  placeholder?: string;
  agents: AgentOption[];
  /** showsConversation, as the thread decided it. */
  conv: boolean;
}

/** A thread view that unmounted while the address still named its thread (the page lost and regained the server, or
 * the view was rebuilt in place): mounting it again is not the owner opening it. */
let stayed: string | null = null;
function opening(id: string) {
  const again = stayed === id;
  stayed = null;
  return !again;
}
function leaving(id: string) {
  const route = parseRoute(window.location.hash);
  stayed = route.name === 'card' && (route.id === id || window.location.hash === href.card(id)) ? id : null;
}

export function SessionView({ card: c, terminal, seenAtOpen, models, touch, toast, upsert, bottom, answerWith, placeholder, agents, conv }: Props) {
  const live = !!c.session;
  // Waking (Despertar, or opening it asleep): the card keeps saying so until it has its session again.
  const [waking, setWaking] = useState(false);
  const [wakeError, setWakeError] = useState('');
  useEffect(() => {
    if (live) setWaking(false);
  }, [live]);
  // The server answers as soon as the tmux pane (or the protocol worker) exists, or with why it cannot wake.
  // (one that moves now, or moved, is not brought back here: it continues on the other machine)
  const moving = useMoving(c.id);
  const held = !!moving || !!c.movedTo;
  const wake = async () => {
    if (waking || held) return;
    setWaking(true);
    setWakeError('');
    try {
      upsert(await api.wake(c.id));
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 401) return;
      setWaking(false);
      setWakeError(wakeFailure(err));
    }
  };
  // The owner 2026-11-19: a thread opened while it sleeps (or its session closed) and can wake wakes at once, from
  // wherever it was opened. Only at opening, and once: a session that ends while he watches stays at its last screen and
  // Despertar, and a failed wake leaves its reason and Despertar, never another try by itself. An archived thread is
  // not woken by looking at it under Archivados: Reabrir, Despertar or writing to it brings it back.
  const openedAsleep = useRef<boolean | null>(null);
  if (openedAsleep.current === null) openedAsleep.current = opening(c.id) && !live && !!c.canWake && !c.closedAt;
  useEffect(() => () => leaving(c.id), [c.id]);
  useEffect(() => {
    if (!openedAsleep.current) return;
    openedAsleep.current = false;
    void wake();
  }, []);
  const wakeView = <WakeView card={c} waking={waking} held={held} wake={wake} error={wakeError} />;
  if (conv)
    return (
      <Conversation
        card={c}
        // asleep, the Terminal tab is its last screen and Despertar (it becomes the live terminal once it runs); a
        // session that cannot wake says so in one line
        terminal={(hidden) =>
          live ? terminal(hidden) : hidden ? null : c.canWake || waking ? wakeView : (
            <div className="note">
              <p className="muted">{noSessionText(c)}</p>
            </div>
          )
        }
        touch={touch}
        seenAtOpen={seenAtOpen}
        models={models}
        toast={toast}
        bottom={bottom}
        answerWith={answerWith}
        placeholder={placeholder}
        agents={agents}
        wake={{ waking, error: wakeError, retry: () => void wake() }}
      />
    );
  if (live) return terminal(false);
  return wakeView;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * A card whose session is not running (iteration 7): the last screen the board saw, read-only, and
 * one way back, Despertar. The live terminal takes its place once the session is there again.
 */
function WakeView({ card: c, waking, held, wake, error }: { card: Card; waking: boolean; held: boolean; wake: () => Promise<void>; error: string }) {
  const now = useNow();
  const [screen, setScreen] = useState<{ text: string; at: string | null } | null>(null);
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let off = false;
    api.screen(c.id).then(
      (s) => !off && setScreen({ text: (s?.text ?? '').replace(ANSI, '').replace(/\s+$/, ''), at: s?.at ?? null }),
      () => !off && setScreen({ text: '', at: null }),
    );
    return () => {
      off = true;
    };
  }, [c.id]);
  useLayoutEffect(() => {
    const el = pre.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [screen]);
  const ago = screen?.at ? relative(screen.at, now) : '';
  return (
    <div className="wake">
      <div className="wbox">
        <div className="tbar wbar">
          <p>
            {m.lastScreen}
            {ago && <span className="at"> · {m.lastScreenAt(ago)}</span>}
          </p>
        </div>
        <pre ref={pre} className="lastscreen" tabIndex={0} aria-label={m.lastScreen} aria-busy={!screen}>
          {screen ? screen.text || m.lastScreenEmpty : ''}
        </pre>
      </div>
      <div className="wact">
        <button className="btn p" disabled={waking || held} aria-busy={waking} onClick={() => void wake()}>
          {waking ? (
            <>
              <Spinner size={16} />
              <span role="status">{m.waking}</span>
            </>
          ) : (
            m.wake
          )}
        </button>
        <WhyLine card={c} />
        {error && (
          <p className="werr" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** Why the card is where it is, in one quiet line (the board's line under the title). */
export function WhyLine({ card: c }: { card: Card }) {
  const now = useNow();
  const why = whyText(c.why, c.line, c.since, now);
  if (!why.text) return null;
  return (
    <p className="small whyl">
      {why.text}
      {why.quote && <span className="q"> {m.quote(why.quote)}</span>}
    </p>
  );
}

/** Why a wake failed, from the server's reason code (docs/ref-api.md, waking), in the chosen language. */
export function wakeFailure(err: unknown) {
  const status = err instanceof ApiError ? err.status : 0;
  const reason = err instanceof ApiError ? err.reason : '';
  if (reason === 'conversation gone') return m.forge.conversationLost;
  if (reason === 'no account home') return m.wakeNoAccount;
  if (reason === 'agent did not start' || reason === 'worker did not start') return m.wakeNoStart;
  return status === 409 ? m.wakeRunning : status === 404 ? m.wakeCannot : m.actionFailed;
}

/** What a card with nothing for SessionView says, in one line (the open card and Para ti alike). */
export function noSessionText(c: Card) {
  const blocked = cannotStart(c);
  if (blocked) return blocked;
  return c.agentState === 'gone' || c.why === 'closed' ? m.sessionEnded : m.noSession;
}
