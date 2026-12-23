// The composer (owner's GO 2026-11-12, the approved prototype): one rounded box for every place he writes to a session
// (a thread's Conversación, a new session, a thread that is still opening). Inside it: the attachments and long pastes
// as chips, the text (it grows to about ten lines, "@" mentions a thread,
// "/" offers the CLI's commands), and a bar with "+", the pills its owner gives it, the microphone and one round button
// that sends, or stops the turn while the box is empty and the session works. Enter sends (Shift+Enter is a new line);
// on a touch screen Enter is a new line and the button sends. What is written and not sent stays per thread.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Spinner } from '../components/Glyph';
import { ArrowUp, Check, FileText, Mic, Paperclip, Plus, SquareTerminal, X } from 'lucide-react';
import { cx, cardName } from '../format';
import { m } from '../messages';
import { pastedName } from '../paste';
import { holdReload } from '../fresh';
import { kept as keptText } from '../kept';
import { UploadBar, type UploadProgress } from '../components/UploadBar';
import { Glyph } from '../components/Glyph';
import { statusOf } from '../format';
import { isHiddenQuestion } from '../store';
import { SlashMenu } from './Controls';
import { Menu } from './Menu';
import { matchSlash, type Slash } from './slash';
import { rankSkills, skillToken, useSkills } from './skills';
import type { Skill } from './types';
import { clock, DICTATION_WARN_S, useDictation, useDictationReady } from './dictation';
import { expandMentions, mentionAt, mentionCandidates, useThreads, type Mention } from './mention';

const t = m.chat;

/** Round 4: `replaceDraft` empties the terminal's box first, only on the owner's own click. */
export interface SendOpts {
  replaceDraft?: boolean;
}

export interface Attachment {
  key: string;
  file: File;
  /** An image's thumbnail (object URL). */
  url?: string;
}
let attachSeq = 0;
export const nextKey = (p: string) => `${p}${++attachSeq}`;
export const attach = (file: File): Attachment => ({ key: nextKey('f'), file, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined });
export const named = (list: File[]) => {
  const at = new Date();
  return list.map((f, i) => pastedName(f, i, at));
};

/** A paste this long becomes a chip ("Texto pegado · N líneas") whose text goes with the message. */
const PASTE_LINES = 15;
const PASTE_CHARS = 1200;
const isLong = (text: string) => text.split('\n').length > PASTE_LINES || text.length > PASTE_CHARS;
interface Paste {
  key: string;
  text: string;
  lines: number;
}

/** What is written and not sent, per card: in memory, and kept (src/kept.ts) so a reload or a restart of the browser or
 * the app keeps it. A send clears it. */
const drafts = new Map<string, string>();
const draftKey = (cardId: string) => `forja.draft.${cardId}`;
export const draft = {
  get: (cardId: string): string => drafts.get(cardId) ?? keptText.get(draftKey(cardId)) ?? '',
  set: (cardId: string, text: string) => {
    drafts.set(cardId, text);
    keptText.set(draftKey(cardId), text);
  },
};

/** The threads chosen with "@" in each card's draft (their names stay plain text in the box). */
const mentionsOf = new Map<string, Mention[]>();

/** Where the keys belong to what has the focus: a text field (the terminal's included), a menu or a dialog. */
export const ownsKeys = (el: EventTarget | null) => el instanceof Element && !!el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"]');
// Option on a Mac and AltGr elsewhere type characters (accents, @), they are not shortcuts
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** A key that types text: one character (or a dead key, the first half of an accent), with no shortcut modifier. */
function typesText(e: KeyboardEvent): boolean {
  if (e.isComposing || e.key === 'Process' || e.metaKey) return false;
  const altGr = e.getModifierState?.('AltGraph');
  if (!altGr && (e.ctrlKey || (e.altKey && !MAC))) return false;
  return [...e.key].length === 1 || e.key === 'Dead';
}

