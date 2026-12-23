// Random short sequences against src/chat/outbox.ts, the module that keeps what he sent until the server has it: the real
// code, with a model of the server and its answer by key (docs/ref-api.md, "Retrying a send"). Four rules: nothing he wrote
// goes unless the server has it or he let go of it; no message is delivered twice unless he sent it as a new one; none
// that arrived is said not to have been sent; and once the server says it has one, its line goes. He writes on two devices,
// one with two tabs (each tab its own memory, one storage), nearly always the same words and files of the same name.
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
const TEXTS = ['ok', 'ok', 'ok', '', 'mira'];
const FILES = [['image.png'], ['image.png'], ['a.pdf']];
// what can happen, and how often; the number each step carries picks among what is there at that moment
const STEPS = Object.entries({ send: 5, sendPhoto: 5, take: 7, answer: 5, refused: 4, lostBefore: 5, lostAfter: 5, uncertain: 3, proof: 2, noWay: 2, reused: 1, forgotFiles: 2, losesKeys: 1, givesBack: 1, asks: 9, hears: 9, deaf: 1, retry: 7, dismiss: 2, reload: 1, tab: 5, late: 1, freeze: 2, overtaken: 1 });
// (WITHOUT=reused,late leaves steps out, and `fixed` the fixed cases, to look past a known break)
const BAG = STEPS.flatMap(([name, n]) => ((process.env.WITHOUT ?? '').split(',').includes(name) ? [] : Array(n).fill(name)));

