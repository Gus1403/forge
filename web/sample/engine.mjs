// The board's derivation and the iteration-8, 10 and 11 actions, in memory (docs/ref-api.md, "Iteration 7",
// "Iteration 8", "Iteración 10" and "Iteración 11"). Shared by the mock API (sample/server.mjs) and the maqueta build's in-browser fake
// (src/maqueta/api.ts), so both behave the same. A test double: no tmux, no auth, no persistence.
//
// A card is stored with its facts (`turn`, `why`, `line`, `since`, `seenAt`, `closedAt`, `questions`,
// `thread`, `awaitingReply`); `dot`, the shown `turn`, `column`, `old` and the inbox are derived here.

import { questionPriority } from '../../server/src/question-priority.ts';

const MIN = 60000;
const DAY = 24 * 60 * MIN;
const OLD_AFTER = 7 * DAY;
/** Questions and a waiting customer keep their dot until acted on; seen does not clear them. */
const STICKY = new Set(['question', 'customer']);
/** Iteration 10: besides a question and a waiting customer, only a delivery not seen yet ("Terminó: revisa") is the owner's. */
const DONE = new Set(['finished', 'done']);

/**
 * @param {{ boards: any[], cards: any[], external?: any[], replyMs?: number,
 *   later?: (fn: () => void, ms: number) => unknown, onChange?: () => void,
 *   reply?: (card: any, text: string) => string }} opts
 */