export interface ComposerProps {
  cardId: string;
  name: string;
  active: boolean;
  touch: boolean;
  files: Attachment[];
  setFiles: (fn: (f: Attachment[]) => Attachment[]) => void;
  disabled: boolean;
  /** A dialog on the session's screen: the box is closed and says why. */
  blocked: string | null;
  onTerminal: () => void;
  /** The session works: the box says what it writes waits, and an empty box's button stops the turn (`onStop`). */
  working: boolean;
  onStop?: () => void;
  /** The pills (model, permissions, context, tasks), or a new session's folder and model. */
  controls?: React.ReactNode;
  /** Attached to the box's top as one piece: the pinned question, the usage wall, the terminal's draft. */
  above?: React.ReactNode;
  placeholder?: string;
  slashes: boolean;
  /** The card whose skills the "/" menu lists (a session's thread; none for a new session). */
  skillsCard?: string | null;
  /** What opens it: "/" (and "$" on a Codex card, its own form). */
  skillMarks?: string;
  onSend: (text: string, opts?: SendOpts) => boolean;
  onPicker: () => void;
  restore: { text: string; seq: number } | null;
  /** He changed what the box holds (its text, a file or a paste): not called when a failed send gives its text back. */
  onEdit?: () => void;
  /** Whether the box holds nothing now (no text, file or paste, and he is not dictating into it). */
  emptyRef?: React.MutableRefObject<boolean>;
  sendRef?: React.MutableRefObject<((opts?: SendOpts) => void) | null>;
  uploading: UploadProgress | null;
  onCancelUpload: () => void;
  /** "+" menu items besides Adjuntar and Mencionar (Guardar como nota). */
  plus?: { label: string; act: string; run: (text: string) => boolean | void }[];
}

