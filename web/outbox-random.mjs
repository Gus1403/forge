// Random short sequences against src/chat/outbox.ts, the module that decides when a message he sent leaves its line: the
// real code, with a model of what the server received and of when the conversation shows it. Four rules: no line goes
// unless its message arrived or he dismissed it; no message is delivered twice unless he sent it as a new one; none that
// may have arrived is said not to have been sent; and once the conversation shows all there is, no line stays that should
// have gone.
// Known limit, not generated: a message just like his sent from another device.
//   node outbox-random.mjs [seed] [sequences]
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const FILES = [[], ['a.png'], ['b.png'], ['a.png'], ['a.pdf']];
// what can happen, and how often; the number each step carries picks among what is there at that moment
const STEPS = Object.entries({ send: 5, sendPhoto: 4, take: 6, answer: 5, refused: 4, lostBefore: 4, lostAfter: 4, uncertain: 2, noWay: 2, reused: 1, forgotFiles: 1, event: 7, queue: 2, unqueue: 1, other: 1, retry: 7, dismiss: 2, reload: 1, unread: 1 });
// (WITHOUT=reused,queue leaves steps out, and `fixed` the fixed case, to look past a known break)
const BAG = STEPS.flatMap(([name, n]) => ((process.env.WITHOUT ?? '').split(',').includes(name) ? [] : Array(n).fill(name)));

