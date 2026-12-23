// Forge's ⌘K: one box to go anywhere. Sessions of every folder (archived ones too) and a few actions; the arrows move,
// Enter opens, Esc or a click outside closes.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Folder, Inbox, PanelLeft, Plus, Search, Settings, Workflow } from 'lucide-react';
import { cardName, compareThreads, cx, isArchived, matchCard, statusOf } from '../format';
import { m } from '../messages';
import { go, href, isHiddenQuestion, revealFolder, sidebarKeys, toggleSidebar, useSidebarClosed } from '../store';
import { useAutomations } from '../automations';
import type { Board, Card } from '../types';
import { Glyph } from './Glyph';

let open = false;
const listeners = new Set<() => void>();
const set = (next: boolean) => {
  open = next;
  for (const fn of listeners) fn();
};
export const openPalette = () => set(true);
export const closePalette = () => set(false);
export const usePaletteOpen = () =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => open,
  );

interface Item {
  key: string;
  label: string;
  sub: string;
  icon: React.ReactNode;
  /** A thread, not an action, a folder or an automation. */
  thread?: true;
  go: () => void;
}

export function Palette({ cards, boards, phone }: { cards: Card[]; boards: Board[]; phone: boolean }) {
  const shown = usePaletteOpen();
  if (!shown) return null;
  return <PaletteBox cards={cards} boards={boards} phone={phone} />;
}

