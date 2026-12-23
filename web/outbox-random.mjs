// Random short sequences against src/chat/outbox.ts, the module that decides when a message he sent leaves its line: the
// real code, with a model of what the server received and of when the conversation shows it. Four rules: no line goes
// unless its message arrived or he dismissed it; no message is delivered twice unless he sent it as a new one; none that
// may have arrived is said not to have been sent; and once the conversation shows all there is, no line stays that should
// have gone. He writes in two tabs of one browser, each with its own memory and one storage, and what he writes includes
// a file's name as words and the same words on other lines; a session shows a message as the server cleans it.
// Known limit, not generated: a message just like his sent from another device.
//   node outbox-random.mjs [seed] [sequences]
import path from 'node:path';
import { queuedText } from '../shared/transcript.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
// (with a line break, an indentation or a tab each is another message, though the same words)
const TEXTS = ['ok', 'ok', 'ok', 'ok', 'a.png', 'a.pdf', 'uno dos', 'uno\n  dos', 'uno\n\tdos', 'mira'];
const FILES = [[], ['a.png'], ['b.png'], ['a.png'], ['a.pdf']];
// what can happen, and how often; the number each step carries picks among what is there at that moment
const STEPS = Object.entries({ send: 5, sendPhoto: 4, take: 6, answer: 5, refused: 4, lostBefore: 4, lostAfter: 4, uncertain: 2, noWay: 2, reused: 1, forgotFiles: 1, event: 7, queue: 2, unqueue: 1, other: 1, retry: 7, dismiss: 2, reload: 1, unread: 1, tab: 4, late: 1 });
// (WITHOUT=reused,queue leaves steps out, and `fixed` the fixed case, to look past a known break)
const BAG = STEPS.flatMap(([name, n]) => ((process.env.WITHOUT ?? '').split(',').includes(name) ? [] : Array(n).fill(name)));

