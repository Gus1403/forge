import { ownerLabel } from './addons.js';
// Iteration 13, NEW MACHINERY (log-only first): which parts of the owner's decision format a `forge ask` carries
// (docs/ref-api.md, "Iteración 13" §3). It reads only what the asking session wrote in its own question, never an agent's
// product output, and it never refuses: it names what is missing.

export type AskPart = 'label' | 'recommendation' | 'whatHappened' | 'whoAsked' | 'customerNotices' | 'yesNo' | 'page';
export interface AskFormat {
  present: Record<AskPart, boolean>;
  /** Whether the customer would notice something (the context's «Qué nota el cliente:» says so); null when it does not say. */
  visible: boolean | null;
  missing: AskPart[];
}

// The context states each part with a short lead-in, in Spanish (with or without accents) or English.
const LEADS: Record<'whatHappened' | 'whoAsked' | 'customerNotices', RegExp> = {
  whatHappened: /(?:qu[eé] pas[oó]|what happened)\s*:/i,
  whoAsked: /(?:qui[eé]n (?:lo )?(?:pidi[oó]|pide|pregunt[oó])|who asked)\s*:/i,
  customerNotices: /(?:qu[eé] (?:nota|ve|notar[aá]) el cliente|(?:what )?(?:the )?customer (?:notices|sees))\s*:/i,
};
const YES = /(?:^|[\s.;,·(])s[ií]\s*:/i;
const NO = /(?:^|[\s.;,·(])no\s*:/i;
const ANY_LEAD = new RegExp([...Object.values(LEADS), YES, NO].map(re => re.source).join('|'), 'gi');
const NOTHING = /^(?:nada|ning[uú]n[oa]?|nadie|no\b|nothing|none|sin cambios?)/i;

/** What follows a lead-in, up to the next lead-in. */
function after(text: string, lead: RegExp) {
  const found = lead.exec(text);
  if (!found) return null;
  const rest = text.slice(found.index + found[0].length);
  ANY_LEAD.lastIndex = 0;
  const next = ANY_LEAD.exec(rest);
  return rest.slice(0, next ? next.index : undefined).trim();
}

export function askFormat(input: { label?: unknown; recommendation?: unknown; context?: unknown; page?: unknown }): AskFormat {
  const filled = (value: unknown) => typeof value === 'string' && !!value.trim();
  const context = typeof input.context === 'string' ? input.context : '';
  const notices = after(context, LEADS.customerNotices);
  const visible = notices === null ? null : !!notices && !NOTHING.test(notices.replace(/^[\s«"'"]+/, ''));
  const present: Record<AskPart, boolean> = {
    label: filled(input.label),
    recommendation: filled(input.recommendation),
    whatHappened: !!after(context, LEADS.whatHappened),
    whoAsked: !!after(context, LEADS.whoAsked),
    customerNotices: !!notices,
    yesNo: YES.test(context) && NO.test(context),
    page: filled(input.page),
  };
  const missing = (Object.keys(present) as AskPart[]).filter(part => part === 'page' ? visible === true && !present.page : !present[part]);
  return { present, visible, missing };
}

const WORDS: Record<AskPart, string> = {
  label: '--label', recommendation: '--recommendation', whatHappened: '«Qué pasó:»', whoAsked: '«Quién pidió:»',
  customerNotices: '«Qué nota el cliente:»', yesNo: '«Sí: … No: …»', page: '--page (algo visible cambia)',
};

/** One line for the asking session, or null when nothing is missing. */
export function askHint(format: AskFormat, questionId: string, held: boolean) {
  if (!format.missing.length) return null;
  const parts = format.missing.map(part => WORDS[part]).join(', ');
  const lead = held ? 'forge: pregunta guardada fuera de Para ti hasta que esté completa' : 'forge: pregunta guardada';
  const fix = held ? ` Vuelve a preguntar completa y cierra esta con forge ask --close ${questionId} --replaced-by <id nueva> --reason "Reemplazada por la versión completa".` : '';
  return `${lead}; para que ${ownerLabel()} la conteste sin abrirla le falta: ${parts}. Contexto: --context "Qué pasó: … Quién pidió: … Qué nota el cliente: … Sí: … No: …".${fix}`;
}