function PaletteBox({ cards, boards, phone }: { cards: Card[]; boards: Board[]; phone: boolean }) {
  const sidebarClosed = useSidebarClosed();
  const autos = useAutomations();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  useEffect(() => {
    input.current?.focus();
    const was = back.current;
    return () => {
      if (was?.isConnected && !document.activeElement?.closest('.app')) was.focus({ preventScroll: true });
    };
  }, []);
  const folder = (c: Card) => {
    const b = boards.find((x) => x.id === c.board);
    return b ? (b.customers ? m.forge.customersFolder : b.name) : '';
  };
  const all = useMemo<Item[]>(() => {
    const text = q.trim().toLowerCase();
    const actions: Item[] = [
      { key: 'a:new', label: m.forge.newSession, sub: m.forge.action, icon: <Plus size={15} />, go: () => go(href.create()) },
      { key: 'a:inbox', label: m.forge.goParaTi, sub: m.forge.action, icon: <Inbox size={15} />, go: () => go(href.inbox) },
      { key: 'a:config', label: m.forge.goAccounts, sub: m.forge.action, icon: <Settings size={15} />, go: () => go(href.config('cuentas')) },
      ...(phone ? [] : [{ key: 'a:sidebar', label: sidebarClosed ? m.forge.sidebarShow : m.forge.sidebarHide, sub: sidebarKeys, icon: <PanelLeft size={15} />, go: toggleSidebar }])
    ].filter((a) => !text || a.label.toLowerCase().includes(text));
    const has = (label: string) => !text || label.toLowerCase().includes(text);
    // the list's folders (Fijados, each board): choosing one opens it in the list and scrolls to it; Automatizaciones
    // (the 10 points, 8) is its own screen
    const folders: Item[] = [
      { id: 'pin', label: m.forge.pinned },
      ...boards.filter((b) => !b.routines).map((b) => ({ id: b.id, label: b.customers ? m.forge.customersFolder : b.name })),
    ]
      .filter((f) => has(f.label))
      .map((f) => ({
        key: `f:${f.id}`,
        label: f.label,
        sub: m.forge.paletteFolder,
        icon: <Folder size={15} />,
        go: () => {
          if (phone) go(href.home);
          revealFolder(f.id);
        },
      }));
    const autoScreen: Item[] = has(m.auto.title) && text ? [{ key: 'a:automations', label: m.auto.title, sub: m.forge.action, icon: <Workflow size={15} />, go: () => go(href.automations) }] : [];
    const automations: Item[] = text ? autos.list.filter((a) => has(a.name)).slice(0, 20).map((a) => ({ key: `auto:${a.id}`, label: a.name, sub: m.forge.paletteAutomation, icon: <Workflow size={15} />, go: () => go(href.automation(a.id)) })) : [];
    const found = cards
      .filter((c) => c.kind !== 'note' && matchCard(c, q))
      .map((c) => {
        const archived = isArchived(c, boards.find((b) => b.id === c.board));
        return { c, archived, status: archived ? ('rest' as const) : statusOf(c, isHiddenQuestion) };
      })
      .sort((a, b) => Number(a.archived) - Number(b.archived) || compareThreads(a.c, b.c, a.status, b.status))
      .map(({ c, archived, status }) => ({ key: c.id, thread: true as const, label: cardName(c), sub: archived ? `${folder(c)} · ${m.forge.archivedTag}` : folder(c), icon: <span className="pgy">{status === 'rest' ? <span className="pgdot" /> : <Glyph status={status} />}</span>, go: () => go(href.card(c.id)) }));
    return [...actions, ...folders.filter(() => !!text), ...autoScreen, ...automations, ...found];
  }, [q, cards, boards, autos.list, phone, sidebarClosed]);
  // While he writes nothing else, each result keeps its place (a thread that works or rests would move, and his click or
  // his Enter would open another): one that left stays, and does nothing; what matches since, or the automations read after it opened, goes last
  const found = useRef<{ q: string; items: (Item & { left?: true })[]; known: Set<string> }>();
  if (found.current?.q !== q) found.current = { q, items: all.slice(0, all.findIndex((x) => x.thread) < 0 ? all.length : all.findIndex((x) => x.thread) + 50), known: new Set(all.map((x) => x.key)) };
  else {
    const { items: was, known } = found.current;
    found.current.items = [...was.map((x) => all.find((y) => y.key === x.key) ?? { ...x, left: true as const }), ...all.filter((x) => !known.has(x.key) && !was.some((y) => y.key === x.key))];
  }
  const items = found.current.items;
  const index = Math.min(at, Math.max(0, items.length - 1));
  useEffect(() => {
    listRef.current?.querySelector('.pi.on')?.scrollIntoView({ block: 'nearest' });
  }, [index]);
  const pick = (i: number) => {
    const it = items[i];
    if (it?.left) return;
    closePalette();
    it?.go();
  };
  return (
    <div className="pal" onPointerDown={(e) => e.target === e.currentTarget && closePalette()}>
      <div className="pb" role="dialog" aria-modal="true" aria-label={m.forge.paletteLabel}>
        <div className="pin">
          <Search size={16} aria-hidden="true" />
          <input
            ref={input}
            value={q}
            placeholder={m.forge.palette}
            aria-label={m.forge.paletteLabel}
            autoComplete="off"
            spellCheck={false}
            role="combobox"
            aria-expanded="true"
            aria-controls="palr"
            aria-activedescendant={items[index] ? `pal-${index}` : undefined}
            onChange={(e) => {
              setQ(e.target.value);
              setAt(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setAt((i) => Math.max(0, Math.min(items.length - 1, Math.min(i, items.length - 1) + (e.key === 'ArrowDown' ? 1 : -1))));
              } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                pick(index);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closePalette();
              }
            }}
          />
        </div>
        <div className="palr" id="palr" role="listbox" ref={listRef}>
          {items.length === 0 && <p className="pnone">{m.forge.paletteNone}</p>}
          {items.map((it, i) => (
            <button key={it.key} id={`pal-${i}`} role="option" aria-selected={i === index} className={cx('pi', i === index && 'on', it.left && 'left')} data-key={it.key} onPointerMove={() => i !== index && setAt(i)} onClick={() => pick(i)}>
              {it.icon}
              <span className="pl">{it.label}</span>
              <small>{it.sub}</small>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
