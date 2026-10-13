import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, LoaderCircle, Mic } from 'lucide-react';
import { api, ApiError } from '../api';
import { cx } from '../format';
import { m } from '../messages';

// Drafts survive switching cards (memory) and a reload (sessionStorage, best effort).
const drafts = new Map<string, string>();
const KEY = 'forja.draft.';
function loadDraft(id: string): string {
  if (drafts.has(id)) return drafts.get(id)!;
  try {
    return sessionStorage.getItem(KEY + id) ?? '';
  } catch {
    return '';
  }
}
function saveDraft(id: string, text: string) {
  drafts.set(id, text);
  try {
    if (text) sessionStorage.setItem(KEY + id, text);
    else sessionStorage.removeItem(KEY + id);
  } catch {
    /* private mode or quota: the in-memory copy is enough */
  }
}

function pickMime(): string | undefined {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  return types.find((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(t));
}

type Rec = 'idle' | 'recording' | 'transcribing';

export function Composer({ cardId, title, touch, toast }: { cardId: string; title: string; touch: boolean; toast: (t: string) => void }) {
  const [text, setTextState] = useState(() => loadDraft(cardId));
  const [rec, setRec] = useState<Rec>('idle');
  const box = useRef<HTMLTextAreaElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const alive = useRef(true);

  const setText = (next: string | ((t: string) => string)) =>
    setTextState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      saveDraft(cardId, value);
      return value;
    });

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [text]);

  // Touch keyboards cover the bottom of the page: once the visible height shrinks, bring the
  // composer into it and keep the last rows of the terminal right above the dock.
  const reveal = () => {
    const el = box.current;
    if (!el || document.activeElement !== el) return;
    el.scrollIntoView({ block: 'nearest' });
    const open = el.closest('.open');
    const dock = el.closest('.dock');
    const term = open?.querySelector('.termbox');
    if (!open || !dock || !term) return;
    const covered = term.getBoundingClientRect().bottom - dock.getBoundingClientRect().top;
    if (covered > 0) open.scrollTop += covered;
  };
  useEffect(() => {
    const vv = window.visualViewport;
    if (!touch || !vv) return;
    // After the app resized itself to the new visible height (store.useVisibleHeight).
    const later = () => requestAnimationFrame(reveal);
    vv.addEventListener('resize', later);
    return () => vv.removeEventListener('resize', later);
  }, [touch]);

  const stopTracks = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const r = recorder.current;
      if (r && r.state !== 'inactive') {
        r.onstop = null;
        r.stop();
      }
      stopTracks();
    };
  }, []);

  const send = async () => {
    const value = text.trim();
    if (!value) return;
    setText('');
    box.current?.focus();
    try {
      await api.send(cardId, value);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setText((now) => (now ? now : value));
      toast(m.sendFailed);
    }
  };

  const startDictation = async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast(m.micUnsupported);
      return;
    }
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!alive.current) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current = media;
      const mime = pickMime();
      const r = new MediaRecorder(media, mime ? { mimeType: mime } : undefined);
      const chunks: Blob[] = [];
      r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      r.onerror = () => {
        stopTracks();
        setRec('idle');
        toast(m.transcribeFailed);
      };
      r.onstop = async () => {
        stopTracks();
        const blob = new Blob(chunks, { type: r.mimeType || mime || 'audio/webm' });
        if (!blob.size) {
          setRec('idle');
          toast(m.micEmpty);
          return;
        }
        setRec('transcribing');
        try {
          const { text: heard } = await api.transcribe(blob);
          if (!alive.current) return;
          const clean = (heard || '').trim();
          if (clean) setText((now) => (now.trim() ? `${now.replace(/\s+$/, '')} ${clean}` : clean));
          toast(clean ? m.transcribed : m.micEmpty);
        } catch (err) {
          if (alive.current && !(err instanceof ApiError && err.status === 401)) toast(m.transcribeFailed);
        } finally {
          if (alive.current) {
            setRec('idle');
            box.current?.focus();
          }
        }
      };
      recorder.current = r;
      r.start();
      setRec('recording');
    } catch (err) {
      stopTracks();
      setRec('idle');
      const name = (err as DOMException | undefined)?.name;
      toast(name === 'NotAllowedError' || name === 'SecurityError' ? m.micDenied : name === 'NotFoundError' || name === 'OverconstrainedError' ? m.micMissing : m.micUnsupported);
    }
  };

  const onMic = () => {
    if (rec === 'idle') void startDictation();
    else if (rec === 'recording' && recorder.current?.state === 'recording') recorder.current.stop();
  };

  return (
    <div className="send">
      <div className="cbox" onClick={(e) => e.target === e.currentTarget && box.current?.focus()}>
        <textarea
          ref={box}
          rows={1}
          value={text}
          placeholder={m.writeTo(title)}
          aria-label={m.writeTo(title)}
          enterKeyHint={touch ? 'enter' : 'send'}
          onChange={(e) => setText(e.target.value)}
          onFocus={touch ? reveal : undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="cbar">
          {rec === 'recording' ? (
            <span className="recl">
              <i>
                <b />
                <b />
                <b />
                <b />
              </i>
              {m.listening}
            </span>
          ) : rec === 'transcribing' ? (
            <span className="recl busy">{m.transcribing}</span>
          ) : (
            <span className="hint">{m.sendHint}</span>
          )}
          <span className="sp" />
          <button
            type="button"
            className={cx('mic', rec === 'recording' && 'on')}
            title={rec === 'recording' ? m.stopDictation : m.dictate}
            aria-label={rec === 'recording' ? m.stopDictation : m.dictate}
            aria-pressed={rec === 'recording'}
            disabled={rec === 'transcribing'}
            onClick={onMic}
          >
            {rec === 'transcribing' ? <LoaderCircle size={18} className="spin" /> : <Mic size={18} />}
          </button>
          <button type="button" className="sendb" title={m.send} aria-label={m.send} disabled={!text.trim()} onClick={() => void send()}>
            <ArrowUp size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}
