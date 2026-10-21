import { useEffect, useMemo, useRef, useState } from 'react';
import { cx } from './format';
import { m } from './messages';
import { go, href, inboxCount, openCardOf, parseRoute, useForja, useMedia, useNeedNotifications, useRoute, useToast, useVisibleHeight } from './store';
import { BoardView, InstallHint } from './components/Board';
import { DetailPage, ParaTi } from './components/Inbox';
import { OpenCard } from './components/OpenCard';
import { NewSession } from './components/NewSession';
import { makeActs, PageScreen } from './components/TeToca';
import { WorkingConfirm } from './components/CardMenu';

const MAQUETA = import.meta.env.MODE === 'maqueta';

export function App() {
  const { toast, show } = useToast();
  const forja = useForja();
  const { state, cards, inbox, phase, offline, options } = forja;
  const route = useRoute();
  const phone = useMedia('(max-width: 699px)');
  const touch = useMedia('(pointer: coarse)') || phone;
  // Under this width a terminal and the 250 px side panel do not both fit comfortably.
  const compact = useMedia('(max-width: 1099px)');
  // Para ti shows its list and the selected session side by side from this width on.
  const wide = !phone && !compact;
  useVisibleHeight();

  const boards = state?.boards ?? [];
  const [lastBoard, setLastBoard] = useState<string | null>(null);
  // Where "back" goes from a card: the list it was opened from (Para ti until a board is visited).
  const [fromInbox, setFromInbox] = useState(true);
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
  useEffect(() => {
    if (route.name === 'board') {
      setLastBoard(route.board);
      setFromInbox(false);
    } else if (route.name === 'inbox') setFromInbox(true);
    else if (openCard) setLastBoard(openCard.board);
  }, [route, openCard]);
  const boardId = (route.name === 'board' && route.board) || lastBoard;
  const board = boards.find((b) => b.id === boardId) ?? boards[0];
  const listHref = fromInbox ? href.inbox : href.board(board?.id ?? null);

  const waiting = useMemo(() => inboxCount(inbox), [inbox]);
  const toolName = state?.tool.name ?? '';
  useEffect(() => {
    if (toolName) document.title = waiting ? `(${waiting}) ${toolName}` : toolName;
  }, [waiting, toolName]);
  useNeedNotifications(cards, phase === 'ready');

  const pageActs = useMemo(() => makeActs(show, forja.upsert), [show, forja.upsert]);
  const inboxPage = route.name === 'inbox' && !!route.item && !wide;
  const onList = route.name === 'board' || (route.name === 'inbox' && !inboxPage);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || onList || e.defaultPrevented) return;
      if ((e.target as HTMLElement | null)?.closest?.('.xterm')) return;
      go(listHref);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onList, listHref]);

  let body;
  if (phase === 'unauthorized') {
    body = (
      <div className="full">
        <div className="bx">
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
          <h1>{m.errorTitle}</h1>
          <p>{m.errorBody}</p>
        </div>
      </div>
    );
  } else if (!state || !board) {
    body = <Skeleton phone={phone} />;
  } else {
    body = (
      <>
        <BoardView
          hidden={!onList}
          state={state}
          cards={cards}
          waiting={waiting}
          board={board}
          inbox={route.name === 'inbox' || (route.name !== 'board' && fromInbox)}
          phone={phone}
          toast={show}
          upsert={forja.upsert}
        >
          <ParaTi inbox={inbox} cards={cards} touch={touch} phone={phone} wide={wide} selected={route.name === 'inbox' ? route.item : null} toast={show} upsert={forja.upsert} />
        </BoardView>
        {inboxPage && route.name === 'inbox' && route.item && <DetailPage id={route.item} inbox={inbox} cards={cards} touch={touch} phone={phone} toast={show} upsert={forja.upsert} />}
        {route.name === 'card' && (
          <OpenCard
            key={route.id}
            card={openCard}
            cards={cards}
            agents={options?.agents ?? []}
            phone={phone}
            compact={compact}
            touch={touch}
            backHref={listHref}
            toast={show}
            upsert={forja.upsert}
            features={state?.features}
            inbox={inbox}
            boards={boards}
          />
        )}
        {route.name === 'page' && <PageScreen key={route.id} id={route.id} cards={cards} inbox={inbox} acts={pageActs} />}
        {route.name === 'new' && (
          <NewSession
            key={route.note ?? ''}
            options={options}
            reloadOptions={forja.reloadOptions}
            boards={boards}
            defaultBoard={board.id}
            note={route.note ? cards.find((c) => c.id === route.note && c.kind === 'note') : undefined}
            backHref={listHref}
            toast={show}
            upsert={forja.upsert}
          />
        )}
      </>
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
      {body}
      {onList && phase === 'ready' && state && board && <InstallHint name={state.tool.name} />}
      <WorkingConfirm toast={show} />
      <div className={cx('toast', toast && 'show')} role="status" aria-live="polite">
        {toast?.text}
      </div>
    </div>
  );
}

function Skeleton({ phone }: { phone: boolean }) {
  return (
    <div className="boardview" aria-busy="true" aria-label={m.loading}>
      <div className="tb">
        <span className="sk" style={{ width: 24, height: 24 }} />
        <span className="sk" style={{ width: 110, height: 18 }} />
        <span className="sk" style={{ width: 90, height: 18 }} />
      </div>
      <div className="scroll">
        <div className={phone ? 'plist' : 'cols'}>
          {Array.from({ length: phone ? 4 : 4 }, (_, i) => (
            <div key={i} className={phone ? undefined : 'col'}>
              {Array.from({ length: phone ? 1 : 3 - (i % 2) }, (_, j) => (
                <div key={j} className="card skc">
                  <span className="sk" style={{ width: '55%', height: 14 }} />
                  <span className="sk" style={{ width: '90%', height: 12, marginTop: 8 }} />
                  <span className="sk" style={{ width: '40%', height: 16, marginTop: 10 }} />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
