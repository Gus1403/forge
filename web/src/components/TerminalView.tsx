import { useLayoutEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { m } from '../messages';
import { sessionIdFor } from '../api';

const FONT = '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const MIN_FONT = 7;
const MAX_FONT = 16;
const READABLE_FONT = 10;
const PAD = 12;
const MIN_COLS = 40;
const RESIZE_MS = 150;
const CLAIM_MS = 2000;
const HELD_MS = 300;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

// Same faces under another name: setting it makes xterm measure its cells again once the web font is in.
const FONT_AGAIN = `${FONT}, monospace`;
const fontLoaded = () => {
  try {
    return !document.fonts?.check || document.fonts.check(`12px ${FONT}`);
  } catch {
    return true;
  }
};
// The cell size last measured with the real font, per font size and screen density, so a card can
// ask for its size (and open its socket) the moment it mounts even when the font is still on its way.
const CELLS = 'forja.term.cells';
type Cell = { w: number; h: number };
const cellKey = (fontSize: number) => `${fontSize}@${window.devicePixelRatio || 1}`;
function knownCell(fontSize: number): Cell | null {
  try {
    const c = JSON.parse(localStorage.getItem(CELLS) || '{}')[cellKey(fontSize)];
    return c && c.w > 0 && c.h > 0 ? c : null;
  } catch {
    return null;
  }
}
function rememberCell(fontSize: number, cell: Cell) {
  try {
    const all = JSON.parse(localStorage.getItem(CELLS) || '{}');
    const old = all[cellKey(fontSize)];
    if (old && old.w === cell.w && old.h === cell.h) return;
    all[cellKey(fontSize)] = cell;
    localStorage.setItem(CELLS, JSON.stringify(all));
  } catch {
    /* no storage: the next card measures again */
  }
}

type Conn = 'connecting' | 'open' | 'reconnecting' | 'exited';

interface Props {
  cardId: string;
  title: string;
  touch: boolean;
  fitHeight: boolean;
  /** Ask the remote window to take this box's size (docs/ref-api.md, "Terminal fit"). */
  fit: boolean;
  /** Comfortable font size for fit mode. */
  fontSize: number;
  /** Fit mode: filled with "make this screen the one that sizes the window" (the owner is here). */
  claimRef?: React.MutableRefObject<(() => void) | null>;
  /** One-time note about fit mode, shown as a bar above the screen; `onHintOk` dismisses it. */
  hint?: boolean;
  onHintOk?: () => void;
}

/**
 * The real session terminal. Every {"type":"size"} frame from the server is applied as it comes.
 * Original mode: this client never asks the remote window to resize, it only scales the font.
 * `fitHeight` (desktop): the whole remote screen fits the space, width and height, unless that
 * needs a font under 10 px; then, and on the phone, the columns fit the width and the box scrolls.
 * There the box is as wide as the columns it draws (left-aligned), not as wide as the space.
 * The socket opens in the tick the card mounts; nothing waits for a font, a fetch or a timer, except
 * the very first fit-mode card on a device, which needs the real font once to know its cell size.
 * Fit mode: the columns and rows that fill the box at a comfortable font are sent to the server
 * (socket query, then "resize" frames when the box changes), so nothing scrolls sideways. When the
 * server answers with another size, another screen sizes the window: that size is shown as it is
 * (never under 10 px, the box scrolls sideways) with a bar that offers to take the window back.
 */
export function TerminalView({ cardId, title, touch, fitHeight, fit: fitMode, fontSize, claimRef, hint, onHintOk }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [conn, setConn] = useState<Conn>('connecting');
  const [held, setHeld] = useState(false);
  const takeRef = useRef<() => void>(() => {});
  const hug = !fitMode && fitHeight;

  // A layout effect: the socket opens in the commit that mounts the card, before the first paint.
  useLayoutEffect(() => {
    const wrap = wrapRef.current!;
    const host = hostRef.current!;
    const box = wrap.parentElement!;
    const around = box.parentElement!;
    // The room the screen may take. A hugging box is as wide as its own columns, so there the room
    // is what its parent leaves.
    const room = () => {
      if (!hug) return { w: wrap.clientWidth - PAD * 2, h: wrap.clientHeight - PAD * 2 };
      const cs = getComputedStyle(box);
      return { w: around.clientWidth - parseFloat(cs.marginLeft) - parseFloat(cs.marginRight) - PAD * 2, h: wrap.clientHeight - PAD * 2 };
    };
    let disposed = false;
    let exited = false;
    let ws: WebSocket | null = null;
    let attempt = 0;
    let timer: number | undefined;
    let term: Terminal | null = null;
    let size = { cols: 80, rows: 24 };
    let pinBottom = true;

    // Stay on the last row (where the prompt is) until the owner scrolls away from it.
    let autoTop = -1;
    const pin = () => {
      if (!pinBottom) return;
      wrap.scrollTop = wrap.scrollHeight;
      autoTop = wrap.scrollTop;
    };

    // Fit mode: the size this box holds at the comfortable font (at least MIN_COLS columns, with a
    // smaller font if the box is narrower than that), within the bounds the server accepts.
    let asked: { cols: number; rows: number; font: number } | null = null;
    let sent = '';
    let resizeTimer: number | undefined;
    // Another screen holds the window while the server's size is not the one this box asked for.
    let other = false;
    let heldTimer: number | undefined;
    const judge = () => {
      const now = fitMode && !!asked && (asked.cols !== size.cols || asked.rows !== size.rows);
      if (now === other) return;
      other = now;
      window.clearTimeout(heldTimer);
      // a size on its way to the one asked for is not worth a bar
      if (now) heldTimer = window.setTimeout(() => setHeld(true), HELD_MS);
      else setHeld(false);
    };
    let claimedAt = 0;
    const claim = (force = false) => {
      if (!fitMode || ws?.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      if (!force && now - claimedAt < CLAIM_MS) return;
      claimedAt = now;
      ws.send(JSON.stringify({ type: 'claim' }));
    };
    const take = () => {
      if (!asked) return;
      claim(true);
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: asked.cols, rows: asked.rows }));
    };
    // The box the current size was measured in. A box that only got shorter (the composer grew a
    // line, a question arrived) keeps the remote size and scrolls to the prompt instead: writing a
    // message must not resize the session for everyone.
    let boxW = 0;
    let boxH = 0;
    const measure = () => {
      const screen = host.querySelector<HTMLElement>('.xterm-screen');
      const availW = wrap.clientWidth - PAD * 2;
      const availH = wrap.clientHeight - PAD * 2;
      if (!term || !screen || availW <= 0 || availH <= 0 || !screen.offsetWidth || !screen.offsetHeight) return null;
      boxW = wrap.clientWidth;
      boxH = wrap.clientHeight;
      // fractional sizes: a rounded width over many columns would miscount the last one
      const cell = () => {
        const r = screen.getBoundingClientRect();
        return { w: r.width / term!.cols, h: r.height / term!.rows };
      };
      const before = term.options.fontSize;
      if (term.options.fontSize !== fontSize) term.options.fontSize = fontSize;
      let c = cell();
      if (availW / c.w < MIN_COLS) {
        const fs = Math.max(MIN_FONT, Math.floor(((fontSize * availW) / (MIN_COLS * c.w)) * 2) / 2);
        if (term.options.fontSize !== fs) term.options.fontSize = fs;
        c = cell();
      }
      const next = { cols: clamp(Math.max(MIN_COLS, Math.floor((availW + 0.01) / c.w)), 20, 300), rows: clamp(Math.floor((availH + 0.01) / c.h), 5, 120), font: term.options.fontSize ?? fontSize };
      if (next.font === fontSize && fontLoaded()) rememberCell(fontSize, c);
      // while another screen holds the window, measuring must not change how its size is drawn
      if (other && before && term.options.fontSize !== before) term.options.fontSize = before;
      return next;
    };
    const refit = () => {
      const next = measure();
      if (!next || !term) return;
      asked = next;
      const key = `${next.cols}x${next.rows}`;
      if (ws?.readyState === WebSocket.OPEN && key !== sent) {
        sent = key;
        ws.send(JSON.stringify({ type: 'resize', cols: next.cols, rows: next.rows }));
      }
      if (other) {
        // the screen keeps the size the window really has; the server says when that changes
        judge();
        fit();
        return;
      }
      size = { cols: next.cols, rows: next.rows };
      term.resize(next.cols, next.rows);
    };
    const refitSoon = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(refit, RESIZE_MS);
    };

    const fit = () => {
      if (!term) return;
      // Fit mode shows what it asked for at the comfortable font; only when the server answers with
      // another size (another screen holds the window) does the font shrink to keep the width.
      if (fitMode && asked && asked.cols === size.cols && asked.rows === size.rows) {
        if (term.options.fontSize !== asked.font) term.options.fontSize = asked.font;
        return;
      }
      const { w: availW, h: availH } = room();
      const screen = host.querySelector<HTMLElement>('.xterm-screen');
      if (availW <= 0 || !screen || !screen.offsetWidth || !screen.offsetHeight) return;
      const both = fitHeight && !fitMode && availH > 0;
      let fs = term.options.fontSize ?? 12;
      const maxFont = fitMode ? (asked?.font ?? fontSize) : MAX_FONT;
      const set = (next: number) => {
        fs = next;
        if (term!.options.fontSize !== next) term!.options.fontSize = next;
      };
      const wide = () => screen.offsetWidth > availW + 0.5;
      const tall = () => screen.offsetHeight > availH + 0.5;
      // Largest half-pixel size up to `max` at which `over` is false; cell sizes are rounded,
      // so the estimate is corrected one step at a time.
      const largest = (max: number, estimate: number, over: () => boolean) => {
        set(Math.max(MIN_FONT, Math.min(max, Math.floor(estimate * 2) / 2)));
        while (over() && fs > MIN_FONT) set(fs - 0.5);
        while (fs < max && !over()) {
          set(fs + 0.5);
          if (over()) {
            set(fs - 0.5);
            break;
          }
        }
      };
      const byWidth = (fs * availW) / screen.offsetWidth;
      if (both) {
        // Desktop: the whole remote screen, columns and rows, with nothing to scroll.
        largest(MAX_FONT, Math.min(byWidth, (fs * availH) / screen.offsetHeight), () => wide() || tall());
        // Unless that makes it unreadable (many rows in a short box): then fit the columns up to
        // a readable size and scroll down to the prompt, like the phone does.
        if (fs < READABLE_FONT) largest(READABLE_FONT, fs, wide);
      } else {
        largest(maxFont, byWidth, wide);
        // Fit mode showing another screen's size: readable first, the box scrolls sideways.
        if (fitMode && fs < READABLE_FONT) set(Math.min(READABLE_FONT, maxFont));
      }
      pin();
    };

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const sessionId = sessionIdFor(cardId);
      const want = fitMode ? (asked ?? measure()) : null;
      if (want) {
        asked = want;
        sent = `${want.cols}x${want.rows}`;
      }
      const query = `card=${encodeURIComponent(cardId)}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}${want ? `&fit=1&cols=${want.cols}&rows=${want.rows}` : ''}`;
      const sock = new WebSocket(`${proto}://${window.location.host}/ws/term?${query}`);
      sock.binaryType = 'arraybuffer';
      ws = sock;
      sock.onopen = () => {
        attempt = 0;
        term?.reset();
        setConn('open');
        claim(); // the owner just opened this card here
      };
      sock.onmessage = (ev) => {
        if (typeof ev.data !== 'string') {
          term?.write(new Uint8Array(ev.data as ArrayBuffer));
          return;
        }
        let msg: { type?: string; cols?: number; rows?: number };
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === 'size' && msg.cols && msg.rows) {
          size = { cols: msg.cols, rows: msg.rows };
          term?.resize(size.cols, size.rows);
          // a resize between two redraws can leave xterm looking at its scrollback; the live screen is the point
          term?.scrollToBottom();
          judge();
          fit();
        } else if (msg.type === 'exit') {
          exited = true;
          setConn('exited');
        }
      };
      sock.onclose = () => {
        if (disposed || exited || ws !== sock) return;
        setConn('reconnecting');
        timer = window.setTimeout(connect, Math.min(500 * 2 ** attempt++, 8000));
      };
    };

    const onScroll = () => {
      if (Math.abs(wrap.scrollTop - autoTop) <= 1) return; // our own pin, or a sideways scroll
      pinBottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 4;
    };
    wrap.addEventListener('scroll', onScroll, { passive: true });
    const onTap = () => claim();
    wrap.addEventListener('pointerdown', onTap, { passive: true });
    if (claimRef) claimRef.current = claim;
    takeRef.current = take;
    // The box changed (window, rotation, a question that came or went): original mode rescales the
    // font; fit mode asks for the new size once the change settles.
    const ro = new ResizeObserver(() => {
      if (!fitMode) return fit();
      if (wrap.clientWidth !== boxW || wrap.clientHeight > boxH) refitSoon();
      else pin();
    });
    // The window itself changed (or the phone turned): measure again, shorter or not.
    const onWindow = () => {
      if (!fitMode) return;
      boxH = 0;
      refitSoon();
    };
    window.addEventListener('orientationchange', onWindow);
    window.addEventListener('resize', onWindow);

    term = new Terminal({
      cols: size.cols,
      rows: size.rows,
      scrollback: 5000,
      fontFamily: FONT,
      fontSize: fitMode ? fontSize : 12,
      // fit mode is about how much of the session a small screen shows: rows as tight as a real terminal
      lineHeight: fitMode ? 1 : 1.2,
      cursorBlink: !touch,
      disableStdin: touch,
      theme: {
        background: '#1c1c1e',
        foreground: '#e5e5e7',
        cursor: '#e5e5e7',
        cursorAccent: '#1c1c1e',
        selectionBackground: '#4b5563',
        black: '#1c1c1e',
        brightBlack: '#8e8e93',
        red: '#f87171',
        green: '#34d399',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e5e5e7',
        brightWhite: '#ffffff',
      },
    });
    term.open(host);
    term.onData((data) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data }));
    });
    ro.observe(wrap);
    ro.observe(host); // the screen grows a frame after a resize: keep the bottom pinned
    if (hug) ro.observe(around);

    // xterm keeps the cell size it measured when it opened. If the web font was not in yet, measure
    // again when it is; what is on screen stays, only its metrics change.
    const ready = fontLoaded();
    const whenFont = (then: () => void) => {
      const load = document.fonts?.load ? Promise.race([document.fonts.load(`12px ${FONT}`), new Promise((r) => setTimeout(r, 1500))]) : Promise.resolve();
      void load.catch(() => {}).then(() => {
        if (disposed || !term) return;
        term.options.fontFamily = FONT_AGAIN;
        then();
      });
    };
    const start = (want: typeof asked) => {
      asked = want;
      if (asked) {
        size = { cols: asked.cols, rows: asked.rows };
        term!.resize(asked.cols, asked.rows);
      }
      connect();
    };
    // The socket carries the size in fit mode, so the size is settled first; a renderer that is
    // not measurable yet gets a few frames.
    let tries = 0;
    const begin = () => {
      if (disposed) return;
      const want = measure();
      if (!want && tries++ < 20) return void requestAnimationFrame(begin);
      start(want);
    };
    if (!fitMode) {
      fit();
      connect();
      if (!ready) whenFont(fit);
    } else if (ready) {
      begin();
    } else {
      // The font is on its way. With the cell size this device measured before, the size is known
      // now; a first visit waits for the font, once.
      const cell = knownCell(fontSize);
      const { w, h } = room();
      const cols = cell ? Math.floor((w + 0.01) / cell.w) : 0;
      if (cell && cols >= MIN_COLS && h > 0) {
        boxW = wrap.clientWidth;
        boxH = wrap.clientHeight;
        start({ cols: clamp(cols, 20, 300), rows: clamp(Math.floor((h + 0.01) / cell.h), 5, 120), font: fontSize });
        whenFont(refit);
      } else whenFont(begin);
    }

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.clearTimeout(resizeTimer);
      window.clearTimeout(heldTimer);
      setHeld(false);
      if (claimRef) claimRef.current = null;
      wrap.removeEventListener('pointerdown', onTap);
      window.removeEventListener('orientationchange', onWindow);
      window.removeEventListener('resize', onWindow);
      ro.disconnect();
      wrap.removeEventListener('scroll', onScroll);
      ws?.close();
      // xterm 5 keeps a pending frame/timer that reads the renderer; disposing in the same tick throws.
      const dead = term;
      if (dead) {
        host.style.visibility = 'hidden';
        requestAnimationFrame(() => setTimeout(() => dead.dispose(), 0));
      }
    };
  }, [cardId, touch, fitHeight, fitMode, fontSize, claimRef, hug]);

  return (
    <div className="termbox" data-fit={fitMode ? '1' : '0'} data-held={held ? '1' : '0'} data-hug={hug ? '1' : '0'}>
      {held ? (
        <div className="tbar held" role="status">
          <p>{m.fitHeld}</p>
          <button className="btn sm" onClick={() => takeRef.current()}>
            {m.fitClaim}
          </button>
        </div>
      ) : (
        hint && (
          <div className="tbar fithint" role="note">
            <p>{touch ? m.fitHint : m.fitHintDesk}</p>
            <button className="btn sm" onClick={onHintOk}>
              {m.fitHintOk}
            </button>
          </div>
        )
      )}
      <div className="term" ref={wrapRef} role="group" aria-label={m.terminal(title)}>
        <div ref={hostRef} className="termhost" />
      </div>
      {conn === 'reconnecting' && <span className="tpill">{m.reconnecting}</span>}
      {conn === 'exited' && <span className="tpill end">{m.sessionEnded}</span>}
    </div>
  );
}
