// The tests' side of the two languages (verify.mjs and e2e/run.mjs): the active language (`VERIFY_LANG` / `E2E_LANG`,
// English by default, like the app), its catalogue `L` from web/src/messages.ts, and `tr()`, which turns a text the
// tests always wrote in Spanish into the active language THROUGH THE SAME CATALOGUE: a Spanish catalogue string becomes
// the string under the same key; a text one of the catalogue's functions writes (`Trabajó 2 min 12 s`) becomes what the
// same function writes in English with the same arguments (`Worked for 2m 12s`). In Spanish `tr` returns its input
// unchanged, so every Spanish assertion holds exactly as before. Data (names, what sessions and the owner wrote,
// what the server sends) matches nothing in the catalogue and passes through unchanged in both languages.
import { catalogues } from './src/messages.ts';

export const LANG = (process.env.VERIFY_LANG || process.env.E2E_LANG || 'en') === 'es' ? 'es' : 'en';
export const L = catalogues[LANG];
/** English, the default a device without storage always gets. */
export const EN = catalogues.en;
const ES = catalogues.es;

// every static string, Spanish → the same key's English (a Spanish word under two keys with two English words is
// ambiguous: the test names the key itself)
const statics = new Map();
// every function's Spanish shape as a pattern, with how to write it in English
const shapes = [];
const SENT = '\u0001';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function walk(es, en, path) {
  if (typeof es === 'string') {
    if (es === en) return;
    const had = statics.get(es);
    statics.set(es, had !== undefined && had !== en ? null : en);
    return;
  }
  if (typeof es === 'function') {
    const n = es.length;
    // durations are read by `duration()`; a function of no argument has no shape
    if (!n || path[0] === 'dur' || path[0] === 'dates') return;
    // the arguments that are counts (by their names in the catalogue): they match digits only
    const names = /^\(?([^)=]*)\)?\s*=>/.exec(es.toString())?.[1].split(',').map((x) => x.trim().split(/[:\s]/)[0]) ?? [];
    const counts = new Set(names.flatMap((x, i) => (['n', 'i', 'k', 'pct', 'all', 'date'].includes(x) ? [i] : [])));
    // numbers take the plural branch with a sentinel; the singular (1) is its own static form
    const variants = [];
    try {
      variants.push({ args: Array.from({ length: n }, (_, i) => `${SENT}${i}${SENT}`) });
    } catch {
      /* not callable with text */
    }
    for (const v of variants) {
      let out;
      try {
        out = String(es(...v.args));
      } catch {
        continue;
      }
      const parts = out.split(new RegExp(`${SENT}(\\d+)${SENT}`));
      if (parts.length < 3) continue;
      const order = [];
      let re = '^';
      parts.forEach((p, i) => {
        if (i % 2) {
          order.push(Number(p));
          re += counts.has(Number(p)) ? '(\\d+)' : '(.+?)';
        } else re += esc(p);
      });
      re += '$';
      // a shape that is only its argument (or only arguments and spaces) would match any text
      if (!parts.filter((_, i) => !(i % 2)).join('').trim()) continue;
      shapes.push({ path: path.join('.'), re: new RegExp(re, 's'), order, n, en });
    }
    // the singular form of a count
    try {
      const one = es(1);
      const oneEn = en(1);
      if (typeof one === 'string' && typeof oneEn === 'string' && !one.includes(SENT) && one !== oneEn) {
        const had = statics.get(one);
        statics.set(one, had !== undefined && had !== oneEn ? null : oneEn);
      }
    } catch {
      /* not a count */
    }
    return;
  }
  if (Array.isArray(es)) {
    es.forEach((v, i) => walk(v, en[i], [...path, i]));
    return;
  }
  if (es && typeof es === 'object') for (const k of Object.keys(es)) walk(es[k], en[k], [...path, k]);
}
walk(ES, catalogues.en, []);
// the longest fixed text first: the most specific shape wins
shapes.sort((a, b) => b.re.source.length - a.re.source.length);

const num = /^\d+$/;
// "2 min 12 s", "3 h", "4 d": durations the code writes from `dur`
function duration(s) {
  const m = /^(?:(\d+) h)?(?: ?(\d+) min)?(?: ?(\d+) s)?(?: ?(\d+) d)?$/.exec(s);
  if (!m || !s) return null;
  const out = [];
  if (m[1]) out.push(L.dur.h(Number(m[1])));
  if (m[2]) out.push(L.dur.min(Number(m[2])));
  if (m[3]) out.push(L.dur.s(Number(m[3])));
  if (m[4]) out.push(L.dur.d(Number(m[4])));
  return out.length ? out.join(' ') : null;
}

function one(s) {
  if (statics.has(s)) {
    const en = statics.get(s);
    if (en === null) throw new Error(`tr: "${s}" is under two catalogue keys with different English; name the key`);
    return en;
  }
  const d = duration(s);
  if (d) return d;
  // a clock time the tests wrote as "9:00" / "14:05": the active language's clock
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) return L.clock24 ? s : new Date(2000, 0, 1, Number(hm[1]), Number(hm[2])).toLocaleTimeString(L.locale, { hour: 'numeric', minute: '2-digit' });
  for (const sh of shapes) {
    const hit = sh.re.exec(s);
    if (!hit) continue;
    const args = [];
    sh.order.forEach((idx, j) => {
      const v = hit[j + 1];
      args[idx] = num.test(v) ? Number(v) : tr(v);
    });
    for (let i = 0; i < sh.n; i++) if (args[i] === undefined) args[i] = '';
    try {
      return String(sh.en(...args));
    } catch {
      /* next shape */
    }
  }
  return null;
}

/** The text in the active language (see above). */
export function tr(s) {
  if (LANG === 'es' || typeof s !== 'string' || !s) return s;
  const whole = one(s);
  if (whole !== null) return whole;
  // a list the test joined ("A|B|C", "A,B"), a line the UI joins with " · ", or quoted labels in a selector
  for (const sep of ['|', ' · ']) if (s.includes(sep)) return s.split(sep).map(tr).join(sep);
  if (/"[^"]+"/.test(s)) return s.replace(/"([^"]+)"/g, (_, x) => `"${tr(x)}"`);
  return s;
}

/** A regular expression the tests wrote in Spanish, with each Spanish text in it written through `tr`. Pass the
 * pieces: `rx('^', tr('Trabajó'), ' \\d')` is the same as building it by hand; plain strings are escaped. */
export const lit = (s) => esc(tr(s));

/** The Spanish pattern (exactly as the tests always had it) in Spanish, its English counterpart in English. */
export const byLang = (es, en) => (LANG === 'es' ? es : en);
