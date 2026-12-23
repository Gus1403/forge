// Forge (iteración 15): the list of threads on the left, the open thread (or Para ti, Configuración, a new session) in
// the middle, and the document panel on the right only while a document is open. On a phone the list is the home
// screen, a thread takes the whole screen with a back arrow, and a bar at the bottom reaches Sesiones, Para ti, Nueva
// and Cuenta.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Inbox, List, PanelLeft, Plus, UserRound } from 'lucide-react';
import { api } from './api';
import { cx } from './format';
import { m } from './messages';
import { ThreadsContext } from './chat/mention';
import { docs, go, href, IS_MAC, paraTiCount, openCardOf, parseRoute, sidebarKeys, toggleSidebar, useDoc, useForja, useMedia, useNeedNotifications, useRoute, useSidebarClosed, useSidebarMoving, useToast, useVisibleHeight } from './store';
import type { AccountsView } from './types';
import { Sidebar, visibleIds } from './components/Sidebar';
import { Brand } from './components/Glyph';
import { setAgentOptions } from './components/harness';
import { Thread } from './components/Thread';
import { ParaTi } from './components/ParaTi';
import { Settings } from './components/Settings';
import { DocPanel } from './components/DocPanel';
import { Palette, closePalette, openPalette, usePaletteOpen } from './components/Palette';
import { NewSession } from './components/NewSession';
import { StartingThread } from './components/StartingThread';
import { noteLastBoard, startingCards, startingOf, useStarting } from './components/newSession';
import { InstallHint } from './components/InstallHint';
import { AutomationPage, AutomationsIndex } from './components/Automations';
import { makeActs, PageScreen } from './components/TeToca';
import { SwitchConfirm, ThreadConfirm, ThreadMenu } from './components/CardMenu';
import { isGone, noteThreads, useMoves, withRestoring } from './components/actions';
import { MoveDialogs } from './components/Hosts';
import { noteCards, onMoved } from './components/move';
import { refreshHosts } from './hosts';

const MAQUETA = import.meta.env.MODE === 'maqueta';
const ownsKeys = (el: EventTarget | null) => el instanceof Element && !!el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, iframe, [role="dialog"], [role="menu"], [role="listbox"]');

/** "owner@…" -> "owner": how the owner's button names him. */
const ownerName = (email: string) => {
  const first = email.split('@')[0]?.split(/[._+-]/)[0] ?? '';
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : m.forge.owner;
};

