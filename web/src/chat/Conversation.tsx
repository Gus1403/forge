// Iteration 9: the thread of every Claude session. Two views of the same session: Conversación (the default,
// owner 2026-10-19) and Terminal, one tap away in the thread's header; the last one chosen for the card is remembered
// in this browser.
// Both stay mounted once shown and the other one is only hidden: the conversation keeps its stream and where the owner
// was reading behind the terminal, and the terminal (mounted the first time it is shown) keeps its socket.
import { useCallback, useState, useSyncExternalStore } from 'react';
import { cx } from '../format';
import { api } from '../api';
import { stored } from '../store';
import type { AgentOption, Card } from '../types';
import type { WakeState } from './types';
import { ChatView } from './ChatView';
import { useConversationFeed } from './feed';
import './chat.css';

interface Props {
  card: Card;
  /** The live terminal, exactly as a card without the conversation shows it; `hidden` while Conversación is shown. */
  terminal: (hidden: boolean) => React.ReactNode;
  /** The card's `seenAt` when it was opened (opening marks it seen): where "Hasta aquí leíste" goes. */
  seenAtOpen: string | null;
  /** The models the "Modelo" picker offers (the agent's list in /api/options). */
  models: string[];
  toast: (text: string) => void;
  /** A touch screen: opening the card does not put the focus in the composer (it would pop the keyboard). */
  touch: boolean;
  /** Forge: the card's open question, pinned above the composer. */
  bottom?: React.ReactNode;
  /** Forge: while a question is pinned, what the composer sends answers it (files still go as a message). */
  answerWith?: ((text: string) => Promise<boolean>) | null;
  placeholder?: string;
  /** The fleet's agents: their labels and models (the model menu, the switch). */
  agents: AgentOption[];
  /** The thread's own wake (Despertar, or opening it asleep): its progress and why it failed, and the retry. */
  wake?: WakeState;
}

export type ConvTab = 'chat' | 'term';
const tabKey = (id: string) => `forja.conv.tab.${id}`;
// One store for every place that shows a card's view (the thread's tabs, "Ver terminal" in a menu): the last choice per
// card, remembered in this browser (read and written inside try/catch by `stored`).
const tabs = new Map<string, ConvTab>();
const tabListeners = new Set<() => void>();
const tabOf = (id: string): ConvTab => tabs.get(id) ?? (stored.get(tabKey(id)) === 'term' ? 'term' : 'chat');
export function setConvTab(cardId: string, next: ConvTab) {
  // Iteración 15: every time the owner turns to a Terminal is counted (it never gates anything)
  if (next === 'term' && tabOf(cardId) !== 'term') void api.terminalOpen(cardId).catch(() => undefined);
  tabs.set(cardId, next);
  stored.set(tabKey(cardId), next === 'term' ? 'term' : null);
  for (const fn of tabListeners) fn();
}

/** Which of the two views a card shows, remembered per card in this browser. */
export function useConvTab(cardId: string): [ConvTab, (tab: ConvTab) => void] {
  const tab = useSyncExternalStore(
    (fn) => {
      tabListeners.add(fn);
      return () => tabListeners.delete(fn);
    },
    () => tabOf(cardId),
  );
  const setTab = useCallback((next: ConvTab) => setConvTab(cardId, next), [cardId]);
  return [tab, setTab];
}

export default function Conversation({ card, terminal, seenAtOpen, models, toast, touch, bottom, answerWith, placeholder, agents, wake }: Props) {
  const [tab, setTab] = useConvTab(card.id);
  // the terminal mounts the first time its tab is shown and stays (hidden) after that
  const [termOn, setTermOn] = useState(tab === 'term');
  if (tab === 'term' && !termOn) setTermOn(true);
  const feed = useConversationFeed(card.id, !!card.conversation);
  const toTerminal = useCallback(() => setTab('term'), [setTab]);
  return (
    <div className={cx('chatwrap', tab === 'chat' && 'on-chat')}>
      <div className="chatpane" hidden={tab !== 'chat'}>
        <ChatView card={card} feed={feed} models={models} agents={agents} active={tab === 'chat'} touch={touch} seenAtOpen={seenAtOpen} onTerminal={toTerminal} toast={toast} bottom={bottom} answerWith={answerWith} placeholder={placeholder} wake={wake} />
      </div>
      {termOn && terminal(tab !== 'term')}
    </div>
  );
}
