// Builds the maqueta's data (vite build --mode maqueta) from a snapshot of a live board: its state and
// the open outside asks. The snapshot is read from a file outside the repository (MAQUETA_DATA) and the
// result is written only into dist-maqueta/, which git ignores. This file holds the mapping, no data.
//
// Mapping to the iteration-8 shapes (docs/ref-api.md, "Iteration 8"):
// - every card's `question`, `laterQuestions` and its session's asks become `Card.questions`;
// - asks whose session has no card stay outside questions (one Para ti row each);
// - a question that is only `name: <decision page link>` gets a page: the first one is shown as a page
//   stored by the board (a small local example page), the second as a live page from another site,
//   the rest as expired;
// - two example conversations: a customer card with a short exchange, and a stopped program that replied.

const PAGE_LINK = /https?:\/\/[^\s]*\/w\/[^\s]*/;
const isoAt = (t) => new Date(t).toISOString();

export function buildSeed(raw) {
  const state = raw.state;
  const asks = raw.asks ?? [];
  const now = Date.parse(state.now);
  const fresh = (iso) => now - Date.parse(iso) <= 7 * 864e5;

  // which card each outside ask belongs to, as the live board resolved it
  const cardOfAsk = new Map();
  for (const item of state.inbox ?? []) if (item.cardId && String(item.id).startsWith('x:')) cardOfAsk.set(item.id.slice(2), item.cardId);
  const cards = state.cards.map((c) => ({ ...c }));
  const byId = new Map(cards.map((c) => [c.id, c]));
  const bySession = new Map(cards.filter((c) => c.session).map((c) => [c.session, c]));

  const external = [];
  const pageQuestions = [];
  const asQuestion = (a) => {
    const link = (a.url && PAGE_LINK.test(a.url) ? a.url : null) ?? a.text.match(PAGE_LINK)?.[0] ?? null;
    const q = { id: a.id, text: a.text, askedAt: a.since, via: 'whatsapp' };
    if (a.recommendation) q.recommendation = a.recommendation;
    if (a.context) q.context = a.context;
    if (link) q.page = { url: link, state: 'expired' };
    return q;
  };

  for (const c of cards) {
    const qs = [];
    for (const q of [c.question, ...(c.laterQuestions ?? [])].filter(Boolean)) {
      qs.push({ id: q.id, text: q.text, askedAt: q.askedAt, via: 'board', ...(q.recommendation ? { recommendation: q.recommendation } : {}) });
    }
    c.questions = qs;
    c.thread = [];
    c.awaitingReply = false;
    delete c.question;
    delete c.laterQuestions;
    delete c.externalAsk;
    delete c.workedAt;
    delete c.goneSince;
  }
  for (const a of asks) {
    const card = byId.get(cardOfAsk.get(a.id)) ?? bySession.get(a.session) ?? byId.get(a.session);
    const q = asQuestion(a);
    if (card) {
      if (!card.questions.some((x) => x.id === q.id)) card.questions.push(q);
      if (q.page && fresh(q.askedAt)) pageQuestions.push({ card, q });
    } else external.push({ id: a.id, session: a.session, label: a.label || a.session, text: a.text, recommendation: a.recommendation, context: a.context, since: a.since, via: 'whatsapp', ...(q.page ? { page: q.page } : {}) });
  }

  // page examples: one stored by the board (framed), one live elsewhere (opens in its tab), the rest expired
  const pages = {};
  pageQuestions.sort((a, b) => (a.card.board === 'programas' ? 0 : 1) - (b.card.board === 'programas' ? 0 : 1) || Date.parse(b.q.askedAt) - Date.parse(a.q.askedAt));
  const stored = pageQuestions[0];
  if (stored) {
    const file = `${stored.q.id}.html`;
    stored.q.page = { url: `pages/${file}`, state: 'tablero' };
    pages[file] = examplePage(stored.q.text);
  }
  const live = pageQuestions.find((p) => p !== stored && p.card.board !== stored?.card.board) ?? pageQuestions[1];
  if (live) live.q.page = { ...live.q.page, state: 'live' };

  // a short exchange on a customer card that asks something
  const customers = new Set(state.boards.filter((b) => b.customers).map((b) => b.id));
  const asking = cards.find((c) => customers.has(c.board) && c.questions.some((q) => fresh(q.askedAt)) && !c.questions.some((q) => q.page));
  if (asking) {
    const first = Math.min(...asking.questions.filter((q) => fresh(q.askedAt)).map((q) => Date.parse(q.askedAt)));
    asking.thread = [
      { from: 'owner', text: '¿Esto cambia algo de lo que ya tiene configurado?', at: isoAt(Math.min(now - 9 * 6e4, first + 6 * 6e4)) },
      { from: 'session', text: 'No: solo cambia lo nuevo. Lo que ya tiene configurado se queda igual.', at: isoAt(Math.min(now - 7 * 6e4, first + 8 * 6e4)) },
    ];
  }
  // a stopped program that answered the owner ("Te contestó")
  const stopped = cards.find((c) => c.board === 'programas' && c.why === 'stopped' && c.lastSaid && /[áéíóúñ¿]/i.test(c.lastSaid));
  if (stopped) {
    const at = now - 4 * 6e4;
    stopped.thread = [
      { from: 'owner', text: '¿Qué te falta para cerrarlo?', at: isoAt(at - 3 * 6e4) },
      { from: 'session', text: stopped.lastSaid, at: isoAt(at) },
    ];
    Object.assign(stopped, { why: 'replied', turn: 'you', line: stopped.lastSaid, since: isoAt(at), seenAt: null });
  }

  return {
    seed: { now: state.now, boards: state.boards, cards, external, others: state.others ?? [], tool: state.tool ?? { name: 'Forge' } },
    pages,
  };
}