let cards = 0;
/** Runs one sequence; what broke, or null. `tabs`: the module once per tab, the last one on another device. */
export function play(tabs, steps) {
  const card = `random-${++cards}`;
  const device = (n) => (n === tabs.length - 1 && tabs.length > 2 ? 1 : 0);
  let here = 0;
  for (const t of tabs) t.sendingNow.clear();
  loadModules.hold(false);
  /** The server, by key: what it delivered, what it cannot tell of, what it refused. It can be out of reach. */
  const delivered = new Set();
  const doubtful = new Set();
  const refused = new Set();
  let deaf = false;
  // it can lose its keys (it says since when it has kept them all), forget a file, and give a message back in a switch
  const start = Date.now() - 20 * 3600_000;
  let clock = start;
  let keysSince = start - 3600_000;
  const lost = new Set();
  const givenBack = new Set();
  const stateOf = (key) => (lost.has(key) ? 'unknown' : doubtful.has(key) ? 'uncertain' : delivered.has(key) ? 'delivered' : refused.has(key) ? 'refused' : 'unknown');
  const word = (x) => (deaf ? null : tabs[0].wordOf(x, { state: stateOf(x.key), keysSince: new Date(keysSince).toISOString(), ...(givenBack.has(x.key) && !lost.has(x.key) ? { held: true } : {}) }));
  /** Each message he wrote: its keys, how many times it was delivered, and how many he asked for. */
  const messages = new Map();
  const names = new Map();
  /** On their way: tries, questions to the server, and tries whose page gave up on them before the server had them. */
  const flying = new Map();
  const asking = new Map();
  const adrift = new Set();
  const overtaken = new Set();
  const frozen = new Set();
  let late = false;
  const gone = new Set();
  const log = [];
  const records = (n) => tabs[n].outbox.get(card);
  const lines = () => records(here).filter((x) => x.held);
  const named = (x) => `${x.text || '(no words)'}${x.files.length ? ` + ${x.files}` : ''} #${x.key.slice(0, 4)}`;
  const fail = (what) => `${what}\n    ${log.join('\n    ')}`;
  const deliver = (x) => {
    refused.delete(x.key);
    // (one whose key it lost is new to it: the page said that it could arrive twice, or could not know yet)
    lost.delete(x.key);
    if (delivered.has(x.key) || doubtful.has(x.key)) return;
    delivered.add(x.key);
    messages.get(names.get(x.key)).delivered++;
  };
  const fly = (x, was) => flying.set(`${here} ${x.key}`, { x, was, tab: here });
  /** It says so on its line: it did not arrive (with any key it went with). */
  const saysNot = (x) => (messages.get(names.get(x.key)).keys.some((k) => delivered.has(k) && !overtaken.has(k)) ? `${named(x)} is said not to have been sent, and it arrived` : null);
  /** How a try ended, in the tab it left from; the page asks the server when it cannot tell by itself. */
  const land = ({ x, was, tab }, a) => {
    const t = tabs[tab];
    flying.delete(`${tab} ${x.key}`);
    const f = { status: 0, reason: '', posted: true, ...a };
    const end = t.outcome(x, was, f, f.reason === 'delivery uncertain' ? 'uncertain' : t.inDoubt(was, f) ? word(x) : null);
    t.sendingNow.delete(x.key);
    if (end === 'delivered' || end === 'held') return void t.outbox.drop(card, x.key);
    const there = t.outbox.back(card, x, end === 'earlier' ? was.held : { say: '', act: end === 'uncertain' ? 'check' : end === 'reused' ? 'new' : 'retry', maybe: !!end });
    return there && !end ? saysNot(x) : null;
  };
  /** The server's answer reaches the page, maybe long after. */
  const hear = ({ x, w, tab }) => {
    asking.delete(`${tab} ${x.key}`);
    const is = tabs[tab].heard(card, x, w);
    if (is === 'not' || is === 'maybe') tabs[tab].outbox.back(card, { ...x, ...(is === 'maybe' && !x.held && !tabs[tab].cutHere(x) ? { older: true } : {}) }, { say: '', act: w === 'uncertain' ? 'check' : 'retry', maybe: is === 'maybe' });
    return is === 'not' ? saysNot(x) : null;
  };
  /** What a tab would ask about now. (One another page is sending is that page's: it
   * says so when it is asked, unless it is frozen.) */
  const open = (n) => records(n).filter((x) => tabs[n].toAsk(card, x) && !asking.has(`${n} ${x.key}`) && (x.held || ![...flying.values()].some((f) => f.x.key === x.key && !frozen.has(f.tab))));
  /** Nothing he wrote is lost, and nothing arrives twice. */
  const rules = () => {
    // (what one tab did can take a moment to show in the other)
    if (!late) for (const t of tabs) for (const x of t.outbox.get(card)) if (x.held && !x.held.maybe && saysNot(x)) return saysNot(x);
    for (const [m, { keys, on, asked, delivered: times }] of messages) {
      if (times > asked) return `message ${m} was delivered ${times} times`;
      if (!times && !keys.some((k) => gone.has(k) || doubtful.has(k) || tabs.some((_t, n) => device(n) === on && records(n).some((x) => x.key === k)))) return `message ${m} never arrived, and nothing of it is left`;
    }
    return null;
  };
  for (const [name, r] of steps) {
    const pick = (list) => list[Math.floor(r * list.length)];
    const f = pick([...flying.values()]);
    const has = f && delivered.has(f.x.key);
    let broke = null;
    if (name === 'send' || name === 'sendPhoto') {
      const files = name === 'send' ? [] : FILES[Math.floor(r * 997) % FILES.length];
      const x = tabs[here].firstTry(card, { text: files.length ? TEXTS[Math.floor(((r * 7919) % 1) * TEXTS.length)] : 'ok', files }, files.map(() => ({})));
      tabs[here].outbox.put(card, Object.assign(x, { at: clock, ...(files.length ? { uploads: files } : {}) }));
      messages.set(messages.size + 1, { keys: [x.key], on: device(here), delivered: 0, asked: 1 });
      names.set(x.key, messages.size);
      fly(x, x);
      log.push(`send ${named(x)}`);
    } else if (name === 'take' && f) {
      deliver(f.x);
      log.push(`the server takes ${named(f.x)}`);
    } else if (name === 'answer' && has) {
      flying.delete(`${f.tab} ${f.x.key}`);
      tabs[f.tab].sendingNow.delete(f.x.key);
      tabs[f.tab].outbox.drop(card, f.x.key);
      log.push(`answered: ${named(f.x)}`);
    } else if (name === 'refused' && f && !has && !doubtful.has(f.x.key)) {
      refused.add(f.x.key);
      log.push(`refused: ${named(f.x)}`);
      broke = land(f, { status: 409, reason: 'screen blocked' });
    } else if (name === 'lostBefore' && f && !has) {
      log.push(`connection lost before the server: ${named(f.x)}`);
      adrift.add(f.x);
      broke = land(f, {});
    } else if (name === 'lostAfter' && has) {
      log.push(`connection lost after the server took it: ${named(f.x)}`);
      broke = land(f, {});
    } else if (name === 'uncertain' && f && !has) {
      doubtful.add(f.x.key);
      log.push(`uncertain: ${named(f.x)}`);
      broke = land(f, { status: 409, reason: 'delivery uncertain' });
    } else if (name === 'proof' && doubtful.size) {
      const key = pick([...doubtful]);
      doubtful.delete(key);
      // (its line can only ever have said that it may have arrived)
      if (r * 10 % 1 < 0.6) deliver({ key });
      log.push(`the server knows now: #${key.slice(0, 4)} ${delivered.has(key) ? 'arrived' : 'did not arrive'}`);
    } else if (name === 'noWay' && f && !has) {
      log.push(`it does not reach the session (asleep, 403): ${named(f.x)}`);
      broke = land(f, r < 0.5 ? { status: 502, posted: false } : { status: 403, reason: 'forbidden' });
    } else if (name === 'reused' && has) {
      log.push(`key reused: ${named(f.x)}`);
      broke = land(f, { status: 409, reason: 'key reused' });
    } else if (name === 'forgotFiles' && f && !has && f.x.files.length) {
      // (uploaded again it is the same message; a page that no longer has the files says so)
      const its = tabs[f.tab].inHand.has(f.x.key);
      log.push(`the server forgot the files of ${named(f.x)}, and the page ${its ? 'uploads them again' : 'does not have them'}`);
      if (!its) broke = land(f, { status: 409, reason: 'files gone', posted: false });
    } else if (name === 'losesKeys' && messages.size) {
      for (const key of [...delivered, ...refused]) lost.add(key);
      keysSince = clock;
      log.push('the server loses its keys');
    } else if (name === 'givesBack' && delivered.size) {
      const key = pick([...delivered]);
      givenBack.add(key);
      log.push(`a switch gives #${key.slice(0, 4)} back`);
    } else if (name === 'overtaken' && adrift.size) {
      // (its page gave up on it, and the server gets it after all: until it is asked again nobody can know)
      const x = pick([...adrift]);
      adrift.delete(x);
      if (!delivered.has(x.key) && !doubtful.has(x.key)) overtaken.add(x.key);
      deliver(x);
      log.push(`the server gets ${named(x)} after all`);
    } else if (name === 'asks' && open(here).length) {
      const x = pick(open(here));
      asking.set(`${here} ${x.key}`, { x, w: word(x), tab: here });
      log.push(`tab ${here + 1} asks about ${named(x)}: ${word(x)}`);
    } else if (name === 'hears' && asking.size) {
      const q = pick([...asking.values()]);
      log.push(`tab ${q.tab + 1} hears about ${named(q.x)}: ${q.w}`);
      broke = hear(q);
    } else if (name === 'deaf') {
      deaf = !deaf;
      log.push(deaf ? 'the server does not say what became of a message' : 'the server says it again');
    } else if (name === 'retry' && lines().length) {
      const was = pick(lines());
      const m = names.get(was.key);
      if (!tabs[here].unchanged(card, was)) {
        log.push(`${named(was)} is over in another tab: the press does nothing`);
        continue;
      }
      const x = tabs[here].nextTry(card, was);
      if (x.key === was.key && (x.text !== was.text || x.files.join() !== was.files.join())) return fail(`${named(was)} goes again as another message`);
      tabs[here].goesOut(card, x, was);
      if (x.key !== was.key) {
        if (was.held.act !== 'new' || names.has(x.key)) return fail(`${named(was)} goes again with another key`);
        messages.get(m).asked++;
        messages.get(m).keys.push(x.key);
        names.set(x.key, m);
      }
      fly(x, was);
      log.push(`${was.held.act === 'new' ? 'send as new' : 'try again'} ${named(was)}${x.key !== was.key ? ` → #${x.key.slice(0, 4)}` : ''}`);
    } else if (name === 'dismiss' && lines().length) {
      const x = pick(lines());
      gone.add(x.key);
      tabs[here].outbox.drop(card, x.key);
      log.push(`dismiss ${named(x)}`);
    } else if (name === 'reload') {
      // (the page starts again from what every tab kept; the server may still get what it was sending)
      for (const list of [flying, asking]) for (const [k, q] of [...list]) if (q.tab === here) (list.delete(k), list === flying && adrift.add(q.x));
      loadModules.restart(here);
      tabs[here].sendingNow.clear();
      tabs[here].inHand.clear();
      log.push('reload');
    } else if (name === 'tab') {
      here = (here + 1) % tabs.length;
      log.push(`tab ${here + 1}${device(here) ? ', another device' : ''}`);
    } else if (name === 'freeze') {
      // (a tab he does not look at can stop answering the others while the server still gets what it was sending)
      const n = (here + 1) % 2;
      if (frozen.delete(n)) log.push(`tab ${n + 1} goes on`);
      else if (here < 2) (frozen.add(n), log.push(`tab ${n + 1} is frozen`));
    } else if (name === 'late') {
      // (what one tab writes takes a moment to reach the other)
      late = r < 0.6;
      loadModules.hold(late);
      log.push(r < 0.6 ? 'the tabs hear of each other late' : 'the tabs are up to date');
    } else continue;
    clock += 10 * 60_000;
    broke ??= rules();
    if (broke) return fail(broke);
  }
  // everything on its way is over and the server knows and says all of it: what it has goes, and only what it has
  loadModules.hold(false);
  late = false;
  frozen.clear();
  deaf = false;
  let end = null;
  for (const f of [...flying.values()]) end ??= land(f, delivered.has(f.x.key) ? {} : { status: 409, reason: doubtful.has(f.x.key) ? 'delivery uncertain' : 'screen blocked' });
  for (const key of [...doubtful]) (doubtful.delete(key), deliver({ key }));
  for (const q of [...asking.values()]) end ??= hear(q);
  for (let n = 0; n < tabs.length; n++) for (const x of open(n)) end ??= hear({ x, w: word(x), tab: n });
  end ??= rules();
  for (let n = 0; n < tabs.length; n++) {
    for (const x of records(n)) if (delivered.has(x.key) && !lost.has(x.key) && x.held?.act !== 'new') end ??= `${named(x)} stays in tab ${n + 1}, and the server has it`;
    for (const m of messages.keys()) if (records(n).filter((x) => names.get(x.key) === m).length > 1) end ??= `message ${m} is there twice`;
  }
  const kept = [0, 1].map((n) => records(n).map((x) => x.key).sort().join());
  if (kept[0] !== kept[1]) end ??= 'the two tabs do not have the same messages';
  const out = end ? fail(end) : null;
  for (const t of tabs) t.outbox.drop(card, ...t.outbox.get(card).map((x) => x.key));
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

/** A photo's send is cut before the server, and another device sends another photo of the same name: his stays. */
export function sameName([first, , phone]) {
  const card = `same-name-${++cards}`;
  const [mine, its] = [first, phone].map((t) => t.firstTry(card, { text: '', files: ['image.png'] }));
  for (const [t, x] of [[first, mine], [phone, its]]) (t.outbox.put(card, Object.assign(x, { uploads: ['u'] })), t.sendingNow.delete(x.key));
  phone.outbox.drop(card, its.key);
  first.outbox.back(card, mine, { say: '', act: 'retry', maybe: true });
  const is = first.heard(card, first.outbox.get(card)[0], 'unknown');
  const kept = first.outbox.get(card).map((x) => x.key).join();
  first.outbox.drop(card, mine.key);
  return is === 'not' && kept === mine.key ? null : `a photo of the same name from another device: ${is}, ${kept || 'his is gone'}`;
}

/** The one the random steps rarely reach: a tab sends, the other one sees that it is over (the server says so, or he lets go
 * of it there), and only then the first tab's try fails. It must not bring the message back. */
export function lateFailure([first, second]) {
  for (const [how, finish] of [
    ['the server says it has it', (card, x) => second.heard(card, second.outbox.get(card)[0], 'delivered')],
    ['he lets go of it', (card, x) => second.outbox.drop(card, x.key)],
  ]) {
    const card = `late-failure-${++cards}`;
    const x = first.firstTry(card, { text: 'ok', files: [] });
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
  const card = `pressed-in-both-${++cards}`;
  const x = first.firstTry(card, { text: 'ok', files: [] });
  first.sendingNow.delete(x.key);
  first.outbox.back(card, x, { say: '', act: 'new', maybe: true });
  const [mine, its] = [first, second].map((t) => t.outbox.get(card).find((y) => y.key === x.key));
  loadModules.hold(true);
  const went = first.unchanged(card, mine) && first.nextTry(card, mine);
  const twice = !went || second.unchanged(card, its);
  loadModules.hold(false);
  first.sendingNow.clear();
  first.outbox.drop(card, x.key, went.key);
  return twice ? 'a message pressed in two tabs goes twice' : null;
}

/** An answer of the server from before he sent it again says nothing of that try. */
export function oldAnswer([first]) {
  const card = `old-answer-${++cards}`;
  const x = first.firstTry(card, { text: 'ok', files: [] });
  first.sendingNow.delete(x.key);
  first.outbox.back(card, x, { say: '', act: 'retry', maybe: true });
  const was = first.outbox.get(card)[0];
  const again = first.nextTry(card, was);
  const during = first.heard(card, was, 'unknown');
  first.sendingNow.delete(x.key);
  first.outbox.back(card, again, { say: '', act: 'retry', maybe: true });
  const after = first.heard(card, was, 'unknown');
  first.outbox.drop(card, x.key);
  return during || after ? `an answer from before the last try settles it: ${during}, ${after}` : null;
}

/** It may have arrived, the server loses its keys, and he sends it again: that it does not have this try says nothing of the
 * first one. */
export function lostKey([first]) {
  const card = `lost-key-${++cards}`;
  const x = first.firstTry(card, { text: 'ok', files: [] });
  first.sendingNow.delete(x.key);
  first.outbox.back(card, x, { say: '', act: 'retry', maybe: true });
  const is = first.heard(card, first.outbox.get(card)[0], 'forgotten');
  first.outbox.back(card, { ...x, forgot: true }, { say: '', act: 'retry', maybe: true });
  const was = first.outbox.get(card)[0];
  const again = first.nextTry(card, was);
  first.goesOut(card, again, was);
  first.sendingNow.delete(x.key);
  const end = first.outcome(again, was, { status: 0, reason: '', posted: true }, 'unknown');
  first.outbox.drop(card, x.key);
  return is === 'maybe' && end === 'lost' && !again.forgot ? null : `a message whose key the server lost, sent again: ${is}, ${end}`;
}

/** Refused, sent again, and its tab is frozen before the server has that try: what the server says is of the one before. */
export function refusedThenFrozen([first, second]) {
  const card = `refused-then-frozen-${++cards}`;
  const x = first.firstTry(card, { text: 'ok', files: [] });
  first.sendingNow.delete(x.key);
  first.outbox.back(card, x, { say: '', act: 'retry', maybe: false });
  first.nextTry(card, first.outbox.get(card)[0]);
  const is = second.heard(card, second.outbox.get(card)[0], 'refused');
  first.sendingNow.clear();
  first.outbox.drop(card, x.key);
  second.outbox.drop(card, x.key);
  return is === 'maybe' ? null : `a message that a frozen tab sends again after a refusal: ${is}`;
}

/** Two tabs send it, one after the other, and only the first one's try fails: it does not decide for the second one. */
export function takenOver([first, second]) {
  const card = `taken-over-${++cards}`;
  const x = first.firstTry(card, { text: 'ok', files: [] });
  second.outbox.back(card, { ...second.outbox.get(card)[0], older: true }, { say: '', act: 'retry', maybe: true });
  second.nextTry(card, second.outbox.get(card)[0]);
  first.sendingNow.delete(x.key);
  const back = first.outbox.back(card, x, { say: '', act: 'retry', maybe: false });
  const lines = [first, second].map((t) => t.outbox.get(card).filter((y) => y.held).length).join();
  second.sendingNow.clear();
  first.outbox.drop(card, x.key);
  second.outbox.drop(card, x.key);
  return back || lines !== '0,0' ? `one tab's failure decides for another tab that is sending it: ${lines}` : null;
}

export function randomSequences(tabs, seed = Math.floor(Math.random() * 1e9), count = 6000) {
  const fixed = process.env.WITHOUT?.includes('fixed') ? null : (sameName(tabs) ?? lateFailure(tabs) ?? pressedInBoth(tabs) ?? oldAnswer(tabs) ?? lostKey(tabs) ?? refusedThenFrozen(tabs) ?? takenOver(tabs));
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
 * memory and sessionStorage, the same localStorage, and it hears what the others write there; with `?device`, on another
 * device: its own storage. */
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
  const pages = files.map((f) => ({ session: store(), storage: [], device: /\?device/.test(f) }));
  let now = pages[0];
  let late = null;
  const tell = (from, e) => { for (const p of pages) if (p !== from && p.device === from.device) for (const fn of p.storage) as(p, () => fn(e)); };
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
  const [shared, its] = [0, 1].map(() => store((e) => (late ? late.push([now, e]) : tell(now, e))));
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => (now.device ? its : shared) });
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
  const { loaded: tabs, close } = await loadModules(file, `${file}?tab=2`, `${file}?device`);
  const at = Date.now();
  const r = randomSequences(tabs, process.argv[2] ? Number(process.argv[2]) : undefined, process.argv[3] ? Number(process.argv[3]) : undefined);
  console.log(r.failed ? `FAILED: ${r.failed}` : `ok: ${r.count} sequences, seed ${r.seed}, ${Date.now() - at} ms`);
  await close();
  process.exit(r.failed ? 1 : 0);
}