export function createEngine(opts) {
  // Iteration 11: like the server, a `todo` (Por hacer) column of an older config is not placed
  const boards = opts.boards.map((b) => (b.groups.includes('todo') ? { ...b, columns: b.columns.filter((_, i) => b.groups[i] !== 'todo'), groups: b.groups.filter((g) => g !== 'todo') } : b));
  const later = opts.later ?? ((fn, ms) => setTimeout(fn, ms));
  const changed = () => opts.onChange?.();
  const replyMs = opts.replyMs ?? 3000;
  const replyText = opts.reply ?? ((_c, text) => `Entendido: «${clip(text, 80)}». Lo hago así y te aviso cuando quede.`);
  const eng = {
    cards: opts.cards,
    /** Iteración 16: the owner's order of the list (docs/ref-api.md): Fijados, and the folders he keeps in Manual. */
    orders: { pinned: [], folders: {} },
    external: opts.external ?? [],
    /** Thread life: what Borrar took off the board, kept 30 days: `{card, deletedAt, purgeAt}`. */
    deleted: [],
    dismissed: new Set(),
    /** Iteration 13, "Cerradas sin ti": questions closed without the owner, `{cardId, question, closedAt, reason, by}`. */
    closed: opts.closed ?? [],
    /** Para ti: what the owner placed, and the order he saw when he did. */
    placedInbox: { ids: [], anchors: [] },
    placeInbox,
    closedList,
    reopen,
    out,
    hasConversation,
    state,
    find,
    touch,
    place,
    listMode,
    pinOrder,
    answer,
    answerOutside,
    message,
    seen,
    give,
    giveOptions,
    addPending,
    dismissQuestion,
    pageAnswer,
    openPage,
    attachments,
    order,
    move,
    end,
    remove,
    deletedList,
    restore,
    unread,
    next,
    /** Manual order per board and column (`<board>:<group>` → card ids), dropped when a card leaves its column. */
    manual: {},
  };
  const now = () => Date.now();
  const iso = (t = now()) => new Date(t).toISOString();

  function find(id) {
    return eng.cards.find((c) => c.id === id);
  }
  function touch(c) {
    c.updatedAt = iso();
    return c;
  }
  /** Not answered, or nothing proves that the answer arrived. */
  const isOpen = (q) => !q.answerPending || !!q.answerUncertain;
  const isOld = (q) => now() - Date.parse(q.askedAt) > OLD_AFTER;
  /** All open questions, newest first, with `old` computed. */
  function questionsOf(c) {
    return (c.questions ?? [])
      .map((q) => publicQuestion(q))
      .sort((a, b) => Date.parse(b.askedAt) - Date.parse(a.askedAt));
  }
  /** As the server shows a question: a "name: link" one reads "Página para decidir: <name>" with the link as its page. */
  function publicQuestion(q) {
    const only = PAGE_ONLY.exec(q.text);
    const page = q.page?.state === 'expired' ? { state: 'expired' } : q.page;
    return { via: 'board', ...q, text: readable(q.text), ...(only && !q.page ? { page: { url: only[2], state: 'unknown' } } : page ? { page } : {}), old: isOld(q), answerable: q.answerable ?? true };
  }
  /** The last 3 entries since the oldest open question, or the last 3 overall. */
  function threadOf(c, qs) {
    const all = c.thread ?? [];
    const oldest = qs.length ? Math.min(...qs.map((q) => Date.parse(q.askedAt))) : null;
    const since = oldest === null ? all : all.filter((e) => Date.parse(e.at) >= oldest);
    return since.slice(-3);
  }

  function out(c) {
    const board = boards.find((b) => b.id === c.board) ?? boards[0];
    const questions = questionsOf(c);
    const fresh = questions;
    let { turn, why, line, since } = c;
    // A session that works keeps working with its questions open ("1 pregunta para ti"), like the server.
    if (fresh.length && !c.closedAt && turn !== 'working') {
      turn = 'you';
      why = 'question';
      line = readable(fresh[0].text);
      since = fresh.at(-1).askedAt;
    }
    // Iteration 10: Para ti holds only a question, a delivery not seen yet and a waiting customer. A session that just
    // stopped, closed, failed, missed or replied rests. Iteration 11: a note is on no board (it is started at once).
    let dot;
    if (c.closedAt || c.kind === 'note' || turn !== 'you') dot = false;
    else if (STICKY.has(why)) dot = true;
    else if (DONE.has(why)) dot = !c.seenAt || Date.parse(c.seenAt) < Date.parse(since || 0);
    else dot = false;
    const shown = turn === 'you' && !dot ? 'rest' : turn;
    // marked unread by the owner: only the dot, its place does not change
    if (c.unread && !c.closedAt) dot = true;
    c.workingSince = shown === 'working' ? c.workingSince || iso() : null;
    const group = c.closedAt ? 'archived' : shown;
    const col = board.groups.indexOf(group);
    const { woke, unread: _unread, mockTasks, mockRollout, mockTermDraft, mockFresh, ...rest } = c;
    return {
      ...rest,
      conversationKept: c.conversationKept !== false,
      markedUnread: !!c.unread && !c.closedAt,
      // owner 2026-11-13: a thread switches at any time (a turn is interrupted); `switching` is the operation under way
      harness: { canSwitch: !!c.session && (c.kind === 'session' || c.kind === 'routine') && !!(opts.agents || []).find(agent => agent.id !== c.agent), ...(!c.session ? { reason: 'no pane' } : {}), targets: (opts.agents || []).filter(agent => agent.id !== c.agent).map(({ id, label, models }) => ({ agent: id, label, models })), switching: c.switching ?? null },
      limit: c.limit || null,
      pinned: c.pinned === true,
      name: c.name ?? null,
      workingSince: c.workingSince,
      turn: shown,
      // the 10 points (docs/ref-api.md "Activity"): a test sets `activity` on the card; else a turn while it works
      activity: c.activity ?? (shown === 'working' && !c.closedAt ? { state: 'turn' } : { state: 'none' }),
      nameSource: c.nameSource ?? (c.name ? 'owner' : 'first-words'),
      why,
      line,
      since,
      dot,
      column: col >= 0 ? col : Math.max(0, board.groups.indexOf('rest')),
      questions,
      questionsOpen: fresh.length,
      thread: threadOf(c, questions),
      awaitingReply: !!c.awaitingReply,
      canMessage: canMessage(c, board),
      // like the server: every Claude session card, and a Codex one with its rollout, while the general switch is on
      conversation: hasConversation(c),
    };
  }
  /** docs/ref-api.md iteration 9, increments 4 and 5: the general switch (`opts.conversation`, off in the maqueta) and a
   * Claude session with something to read (running, or asleep with its saved conversation: here one it can be woken
   * into), a Codex session whose rollout the server found (here `mockRollout`) or that a switch left with its history
   * (`segments`), or a routine's session (an automation's thread is a session like any other). */
  function hasConversation(c) {
    if (!opts.conversation || !['claude', 'codex'].includes(c.agent)) return false;
    // like the server (forge-draft): an automation's session thread has the conversation like any session
    if (!(c.kind === 'session' || c.kind === 'routine')) return false;
    // a Codex session started here writes its rollout from its first turn (mockFresh)
    if (c.agent === 'codex' && !c.mockRollout && !c.segments?.length && typeof c.mockFresh !== 'string') return false;
    return !!c.session || !!c.canWake;
  }
  /** Like the server's message route: a running session, a customer (its delivery hook), or a card that says so itself
   * (a routine whose session sleeps is started by the message). A routine without a session and a closed program session
   * receive nothing. */
  function canMessage(c, board) {
    if (c.canMessage !== undefined) return c.canMessage;
    if (c.kind === 'note') return false;
    if (c.session && c.agentState !== 'gone') return true;
    return !!board.customers;
  }

  const titleOf = (c) => c.customer?.name || (c.kind === 'session' ? c.work || c.summary : '') || c.title;
  // Iteration 10: questions first, then deliveries, then waiting customers (the order of the Para ti column).
  const RANK = { decision: 0, notice: 1, customer: 2 };
  const at = (c) => Date.parse(c.kind === 'note' ? c.updatedAt ?? c.createdAt : c.since ?? c.customer?.lastAt ?? c.activityAt ?? c.updatedAt) || 0;
  const groupOf = (c) => (boards.find((b) => b.id === c.board) ?? boards[0]).groups[c.column];

  /**
   * Every card in display order: per board and column, the manual order first, then the rest. Para ti: questions,
   * deliveries, customers, the one waiting longest on top; the other columns newest first.
   */
  function ordered() {
    const shown = eng.cards.filter((c) => c.kind !== 'note').map(out);
    // Card.waiting: questions other cards ask about work this card gave them (the question's own `for`), never in the inbox
    // Iteration 13: who waits for each question and since when (a customer, the card that gave the work, else the asking
    // session, blocked unless it works)
    for (const c of shown) for (const q of c.questions) { q.waits = waitsOf(c, q, shown); q.priority = questionPriority(q, new Date(now())); }
    for (const c of shown) c.waiting = shown.filter((x) => x.id !== c.id).flatMap((x) => x.questions.filter((q) => isOpen(q) && q.for === c.id).map((q) => ({ ...q, cardId: x.id })));
    const rank = (c) => (c.questionsOpen ? 0 : DONE.has(c.why) ? 1 : 2);
    const result = [];
    for (const board of boards) {
      board.groups.forEach((group, column) => {
        const key = `${board.id}:${group}`;
        const here = shown.filter((c) => c.board === board.id && c.column === column);
        const sorted = here.sort((a, b) => (group === 'you' ? rank(a) - rank(b) || at(a) - at(b) : at(b) - at(a)) || a.id.localeCompare(b.id));
        const ids = new Set(here.map((c) => c.id));
        const manual = (eng.manual[key] ?? []).filter((id) => ids.has(id));
        if (manual.length) eng.manual[key] = manual;
        else delete eng.manual[key];
        result.push(...manual.map((id) => sorted.find((c) => c.id === id)), ...sorted.filter((c) => !manual.includes(c.id)));
      });
    }
    return result;
  }

  function waitsOf(c, q, cards) {
    const board = boards.find((b) => b.id === c.board) ?? boards[0];
    // like the server: a customer waits only while their last message is unanswered, since then
    if (board.customers && c.customer?.lastFrom === 'customer') return { who: 'customer', name: c.customer.name || c.title, since: c.customer.waitingSince || c.customer.lastAt, blocked: true, rank: 0 };
    const giver = q.for && q.for !== c.id ? cards.find((x) => x.id === q.for) : null;
    if (giver) return { who: 'card', name: giver.customer?.name || giver.title, since: q.askedAt, blocked: true, rank: 1 };
    const blocked = c.turn !== 'working';
    return { who: 'session', name: c.title, since: q.askedAt, blocked, rank: blocked ? 2 : 3 };
  }
  /** Iteration 13: newest close first, like GET /api/questions/closed. */
  function closedList() {
    return eng.closed
      .map(({ cardId, question, closedAt, reason, by, reopenable = true }) => {
        const c = find(cardId);
        return { id: question.id, cardId, name: c ? c.customer?.name || c.title : cardId, title: (question.label || question.text).slice(0, 160), text: question.text, askedAt: question.askedAt, closedAt, reason, by, reopenable };
      })
      .sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt));
  }
  /** Reabrir: the question is open again on its card. */
  function reopen(questionId) {
    const entry = eng.closed.find((x) => x.question.id === questionId);
    if (!entry || entry.reopenable === false) return { status: entry ? 409 : 404 };
    const c = find(entry.cardId);
    if (!c) return { status: 409 };
    eng.closed = eng.closed.filter((x) => x !== entry);
    c.questions = [...(c.questions ?? []), entry.question];
    touch(c);
    changed();
    return { status: 200 };
  }

  // what followed each card in Para ti the last time it was there, so "Siguiente" still knows after it left
  const followers = new Map();
  // `State.inboxQuestionOrder` of the last inbox built
  let questionOrder = [];
  function inbox(cards = ordered()) {
    const items = [];
    for (const c of cards) {
      if (c.closedAt) continue;
      const fresh = c.questions;
      const yours = fresh.length > 0 || (c.dot && (DONE.has(c.why) || c.why === 'customer'));
      if (!yours && !c.questions.length) continue;
      const live = yours;
      const priority = fresh.length ? 'decision' : c.why === 'customer' ? 'customer' : 'notice';
      items.push({
        id: `c:${c.id}`,
        cardId: c.id,
        title: titleOf(c),
        priority,
        // an item with only old questions reads as its newest question
        why: live ? c.why : 'question',
        line: live ? c.line : c.questions[0].text,
        questions: c.questions,
        thread: c.thread,
        awaitingReply: c.awaitingReply,
        // an item with only old questions dates from its newest question
        since: live ? c.since : c.questions[0].askedAt,
        ...(c.why === 'finished' && c.delivery?.result ? { url: c.delivery.result } : {}),
        // (`mockOld`, a test control: every question of it is old, as the server says it)
        ...(live && !c.mockOld ? {} : { old: true }),
      });
    }
    // outside questions whose session has no card: one item each
    for (const x of eng.external) {
      const id = `x:${x.id}`;
      if (eng.dismissed.has(id) || eng.cards.some((c) => c.session === x.session || c.id === x.session)) continue;
      const q = publicQuestion({ id, ...(x.qlabel ? { label: x.qlabel } : {}), text: x.text, recommendation: x.recommendation, context: x.context, askedAt: x.since, via: x.via ?? 'whatsapp', ...(x.page ? { page: x.page } : {}) });
      q.waits = { who: 'session', name: x.label, since: x.since, blocked: true, rank: 2 };
      items.push({ id, cardId: null, title: x.label, priority: 'decision', why: 'question', line: q.text, questions: [q], thread: [], awaitingReply: false, since: x.since, ...(q.old ? { old: true } : {}) });
    }
    // Para ti by importance (docs/ref-api.md): the server's own rule for each question and its order
    const when = new Date(now());
    const level = { urgent: 0, important: 1, later: 3 };
    const ms = (t) => (t ? Date.parse(t) : Infinity);
    const mxn = (q) => (q?.amount ? q.amount.value * (q.amount.currency === 'USD' ? 18 : 1) : 0);
    const waited = (q) => (q?.waits?.who === 'customer' ? ms(q.waits.since) : Infinity);
    const less = (x, y) => (x === y ? 0 : x < y ? -1 : 1);
    const rank = (a, b) => level[a.priority.level] - level[b.priority.level] || less(ms(a.due), ms(b.due)) || mxn(b) - mxn(a);
    for (const i of items) {
      for (const q of i.questions) q.priority = questionPriority(q, when);
      i.questions = [...i.questions].sort((a, b) => Number(!isOpen(a)) - Number(!isOpen(b)) || rank(a, b) || ms(b.askedAt) - ms(a.askedAt) || a.id.localeCompare(b.id));
      const c = i.cardId ? find(i.cardId) : null;
      i.group = c?.customer?.name ? { key: `customer:${c.customer.name.toLowerCase()}`, label: c.customer.name } : { key: `card:${i.cardId ?? i.id}`, label: i.title };
    }
    // one comparison and the owner's placements, at two grains like the server: the items and every decision question
    const of = ({ i, q }) => (q && !isOpen(q) ? 4 : i.priority === 'notice' ? 2 : level[(q?.priority ?? i.computedPriority).level]);
    const compare = (a, b) => of(a) - of(b) || less(ms(a.q?.due), ms(b.q?.due)) || mxn(b.q) - mxn(a.q) || less(waited(a.q), waited(b.q)) || ms(a.q?.askedAt ?? a.i.since) - ms(b.q?.askedAt ?? b.i.since) || a.i.id.localeCompare(b.i.id) || (a.q?.id ?? '').localeCompare(b.q?.id ?? '');
    const best = (i) => i.questions.filter(isOpen).map((q) => ({ i, q })).sort(compare)[0]?.q;
    for (const i of items) i.computedPriority = i.priority === 'decision' ? best(i)?.priority ?? questionPriority({}, when) : questionPriority(i.priority === 'customer' ? { waits: { who: 'customer', since: i.since } } : {}, when);
    // what the owner placed (the server's rule: the top and the bottom hold; in the middle above its neighbour)
    const { anchors, ids } = eng.placedInbox;
    const isPlaced = (i) => ids.includes(i.id) && anchors.includes(i.id);
    for (const i of items) if (isPlaced(i)) i.placed = true;
    const free = anchors.map((id, at) => (ids.includes(id) ? -1 : at)).filter((at) => at >= 0);
    const placeRows = (rows) => {
      const top = [], bottom = [], middle = rows.filter((r) => !isPlaced(r.i));
      for (let at = anchors.length - 1; at >= 0; at--) {
        const own = rows.filter((r) => r.i.id === anchors[at] && isPlaced(r.i));
        if (!own.length) continue;
        if (!free.length || at < free[0]) top.unshift(...own);
        else if (at > free.at(-1)) bottom.unshift(...own);
        else {
          const under = anchors.slice(at + 1).map((id) => middle.findIndex((r) => r.i.id === id)).find((n) => n >= 0);
          middle.splice(under ?? middle.length, 0, ...own);
        }
      }
      return [...top, ...middle, ...bottom];
    };
    const sorted = placeRows(items.map((i) => ({ i, q: best(i) })).sort(compare)).map((r) => r.i);
    const taken = new Map();
    const each = items.flatMap((i) => (i.priority === 'decision' && i.questions.length ? i.questions.map((q) => ({ i, q })) : [{ i }])).sort(compare).map((r) => {
      if (!r.q) return r;
      const at = taken.get(r.i) ?? 0;
      taken.set(r.i, at + 1);
      return { i: r.i, q: r.i.questions[at] };
    });
    questionOrder = placeRows(each).filter((r) => r.i.priority === 'decision').map((r) => r.q?.id ?? r.i.id);
    const list = sorted.filter((i) => i.cardId).map((i) => i.cardId);
    list.forEach((id, i) => followers.set(id, list.slice(i + 1)));
    return sorted;
  }

  /** POST /api/inbox/place, like the server. */
  function placeInbox({ id, ids = [id], before, after, position, shown }) {
    const all = inbox().map((i) => i.id);
    if (!ids.length || !ids.every((x) => all.includes(x))) return { status: 400, error: 'inbox item not found' };
    const order = [...new Set([...(shown ?? []).filter((x) => all.includes(x)), ...all])].filter((x) => !ids.includes(x));
    if ((before ?? after) !== undefined && !order.includes(before ?? after)) return { status: 400, error: 'inbox anchor not found' };
    order.splice(before ? order.indexOf(before) : after ? order.indexOf(after) + 1 : position === 'bottom' ? order.length : 0, 0, ...ids);
    const auto = position === 'auto';
    const kept = eng.placedInbox.ids.filter((x) => !ids.includes(x) && all.includes(x));
    eng.placedInbox = { ids: auto ? kept : [...kept, ...ids], anchors: auto ? eng.placedInbox.anchors.filter((x) => !ids.includes(x)) : order };
    changed();
    return { status: 200, inbox: inbox(), inboxQuestionOrder: questionOrder };
  }

  /** Iteration 11, the server's rule: approved work pending, not working, no open question, and gone, closed, asleep or 48 h still. */
  function stuck(c) {
    const pending = c.pending ?? [];
    if (!pending.length || c.turn === 'working' || c.questionsOpen || c.why === 'question') return false;
    if (c.closedAt || c.asleep || c.agentState === 'gone' || (!c.session && c.kind === 'session')) return true;
    return now() - Date.parse(c.activityAt ?? pending.at(-1).at) >= 2 * DAY;
  }

  function state(extra = {}) {
    const cards = ordered();
    // owner 2026-11-13: a card can carry the server's new stuck mark ({code, label, since}); else the old rule's string.
    // 2026-12-07: a job mark held until its `showAt` (Forge told the session) does not count, like the server
    const marked = cards.map((c) => ({ ...c, stuck: c.stuck && typeof c.stuck === 'object' ? c.stuck : stuck(c) ? 'mock' : null }));
    // the 10 points, 9: how many cards are in a turn and how many only wait on their background work
    const count = (k) => marked.filter((c) => c.activity?.state === k).length;
    return { boards, cards: marked, inbox: inbox(marked), inboxQuestionOrder: questionOrder, stuck: marked.filter((c) => c.stuck && (typeof c.stuck !== 'object' || !c.stuck.showAt || Date.parse(c.stuck.showAt) <= Date.now())).length, now: iso(), lists: lists(marked), activityCounts: { turn: count('turn'), agents: count('agents'), command: count('command'), background: count('background') }, ...extra };
  }

  // ---------- iteración 16: the owner's order of the thread list (like the server's BoardService.listsOf) ----------
  const listed = (c) => !c.closedAt && c.kind !== 'note';
  const membersOf = (cards, list) => cards.filter((c) => listed(c) && (list === 'pinned' ? c.pinned : !c.pinned && c.board === list));
  function sequence(list, members, top) {
    const saved = list === 'pinned' ? eng.orders.pinned : eng.orders.folders[list]?.ids ?? [];
    const ids = new Set(members.map((c) => c.id));
    const kept = saved.filter((id) => ids.has(id));
    const rising = members.filter((c) => !kept.includes(c.id) && top(c)).map((c) => c.id);
    if (rising.length && list !== 'pinned') eng.orders.folders[list].ids = [...rising, ...eng.orders.folders[list].ids];
    const head = [...rising, ...kept];
    return [...head, ...members.filter((c) => !head.includes(c.id)).map((c) => c.id)];
  }
  function lists(cards) {
    const folders = {};
    for (const b of boards) folders[b.id] = eng.orders.folders[b.id] ? { mode: 'manual', ids: sequence(b.id, membersOf(cards, b.id), (c) => c.turn === 'working') } : { mode: 'priority', ids: [] };
    return { pinned: sequence('pinned', membersOf(cards, 'pinned'), () => false), folders };
  }
  /** PATCH pinned: a new pin goes last; unpinning leaves Fijados. */
  function pinOrder(c, pinned) {
    const now = lists(ordered()).pinned.filter((id) => id !== c.id);
    eng.orders.pinned = pinned ? [...now, c.id] : now;
  }
  /** POST /api/cards/:id/place. */
  function place(cardId, body) {
    const c = find(cardId);
    if (!c) return { status: 404, error: 'card not found' };
    const anchors = [body.before, body.after, body.position].filter((v) => v !== undefined && v !== null);
    if (anchors.length > 1 || (body.position != null && !['top', 'bottom'].includes(body.position))) return { status: 400, error: 'invalid place' };
    if (c.closedAt) return { status: 409, error: 'cannot place an archived card' };
    const list = body.list ?? (c.pinned ? 'pinned' : c.board);
    if (list !== 'pinned' && list !== c.board) return { status: boards.some((b) => b.id === list) ? 409 : 400, error: 'different folder' };
    const cards = ordered().map((x) => (x.id === cardId ? { ...x, pinned: list === 'pinned' } : x));
    const members = membersOf(cards, list);
    const ids = new Set(members.map((x) => x.id));
    const current = lists(cards);
    const manual = list !== 'pinned' && !!eng.orders.folders[list];
    const seed = Array.isArray(body.shown) && !manual ? body.shown : list === 'pinned' ? current.pinned : current.folders[list].ids;
    const base = [...new Set(seed.filter((id) => ids.has(id)))];
    for (const m of members) if (!base.includes(m.id)) base.push(m.id);
    const order = base.filter((id) => id !== cardId);
    const anchor = body.before ?? body.after;
    if (anchor != null && !order.includes(anchor)) return { status: 409, error: 'different folder' };
    const at = body.before ? order.indexOf(body.before) : body.after ? order.indexOf(body.after) + 1 : body.position === 'top' ? 0 : order.length;
    order.splice(at, 0, cardId);
    if (list === 'pinned') eng.orders.pinned = order;
    else eng.orders.folders[list] = { ids: order };
    if (c.pinned !== (list === 'pinned')) {
      c.pinned = list === 'pinned';
      if (!c.pinned) eng.orders.pinned = eng.orders.pinned.filter((id) => id !== cardId);
    }
    touch(c);
    changed();
    return { status: 200, card: out(c) };
  }
  /** POST /api/lists/:board/mode. */
  function listMode(list, mode, shown) {
    if (list === 'pinned' || !['priority', 'manual'].includes(mode)) return { status: 400, error: 'invalid mode' };
    if (!boards.some((b) => b.id === list)) return { status: 404, error: 'list not found' };
    if (mode === 'priority') delete eng.orders.folders[list];
    else if (!eng.orders.folders[list] || shown) eng.orders.folders[list] = { ids: Array.isArray(shown) ? [...new Set(shown)] : [] };
    changed();
    return { status: 200, lists: lists(ordered()) };
  }

  /** Iteration 11: a note given to a card (or started in it) is approved work that card owes until it delivers. */
  function addPending(target, note, by = note.createdBy === 'owner' || !note.createdBy ? 'owner' : note.createdBy) {
    target.pending = [...(target.pending ?? []).filter((p) => p.noteId !== note.id), { noteId: note.id, title: note.title, at: iso(), by }];
    touch(target);
  }

  // ---------- iteration 10: the owner moves, orders, closes and deletes cards ----------
  /** Places a card before another card of its column (null = last); the order stays while it is in that column. */
  function order(cardId, before) {
    const c = find(cardId);
    if (!c) return { status: 404, error: 'card not found' };
    if (before !== null && typeof before !== 'string') return { status: 400, error: 'invalid before' };
    const shown = out(c);
    const same = ordered().filter((x) => x.board === shown.board && x.column === shown.column);
    if (before !== null && !same.some((x) => x.id === before)) return { status: 409, error: 'different column' };
    if (before !== cardId) {
      const ids = same.map((x) => x.id).filter((id) => id !== cardId);
      ids.splice(before === null ? ids.length : ids.indexOf(before), 0, cardId);
      eng.manual[`${shown.board}:${groupOf(shown)}`] = ids;
    }
    touch(c);
    changed();
    return { status: 200, card: out(c) };
  }

  /**
   * Drops a card in a column: Para ti → En reposo is "seen" (refused while a question is open), Archivadas closes it,
   * the same column orders. Iteration 11: nothing is dropped on Trabajando (a note is started when it is written).
   */
  function move(cardId, to, before = null) {
    const c = find(cardId);
    if (!c) return { status: 404, error: 'card not found' };
    const shown = out(c);
    const board = boards.find((b) => b.id === shown.board) ?? boards[0];
    const from = groupOf(shown);
    if (!['rest', 'archived', 'working'].includes(to) || !board.groups.includes(to)) return { status: 409, error: 'invalid column' };
    if (to === from) return order(cardId, before);
    let res;
    if (to === 'rest' && from === 'you') {
      if ((c.questions ?? []).length) return { status: 409, error: 'has open questions' };
      Object.assign(c, { seenAt: iso(), delivery: null, repliedAt: undefined });
      touch(c);
      changed();
      res = { status: 200, card: out(c) };
    } else if (to === 'archived' && c.kind === 'note') {
      Object.assign(c, { closedAt: iso() });
      touch(c);
      changed();
      res = { status: 200, card: out(c) };
    } else if (to === 'archived') return end(cardId, false);
    else if (to === 'working' && c.kind === 'note') return { status: 409, error: 'invalid move' };
    else if (to === 'working') return { status: 409, error: 'only the session decides it is working' };
    else return { status: 409, error: 'invalid move' };
    return before !== null ? order(cardId, before) : res;
  }

  /** Cerrar: the session's CLI ends and the card is archived; a working one only with `force`. Reopen resumes it. */
  function end(cardId, force) {
    const c = find(cardId);
    if (!c) return { status: 404, error: 'card not found' };
    const board = boards.find((b) => b.id === c.board) ?? boards[0];
    if (c.kind !== 'session' || board.customers || board.routines || !board.groups.includes('archived')) return { status: 409, error: 'cannot archive' };
    if (c.workActive && !force) return { status: 409, error: 'working' };
    Object.assign(c, { closedAt: iso(), seenAt: iso(), session: null, agentState: 'gone', workActive: false, canWake: true, delivery: null, questions: [], turn: 'rest', why: 'closed' });
    touch(c);
    changed();
    return { status: 200, card: out(c) };
  }

  /** Borrar: its session stops, its questions close and it leaves every list; `restore` brings it back for 30 days. */
  function remove(cardId, force = false) {
    const c = find(cardId);
    if (!c) return { status: 204 };
    const board = boards.find((b) => b.id === c.board) ?? boards[0];
    if (c.kind === 'routine' || c.kind === 'session' && (board.customers || board.routines || !board.groups.includes('archived'))) return { status: 409, error: 'cannot archive' };
    if (c.kind === 'session' && c.workActive && !force) return { status: 409, error: 'working' };
    eng.cards = eng.cards.filter((x) => x !== c);
    if (c.kind === 'session') {
      Object.assign(c, { session: null, agentState: 'gone', workActive: false, questions: [], unread: false, turn: 'rest', why: 'closed', line: '', asleep: true, canWake: c.conversationKept !== false });
      eng.deleted.unshift({ card: c, deletedAt: iso(), purgeAt: iso(now() + 30 * DAY) });
    }
    changed();
    return { status: 204 };
  }
  /** GET /api/deleted, newest first. */
  function deletedList() {
    return eng.deleted.filter((x) => Date.parse(x.purgeAt) > now()).map(({ card: c, deletedAt, purgeAt }) => ({ id: c.id, name: c.name ?? c.title, board: c.board, agent: c.agent, deletedAt, purgeAt, wasArchived: !!c.closedAt, conversationKept: c.conversationKept !== false }));
  }
  /** POST /api/cards/:id/restore: as it was, archived or asleep; one that is already back is answered as it is. */
  function restore(cardId) {
    const at = eng.deleted.findIndex((x) => x.card.id === cardId && Date.parse(x.purgeAt) > now());
    if (at >= 0) {
      eng.cards.push(touch(eng.deleted.splice(at, 1)[0].card));
      changed();
    }
    const c = find(cardId);
    return c ? { status: 200, card: out(c) } : { status: 404, error: 'not found' };
  }
  /** POST /api/cards/:id/unread: its dot until it is opened. */
  function unread(cardId) {
    const c = find(cardId);
    if (!c) return { status: 404, error: 'not found' };
    c.unread = true;
    touch(c);
    changed();
    return { status: 200, card: out(c) };
  }

  /** The card after `after` in Para ti order (null at the end); one that just left still knows what followed it. */
  function next(after) {
    const list = inbox().filter((i) => i.cardId).map((i) => i.cardId);
    if (!after) return { status: 200, cardId: list[0] ?? null };
    const at = list.indexOf(after);
    if (at >= 0) return { status: 200, cardId: list[at + 1] ?? null };
    if (!followers.has(after)) return { status: 404, error: 'card not found' };
    return { status: 200, cardId: followers.get(after).find((id) => list.includes(id)) ?? null };
  }

  /** Delivers an answer: the question closes everywhere and, with nothing else open, the session takes it and works. */
  function answer(cardId, questionId, text) {
    const c = find(cardId);
    if (!c) return { status: 404 };
    const q = (c.questions ?? []).find((x) => x.id === questionId);
    if (!q) return { status: 409 };
    close(c, q);
    changed();
    return { status: 200, card: out(c), question: q };
  }
  function close(c, q) {
    c.questions = (c.questions ?? []).filter((x) => x !== q);
    if (!c.questions.length) Object.assign(c, { turn: 'working', why: null, line: '', since: iso(), agentState: 'busy' });
    touch(c);
  }
  function answerOutside(itemId, text) {
    const x = eng.external.find((e) => `x:${e.id}` === itemId);
    if (!x) return { status: 404 };
    eng.external = eng.external.filter((e) => e !== x);
    changed();
    return { status: 200, text };
  }
  function dismissQuestion(questionId) {
    for (const c of eng.cards) {
      const q = (c.questions ?? []).find((x) => x.id === questionId);
      if (q) {
        close(c, q);
        changed();
        return { status: 200 };
      }
    }
    const before = eng.external.length;
    eng.external = eng.external.filter((e) => `x:${e.id}` !== questionId);
    if (eng.external.length === before) return { status: 404 };
    changed();
    return { status: 200 };
  }
  function pageAnswer(questionId, text) {
    const c = eng.cards.find((x) => (x.questions ?? []).some((q) => q.id === questionId));
    if (!c) return { status: 404 };
    return answer(c.id, questionId, text);
  }
  /** An open question whose page the board stores: the only one a page upload starts on (docs/ref-api.md §4). */
  function openPage(questionId) {
    return eng.cards.some((c) => (c.questions ?? []).some((q) => q.id === questionId && q.page?.state === 'tablero'));
  }
  /**
   * A page answer with its attachments (docs/ref-api.md §4): `finished` maps each finished page upload id to
   * `{question, path}`. Returns the text to deliver (`\n\nAdjuntos:` and one `- label: path` line per file, in order),
   * or null when `uploads` is refused: not a list, more than 20, a bad label, or an id that is unknown, unfinished,
   * repeated or of another question. The caller consumes the ids once the answer went through.
   */
  function attachments(questionId, text, uploads, finished) {
    if (!Array.isArray(uploads) || uploads.length > 20) return null;
    const seen = new Set();
    const lines = [];
    for (const u of uploads) {
      const id = u && typeof u === 'object' ? u.uploadId : undefined;
      const file = typeof id === 'string' ? finished.get(id) : undefined;
      if (!file || file.question !== questionId || seen.has(id)) return null;
      if (u.label !== undefined && (typeof u.label !== 'string' || u.label.length > 120)) return null;
      seen.add(id);
      lines.push(u.label ? `- ${u.label}: ${file.path}` : `- ${file.path}`);
    }
    return lines.length ? `${text}\n\nAdjuntos:\n${lines.join('\n')}` : text;
  }

  function pushThread(c, entry) {
    c.thread = [...(c.thread ?? []), { ...entry, at: iso() }].slice(-20);
  }

  /** Writes to the session without closing anything; it answers a moment later ("Te contestó"). */
  function message(cardId, text) {
    const c = find(cardId);
    if (!c) return { status: 404 };
    if (c.kind === 'note') return { status: 400 };
    if (!canMessage(c, boards.find((b) => b.id === c.board) ?? boards[0])) return { status: 404 };
    pushThread(c, { from: 'owner', text });
    c.awaitingReply = true;
    const n = (c.messageSeq = (c.messageSeq ?? 0) + 1);
    // the session takes the message and works on it; a "Te contestó" waiting for the owner is answered by it
    if (c.kind !== 'routine') Object.assign(c, { why: null, line: '', turn: 'working', since: iso(), agentState: 'busy' });
    touch(c);
    later(() => {
      if (!eng.cards.includes(c) || c.messageSeq !== n) return;
      const said = replyText(c, text);
      pushThread(c, { from: 'session', text: said });
      c.awaitingReply = false;
      Object.assign(c, { turn: 'you', why: 'replied', line: said, lastSaid: said, since: iso(), agentState: 'idle' });
      touch(c);
      changed();
    }, replyMs);
    changed();
    return { status: 200, card: out(c) };
  }

  function seen(cardId) {
    const c = find(cardId);
    if (!c) return { status: 404 };
    c.seenAt = iso();
    c.unread = false;
    touch(c);
    changed();
    return { status: 200 };
  }

  /** Sessions a note can go to (session cards, like the server): the one that wrote it, then the ones that touch the same, then by last activity. */
  function giveOptions(noteId) {
    const note = find(noteId);
    if (!note || note.kind !== 'note') return { status: 404 };
    const sessions = eng.cards.filter((c) => c.kind === 'session');
    const creator = sessions.find((c) => c.id === note.createdBy);
    const crosses = sessions.filter((c) => c !== creator && (note.touches ?? []).some((t) => (c.touches ?? []).includes(t)));
    const at = (c) => Date.parse(c.activityAt ?? c.updatedAt ?? 0) || 0;
    const rest = sessions.filter((c) => c !== creator && !crosses.includes(c)).sort((a, b) => at(b) - at(a));
    const options = [creator, ...crosses, ...rest].filter(Boolean).map((c) => ({ cardId: c.id, title: (c.work || c.summary || c.title).split('\n')[0].slice(0, 120), session: c.session, activityAt: c.activityAt, creator: c === creator }));
    return { status: 200, options };
  }

  function give(noteId, cardId) {
    const note = find(noteId);
    const target = find(cardId);
    if (!note || note.kind !== 'note' || !target || !['session', 'routine'].includes(target.kind) || !target.session) return { status: 404 };
    pushThread(target, { from: 'owner', text: (note.brief || note.work || note.title).split('\n')[0] });
    target.awaitingReply = true;
    addPending(target, note);
    Object.assign(note, { closedAt: iso(), givenTo: cardId, why: null, turn: 'rest' });
    touch(note);
    changed();
    return { status: 200, card: out(note) };
  }

  return eng;
}

/** A question that is only `name: link` reads "Página para decidir: <name>" (iteration 7 rule, kept). */
const PAGE_ONLY = /^\s*(.+?)\s*:\s*(https?:\/\/\S+)\s*$/;
export function readable(text) {
  const only = PAGE_ONLY.exec(String(text ?? ''));
  return only ? `Página para decidir: ${only[1]}` : String(text ?? '');
}

export function clip(text, n) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