/** A small local stand-in for a decision page stored by the board. */
function examplePage(question) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const title = question.replace(PAGE_LINK, '').replace(/[:\s]+$/, '') || 'Página para decidir';
  const rows = [
    ['Avisar al cliente cuando el pago falla', 'Un aviso por correo y uno por WhatsApp, con el enlace para pagar.'],
    ['Reintentar el cobro a los 3 días', 'Si el banco lo rechaza otra vez, se avisa al dueño de la cuenta.'],
    ['Pausar la cuenta a los 10 días', 'Solo deja de responder el agente; los datos no se tocan.'],
  ];
  return `<!doctype html><html lang="es-MX"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
:root{--bg:#fff;--tx:#0f172a;--tx2:#475569;--bd:#e2e8f0;--pri:#2563eb;--s:#f8fafc}
@media (prefers-color-scheme:dark){:root{--bg:#16181c;--tx:#e7e9ec;--tx2:#a7aeb8;--bd:#262a31;--pri:#3b82f6;--s:#1f2228}}
body{margin:0;background:var(--bg);color:var(--tx);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:760px;margin:0 auto;padding:28px 24px 40px}
.k{font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--pri)}
h1{font-size:21px;margin:6px 0 6px;line-height:1.3}p.l{color:var(--tx2);margin:0 0 22px}
.row{display:flex;gap:16px;align-items:flex-start;padding:16px 0;border-top:1px solid var(--bd)}
.row .t{flex:1}.row b{display:block;font-weight:600}.row span{color:var(--tx2);font-size:14px}
.yn{display:flex;gap:6px;flex:none}button{height:36px;min-width:56px;padding:0 14px;border-radius:8px;border:1px solid var(--bd);background:var(--s);color:var(--tx);font:inherit;font-weight:500;cursor:pointer}
button.on{background:var(--pri);border-color:var(--pri);color:#fff}.send{margin-top:20px;background:var(--pri);border-color:var(--pri);color:#fff}
#ok{display:none;margin-top:12px;color:var(--tx2)}
</style></head><body><main>
<div class="k">Página para decidir</div><h1>${esc(title)}</h1>
<p class="l">Ejemplo de una página guardada en el tablero: se abre aquí mismo y no expira mientras la pregunta siga abierta.</p>
${rows.map(([b, s]) => `<div class="row"><div class="t"><b>${b}</b><span>${s}</span></div><div class="yn"><button class="on">Sí</button><button>No</button></div></div>`).join('')}
<button class="send" id="send">Enviar mis respuestas</button><div id="ok">En la maqueta no se envía nada.</div>
</main><script>
document.querySelectorAll('.yn').forEach(function(g){g.addEventListener('click',function(e){if(e.target.tagName!=='BUTTON')return;g.querySelectorAll('button').forEach(function(b){b.classList.toggle('on',b===e.target)})})});
document.getElementById('send').onclick=function(){document.getElementById('ok').style.display='block'};
</script></body></html>`;
}
