import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { Paperclip, Upload } from 'lucide-react';
import { m } from '../messages';
import { sessionIdFor } from '../api';
import { isAwake, onAwakeChange } from '../store';
import { pastedName } from '../paste';
import { RESIZE_END } from './Splitter';
import { writeClipboard } from '../clipboard';

const FONT = '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const MIN_FONT = 7;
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

// failed: the socket did not get a frame twice in a row (refused, the server's terminal limit, an error)
type Conn = 'connecting' | 'open' | 'reconnecting' | 'failed' | 'exited';

interface Props {
  cardId: string;
  title: string;
  touch: boolean;
  /** The comfortable font size the box is measured at (the window takes this box's size, docs/ref-api.md "Terminal fit"). */
  fontSize: number;
  /** Fit mode: filled with "make this screen the one that sizes the window" (the owner is here). */
  claimRef?: React.MutableRefObject<(() => void) | null>;
  /** Files dropped, pasted or picked for the terminal (docs/ref-api.md, "Iteration 6", upload). */
  onFiles?: (files: File[]) => void;
  /** Shown over the terminal's foot: a file on its way (UploadBar). */
  overlay?: React.ReactNode;
  /** Short notices from the terminal ("Copiado"). */
  toast?: (text: string) => void;
  /** Kept mounted behind another view (the Conversación tab): socket and screen stay; shown again it fits its box. */
  hidden?: boolean;
}

const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types).includes('Files');