export function Composer(p: ComposerProps) {
  const { cardId, name, files, setFiles, disabled, blocked, onTerminal, working, controls, above, slashes, onSend, onPicker, restore, active, touch, uploading, onCancelUpload, sendRef, plus } = p;
  const [text, setText] = useState(() => draft.get(cardId));
  const edited = useRef(p.onEdit);
  edited.current = p.onEdit;
  useEffect(() => draft.set(cardId, text), [cardId, text]);
  const [pastes, setPastes] = useState<Paste[]>([]);
  // attachments, long pastes and an upload live only in this page: a reload into a new build waits until they are sent
  const holdKey = `composer:${useId()}`;
  useEffect(() => holdReload(holdKey, files.length > 0 || pastes.length > 0 || !!uploading), [holdKey, files.length, pastes.length, uploading]);
  useEffect(() => () => holdReload(holdKey, false), [holdKey]);
  const [mentions, setMentionsState] = useState<Mention[]>(() => mentionsOf.get(cardId) ?? []);
  const setMentions = (fn: (x: Mention[]) => Mention[]) =>
    setMentionsState((x) => {
      const next = fn(x);
      mentionsOf.set(cardId, next);
      return next;
    });
  // a send that failed gives its text back (ahead of anything typed since)
  useEffect(() => {
    if (restore) setText((now) => (now.trim() ? `${restore.text}\n${now}` : restore.text));
  }, [restore]);
  const [pick, setPick] = useState(0);
  const [slashOff, setSlashOff] = useState(false);
  const [caret, setCaret] = useState(0);
  const [mentionOff, setMentionOff] = useState<number | null>(null);
  // the "/" menu's skills: Esc closes it for that token (where its "/" is) until the token goes away
  const [skillOff, setSkillOff] = useState<number | null>(null);
  const menuId = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const plusWrap = useRef<HTMLSpanElement>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const nextCaret = useRef<number | null>(null);

  /** The focus in the box with the caret at the end of what it holds. */
  const focusEnd = useCallback(() => {
    const el = box.current;
    if (!el || el.disabled) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // The conversation shown (the card opened on it, or back from the terminal): the box has the focus, except on a
  // touch screen (it would pop the keyboard) or while another text field or a menu has it
  useEffect(() => {
    if (active && !touch && !blocked && !ownsKeys(document.activeElement)) focusEnd();
  }, [active, touch, blocked, focusEnd]);
  const addPaste = useCallback((words: string) => {
    setPastes((x) => [...x, { key: nextKey('p'), text: words, lines: words.split('\n').length }]);
    edited.current?.();
  }, []);
  // Like Slack: what is typed anywhere on the page goes here. The focus moves on the keydown, so the browser puts
  // the key's own text (the first one, an accent, everything typed fast) in the box. Text fields, the terminal,
  // menus and dialogs keep their keys; Esc, arrows, Tab and shortcuts are not text. Space stays a button's own.
  // A paste goes here too: Cmd/Ctrl+V moves the focus first (the box's own paste then runs), and a paste that
  // still lands on the page (the Edit menu) is put in by hand, its files through the same naming.
  useEffect(() => {
    if (!active || blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || ownsKeys(e.target)) return;
      const paste = (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'v';
      if (paste || (typesText(e) && (e.key !== ' ' || e.target === document.body))) focusEnd();
    };
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || ownsKeys(e.target) || !e.clipboardData) return;
      const pasted = Array.from(e.clipboardData.files);
      const words = pasted.length ? '' : e.clipboardData.getData('text/plain');
      if (!pasted.length && !words) return;
      e.preventDefault();
      edited.current?.();
      if (pasted.length) setFiles((f) => [...f, ...named(pasted).map(attach)]);
      else if (isLong(words)) addPaste(words);
      else setText((now) => now + words);
      requestAnimationFrame(focusEnd);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('paste', onPaste);
    };
  }, [active, blocked, setFiles, focusEnd, addPaste]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 246)}px`;
    if (nextCaret.current !== null) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(nextCaret.current, nextCaret.current);
      setCaret(nextCaret.current);
      nextCaret.current = null;
    }
    if (mirror.current) mirror.current.scrollTop = el.scrollTop;
  }, [text]);

  // dictation: the text goes in at the caret (where it was when he started), never sent by itself
  const ready = useDictationReady();
  const dictAt = useRef<{ start: number; end: number } | null>(null);
  const dict = useDictation(name, (said) => {
    edited.current?.();
    setText((now) => {
      const at = dictAt.current ?? { start: now.length, end: now.length };
      const before = now.slice(0, Math.min(at.start, now.length));
      const after = now.slice(Math.min(at.end, now.length));
      const lead = before && !/\s$/.test(before) ? ' ' : '';
      const tail = after && !/^\s/.test(after) ? ' ' : '';
      nextCaret.current = before.length + lead.length + said.length;
      return `${before}${lead}${said}${tail}${after}`;
    });
  });
  const startDictation = () => {
    const el = box.current;
    dictAt.current = el ? { start: el.selectionStart ?? text.length, end: el.selectionEnd ?? text.length } : null;
    dict.start();
    if (p.emptyRef && dict.on()) p.emptyRef.current = false;
  };

  const slash = slashOff || !slashes ? [] : matchSlash(text);
  const { skills, refresh: refreshSkills } = useSkills(p.skillsCard ?? null);
  const token = p.skillsCard ? skillToken(text, caret, p.skillMarks) : null;
  const tokenOpen = !!token && skillOff !== token.start;
  const skillHits = useMemo(() => (tokenOpen && token ? rankSkills(skills, token.query) : []), [tokenOpen, token?.query, skills]);
  // no "/token" any more (sent, emptied, typed past): the next one opens the menu again
  useEffect(() => {
    if (!token && skillOff !== null) setSkillOff(null);
  }, [!!token]);
  // the menu opened: the list is read again in the background (the last one shows meanwhile)
  useEffect(() => {
    if (tokenOpen) refreshSkills();
  }, [tokenOpen, refreshSkills]);
  const rows = skillHits.length + slash.length;
  const sel = rows ? Math.min(pick, rows - 1) : 0;
  const threads = useThreads();
  const at = mentionAt(text, caret);
  const mentionOpen = !!at && mentionOff !== at.start && !rows;
  const found = mentionOpen ? mentionCandidates(threads.cards, threads.boards, at.query, cardId) : [];
  const add = (list: File[]) => {
    if (blocked || !list.length) return;
    edited.current?.();
    setFiles((f) => [...f, ...list.map(attach)]);
  };
  const remove = (a: Attachment) => {
    if (a.url) URL.revokeObjectURL(a.url);
    edited.current?.();
    setFiles((f) => f.filter((x) => x !== a));
  };
  const has = !!text.trim() || files.length > 0 || pastes.length > 0;
  if (p.emptyRef) p.emptyRef.current = !has && !dict.on();
  const stopping = working && !has && !!p.onStop;
  const send = (opts?: SendOpts) => {
    if (disabled || blocked || !has) return;
    const words = expandMentions(text.trim(), mentions);
    const full = [words, ...pastes.map((x) => x.text)].filter(Boolean).join('\n\n');
    if (!onSend(full, opts)) return;
    setText('');
    setPastes([]);
    setMentions(() => []);
    // sent with the button: the focus comes back to the box (Enter never left it)
    if (!touch) box.current?.focus();
  };
  if (sendRef) sendRef.current = send;
  const choose = (s: Slash) => {
    if (s.picker) {
      setText('');
      onPicker();
      return;
    }
    setText(s.arg ? `${s.cmd} ` : s.cmd);
    setSlashOff(!s.arg);
    box.current?.focus();
  };
  const chooseSkill = (sk: Skill) => {
    if (!token) return;
    const before = text.slice(0, token.start);
    const after = text.slice(token.end).replace(/^\s/, '');
    nextCaret.current = before.length + sk.insert.length + 1;
    setText(`${before}${sk.insert} ${after}`);
    setPick(0);
  };
  const chooseMention = (c: (typeof found)[number]['card']) => {
    if (!at) return;
    const label = cardName(c);
    const before = text.slice(0, at.start);
    const after = text.slice(caret).replace(/^[^\s@]*/, '');
    nextCaret.current = before.length + label.length + 2;
    setText(`${before}@${label} ${after.replace(/^\s/, '')}`);
    setMentions((x) => [...x.filter((y) => y.name !== label), { name: label, id: c.id }]);
    setPick(0);
  };
  const startMention = () => {
    const el = box.current;
    const s = el?.selectionStart ?? text.length;
    const lead = s > 0 && !/\s/.test(text[s - 1]) ? ' ' : '';
    nextCaret.current = s + lead.length + 1;
    setMentionOff(null);
    setText(`${text.slice(0, s)}${lead}@${text.slice(s)}`);
  };
  const shownMentions = mentions.filter((x) => text.includes(`@${x.name}`));
  const recording = dict.phase === 'recording';
  const placeholder = working && !p.placeholder ? t.placeholderQueue : (p.placeholder ?? t.placeholder(name));
  const plusItems = [
    { act: 'attach', label: t.attachFiles, icon: <Paperclip size={16} aria-hidden="true" />, run: () => picker.current?.click() },
    ...(plus ?? []).map((x) => ({ act: x.act, label: x.label, icon: <FileText size={16} aria-hidden="true" />, run: () => x.run(text) })),
    { act: 'mention', label: t.mention, icon: <span className="at" aria-hidden="true">@</span>, run: startMention },
  ];

  return (
    <div className={cx('cc', working && 'busy')}>
      <div className="ccdock">
        {uploading && <UploadBar progress={uploading} onCancel={onCancelUpload} />}
        {blocked && (
          <div className="cblock" role="note">
            <span>{blocked}</span>
            <button className="btn quiet sm" onClick={onTerminal}>
              <SquareTerminal size={14} />
              {t.permTerminal}
            </button>
          </div>
        )}
        {above && <div className="cabove">{above}</div>}
        <div className={cx('ccb', blocked && 'off', recording && 'rec')}>
          {rows > 0 && <SlashMenu id={menuId} skills={skillHits} cmds={slash} query={token?.query ?? ''} index={sel} onPickSkill={chooseSkill} onPick={choose} onHover={setPick} />}
          {mentionOpen && (
            <ul className="cslash cment" role="listbox" aria-label={t.mentionLabel}>
              {found.length ? (
                found.map(({ card: c, folder }, i) => (
                  <li key={c.id} role="option" data-id={c.id} aria-selected={i === Math.min(pick, found.length - 1)} onPointerDown={(e) => (e.preventDefault(), chooseMention(c))} onPointerEnter={() => setPick(i)}>
                    <span className="g">
                      <Glyph status={statusOf(c, isHiddenQuestion)} />
                    </span>
                    <span className="c">{cardName(c)}</span>
                    <span className="d">{folder}</span>
                  </li>
                ))
              ) : (
                <li className="none" aria-disabled="true">
                  {t.mentionNone}
                </li>
              )}
            </ul>
          )}
          {(files.length > 0 || pastes.length > 0) && (
            <div className="ccth">
              {files.map((a) => (
                <span key={a.key} className={cx('th', !a.url && 'doc')} title={a.file.name}>
                  {a.url ? <img src={a.url} alt={a.file.name} /> : <FileText size={16} aria-hidden="true" />}
                  <span className="dn">{a.file.name}</span>
                  <button aria-label={t.removeFile(a.file.name)} onClick={() => remove(a)}>
                    <X size={13} />
                  </button>
                </span>
              ))}
              {pastes.map((x) => (
                <span key={x.key} className="th doc paste" title={x.text.slice(0, 200)}>
                  <FileText size={16} aria-hidden="true" />
                  <span className="dn">{t.pastedChip(x.lines)}</span>
                  <button aria-label={t.removePaste} onClick={() => (edited.current?.(), setPastes((list) => list.filter((y) => y !== x)))}>
                    <X size={13} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {(dict.phase === 'transcribing' || dict.error) && (
            <div className={cx('cdst', dict.error && 'err')} role={dict.error ? 'alert' : 'status'}>
              {dict.error ? (
                <>
                  <span>{t.dictErr[dict.error] ?? t.dictErr.failed}</span>
                  <button className="cqx" aria-label={m.close} onClick={dict.clearError}>
                    <X size={14} />
                  </button>
                </>
              ) : (
                <>
                  <Spinner size={14} />
                  <span>{t.transcribing}</span>
                </>
              )}
            </div>
          )}
          {recording && (
            <div className="cdict">
              <button className="rb" aria-label={t.dictCancel} title={t.dictCancel} onClick={dict.cancel}>
                <X size={16} strokeWidth={2.2} />
              </button>
              <Wave analyser={dict.analyser} />
              <time className={cx(dict.seconds >= DICTATION_WARN_S && 'warn')}>{clock(dict.seconds)}</time>
              <button className="rb ok" aria-label={t.dictDone} title={t.dictDone} onClick={dict.finish}>
                <Check size={17} strokeWidth={2.4} />
              </button>
            </div>
          )}
          <div className="cct" hidden={recording}>
            {shownMentions.length > 0 && (
              <div ref={mirror} className="ccmirror" aria-hidden="true">
                {marked(text, shownMentions)}
              </div>
            )}
            <textarea
              ref={box}
              rows={1}
              value={text}
              disabled={!!blocked || disabled}
              placeholder={placeholder}
              aria-label={t.placeholder(name)}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={rows > 0}
              aria-controls={rows > 0 ? menuId : undefined}
              aria-activedescendant={rows > 0 ? `${menuId}-${sel}` : undefined}
              enterKeyHint={touch ? 'enter' : 'send'}
              onScroll={(e) => mirror.current && (mirror.current.scrollTop = e.currentTarget.scrollTop)}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
              onChange={(e) => {
                edited.current?.();
                setText(e.target.value);
                setCaret(e.target.selectionStart ?? e.target.value.length);
                setPick(0);
                if (dict.error) dict.clearError();
                if (!e.target.value.startsWith('/')) setSlashOff(false);
              }}
              onPaste={(e) => {
                const pasted = Array.from(e.clipboardData?.files ?? []);
                if (blocked) return;
                if (pasted.length) {
                  e.preventDefault();
                  add(named(pasted));
                  return;
                }
                const words = e.clipboardData?.getData('text/plain') ?? '';
                if (isLong(words)) {
                  e.preventDefault();
                  addPaste(words);
                }
              }}
              onKeyDown={(e) => {
                const list = rows ? rows : mentionOpen ? found.length : 0;
                if (list) {
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    setPick((i) => (Math.min(i, list - 1) + (e.key === 'ArrowDown' ? 1 : list - 1)) % list);
                    return;
                  }
                  if (rows && !e.nativeEvent.isComposing && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                    if (sel < skillHits.length) {
                      e.preventDefault();
                      chooseSkill(skillHits[sel]);
                      return;
                    }
                    // a command already typed whole: Enter sends it (as before)
                    const cmd = slash[sel - skillHits.length];
                    if (e.key === 'Tab' || cmd.cmd !== text) {
                      e.preventDefault();
                      choose(cmd);
                      return;
                    }
                  }
                  if (mentionOpen && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                    e.preventDefault();
                    chooseMention(found[Math.min(pick, found.length - 1)].card);
                    return;
                  }
                }
                if (e.key === 'Escape' && (rows || mentionOpen)) {
                  e.preventDefault();
                  if (rows) {
                    if (slash.length) setSlashOff(true);
                    if (token) setSkillOff(token.start);
                  }
                  else if (at) setMentionOff(at.start);
                  return;
                }
                // like Slack: Esc with something written leaves the box and keeps it; the next Esc closes the card
                if (e.key === 'Escape' && text.trim() && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.currentTarget.blur();
                  return;
                }
                // on a touch screen Enter is a new line: the round button sends
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !touch) {
                  e.preventDefault();
                  send();
                }
              }}
            />
          </div>
          <div className="ccf" hidden={recording}>
            <span className="cchip-w" ref={plusWrap}>
              <button className="cci plus" aria-haspopup="menu" aria-expanded={plusOpen} aria-label={t.plus} title={t.plus} disabled={!!blocked} onClick={() => setPlusOpen((o) => !o)}>
                <Plus size={20} />
              </button>
              {plusOpen && (
                <Menu label={t.plus} onClose={() => setPlusOpen(false)} anchor={plusWrap} className="cplus">
                  {plusItems.map((it) => (
                    <button key={it.act} role="menuitem" data-act={it.act} onClick={() => (setPlusOpen(false), it.run())}>
                      {it.icon}
                      <span>{it.label}</span>
                    </button>
                  ))}
                </Menu>
              )}
            </span>
            {controls}
            <span className="sp" />
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-hidden="true"
              tabIndex={-1}
              onChange={(e) => {
                const list = Array.from(e.target.files ?? []);
                e.target.value = '';
                add(list);
              }}
            />
            {ready && (
              <button className="cci mic" aria-label={t.dictate} title={t.dictate} disabled={!!blocked || disabled || dict.phase !== 'idle'} onClick={startDictation}>
                <Mic size={19} />
              </button>
            )}
            <button
              className={cx('ccs', stopping && 'cstop')}
              aria-label={stopping ? t.interrupt : working ? t.sendQueue : m.send}
              title={stopping ? t.interrupt : working ? t.sendQueue : m.send}
              disabled={stopping ? false : disabled || !!blocked || !has}
              onClick={() => (stopping ? p.onStop?.() : send())}
            >
              {stopping ? <span className="sq" aria-hidden="true" /> : <ArrowUp size={18} strokeWidth={2.4} />}
            </button>
          </div>
        </div>
        {!touch && <div className="cchint">{t.composerHint}</div>}
      </div>
    </div>
  );
}

/** The box's text drawn behind it with each chosen "@name" as a chip (the text itself stays the textarea's). */
function marked(text: string, mentions: Mention[]): React.ReactNode[] {
  const tokens = mentions.map((x) => `@${x.name}`).sort((a, b) => b.length - a.length);
  const out: React.ReactNode[] = [];
  let rest = text;
  let k = 0;
  while (rest) {
    let best = -1;
    let tok = '';
    for (const x of tokens) {
      const i = rest.indexOf(x);
      if (i >= 0 && (best < 0 || i < best)) {
        best = i;
        tok = x;
      }
    }
    if (best < 0) {
      out.push(rest);
      break;
    }
    if (best) out.push(rest.slice(0, best));
    out.push(
      <mark key={k++} className="mtok">
        {tok}
      </mark>,
    );
    rest = rest.slice(best + tok.length);
  }
  // a trailing new line needs a character to take its height
  out.push('​');
  return out;
}

/** The microphone's level as it records: bars that rise with the voice, newest on the right. */
function Wave({ analyser }: { analyser: AnalyserNode | null }) {
  const ref = useRef<HTMLDivElement>(null);
  // as many bars as fit the row (3 px each, 3 px apart)
  const [count, setCount] = useState(48);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => setCount(Math.max(12, Math.floor((el.clientWidth + 3) / 6)));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el || !analyser) return;
    const bars = [...el.children] as HTMLElement[];
    const levels = new Array<number>(bars.length).fill(0);
    const data = new Uint8Array(analyser.fftSize);
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 70) return;
      last = now;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += ((v - 128) / 128) ** 2;
      const rms = Math.sqrt(sum / data.length);
      levels.shift();
      levels.push(Math.min(1, Math.sqrt(rms) * 1.6));
      for (let i = 0; i < bars.length; i++) bars[i].style.height = `${4 + Math.round(levels[i] * 26)}px`;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [analyser, count]);
  return (
    <div className={cx('wave', !analyser && 'idle')} ref={ref} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <i key={i} style={{ animationDelay: `${-(i % 9) * 0.11}s` }} />
      ))}
    </div>
  );
}
