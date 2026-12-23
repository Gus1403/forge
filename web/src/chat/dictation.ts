// Dictation (docs/ref-api.md "Dictation"): the microphone goes through Web Audio, the same graph the waveform reads, and
// what it hears is kept as 16 kHz mono PCM, sent as audio/wav to POST /api/dictation, at most 5 minutes. What the waveform
// shows is exactly what is sent: no browser encoder in between (WebKit's MediaRecorder handed over silent audio while the
// live level moved). A recording with no sound at all is never uploaded: the person is told the microphone sent nothing.
// The text comes back to the box that started it, at the caret; it never sends anything by itself.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';

export const DICTATION_MAX_S = 300;
export const DICTATION_WARN_S = 270;
/** The rate the recording is kept at: speech needs no more, and 5 minutes stay under 10 MB. */
export const DICTATION_RATE = 16000;
/** Below this peak (about -70 dBFS) the microphone sent no sound: a muted, wrong or blocked input. */
export const DICTATION_SILENT_PEAK = 0.0003;

type AudioContextCtor = typeof AudioContext;
const audioContextCtor = (): AudioContextCtor | null =>
  typeof window === 'undefined' ? null : ((window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext) || null);

/** True when this browser can capture the microphone through Web Audio. */
export function canRecord(): boolean {
  const Ctx = audioContextCtor();
  return !!Ctx && !!navigator.mediaDevices?.getUserMedia && typeof Ctx.prototype.createScriptProcessor === 'function';
}

/** Mono float samples at `from` Hz → `to` Hz by averaging (a low-pass that is enough for speech). */
export function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    out[i] = b > a ? sum / (b - a) : input[a] ?? 0;
  }
  return out;
}

/** 16-bit PCM WAV of mono float samples. */
export function encodeWav(samples: Float32Array, rate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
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
  return !!ready && canRecord();
}

export type DictPhase = 'idle' | 'recording' | 'transcribing';
export interface Dictation {
  phase: DictPhase;
  /** From the press (the browser may still be asking for the microphone) until its text is in. */
  on: () => boolean;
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

interface Take {
  ctx: AudioContext;
  stream: MediaStream | null;
  processor: ScriptProcessorNode | null;
  chunks: Float32Array[];
  frames: number;
  peak: number;
  timer: number;
  keep: boolean;
  done: boolean;
}

export function useDictation(prompt: string, onText: (text: string) => void): Dictation {
  const [phase, setPhase] = useState<DictPhase>('idle');
  const [seconds, setSeconds] = useState(0);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Take | null>(null);
  const text = useRef(onText);
  text.current = onText;
  const hint = useRef(prompt);
  hint.current = prompt;

  const release = useCallback((r: Take) => {
    window.clearInterval(r.timer);
    if (r.processor) r.processor.onaudioprocess = null;
    for (const track of r.stream?.getTracks() ?? []) track.stop();
    void r.ctx.close().catch(() => undefined);
    setAnalyser(null);
  }, []);

  const stop = useCallback(
    (keep: boolean) => {
      const r = rec.current;
      if (!r || r.done) return;
      r.done = true;
      r.keep = keep;
      rec.current = null;
      release(r);
      if (!keep) return setPhase('idle');
      const took = r.frames / r.ctx.sampleRate;
      if (!r.frames || r.peak < DICTATION_SILENT_PEAK) {
        setPhase('idle');
        return setError('silent');
      }
      const all = new Float32Array(r.frames);
      let at = 0;
      for (const chunk of r.chunks) {
        all.set(chunk, at);
        at += chunk.length;
      }
      const wav = encodeWav(resample(all, r.ctx.sampleRate, DICTATION_RATE), DICTATION_RATE);
      setPhase('transcribing');
      api.dictate(wav, took, hint.current, 20 * Math.log10(r.peak)).then(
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
    },
    [release],
  );
  const finish = useCallback(() => stop(true), [stop]);
  const cancel = useCallback(() => stop(false), [stop]);

  const start = useCallback(() => {
    const Ctx = audioContextCtor();
    if (!Ctx || rec.current || !canRecord()) return;
    setError(null);
    setSeconds(0);
    // created and resumed inside the click: WebKit keeps a context made later suspended, and a suspended graph hears nothing
    let ctx: AudioContext;
    try {
      ctx = new Ctx();
    } catch {
      return setError('failed');
    }
    void ctx.resume().catch(() => undefined);
    const r: Take = { ctx, stream: null, processor: null, chunks: [], frames: 0, peak: 0, timer: 0, keep: false, done: false };
    rec.current = r;
    void (async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
      } catch (err) {
        const name = (err as Error | undefined)?.name;
        rec.current = null;
        r.done = true;
        void ctx.close().catch(() => undefined);
        return setError(name === 'NotFoundError' || name === 'OverconstrainedError' ? 'nomic' : name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed');
      }
      r.stream = stream;
      if (r.done) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      try {
        if (ctx.state !== 'running') await ctx.resume();
        const source = ctx.createMediaStreamSource(stream);
        const node = ctx.createAnalyser();
        node.fftSize = 512;
        source.connect(node);
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        const mute = ctx.createGain();
        mute.gain.value = 0;
        source.connect(processor);
        processor.connect(mute);
        mute.connect(ctx.destination);
        processor.onaudioprocess = (e) => {
          if (r.done) return;
          const input = e.inputBuffer.getChannelData(0);
          const copy = new Float32Array(input);
          for (let i = 0; i < copy.length; i++) {
            const v = Math.abs(copy[i]);
            if (v > r.peak) r.peak = v;
          }
          r.chunks.push(copy);
          r.frames += copy.length;
        };
        r.processor = processor;
        setAnalyser(node);
      } catch {
        rec.current = null;
        r.done = true;
        release(r);
        return setError('failed');
      }
      const startedAt = performance.now();
      r.timer = window.setInterval(() => {
        const s = (performance.now() - startedAt) / 1000;
        setSeconds(Math.floor(s));
        if (s >= DICTATION_MAX_S) stop(true);
      }, 250);
      setPhase('recording');
    })();
  }, [release, stop]);

  // leaving the thread while recording drops the recording
  useEffect(
    () => () => {
      const r = rec.current;
      if (!r) return;
      r.done = true;
      rec.current = null;
      release(r);
    },
    [release],
  );

  return { phase, on: () => phase !== 'idle' || !!rec.current, seconds, analyser, error, start, cancel, finish, clearError: useCallback(() => setError(null), []) };
}

/** "0:07", "4:31". */
export const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
