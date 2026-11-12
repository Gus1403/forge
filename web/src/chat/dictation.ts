// Dictation (docs/ref-api.md "Dictation"): the microphone records with MediaRecorder in a format the route takes
// (audio/webm on Chrome and Firefox, audio/mp4 on Safari), a live level from an AnalyserNode, at most 5 minutes; the
// audio goes to POST /api/dictation and its text comes back to the composer, which puts it at the caret. It never sends
// anything by itself. The microphone shows only when the server says dictation is configured and this browser records.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';

export const DICTATION_MAX_S = 300;
export const DICTATION_WARN_S = 270;
/** The formats POST /api/dictation takes, in the order a browser is asked for them. */
const MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];

export function recordingMime(): string | null {
  if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) return null;
  for (const type of MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      /* an old isTypeSupported */
    }
  }
  return null;
}

// GET /api/health once per page load: { dictation: { configured } }
let configured: boolean | null = null;
let asking: Promise<void> | null = null;
const listeners = new Set<() => void>();
function ask() {
  asking ??= api.health().then(
    (h) => {
      configured = !!h?.dictation?.configured;
      for (const fn of listeners) fn();
    },
    () => {
      configured = false;
      for (const fn of listeners) fn();
    },
  );
}
/** True once the server said dictation is configured and this browser can record. */
export function useDictationReady(): boolean {
  const ready = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      ask();
      return () => listeners.delete(fn);
    },
    () => configured,
  );
  return !!ready && !!recordingMime();
}

export type DictPhase = 'idle' | 'recording' | 'transcribing';
export interface Dictation {
  phase: DictPhase;
  /** Seconds recorded so far. */
  seconds: number;
  /** The analyser of the live microphone while recording (the waveform reads it). */
  analyser: AnalyserNode | null;
  /** A plain-Spanish reason key (messages chat.dictErr) after a failure, until the next start. */
  error: string | null;
  start: () => void;
  cancel: () => void;
  finish: () => void;
  clearError: () => void;
}

export function useDictation(prompt: string, onText: (text: string) => void): Dictation {
  const [phase, setPhase] = useState<DictPhase>('idle');
  const [seconds, setSeconds] = useState(0);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<{ recorder: MediaRecorder; stream: MediaStream; ctx: AudioContext | null; chunks: Blob[]; startedAt: number; timer: number; keep: boolean; mime: string } | null>(null);
  const text = useRef(onText);
  text.current = onText;
  const hint = useRef(prompt);
  hint.current = prompt;

  const release = useCallback(() => {
    const r = rec.current;
    if (!r) return;
    window.clearInterval(r.timer);
    for (const track of r.stream.getTracks()) track.stop();
    void r.ctx?.close().catch(() => undefined);
    setAnalyser(null);
  }, []);

  const finish = useCallback(() => {
    const r = rec.current;
    if (!r || r.recorder.state === 'inactive') return;
    r.keep = true;
    r.recorder.stop();
  }, []);
  const cancel = useCallback(() => {
    const r = rec.current;
    if (!r) return;
    r.keep = false;
    if (r.recorder.state !== 'inactive') r.recorder.stop();
    else {
      release();
      rec.current = null;
      setPhase('idle');
    }
  }, [release]);

  const start = useCallback(() => {
    const mime = recordingMime();
    if (!mime || rec.current) return;
    setError(null);
    setSeconds(0);
    void (async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        const name = (err as Error | undefined)?.name;
        setError(name === 'NotFoundError' || name === 'OverconstrainedError' ? 'nomic' : name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed');
        return;
      }
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, { mimeType: mime });
      } catch {
        for (const track of stream.getTracks()) track.stop();
        setError('failed');
        return;
      }
      let ctx: AudioContext | null = null;
      try {
        ctx = new AudioContext();
        const node = ctx.createAnalyser();
        node.fftSize = 512;
        ctx.createMediaStreamSource(stream).connect(node);
        setAnalyser(node);
      } catch {
        ctx = null;
      }
      const r = { recorder, stream, ctx, chunks: [] as Blob[], startedAt: performance.now(), timer: 0, keep: false, mime };
      rec.current = r;
      recorder.ondataavailable = (e) => e.data.size && r.chunks.push(e.data);
      recorder.onstop = () => {
        const took = (performance.now() - r.startedAt) / 1000;
        release();
        rec.current = null;
        if (!r.keep) return setPhase('idle');
        const blob = new Blob(r.chunks, { type: (recorder.mimeType || r.mime).split(';')[0] });
        if (!blob.size) {
          setPhase('idle');
          return setError('empty');
        }
        setPhase('transcribing');
        api.dictate(blob, took, hint.current).then(
          (out) => {
            setPhase('idle');
            const said = (out?.text ?? '').trim();
            if (said) text.current(said);
            else setError('empty');
          },
          (err) => {
            setPhase('idle');
            const status = err instanceof ApiError ? err.status : 0;
            if (status === 401) return;
            setError(status === 503 ? 'off' : status === 413 ? 'long' : 'failed');
          },
        );
      };
      r.timer = window.setInterval(() => {
        const s = (performance.now() - r.startedAt) / 1000;
        setSeconds(Math.floor(s));
        if (s >= DICTATION_MAX_S) finish();
      }, 250);
      recorder.start(1000);
      setPhase('recording');
    })();
  }, [finish, release]);

  // leaving the thread while recording drops the recording
  useEffect(
    () => () => {
      const r = rec.current;
      if (!r) return;
      r.keep = false;
      if (r.recorder.state !== 'inactive') r.recorder.stop();
      release();
    },
    [release],
  );

  return { phase, seconds, analyser, error, start, cancel, finish, clearError: useCallback(() => setError(null), []) };
}

/** "0:07", "4:31". */
export const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