/** `forja`: the live board, kept by the root so a language change (which draws the app again) keeps it and its stream. */
export function App({ forja }: { forja: ReturnType<typeof useForja> }) {
  const { toast, show } = useToast();
  const { state, phase, offline, options } = forja;
  // the agents' labels for what a failed switch says ("El hilo sigue en Codex")
  useEffect(() => setAgentOptions(options?.agents ?? []), [options]);
  // round 4: a session he just started shows at once, as its row and its thread, while the server opens it
  useStarting();
  const opening = startingCards().filter((c) => !forja.cards.some((x) => x.id === c.id));
  // what he just restored is back at once; what he just deleted asks nothing more
  const moves = useMoves();
  const cards = useMemo(() => withRestoring(opening.length ? [...forja.cards, ...opening] : forja.cards), [forja.cards, opening.map((c) => c.id).join(), moves]);
  const inbox = useMemo(() => forja.inbox.filter((i) => !i.cardId || !isGone(i.cardId)), [forja.inbox, moves]);
  const route = useRoute();
  // "@" in a composer lists these threads
  const threads = useMemo(() => ({ cards, boards: state?.boards ?? [] }), [cards, state?.boards]);
  const phone = useMedia('(max-width: 819px)');
  const touch = useMedia('(pointer: coarse)') || phone;
  useVisibleHeight();
  const doc = useDoc();
  const palette = usePaletteOpen();
  // the desk's sidebar toggle (owner 2026-11-13): ⇧⌘S / Ctrl+Shift+S from anywhere (the composer and the terminal too,
  // which never get the key), never while a dialog, a menu or ⌘K is open; the phone keeps its own list and thread
  const sideClosed = useSidebarClosed() && !phone;
  // the width slides only for the toggle's own change (a divider or a panel opening never animates)
  const sideMoving = useSidebarMoving();
  useEffect(() => {
    if (phone) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 's' || !e.shiftKey || e.altKey || !(IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return;
      if (document.querySelector('[aria-modal="true"], [role="menu"], [role="listbox"], .cmpop, .sortm, .cslash')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      toggleSidebar();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [phone]);

  // The card this route showed last and the address it left in the bar, so a card renamed while open stays open.
  const shown = useRef<{ key: string; id: string; hash: string } | null>(null);
  const openCard = route.name === 'card' ? openCardOf(cards, route.id, shown.current?.key === route.id ? shown.current.id : null) : undefined;
  useEffect(() => {
    if (route.name !== 'card' || !openCard) return;
    const here = window.location.hash;
    const bar = parseRoute(here);
    // Only while the bar still shows this route: hashchange is async, so the owner may already be on his way out.
    if (!((bar.name === 'card' && bar.id === route.id) || (shown.current?.key === route.id && here === shown.current.hash))) return;
    // An id link (a WhatsApp notice, a notification) or a renamed card: the bar shows its readable key.
    const want = href.card(openCard.id);
    if (here !== want) window.history.replaceState(window.history.state, '', want);
    shown.current = { key: route.id, id: openCard.id, hash: want };
  }, [route, openCard, cards]);

  // a document belongs to the thread (or Para ti) that opened it: going elsewhere closes it (only a move does: a child
  // row opens its thread and its document together)
  const openId = openCard?.id ?? null;
  const waiting = paraTiCount(inbox);
  useEffect(() => {
    const handler = (window as Window & { webkit?: { messageHandlers?: { forge?: { postMessage: (value: unknown) => void } } } }).webkit?.messageHandlers?.forge;
    handler?.postMessage({ type: 'needs', count: waiting });
  }, [waiting]);
  useEffect(() => {
    const handler = (window as Window & { webkit?: { messageHandlers?: { forge?: { postMessage: (value: unknown) => void } } } }).webkit?.messageHandlers?.forge;
    handler?.postMessage(openCard ? { type: 'thread', id: openCard.id, title: openCard.title } : { type: 'thread', id: null });
  }, [openId, openCard?.title]);
  // the machines threads run on, and the moves between them: the open thread follows its own move
  useEffect(() => {
    if (phase === 'ready') void refreshHosts();
  }, [phase]);
  useEffect(() => noteCards(forja.cards), [forja.cards]);
  useEffect(() => {
    if (phase === 'ready') noteThreads(forja.cards);
  }, [phase, forja.cards]);
  useEffect(() => {
    onMoved((id, newId) => openId === id && go(href.card(newId)));
    return () => onMoved(null);
  }, [openId]);
  // the folder he is looking at is a new session's default
  useEffect(() => noteLastBoard(openCard?.board ?? null), [openCard?.board]);
  useEffect(() => {
    const d = docs.get();
    if (!d) return;
    // a page opened from Para ti stays while Para ti shows (the phone's home is the list, not Para ti)
    const paraTi = route.name === 'inbox' || (route.name === 'home' && !phone);
    // a run's result belongs to its automation's page
    if (d.kind === 'run') return void (!(route.name === 'automation' && route.id === d.automationId) && docs.close());
    if (d.kind === 'page' ? !paraTi && d.cardId !== openId : d.cardId !== openId) docs.close();
  }, [route, openId, phone]);

  const toolName = state?.tool.name || m.forge.brand;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) ${toolName}` : toolName;
  }, [waiting, toolName]);
  useNeedNotifications(cards, phase === 'ready');

  // the owner's button: his name, and a mark when an account of a provider has none left to use
  const [me, setMe] = useState('');
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  const onConfig = route.name === 'config';
  useEffect(() => {
    if (phase !== 'ready') return;
    let off = false;
    api.me().then((r) => !off && setMe(r.email), () => undefined);
    const read = () => api.accounts().then((a) => !off && setAccounts(a), () => undefined);
    void read();
    const t = window.setInterval(read, onConfig ? 30000 : 300000);
    return () => {
      off = true;
      window.clearInterval(t);
    };
  }, [phase, onConfig]);
  const owner = { name: ownerName(me), warn: !!accounts?.providers.some((p) => p.accounts.length > 0 && !p.accounts.some((a) => a.usable)) };

  const pageActs = useMemo(() => makeActs(show, forja.upsert), [show, forja.upsert]);

  // ⌘K anywhere; ↑/↓ outside text fields walk the list as it shows
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // ⌘N: a new session, in the folder he is looking at
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        go(href.create());
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (palette) closePalette();
        else openPalette();
        return;
      }
      if (phone || e.defaultPrevented || palette || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      // the composer takes the focus when a thread opens: while it is empty the arrows still walk the list
      const t = e.target as HTMLElement | null;
      const emptyComposer = t instanceof HTMLTextAreaElement && !!t.closest('.ccb') && !t.value;
      if ((!emptyComposer && ownsKeys(t)) || document.querySelector('.cdlg, .cmpop')) return;
      // a page that scrolls (the conversation) keeps its own arrows once it has the focus
      if (t?.closest?.('.cscroll, .db, .cfgb, .ptb, .autob')) return;
      const ids = visibleIds;
      if (!ids.length) return;
      const at = openId ? ids.indexOf(openId) : -1;
      const next = ids[Math.max(0, Math.min(ids.length - 1, at < 0 ? 0 : at + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (!next) return;
      e.preventDefault();
      go(href.card(next));
      requestAnimationFrame(() => document.querySelector(`.side .row[data-id="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest' }));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [palette, phone, openId]);

  let body: React.ReactNode;
  if (phase === 'unauthorized') {
    body = (
      <div className="full">
        <div className="bx">
          <Brand />
          <h1>{m.expiredTitle}</h1>
          <p>{m.expiredBody}</p>
          <button className="btn p" onClick={() => window.location.reload()}>
            {m.expiredAction}
          </button>
        </div>
      </div>
    );
  } else if (phase === 'error') {
    body = (
      <div className="full">
        <div className="bx">
          <Brand />
          <h1>{m.errorTitle}</h1>
          <p>{m.errorBody}</p>
        </div>
      </div>
    );
  } else if (!state) {
    body = <Skeleton phone={phone} />;
  } else if (route.name === 'page') {
    body = <PageScreen key={route.id} id={route.id} cards={cards} inbox={inbox} acts={pageActs} toast={show} />;
  } else {
    const home = route.name === 'home';
    const listScreen = phone && home;
    let main: React.ReactNode = null;
    if (route.name === 'card' && openCard && startingOf(openCard.id) && !forja.cards.some((c) => c.id === openCard.id))
      main = <StartingThread key={openCard.id} card={openCard} phone={phone} touch={touch} />;
    else if (route.name === 'card')
      main = openCard ? (
        <Thread key={openCard.id} card={openCard} cards={cards} agents={options?.agents ?? []} phone={phone} touch={touch} toast={show} upsert={forja.upsert} conversations={state.features?.conversation !== false} />
      ) : (
        <div className="empty">
          <p>{m.cardMissing}</p>
          <a className="b" href={href.home}>
            {m.forge.back}
          </a>
        </div>
      );
    else if (route.name === 'new')
      main = <NewSession options={options} reloadOptions={forja.reloadOptions} boards={state.boards} board={route.board} cards={cards} touch={touch} toast={show} upsert={forja.upsert} />;
    else if (route.name === 'automation') main = <AutomationPage id={route.id} cards={cards} boards={state.boards} options={options} reloadOptions={forja.reloadOptions} phone={phone} toast={show} />;
    else if (route.name === 'automations') main = <AutomationsIndex cards={cards} phone={phone} />;
    else if (route.name === 'config') main = <Settings section={route.section} state={state} cards={cards} accounts={accounts} toast={show} />;
    else if (!listScreen) main = <ParaTi inbox={inbox} questionOrder={state.inboxQuestionOrder} cards={cards} boards={state.boards} touch={touch} item={route.name === 'inbox' ? route.item : null} toast={show} upsert={forja.upsert} setInbox={forja.setInbox} />;
    const tabbar = phone && (home || route.name === 'inbox' || route.name === 'config');
    body = (
      <div className={cx('shell', listScreen && 'listing', !!doc && 'doc', tabbar && 'withbar', sideClosed && 'noside', sideMoving && 'sidemove')}>
        {/* one button in one place: in the sidebar's header row while it shows, at the top left of the content's header
            when it is closed */}
        {!phone && (
          <button
            className="ib sidetog"
            onClick={toggleSidebar}
            aria-expanded={!sideClosed}
            aria-controls="forge-sidebar"
            aria-label={m.forge.sidebarToggle}
            aria-keyshortcuts={IS_MAC ? 'Shift+Meta+S' : 'Control+Shift+S'}
            data-tip={`${m.forge.sidebarToggle} ${sidebarKeys}`}
          >
            <PanelLeft size={17} aria-hidden="true" />
            <span className="tip" role="tooltip">
              {m.forge.sidebarToggle} <kbd>{sidebarKeys}</kbd>
            </span>
          </button>
        )}
        <Sidebar state={state} cards={cards} waiting={waiting} selected={openId} current={route.name === 'inbox' || (home && !phone) ? 'inbox' : route.name === 'automations' || route.name === 'automation' ? 'automations' : route.name === 'config' ? 'config' : route.name === 'new' ? 'new' : null} phone={phone} touch={touch} owner={owner} toast={show} upsert={forja.upsert} />
        {main && <main className="main">{main}</main>}
        <DocPanel cards={cards} inbox={inbox} acts={pageActs} phone={phone} />
        {tabbar && (
          <nav className="tabbar" aria-label={m.forge.sidebar}>
            <a className={cx(home && 'on')} href={href.home} aria-current={home ? 'page' : undefined}>
              <List size={19} aria-hidden="true" />
              {m.forge.sessions}
            </a>
            <a className={cx(route.name === 'inbox' && 'on')} href={href.inbox} aria-current={route.name === 'inbox' ? 'page' : undefined}>
              <Inbox size={19} aria-hidden="true" />
              {m.forge.paraTi}
              {waiting > 0 && <span className="cnt">{waiting}</span>}
            </a>
            <a href={href.create()}>
              <Plus size={19} aria-hidden="true" />
              {m.forge.newShort}
            </a>
            <a className={cx(route.name === 'config' && 'on')} href={href.config()} aria-current={route.name === 'config' ? 'page' : undefined}>
              <UserRound size={19} aria-hidden="true" />
              {m.forge.account}
            </a>
          </nav>
        )}
        {listScreen && <InstallHint name={toolName} />}
        <Palette cards={cards} boards={state.boards} phone={phone} />
      </div>
    );
  }

  return (
    <div className={cx('app', phone && 'phone', touch && 'touch')}>
      {MAQUETA && (
        <div className="maqueta" role="note">
          {m.maqueta}
        </div>
      )}
      {offline && phase === 'ready' && (
        <div className="offline" role="status">
          {m.offline}
        </div>
      )}
      <ThreadsContext.Provider value={threads}>{body}</ThreadsContext.Provider>
      <ThreadMenu cards={cards} boards={state?.boards ?? []} agents={options?.agents ?? []} toast={show} upsert={forja.upsert} />
      <ThreadConfirm cards={cards} toast={show} upsert={forja.upsert} />
      <SwitchConfirm toast={show} upsert={forja.upsert} />
      <MoveDialogs openId={openId} toast={show} upsert={forja.upsert} />
      <div className={cx('toast', toast && 'show')} role="status" aria-live="polite">
        {toast?.text}
        {toast?.action && (
          <button className="tact" onClick={() => toast.action?.run()}>
            {toast.action.label}
          </button>
        )}
      </div>
    </div>
  );
}

function Skeleton({ phone }: { phone: boolean }) {
  return (
    <div className="shell" aria-busy="true" aria-label={m.loading}>
      <aside className="side">
        <div className="brand">
          <span className="sk" style={{ width: 22, height: 22 }} />
          <span className="sk" style={{ width: 70, height: 16 }} />
        </div>
        <div className="list">
          {Array.from({ length: 9 }, (_, i) => (
            <div key={i} className="row">
              <span className="sk" style={{ width: `${45 + ((i * 17) % 40)}%`, height: 12 }} />
            </div>
          ))}
        </div>
      </aside>
      {!phone && <main className="main" />}
    </div>
  );
}
