// Iteration 9: the open card of every Claude session. Two views of the same session: Conversación (the default,
// owner 2026-10-19) and Terminal, one tap away; the last one chosen for the card is remembered in this browser.
// Both stay mounted once shown and the other one is only hidden: the conversation keeps its stream and where the owner
// was reading behind the terminal, and the terminal (mounted the first time it is shown) keeps its socket.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cx } from '../format';
import { m } from '../messages';
import { stored } from '../store';
import type { Card } from '../types';
import { ChatView } from './ChatView';
import { nextModel } from './Controls';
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
  /** The model the next turn uses, as the model chip shows it (null while the status line has not said): the card's header shows the same. */
  onModel?: (model: string | null) => void;
}

type Tab = 'chat' | 'term';
const tabKey = (id: string) => `forja.conv.tab.${id}`;

export default function Conversation({ card, terminal, seenAtOpen, models, toast, touch, onModel }: Props) {
  const [tab, setTabState] = useState<Tab>(() => (stored.get(tabKey(card.id)) === 'term' ? 'term' : 'chat'));
  // the terminal mounts the first time its tab is shown and stays (hidden) after that
  const [termOn, setTermOn] = useState(tab === 'term');
  const setTab = (next: Tab) => {
    setTabState(next);
    if (next === 'term') setTermOn(true);
    stored.set(tabKey(card.id), next === 'term' ? 'term' : null);
  };
  const feed = useConversationFeed(card.id);
  const model = nextModel(feed.status, null);
  useEffect(() => onModel?.(model), [model, onModel]);
  const wrap = useRef<HTMLDivElement>(null);
  // On the phone the conversation takes the whole screen under the card's header (the page scrolls to it;
  // Te toca stays above, one swipe up), with the composer pinned at its bottom. Para ti's detail page (.dpage) has
  // nothing above but its tabs: its layout fills the page by itself.
  useLayoutEffect(() => {
    const el = wrap.current;
    const page = el?.closest<HTMLElement>('.phone .open:not(.dpage)');
    if (!el || !page) return;
    if (tab !== 'chat') {
      el.style.height = '';
      return;
    }
    const head = () => page.querySelector<HTMLElement>('.oh')?.offsetHeight ?? 52;
    const fit = () => {
      el.style.height = `${page.clientHeight - head()}px`;
    };
    fit();
    page.scrollTop += el.getBoundingClientRect().top - page.getBoundingClientRect().top - head();
    const ro = new ResizeObserver(fit);
    ro.observe(page);
    return () => ro.disconnect();
  }, [tab]);
  return (
    <div ref={wrap} className={cx('chatwrap', tab === 'chat' && 'on-chat')}>
      <div className="ctabs" role="tablist" aria-label={m.chat.views}>
        <button role="tab" aria-selected={tab === 'chat'} className={cx(tab === 'chat' && 'on')} onClick={() => setTab('chat')}>
          {m.chat.tabChat}
        </button>
        <button role="tab" aria-selected={tab === 'term'} className={cx(tab === 'term' && 'on')} onClick={() => setTab('term')}>
          {m.chat.tabTerminal}
        </button>
      </div>
      <div className="chatpane" hidden={tab !== 'chat'}>
        <ChatView card={card} feed={feed} models={models} active={tab === 'chat'} touch={touch} seenAtOpen={seenAtOpen} onTerminal={() => setTab('term')} toast={toast} />
      </div>
      {termOn && terminal(tab !== 'term')}
    </div>
  );
}