let cards = 0;
/** Runs one sequence; what broke, or null. */
function play(M, steps) {
  const { outbox, firstTry, nextTry, doubt, settleShown, sendingNow } = M;
  let card = `random-${++cards}`;
  sendingNow.clear();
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
  const comeBack = (x, act, maybe) => outbox.put(card, { ...x, held: { say: '', act, maybe } });
  /** What the page does after every change it sees. */
  const settle = () => {
    const { there, cut } = settleShown(card, seen());
    for (const x of there) if (x.held && !received.has(x.key)) return `the line of ${named(x)} went, and it never arrived`;
    for (const x of cut) comeBack(x, 'retry', true);
    return null;
  };
  const fly = (x, was, m) => flying.set(x.key, { x, was, m, ruledOut: false });
  const land = (f, a) => {
    flying.delete(f.x.key);
    sendingNow.delete(f.x.key);
    const d = doubt(f.was, { status: 0, reason: '', posted: true, ruledOut: f.ruledOut, late: false, ...a });
    if (!outbox.get(card).some((x) => x.key === f.x.key)) return `the line of ${named(f.x)} went while it was on its way`;
    if (d === 'earlier') outbox.put(card, { ...f.x, held: f.was.held });
    else comeBack(f.x, d === 'uncertain' ? 'check' : d === 'reused' ? 'new' : 'retry', !!d);
    // (whatever key it went with: a message sent as new may have arrived before)
    if (!d && messages.get(f.m).delivered) return `${named(f.x)} is said not to have been sent, and it arrived`;
    return null;
  };
  const names = new Map();
  const show = (x, r) => {
    const bare = x.files.some((n) => /png$/.test(n)) && r < 0.6;
    const text = bare || r < 0.8 ? x.text : [...x.files, x.text].filter(Boolean).join('\n');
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
      const text = files.length && r < 0.3 ? '' : r < 0.95 ? 'ok' : 'mira';
      const x = firstTry(card, { text, files }, seen());
      const m = messages.size + 1;
      messages.set(m, { delivered: 0, asked: 1 });
      names.set(x.key, m);
      fly(x, x, m);
      log.push(`send ${named(x)}`);
    } else if (name === 'take' && f) {
      deliver(f.x, f.m);
      log.push(`the server takes ${named(f.x)}`);
    } else if (name === 'answer' && has) {
      flying.delete(f.x.key);
      sendingNow.delete(f.x.key);
      outbox.settle(card, f.x.key);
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
      const x = nextTry(card, was, seen());
      if (x.key !== was.key) {
        if (names.has(x.key)) return fail(`${named(x)} has the key of another message`);
        messages.get(m).asked++;
        names.set(x.key, m);
      }
      fly(x, was, m);
      log.push(`${was.held.act === 'new' ? 'send as new' : 'try again'} ${named(was)}${x.key !== was.key ? ` → #${x.key.slice(0, 4)}` : ''}`);
    } else if (name === 'dismiss' && lines().length) {
      const x = pick(lines());
      if (x.held.maybe) outbox.settle(card, x.key);
      else outbox.drop(card, x.key);
      log.push(`dismiss ${named(x)}`);
    } else if (name === 'reload') {
      // (the page starts again from what it kept: another card with the same storage)
      const next = `random-${++cards}`;
      const was = sessionStorage.getItem(`forge.send.${card}`);
      if (was) for (const st of [sessionStorage]) st.setItem(`forge.send.${next}`, was);
      outbox.drop(card, ...outbox.get(card).map((x) => x.key));
      card = next;
      flying.clear();
      sendingNow.clear();
      log.push('reload');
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
  for (const f of [...flying.values()]) if (received.has(f.x.key)) land(f, {}); else land(f, { status: 409, reason: 'screen blocked' });
  while (toShow.length) show(toShow.shift(), 0.9);
  let end = null;
  for (let left = -1; !end && left !== outbox.get(card).length; ) {
    left = outbox.get(card).length;
    end = settle();
  }
  const list = outbox.get(card).filter((x) => !x.held || x.held.maybe);
  for (const x of lines()) {
    if (end || !x.held.maybe || !received.has(x.key)) continue;
    // (one just like it that never arrived, one sent before the page had read the conversation, or a queue that showed
    // another: it cannot be told apart, and it stays)
    const twins = list.filter((y) => y.text === x.text && (y.files.length > 0) === (x.files.length > 0));
    if (twins.every((y) => received.has(y.key) && y.after !== undefined && !y.before)) end = `the line of ${named(x)} stays, and the conversation shows it`;
  }
  const out = end ? fail(end) : null;
  outbox.drop(card, ...outbox.get(card).map((x) => x.key));
  return out;
}

/** The shortest sequence that still breaks: whole steps go first, one at a time, until none can. */
function shortest(M, steps) {
  let best = steps;
  for (let size = Math.ceil(best.length / 2); size >= 1; ) {
    let cut = false;
    for (let i = 0; i + size <= best.length; i++) {
      const less = [...best.slice(0, i), ...best.slice(i + size)];
      if (play(M, less)) { best = less; cut = true; break; }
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

export function randomSequences(M, seed = Math.floor(Math.random() * 1e9), count = 6000) {
  const fixed = process.env.WITHOUT?.includes('fixed') ? null : refusedThenLost(M);
  if (fixed) return { seed, count, failed: fixed };
  const next = random(seed);
  let worst = null;
  for (let n = 0; n < count; n++) {
    const steps = Array.from({ length: 6 + Math.floor(next() * 22) }, () => [BAG[Math.floor(next() * BAG.length)], next()]);
    if (!play(M, steps)) continue;
    const less = shortest(M, steps);
    if (!worst || less.length < worst.steps.length) worst = { n, steps: less };
    // (a few more, for a shorter one)
    if (n > worst.n + 400) break;
  }
  return { seed, count, failed: worst && `sequence ${worst.n} of seed ${seed}: ${play(M, worst.steps)}` };
}

/** The page's module, outside a browser. */
export async function loadModules(...files) {
  const { createServer } = await import('vite');
  const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }; };
  Object.assign(globalThis, { window: globalThis, document: { querySelector: () => null, addEventListener() {}, hidden: false }, sessionStorage: store(), localStorage: store() });
  globalThis.addEventListener ??= () => {};
  const vite = await createServer({ root, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true } });
  const loaded = await Promise.all(files.map((f) => vite.ssrLoadModule(f)));
  return { loaded, close: async () => { await vite.close(); delete globalThis.window; delete globalThis.document; } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { loaded: [M], close } = await loadModules(process.env.OUTBOX ?? '/src/chat/outbox.ts');
  const at = Date.now();
  const r = randomSequences(M, process.argv[2] ? Number(process.argv[2]) : undefined, process.argv[3] ? Number(process.argv[3]) : undefined);
  console.log(r.failed ? `FAILED: ${r.failed}` : `ok: ${r.count} sequences, seed ${r.seed}, ${Date.now() - at} ms`);
  await close();
  process.exit(r.failed ? 1 : 0);
}