/** OSC 52 carries base64 of UTF-8 bytes. */
function decodeBase64Utf8(b64: string): string | null {
  try {
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The real session terminal. Every {"type":"size"} frame from the server is applied as it comes.
 * It always fits this screen (Forge, iteración 16: no original size, no toggle). The socket opens in the tick the card
 * mounts; nothing waits for a font, a fetch or a timer, except the very first card on a device, which needs the real
 * font once to know its cell size. The columns and rows that fill the box at a comfortable font are sent to the server
 * (socket query, then "resize" frames when the box changes), so nothing scrolls sideways. When the
 * server answers with another size, another screen sizes the window: that size is shown as it is
 * (never under 10 px, the box scrolls sideways) with a bar that offers to take the window back.
 * A tab hidden for a while closes the socket (the screen stays as it was) and opens it again when shown.
 */
export function TerminalView({ cardId, title, touch, fontSize, claimRef, onFiles, overlay, toast, hidden = false }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [conn, setConn] = useState<Conn>('connecting');
  const [held, setHeld] = useState(false);
  const [dropping, setDropping] = useState(false);
  const takeRef = useRef<() => void>(() => {});
  const claimShown = useRef<() => void>(() => {});
  const retryRef = useRef<() => void>(() => {});
  const filesRef = useRef(onFiles);
  filesRef.current = onFiles;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const pickRef = useRef<HTMLInputElement>(null);

  // xterm takes every paste for itself: a pasted file is caught on the way down (capture phase),
  // text keeps going to the terminal as before.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length || !filesRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      const at = new Date();
      filesRef.current(files.map((f, i) => pastedName(f, i, at)));
    };
    box.addEventListener('paste', onPaste, true);
    return () => box.removeEventListener('paste', onPaste, true);
  }, []);
  const onDrag = (e: React.DragEvent) => {
    if (!onFiles || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dropping) setDropping(true);
  };

  // A layout effect: the socket opens in the commit that mounts the card, before the first paint.
  useLayoutEffect(() => {
    const wrap = wrapRef.current!;
    const host = hostRef.current!;
    // The room the screen may take.
    const room = () => ({ w: wrap.clientWidth - PAD * 2, h: wrap.clientHeight - PAD * 2 });
    let disposed = false;
    let exited = false;
    let ws: WebSocket | null = null;
    let attempt = 0;
    // sockets in a row that closed before their first frame
    let fails = 0;
    let timer: number | undefined;
    // hidden tab: no socket; `deferred` says one is to be opened when the tab is shown
    let asleep = !isAwake();
    let deferred = false;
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
      const now = !!asked && (asked.cols !== size.cols || asked.rows !== size.rows);
      if (now === other) return;
      other = now;
      window.clearTimeout(heldTimer);
      // a size on its way to the one asked for is not worth a bar
      if (now) heldTimer = window.setTimeout(() => setHeld(true), HELD_MS);
      else setHeld(false);
    };
    let claimedAt = 0;
    const claim = (force = false) => {
      if (ws?.readyState !== WebSocket.OPEN) return;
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
    // while a divider is dragged the box changes every frame: it asks once, when the drag ends (RESIZE_END)
    let afterDrag = false;
    const refitSoon = () => {
      window.clearTimeout(resizeTimer);
      if (document.documentElement.classList.contains('resizing')) {
        afterDrag = true;
        return;
      }
      resizeTimer = window.setTimeout(refit, RESIZE_MS);
    };
    const onDragEnd = () => {
      if (!afterDrag) return;
      afterDrag = false;
      refitSoon();
    };
    window.addEventListener(RESIZE_END, onDragEnd);

    const fit = () => {
      if (!term) return;
      // It shows what it asked for at the comfortable font; only when the server answers with
      // another size (another screen holds the window) does the font shrink to keep the width.
      if (asked && asked.cols === size.cols && asked.rows === size.rows) {
        if (term.options.fontSize !== asked.font) term.options.fontSize = asked.font;
        return;
      }
      const { w: availW } = room();
      const screen = host.querySelector<HTMLElement>('.xterm-screen');
      if (availW <= 0 || !screen || !screen.offsetWidth || !screen.offsetHeight) return;
      let fs = term.options.fontSize ?? 12;
      const maxFont = asked?.font ?? fontSize;
      const set = (next: number) => {
        fs = next;
        if (term!.options.fontSize !== next) term!.options.fontSize = next;
      };
      const wide = () => screen.offsetWidth > availW + 0.5;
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
      largest(maxFont, byWidth, wide);
      // Another screen's size: readable first, the box scrolls sideways.
      if (fs < READABLE_FONT) set(Math.min(READABLE_FONT, maxFont));
      pin();
    };

    const connect = () => {
      if (disposed) return;
      if (asleep) {
        deferred = true;
        return;
      }
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const sessionId = sessionIdFor(cardId);
      const want = asked ?? measure();
      if (want) {
        asked = want;
        sent = `${want.cols}x${want.rows}`;
      }
      const query = `card=${encodeURIComponent(cardId)}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}${want ? `&fit=1&cols=${want.cols}&rows=${want.rows}` : ''}`;
      const sock = new WebSocket(`${proto}://${window.location.host}/ws/term?${query}`);
      sock.binaryType = 'arraybuffer';
      ws = sock;
      let got = false;
      sock.onopen = () => {
        term?.reset();
        setConn('open');
        claim(); // the owner just opened this card here
      };
      sock.onmessage = (ev) => {
        if (!got) {
          got = true;
          attempt = 0;
          fails = 0;
        }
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
        if (!got) fails++;
        // it keeps trying on its own; the panel says so instead of staying black
        setConn(fails >= 2 ? 'failed' : 'reconnecting');
        timer = window.setTimeout(connect, Math.min(500 * 2 ** attempt++, 8000));
      };
    };
    retryRef.current = () => {
      if (disposed || exited || (ws && ws.readyState !== WebSocket.CLOSED)) return;
      window.clearTimeout(timer);
      attempt = 0;
      setConn('reconnecting');
      connect();
    };
    const offAwake = onAwakeChange(() => {
      if (disposed || exited) return;
      if (!isAwake()) {
        asleep = true;
        window.clearTimeout(timer);
        const open = ws;
        ws = null;
        if (open) {
          open.close();
          deferred = true;
        } else if (timer !== undefined) deferred = true;
        timer = undefined;
      } else if (asleep) {
        asleep = false;
        if (!deferred) return;
        deferred = false;
        attempt = 0;
        connect();
      }
    });

    const onScroll = () => {
      if (Math.abs(wrap.scrollTop - autoTop) <= 1) return; // our own pin, or a sideways scroll
      pinBottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 4;
    };
    wrap.addEventListener('scroll', onScroll, { passive: true });
    const onTap = () => claim();
    wrap.addEventListener('pointerdown', onTap, { passive: true });
    if (claimRef) claimRef.current = claim;
    claimShown.current = claim;
    takeRef.current = take;
    // The box changed (window, rotation, a question that came or went): it asks for the new size once the change
    // settles.
    const ro = new ResizeObserver(() => {
      if (wrap.clientWidth !== boxW || wrap.clientHeight > boxH) refitSoon();
      else pin();
    });
    // The window itself changed (or the phone turned): measure again, shorter or not.
    const onWindow = () => {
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
      fontSize,
      // how much of the session a small screen shows: rows as tight as a real terminal
      lineHeight: 1,
      cursorBlink: !touch,
      disableStdin: touch,
      // tmux owns the mouse (mouse on); Shift+drag, and Option+drag on a Mac, select here instead
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: false,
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
    const input = (data: string) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data }));
    };
    term.onData(input);
    const copy = (text: string) => {
      if (!text) return;
      void writeClipboard(text).then((ok) => ok && toastRef.current?.(m.copied));
    };
    // Text selected in tmux (mouse on, set-clipboard) arrives as OSC 52: it goes to the clipboard.
    // A request to read the clipboard ("?") is ignored: the session never sees what the owner copied.
    const osc = term.parser.registerOscHandler(52, (data) => {
      const at = data.indexOf(';');
      const payload = at < 0 ? '' : data.slice(at + 1);
      if (!payload || payload === '?') return true;
      const text = decodeBase64Utf8(payload);
      if (text) copy(text);
      return true;
    });
    // Cmd/Ctrl+C copies a selection made here (and sends nothing); without one it is ^C for the session.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'c') return true;
      if (term!.hasSelection()) {
        e.preventDefault();
        copy(term!.getSelection());
        term!.clearSelection();
        return false;
      }
      if (e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        input('\x03');
        return false;
      }
      return true;
    });
    // Right click on a selection copies it (and does not reach tmux, whose right click opens a menu).
    const onRightDown = (e: MouseEvent) => {
      if (e.button === 2 && term?.hasSelection()) e.stopPropagation();
    };
    const onMenu = (e: MouseEvent) => {
      if (!term?.hasSelection()) return;
      e.preventDefault();
      copy(term.getSelection());
    };
    wrap.addEventListener('mousedown', onRightDown, true);
    wrap.addEventListener('contextmenu', onMenu);
    ro.observe(wrap);
    ro.observe(host); // the screen grows a frame after a resize: keep the bottom pinned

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
    // The socket carries the size, so the size is settled first; a renderer that is not measurable yet gets a few
    // frames.
    let tries = 0;
    const begin = () => {
      if (disposed) return;
      const want = measure();
      if (!want && tries++ < 20) return void requestAnimationFrame(begin);
      start(want);
    };
    if (ready) {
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
      offAwake();
      window.clearTimeout(timer);
      window.clearTimeout(resizeTimer);
      window.clearTimeout(heldTimer);
      setHeld(false);
      if (claimRef) claimRef.current = null;
      wrap.removeEventListener('pointerdown', onTap);
      window.removeEventListener('orientationchange', onWindow);
      window.removeEventListener(RESIZE_END, onDragEnd);
      window.removeEventListener('resize', onWindow);
      ro.disconnect();
      wrap.removeEventListener('scroll', onScroll);
      wrap.removeEventListener('mousedown', onRightDown, true);
      wrap.removeEventListener('contextmenu', onMenu);
      osc.dispose();
      ws?.close();
      // xterm 5 keeps a pending frame/timer that reads the renderer; disposing in the same tick throws.
      const dead = term;
      if (dead) {
        host.style.visibility = 'hidden';
        requestAnimationFrame(() => setTimeout(() => dead.dispose(), 0));
      }
    };
  }, [cardId, touch, fontSize, claimRef]);
  // Shown again from behind another tab: like opening it, this screen is where the owner is (fit mode). Its box
  // observer measures it again by itself (a hidden box reads 0 and is never measured).
  useEffect(() => {
    if (!hidden) claimShown.current();
  }, [hidden]);

  // A paperclip in the corner: the way to send a file where nothing can be dragged (the phone).
  const clip = onFiles ? (
    <button type="button" className="tclip" title={m.attach} aria-label={m.attach} onClick={() => pickRef.current?.click()}>
      <Paperclip size={16} />
    </button>
  ) : null;

  return (
    <div
      className="termbox"
      ref={boxRef}
      hidden={hidden}
      data-held={held ? '1' : '0'}
      onDragEnter={onDrag}
      onDragOver={onDrag}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!onFiles || !hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDropping(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length) onFiles(files);
      }}
    >
      {held ? (
        <div className="tbar held" role="status">
          <p>{m.fitHeld}</p>
          <button className="btn sm" onClick={() => takeRef.current()}>
            {m.fitClaim}
          </button>
          {clip}
        </div>
      ) : (
        clip
      )}
      {onFiles && (
        <input
          ref={pickRef}
          type="file"
          multiple
          hidden
          aria-hidden="true"
          tabIndex={-1}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (files.length) onFiles(files);
          }}
        />
      )}
      <div className="term" ref={wrapRef} role="group" aria-label={m.terminal(title)}>
        <div ref={hostRef} className="termhost" />
      </div>
      {conn === 'reconnecting' && <span className="tpill">{m.reconnecting}</span>}
      {conn === 'failed' && (
        <div className="tfail" role="alert">
          <p>{m.terminalFailed}</p>
          <button type="button" className="btn sm" onClick={() => retryRef.current()}>
            {m.retry}
          </button>
        </div>
      )}
      {conn === 'exited' && <span className="tpill end">{m.sessionEnded}</span>}
      {dropping && (
        <div className="tdrop" aria-hidden="true">
          <Upload size={22} />
          {m.dropHere}
        </div>
      )}
      {overlay}
    </div>
  );
}
