import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { m } from '../messages';

const FONT = '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const MIN_FONT = 7;
const MAX_FONT = 14;
const PAD = 12;

type Conn = 'connecting' | 'open' | 'reconnecting' | 'exited';

/**
 * The real session terminal. The server owns the size ({"type":"size"}); this client only
 * mirrors it and scales the font so the columns fit. It never asks the remote window to resize.
 */
export function TerminalView({ cardId, touch }: { cardId: string; touch: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [conn, setConn] = useState<Conn>('connecting');

  useEffect(() => {
    const wrap = wrapRef.current!;
    const host = hostRef.current!;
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

    const fit = () => {
      if (!term) return;
      const avail = wrap.clientWidth - PAD * 2;
      const screen = host.querySelector<HTMLElement>('.xterm-screen');
      if (avail <= 0 || !screen || !screen.offsetWidth) return;
      // Largest half-pixel font size (7..14) at which every remote column fits the width.
      // At the minimum the container scrolls sideways instead.
      let fs = term.options.fontSize ?? 12;
      const set = (next: number) => {
        fs = next;
        if (term!.options.fontSize !== next) term!.options.fontSize = next;
      };
      set(Math.max(MIN_FONT, Math.min(MAX_FONT, Math.floor(((fs * avail) / screen.offsetWidth) * 2) / 2)));
      while (screen.offsetWidth > avail + 0.5 && fs > MIN_FONT) set(fs - 0.5);
      pin();
    };

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const sock = new WebSocket(`${proto}://${window.location.host}/ws/term?card=${encodeURIComponent(cardId)}`);
      sock.binaryType = 'arraybuffer';
      ws = sock;
      sock.onopen = () => {
        attempt = 0;
        term?.reset();
        setConn('open');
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
    const ro = new ResizeObserver(() => fit());

    // Measure with the real font: xterm caches the cell size it sees when it opens.
    const fontReady = document.fonts?.load ? Promise.race([document.fonts.load(`12px ${FONT}`), new Promise((r) => setTimeout(r, 1500))]) : Promise.resolve();
    void fontReady
      .catch(() => {})
      .then(() => {
        if (disposed) return;
        term = new Terminal({
          cols: size.cols,
          rows: size.rows,
          scrollback: 5000,
          fontFamily: FONT,
          fontSize: 12,
          lineHeight: 1.2,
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
        fit();
        connect();
      });

    return () => {
      disposed = true;
      window.clearTimeout(timer);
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
  }, [cardId, touch]);

  return (
    <div className="termbox">
      <div className="term" ref={wrapRef}>
        <div ref={hostRef} className="termhost" />
      </div>
      {conn === 'reconnecting' && <span className="tpill">{m.reconnecting}</span>}
      {conn === 'exited' && <span className="tpill end">{m.sessionEnded}</span>}
    </div>
  );
}