let cards = 0;
/** Runs one sequence; what broke, or null. `tabs`: the module once per tab, over one storage. */
function play(tabs, steps) {
  const card = `random-${++cards}`;
  const { doubt } = tabs[0];
  let here = 0;
  for (const t of tabs) t.sendingNow.clear();
  loadModules.hold(false);
  const events = [];
  let queue = [];
  const wasQueued = new Set();
  let read = true;
  /** The server: what it delivered by key (`shape`, the message), and what waits to be shown, in order. */
  const received = new Map();
  const toShow = [];
  /** Each message he wrote: how many times it was delivered, and how many he asked for. */
  const messages = new Map();
  const flying = new Map();
  const log = [];
  const outbox = { get: (id) => tabs[here].outbox.get(id), put: (id, x) => tabs[here].outbox.put(id, x), drop: (id, ...k) => tabs[here].outbox.drop(id, ...k), settle: (id, k) => tabs[here].outbox.settle(id, k) };
  /** The same in another tab. */
  const inTab = (n, fn) => { const was = here; here = n; const out = fn(); here = was; return out; };
  const seen = () => ({ events: read ? [...events] : null, queued: queue.map((q) => q.text).filter(Boolean) });
  const lines = () => outbox.get(card).filter((x) => x.held);
  const fail = (what) => `${what}\n    ${log.join('\n    ')}`;
  const deliver = (x, m) => {
    if (received.has(x.key)) return;
    received.set(x.key, x);
    messages.get(m).delivered++;
    toShow.push(x);
  };
  const named = (x) => `${x.text || '(no words)'}${x.files.length ? ` + ${x.files}` : ''} #${x.key.slice(0, 4)}`;
  const comeBack = (x, act, maybe) => tabs[here].outbox.back(card, x, { say: '', act, maybe });
  /** What each tab does after every change it sees. */
  const settleHere = () => {
    const { there, cut } = tabs[here].settleShown(card, seen());
    for (const x of there) if (x.held && !received.has(x.key)) return `the line of ${named(x)} went, and it never arrived`;
    for (const x of cut) comeBack(x, 'retry', true);
    return null;
  };
  const settle = () => tabs.reduce((broke, _t, n) => broke ?? inTab(n, settleHere), null);
  const flight = (x) => `${here} ${x.key}`;
  const fly = (x, was, m) => flying.set(flight(x), { x, was, m, tab: here, ruledOut: false });
  /** How a try ended, in the tab it left from. */
  const land = (f, a) => inTab(f.tab, () => landHere(f, a));
  const landHere = (f, a) => {
    flying.delete(flight(f.x));
    tabs[here].sendingNow.delete(f.x.key);
    const d = doubt(f.was, { status: 0, reason: '', posted: true, ruledOut: f.ruledOut, late: false, ...a });
    if (!outbox.get(card).some((x) => x.key === f.x.key)) return dismissed.has(f.x.key) ? null : `the line of ${named(f.x)} went while it was on its way`;
    if (d === 'earlier') tabs[here].outbox.back(card, f.x, f.was.held);
    else comeBack(f.x, d === 'uncertain' ? 'check' : d === 'reused' ? 'new' : 'retry', !!d);
    // (whatever key it went with: a message sent as new may have arrived before)
    if (!d && messages.get(f.m).delivered) return `${named(f.x)} is said not to have been sent, and it arrived`;
    return null;
  };
  const names = new Map();
  const dismissed = new Set();
  const show = (x, r) => {
    const bare = x.files.some((n) => /png$/.test(n)) && r < 0.6;
    // (an agent that writes four spaces for a tab, or one that keeps it; the names of the files it was given by path; and
    // the server cleans what it shows)
    const written = r * 10 % 1 < 0.5 ? x.text.replace(/\t/g, '    ') : x.text;
    const text = queuedText([...x.files.filter((n) => !bare || !/png$/.test(n)), written].filter(Boolean).join('\n'));
    events.push({ id: `e${events.length + 1}`, k: 'user', text, ...(x.files.length ? { attachments: x.files.map((n) => (bare ? { kind: 'image', name: 'image' } : { kind: /png$/.test(n) ? 'image' : 'file', name: n })) } : {}), ...(bare ? { images: 1 } : {}) });
    log.push(`the conversation shows ${named(x)}${bare ? ', its picture without a name' : ''}`);
  };
  for (const [name, r] of steps) {
    const pick = (list) => list[Math.floor(r * list.length)];
    const f = pick([...flying.values()]);
    const has = f && received.has(f.x.key);
    let broke = null;
    if (name === 'send' || name === 'sendPhoto') {
      const files = name === 'send' ? [] : FILES[1 + (Math.floor(r * 997) % 4)];
      // (nearly always the same words: what can be told apart is easy)
      const text = files.length && r < 0.3 ? '' : TEXTS[Math.floor((r * 7919) % 1 * TEXTS.length)];
      const x = tabs[here].firstTry(card, { text, files }, seen());
      if (files.length) outbox.put(card, Object.assign(x, { uploads: files }));
      const m = messages.size + 1;
      messages.set(m, { delivered: 0, asked: 1 });
      names.set(x.key, m);
      fly(x, x, m);
      log.push(`send ${named(x)}`);
    } else if (name === 'take' && f) {
      deliver(f.x, f.m);
      log.push(`the server takes ${named(f.x)}`);
    } else if (name === 'answer' && has) {
      flying.delete(`${f.tab} ${f.x.key}`);
      tabs[f.tab].sendingNow.delete(f.x.key);
      inTab(f.tab, () => outbox.settle(card, f.x.key));
      log.push(`answered: ${named(f.x)}`);
    } else if (name === 'refused' && f && !has) {
      log.push(`refused: ${named(f.x)}`);
      broke = land(f, { status: 409, reason: 'screen blocked' });
    } else if (name === 'lostBefore' && f && !has) {
      log.push(`connection lost before the server: ${named(f.x)}`);
      broke = land(f, {});
    } else if (name === 'lostAfter' && has) {
      log.push(`connection lost after the server took it: ${named(f.x)}`);
      broke = land(f, {});
    } else if (name === 'uncertain' && f) {
      if (r < 0.5) deliver(f.x, f.m);
      log.push(`uncertain: ${named(f.x)} (${received.has(f.x.key) ? 'it arrived' : 'it did not'})`);
      broke = land(f, { status: 409, reason: 'delivery uncertain' });
    } else if (name === 'noWay' && f && !has) {
      log.push(`it does not reach the session (asleep, 403): ${named(f.x)}`);
      broke = land(f, r < 0.5 ? { status: 502, posted: false } : { status: 403, reason: 'forbidden' });
    } else if (name === 'reused' && has) {
      log.push(`key reused: ${named(f.x)}`);
      broke = land(f, { status: 409, reason: 'key reused' });
    } else if (name === 'forgotFiles' && f && !has && f.x.files.length) {
      f.ruledOut = true;
      log.push(`the server asks for the files of ${named(f.x)} again`);
    } else if (name === 'queue' && toShow.some((x) => !wasQueued.has(x.key))) {
      const x = toShow.find((y) => !wasQueued.has(y.key));
      wasQueued.add(x.key);
      // (the queue has only words: the name of a document, nothing of a picture)
      queue.push({ key: x.key, text: [...x.files.filter((n) => !/png$/.test(n)), x.text].filter(Boolean).join('\n') });
      log.push(`the queue shows ${named(x)}`);
    } else if (name === 'unqueue' && queue.length) {
      queue.shift();
      log.push('the queue lets go of its first one');
    } else if (name === 'event' && toShow.length) {
      const x = toShow.shift();
      wasQueued.add(x.key);
      show(x, r);
      // (for a moment it can still be in the queue too)
      if (r * 10 % 1 < 0.7) queue = queue.filter((q) => q.key !== x.key);
    } else if (name === 'other') {
      events.push({ id: `e${events.length + 1}`, k: 'user', text: 'another thing' });
      log.push('another message shows');
    } else if (name === 'retry' && lines().length) {
      const was = pick(lines());
      const m = names.get(was.key);
      if (!tabs[here].unchanged(card, was)) {
        log.push(`${named(was)} is over in another tab: the press does nothing`);
        continue;
      }
      // (a tab offers what another one was sending only once that page is gone)
      for (const [k, o] of [...flying]) {
        if (o.x.key !== was.key || o.tab === here) continue;
        for (const [j, p] of [...flying]) if (p.tab === o.tab) flying.delete(j);
        tabs[o.tab].sendingNow.clear();
        loadModules.restart(o.tab);
        log.push(`tab ${o.tab + 1} is closed and opened again (${k.slice(2, 6)})`);
      }
      const x = tabs[here].nextTry(card, was, seen());
      if (x.key !== was.key) {
        if (names.has(x.key)) return fail(`${named(x)} has the key of another message`);
        messages.get(m).asked++;
        names.set(x.key, m);
      }
      fly(x, was, m);
      log.push(`${was.held.act === 'new' ? 'send as new' : 'try again'} ${named(was)}${x.key !== was.key ? ` → #${x.key.slice(0, 4)}` : ''}`);
    } else if (name === 'dismiss' && lines().length) {
      const x = pick(lines());
      dismissed.add(x.key);
      if (x.held.maybe) outbox.settle(card, x.key);
      else outbox.drop(card, x.key);
      log.push(`dismiss ${named(x)}`);
    } else if (name === 'reload') {
      // (the page starts again from what every tab kept)
      loadModules.restart(here);
      for (const [k, x] of [...flying]) if (x.tab === here) flying.delete(k);
      tabs[here].sendingNow.clear();
      log.push('reload');
    } else if (name === 'tab') {
      here = (here + 1) % tabs.length;
      log.push(`tab ${here + 1}`);
    } else if (name === 'late') {
      // (what one tab writes takes a moment to reach the other)
      loadModules.hold(r < 0.6);
      log.push(r < 0.6 ? 'the tabs hear of each other late' : 'the tabs are up to date');
    } else if (name === 'unread') {
      read = !read;
      log.push(read ? 'the conversation is read' : 'the conversation is being read');
    } else continue;
    // (two changes can reach the page together)
    if (!broke && r * 100 % 1 < 0.85) broke = settle();
    for (const [m, { delivered, asked }] of messages) if (delivered > asked) broke ??= `message ${m} was delivered ${delivered} times`;
    if (broke) return fail(broke);
  }
  // everything on its way is over and the conversation shows all of it: what is left is only what nobody can tell
  read = true;
  queue = [];
  loadModules.hold(false);
  for (const f of [...flying.values()]) if (received.has(f.x.key)) land(f, {}); else land(f, { status: 409, reason: 'screen blocked' });
  while (toShow.length) show(toShow.shift(), 0.9);
  let end = null;
  const kept = tabs.map((_t, n) => inTab(n, () => outbox.get(card).map((x) => x.key).sort().join()));
  if (new Set(kept).size > 1) end = 'the two tabs do not have the same messages';
  for (let left = -1; !end && left !== outbox.get(card).length; ) {
    left = outbox.get(card).length;
    end = settle();
  }
  // each one he did not let go of, and that never arrived, is still there to send, once
  for (const [m, { delivered }] of messages) {
    const mine = lines().filter((x) => names.get(x.key) === m);
    if (!end && !delivered && !mine.length && ![...dismissed].some((k) => names.get(k) === m)) end = `message ${m} never arrived, and nothing of it is left`;
    if (!end && mine.length > 1) end = `message ${m} is there twice`;
  }
  const list = outbox.get(card).filter((x) => !x.held || x.held.maybe);
  for (const x of lines()) {
    if (end || !x.held.maybe || !received.has(x.key)) continue;
    // (one just like it that never arrived, one sent before the page had read the conversation, or a queue that showed
    // another: it cannot be told apart, and it stays)
    const plain = (y) => y.text.replace(/\s+/g, ' ');
    const twins = list.filter((y) => plain(y) === plain(x) && (y.files.length > 0) === (x.files.length > 0));
    if (twins.every((y) => received.has(y.key) && y.after !== undefined && !y.before)) end = `the line of ${named(x)} stays, and the conversation shows it`;
  }
  const out = end ? fail(end) : null;
  outbox.drop(card, ...outbox.get(card).map((x) => x.key));
  return out;
}

/** The shortest sequence that still breaks: whole steps go first, one at a time, until none can. */
function shortest(tabs, steps) {
  let best = steps;
  for (let size = Math.ceil(best.length / 2); size >= 1; ) {
    let cut = false;
    for (let i = 0; i + size <= best.length; i++) {
      const less = [...best.slice(0, i), ...best.slice(i + size)];
      if (play(tabs, less)) { best = less; cut = true; break; }
    }
    if (!cut) size = size === 1 ? 0 : Math.floor(size / 2);
  }
  return best;
}

/** The one this test was written for, in its own words: A is refused; B, just like it, arrives and is seen; A goes again
 * and the connection drops before the server. A must keep its line. */
export function refusedThenLost({ outbox, firstTry, nextTry, doubt, settleShown, sendingNow }) {
  const card = 'refused-then-lost';
  const said = { text: 'ok', files: ['a.png'] };
  const seen = { events: [], queued: [] };
  const failed = (was, x, a) => {
    sendingNow.delete(x.key);
    const maybe = !!doubt(was, { status: 0, reason: '', posted: true, ruledOut: false, late: false, ...a });
    outbox.put(card, { ...x, held: { say: '', act: 'retry', maybe } });
    settleShown(card, seen);
    return outbox.get(card).find((y) => y.key === x.key);
  };
  const a = firstTry(card, said, seen);
  const refused = failed(a, a, { status: 409, reason: 'screen blocked' });
  const b = firstTry(card, said, seen);
  sendingNow.delete(b.key);
  outbox.settle(card, b.key);
  seen.events = [{ id: 'e1', k: 'user', text: 'ok', images: 1, attachments: [{ kind: 'image', name: 'image' }] }];
  settleShown(card, seen);
  if (outbox.get(card).some((y) => y.key === b.key)) return 'B is seen, and its record stays';
  const kept = failed(refused, nextTry(card, refused, seen), {});
  outbox.drop(card, ...outbox.get(card).map((y) => y.key));
  return kept?.held?.maybe ? null : 'A went with what B sent: refused, then lost before the server';
}

/** The one the random steps rarely reach: a tab sends, the other one sees that it is over (the conversation shows it, he
 * lets go of it there, or it was taken), and only then the first tab's try fails. It must not bring the message back. */
export function lateFailure([first, second]) {
  if (!second) return null;
  const event = { id: 'e1', k: 'user', text: 'ok' };
  for (const [how, finish] of [
    ['the conversation shows it', (card) => void second.settleShown(card, { events: [event], queued: [] })],
    ['he lets go of it', (card, x) => second.outbox.drop(card, x.key)],
    ['it was taken', (card, x) => second.outbox.settle(card, x.key)],
  ]) {
    const card = `late-failure-${++cards}`;
    const x = first.firstTry(card, { text: 'ok', files: [] }, { events: [], queued: [] });
    second.outbox.get(card);
    // (the first tab has not heard yet of what the second one does)
    loadModules.hold(true);
    finish(card, x);
    first.sendingNow.delete(x.key);
    const back = first.outbox.back(card, x, { say: '', act: 'retry', maybe: true });
    loadModules.hold(false);
    const lines = [first, second].map((t) => t.outbox.get(card).filter((y) => y.held).length).join();
    first.outbox.drop(card, x.key);
    second.outbox.drop(card, x.key);
    if (back || lines !== '0,0') return `a late failure in one tab brings back what the other tab finished (${how}): ${lines}`;
  }
  return null;
}

/** He presses "send as new" in both tabs before the second one hears of the first: it goes once. */
export function pressedInBoth([first, second]) {
  if (!second) return null;
  const card = `pressed-in-both-${++cards}`;
  const seen = { events: [], queued: [] };
  const x = first.firstTry(card, { text: 'ok', files: [] }, seen);
  first.sendingNow.delete(x.key);
  first.outbox.back(card, x, { say: '', act: 'new', maybe: true });
  const [mine, its] = [first, second].map((t) => t.outbox.get(card).find((y) => y.key === x.key));
  loadModules.hold(true);
  const went = first.unchanged(card, mine) && first.nextTry(card, mine, seen);
  const twice = !went || second.unchanged(card, its);
  loadModules.hold(false);
  first.sendingNow.clear();
  first.outbox.drop(card, x.key, went.key);
  return twice ? 'a message pressed in two tabs goes twice' : null;
}

export function randomSequences(tabs, seed = Math.floor(Math.random() * 1e9), count = 6000) {
  const fixed = process.env.WITHOUT?.includes('fixed') ? null : (refusedThenLost(tabs[0]) ?? lateFailure(tabs) ?? pressedInBoth(tabs));
  if (fixed) return { seed, count, failed: fixed };
  const next = random(seed);
  let worst = null;
  for (let n = 0; n < count; n++) {
    const steps = Array.from({ length: 6 + Math.floor(next() * 22) }, () => [BAG[Math.floor(next() * BAG.length)], next()]);
    if (!play(tabs, steps)) continue;
    const less = shortest(tabs, steps);
    if (!worst || less.length < worst.steps.length) worst = { n, steps: less };
    // (a few more, for a shorter one)
    if (n > worst.n + 400) break;
  }
  return { seed, count, failed: worst && `sequence ${worst.n} of seed ${seed}: ${play(tabs, worst.steps)}` };
}

/** The page's modules, outside a browser. A file named again with another `?tab` is the same page in another tab: its own
 * memory and sessionStorage, the same localStorage, and it hears what the others write there. */
export async function loadModules(...files) {
  const { createServer } = await import('vite');
  const store = (heard) => {
    const m = new Map();
    const set = (k, v) => {
      const was = m.get(k) ?? null;
      if (v === null) m.delete(k);
      else m.set(k, v);
      if (was !== v) heard?.({ key: k, newValue: v });
    };
    return { get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => set(k, String(v)), removeItem: (k) => set(k, null) };
  };
  const pages = files.map(() => ({ session: store(), storage: [] }));
  let now = pages[0];
  let late = null;
  const tell = (from, e) => { for (const p of pages) if (p !== from) for (const fn of p.storage) as(p, () => fn(e)); };
  const as = (p, fn) => { const was = now; now = p; try { return fn(); } finally { now = was; } };
  loadModules.hold = (on) => {
    if (on) late ??= [];
    else if (late) { const waiting = late; late = null; for (const [from, e] of waiting) tell(from, e); }
  };
  loadModules.restart = (n) => as(pages[n], () => { for (const fn of pages[n].storage) fn({ key: null }); });
  const { BroadcastChannel } = globalThis;
  // (without it, a message on its way in a tab is cut for the other one: the worst it can take it for)
  delete globalThis.BroadcastChannel;
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => now.session });
  Object.assign(globalThis, { window: globalThis, document: { querySelector: () => null, addEventListener() {}, hidden: false } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: store((e) => (late ? late.push([now, e]) : tell(now, e))) });
  const { addEventListener } = globalThis;
  globalThis.addEventListener = (type, fn) => type === 'storage' && now.storage.push(fn);
  const vite = await createServer({ root, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true } });
  const loaded = [];
  for (const [i, f] of files.entries()) {
    now = pages[i];
    const m = await vite.ssrLoadModule(f);
    // (what it does, it does as its own tab)
    const page = pages[i];
    const bound = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'function' ? (...a) => as(page, () => v(...a)) : k === 'outbox' ? bound(v) : v]));
    loaded.push(bound(m));
  }
  now = pages[0];
  return { loaded, close: async () => { await vite.close(); delete globalThis.window; delete globalThis.document; Object.assign(globalThis, { BroadcastChannel }); if (addEventListener) globalThis.addEventListener = addEventListener; else delete globalThis.addEventListener; } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.env.OUTBOX ?? '/src/chat/outbox.ts';
  const { loaded: tabs, close } = await loadModules(file, `${file}?tab=2`);
  const at = Date.now();
  const r = randomSequences(tabs, process.argv[2] ? Number(process.argv[2]) : undefined, process.argv[3] ? Number(process.argv[3]) : undefined);
  console.log(r.failed ? `FAILED: ${r.failed}` : `ok: ${r.count} sequences, seed ${r.seed}, ${Date.now() - at} ms`);
  await close();
  process.exit(r.failed ? 1 : 0);
}
