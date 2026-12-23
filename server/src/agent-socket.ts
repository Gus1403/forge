import { ownerLabel } from './addons.js';
import { createServer, createConnection, type Server as NetServer } from 'node:net';
import { chmod, mkdir, unlink, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { BoardService } from './cards.js';
import { boardNamePrefix, homeBoard, normalizeSessionName, socketPath } from './config.js';
import { conversationFiles } from './links.js';
import { codexRollout } from './rollouts.js';
import { send, tmux } from './tmux.js';
import { automaticSend, routineDraftWait } from './conversation-parity.js';
import { pickHome } from './agents.js';
import { createSession, waitForSessionReady } from './sessions.js';
import { askFormat, askHint } from './ask-format.js';
import { forgeThreadRequest, forgeFolderRequest, forgeAccountRequest, ThreadReferenceError } from './forge-threads.js';

// $TMUX is "<socket>,<server pid>,<session number>" (the number has no "$"); $TMUX_PANE ("%N") is the most exact target.
export function tmuxTarget(raw: string, pane?: unknown): string | null {
  if (typeof pane === 'string' && /^%\d+$/.test(pane)) return pane;
  const token = raw.split(',').at(-1)!.replace(/^\$/, '');
  return /^\d+$/.test(token) ? `$${token}` : null;
}
async function sessionName(board: BoardService, raw: unknown, pane?: unknown): Promise<string> {
  if (typeof raw !== 'string' || !raw) throw new Error('session required');
  const checked = (name: string) => {
    if (board.reservedSession(name)) throw new Error('Session name reserved for another thread. Rename this tmux session before using forge.');
    return name;
  };
  if (!raw.includes(',')) return checked(raw);
  const target = tmuxTarget(raw, pane);
  if (!target) throw new Error('invalid session');
  return checked((await tmux(board.config, ['display-message', '-p', '-t', target, '#{session_name}'])).trim());
}
const starting = new WeakMap<BoardService, Set<string>>();
async function missingConversation(board: BoardService, id: string, agent?: string | null) {
  const { resumeHome, resumeId } = board.store.cards[id] || {};
  if (!resumeHome || !resumeId) return false;
  if (agent === 'codex') return !await codexRollout(resumeHome, undefined, resumeId);
  if (agent !== 'claude') return false;
  try { return !(await conversationFiles(board.config, resumeHome, undefined, resumeId)).length; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
}

/** `reported`: whether this very run already gave its result; its card is then left as that result put it. */
export async function runRoutine(board: BoardService, id: unknown, context: unknown, draftWaitMs = routineDraftWait(), reported?: () => Promise<boolean>) {
  const routine = typeof id === 'string' ? board.config.routines?.find(item => item.id === id) : undefined;
  if (!routine) throw new Error('routine not found');
  if (!routine.session) throw new Error('routine has no session');
  if (context !== undefined && (typeof context !== 'string' || context.length > 1000 || /[\r\n\u2028\u2029]/.test(context))) throw new Error('invalid context');
  let active = starting.get(board);
  if (!active) { active = new Set(); starting.set(board, active); }
  if (active.has(routine.id)) throw new Error('routine already running');
  active.add(routine.id);
  try {
    await board.refresh();
    const card = board.card(`routine-${routine.id}`)!;
    if (card.runningSince && board.now().getTime() < Date.parse(card.runningSince) + (routine.maxMinutes ?? 120) * 60000) throw new Error('routine already running');
    const prompt = `${routine.prompt ?? 'Corre tu rutina de hoy.'}${context ? `\n${context}` : ''}`;
    let pane = board.pane(card.id);
    // Its session is gone or its pane is at a shell, and its conversation is known: resume it (iteration 12).
    if (!pane || pane.dead || card.agentState === 'gone' || !card.agent) {
      if (board.automations.has(routine.id) && (!card.conversationKept || await missingConversation(board, card.id, card.agent || routine.agent))) {
        if (pane) {
          // Never type the launch command into an undetected program.
          if (!pane.dead && !['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh'].includes(pane.command)) throw new Error('screen blocked');
          const item = board.automations.get(routine.id), agent = board.config.agents[item.agent];
          const home = await pickHome(board.config, item.agent);
          if (!home) throw new Error('no account home');
          const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
          const command = `exec env ${agent.homeEnv}=${quote(home)} ${agent.launch.replaceAll('{model}', quote(item.model))}`;
          if (pane.dead) await tmux(board.config, ['respawn-pane', '-t', pane.id, '-c', item.dir, command]);
          else await send(board.config, pane.id, `cd ${quote(item.dir)} && ${command}`);
        }
        board.automations.clearConversation(routine.id);
        await board.store.save();
        if (pane) await waitForSessionReady(board, card.id, routine.agent!, routine.session);
      } else if (card.canWake) {
        await board.wakeReady(card.id, 'routine run');
        pane = board.pane(card.id);
      } else if (pane && board.automations.has(routine.id)) throw new Error('screen blocked');
    }
    if (pane) {
      // A refresh can see a generic process while the routine still requires a guarded composer.
      const live = board.card(card.id)?.agent;
      const kind = live === 'claude' || live === 'codex' ? live : routine.agent ?? Object.keys(board.config.agents)[0];
      if (kind === 'claude' || kind === 'codex') await automaticSend(board.config, pane.id, prompt, board.conversationSource(card.id), draftWaitMs, false, kind);
      else await send(board.config, pane.id, prompt);
    }
    else await board.startRoutineSession(routine.id, prompt);
    if (await reported?.()) return board.card(card.id)!;
    return await board.routine('start', routine.id, undefined, undefined, undefined);
  } finally { active.delete(routine.id); }
}
// `forge note start` and `forge note add --start`: a session starts a note's session at once, or gives the note to the
// session that owns the topic (docs/ref-api.md, agent socket).
async function startNote(board: BoardService, request: { session?: string; pane?: string }, args: Record<string, unknown>, noteId: unknown) {
  const note = typeof noteId === 'string' ? board.card(noteId) : null;
  if (note?.kind !== 'note') throw new Error('not a note');
  const starter = request.session ? await sessionName(board, request.session, request.pane) : typeof args.from === 'string' ? board.config.routines?.find(routine => routine.id === args.from)?.session || `routine-${args.from}` : 'una sesión';
  if (args.to !== undefined) {
    const find = () => typeof args.to === 'string' ? board.card(args.to) || board.card(board.cardForSession(args.to)) || board.state.cards.find(card => card.session === args.to) : null;
    const target = find() || (typeof args.to === 'string' ? await board.refresh().then(find) : null);
    if (!target || !['session', 'routine'].includes(target.kind)) throw new Error('card not found');
    const targetBoard = board.config.boards.find(item => item.id === target.board);
    if (target.kind === 'session' && !targetBoard?.customers && (!board.pane(target.id) || target.agentState === 'gone')) {
      await board.wakeReady(target.id, `note start --to (${starter})`);
    }
    await board.give(note.id, target.id, starter);
    return { ok: true, card: await board.recordStartedBy(note.id, starter) };
  }
  let name: string;
  if (args.name !== undefined) {
    if (typeof args.name !== 'string') throw new Error('invalid name');
    name = normalizeSessionName(args.name);
  } else {
    const base = `${boardNamePrefix(homeBoard(board.config))}${normalizeSessionName(note.title).slice(0, 36) || 'note'}`;
    const taken = (candidate: string) => board.state.cards.some(card => card.id === candidate) || board.state.others.some(other => other.session === candidate) || board.config.routines?.some(routine => routine.session === candidate);
    name = base;
    for (let suffix = 2; taken(name); suffix++) name = `${base}-${suffix}`;
  }
  const { agent, model } = board.newSessionDefaults(name);
  return { ok: true, card: await createSession(board, { name, agent, model, account: 'auto', fromNote: note.id, transport: args.transport }, undefined, starter) };
}
export async function handleAgentRequest(board: BoardService, request: { cmd?: string; args?: Record<string, unknown>; session?: string; pane?: string }): Promise<{ ok: boolean; data?: unknown; card?: import('./types.js').Card; state?: import('./types.js').State | 'open' | 'answered' | 'closed'; cardId?: string; deletedId?: string; questionId?: string; question?: import('./types.js').Question; questions?: unknown[]; action?: string; hint?: string; url?: string; updated?: boolean; answer?: string | null; saved?: unknown; answeredAt?: string | null; }> {
  const args = request.args || {};
  if (request.cmd === 'forge-thread') {
    const session = request.session ? await sessionName(board, request.session, request.pane) : undefined;
    const own = session ? board.cardForSession(session) : undefined;
    return forgeThreadRequest(board, String(args.action || ''), args, own, own ? board.card(own) : undefined);
  }
  if (request.cmd === 'forge-folder') return forgeFolderRequest(board, String(args.action || ''), args);
  if (request.cmd === 'forge-account') return forgeAccountRequest(board);
  const threadCommands = new Set(['card-pin', 'card-rename', 'card-archive', 'card-reopen', 'card-delete', 'card-harness', 'card-move']);
  if (request.session && (args.card !== undefined || args.session !== undefined) && !threadCommands.has(request.cmd || '') && !(request.cmd === 'done' && typeof args.card === 'string' && board.card(args.card)?.kind === 'note')) throw new Error('explicit card or session only outside tmux');
  if (threadCommands.has(request.cmd || '')) {
    const target = args.card === undefined ? board.cardForSession(await sessionName(board, args.session || request.session, request.pane)) : args.card;
    if (typeof target !== 'string' || !target) throw new Error('card not found');
    const find = () => board.card(target) || board.card(board.cardForSession(target)) || board.state.cards.find(card => card.session === target);
    const card = find() || await board.refresh().then(find);
    if (!card) throw new Error('card not found');
    const expected = card.kind === 'session' && card.sessionId && card.sessionCreated ? { sessionId: card.sessionId, sessionCreated: card.sessionCreated } : undefined;
    if (request.cmd === 'card-pin') return { ok: true, card: await board.patch(card.id, { pinned: args.off !== true }) };
    if (request.cmd === 'card-rename') return { ok: true, card: await board.patch(card.id, { name: args.name }) };
    if (request.cmd === 'card-archive') return { ok: true, card: await board.move(card.id, 'archived', null, expected) };
    if (request.cmd === 'card-reopen') return { ok: true, card: await board.reopenCard(card.id) };
    if (request.cmd === 'card-harness') return { ok: true, card: await board.switchHarness(card.id, args.agent, args.model, args.transport, args.effort) };
    // Iteración 16: the same place in the list the owner gives by dragging; an anchor is a card id or a session name
    if (request.cmd === 'card-move') {
      const anchorOf = (value: unknown) => typeof value !== 'string' ? value : (board.card(value) || board.card(board.cardForSession(value)) || board.state.cards.find(other => other.session === value))?.id ?? value;
      return { ok: true, card: await board.placeInList(card.id, { before: anchorOf(args.before), after: anchorOf(args.after), position: args.top === true ? 'top' : args.bottom === true ? 'bottom' : undefined }) };
    }
    if (request.cmd === 'card-delete') {
      if (args.yes !== true) throw new Error('card delete needs --yes');
      await board.deleteCard(card.id, false, expected);
      return { ok: true, deletedId: card.id };
    }
  }
  if (request.cmd === 'ask-mine') {
    if (args.card !== undefined) throw new Error('session required');
    const session = await sessionName(board, args.session || request.session, request.pane);
    return { ok: true, questions: board.openQuestions(board.cardForSession(session)) };
  }
  if (request.cmd === 'answer') {
    if (typeof args.questionId !== 'string' && typeof args.notifyId !== 'string') throw new Error('questionId or notifyId and text required');
    // The owner answered in this session's pane: it passes his exact words on (iteration 13).
    if (args.relay !== undefined) {
      if (!request.session) throw new Error('relay only from a session');
      await board.relayAnswer(board.cardForSession(await sessionName(board, request.session, request.pane)), args.questionId, args.notifyId, args.relay); return { ok: true };
    }
    if (typeof args.text !== 'string') throw new Error('questionId or notifyId and text required');
    if (request.session && board.questionCardByNotice(args.questionId, args.notifyId) !== board.cardForSession(await sessionName(board, request.session, request.pane))) throw new Error('question belongs to another card; if the owner answered it here, pass his exact words with: forge answer --question-id <id> --relay "<his words>"');
    await board.answerByNotice(args.questionId, args.notifyId, args.text); return { ok: true };
  }
  // The board refreshes on its own; a full pass here made every command wait 6–20 s under load (2026-10-31).
  if (request.cmd === 'board') return { ok: true, state: board.state };
  // `forge wake <session>` (iteration 12): from any pane, for another session; it waits until that one is ready.
  if (request.cmd === 'wake') {
    const target = args.target;
    if (typeof target !== 'string' || !target) throw new Error('card not found');
    const find = () => board.card(target) || board.card(board.cardForSession(target)) || board.state.cards.find(card => card.session === target);
    const card = find() || await board.refresh().then(find);
    if (!card || !['session', 'routine'].includes(card.kind)) throw new Error('card not found');
    if (board.pane(card.id) && card.agentState !== 'gone') return { ok: true, card };
    if (board.config.boards.find(item => item.id === card.board)?.customers) return { ok: true, card: await board.wake(card.id, 'forge wake') };
    await board.wakeReady(card.id, 'forge wake');
    return { ok: true, card: board.card(card.id)! };
  }
  if (request.cmd === 'page-answers') return { ok: true, ...board.pageAnswers(args.ref) };
  if (request.cmd === 'page-close') {
    if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('reason required');
    const questionId = board.pageAnswers(args.ref).questionId;
    if (!board.store.questions[questionId]) throw new Error('question not found');
    if (request.session && board.questionCard(questionId) !== board.cardForSession(await sessionName(board, request.session, request.pane))) throw new Error('question belongs to another card');
    if (board.store.questions[questionId].closedAt) return { ok: true };
    return board.closeQuestion(questionId, args.reason, request.session ? 'session' : 'outside');
  }
  if (request.cmd === 'routine') {
    let id = args.id;
    if (id === undefined && ['start', 'run', 'done'].includes(String(args.action))) {
      const session = await sessionName(board, request.session, request.pane);
      id = board.config.routines?.find(item => item.session === session)?.id;
    }
    if (typeof id === 'string' && board.automations.has(id)) {
      if (args.action === 'run') { await board.automations.run(id, 'agent', null, args.context as string | undefined); return { ok: true, card: board.card(`routine-${id}`) }; }
      if (args.action === 'start') { await board.automations.start(id); return { ok: true, card: board.card(`routine-${id}`) }; }
      if (args.action === 'done') { await board.automations.done(id, args.status as 'ok' | 'needs' | 'failed' | undefined, args.summary as string | undefined, args.result as string | undefined, args.run); return { ok: true, card: board.card(`routine-${id}`) }; }
    }
    if (args.action === 'run') return { ok: true, card: await runRoutine(board, id, args.context) };
    return { ok: true, card: await board.routine(args.action, id, args.status, args.summary, args.result) };
  }
  if (request.cmd === 'automation') {
    const action = args.action;
    const caller = request.session ? await sessionName(board, request.session, request.pane) : '';
    let id = args.id;
    if (id === undefined && action !== 'list' && action !== 'create') id = Object.values(board.store.automations).find(item => item.session === caller)?.id;
    if (action === 'list') return { ok: true, data: await board.automations.list() };
    if (action === 'create') {
      if (Object.values(board.store.automations).some(item => item.session === caller)) throw new Error('an automation session cannot create another automation');
      return { ok: true, data: await board.automations.create(args.input as Record<string, unknown>, caller || 'agent') };
    }
    if (typeof id !== 'string') throw new Error('automation id required');
    if (action === 'show') return { ok: true, data: await board.automations.detail(id) };
    if (action === 'dir') return { ok: true, data: board.automations.directory(id) };
    if (action === 'runs') return { ok: true, data: { runs: board.automations.runs(id, args.before === undefined ? undefined : Number(args.before)) } };
    if (action === 'edit') return { ok: true, data: await board.automations.edit(id, args.input as Record<string, unknown>) };
    if (action === 'pause') return { ok: true, data: await board.automations.pause(id) };
    if (action === 'resume') return { ok: true, data: await board.automations.resume(id) };
    if (action === 'run') return { ok: true, data: await board.automations.run(id, 'agent') };
    if (action === 'start') return { ok: true, data: await board.automations.start(id) };
    if (action === 'done') return { ok: true, data: await board.automations.done(id, args.status as 'ok' | 'needs' | 'failed' | undefined, args.summary as string | undefined, args.result as string | undefined, args.run) };
    if (action === 'delete') { if (args.yes !== true) throw new Error('automation delete needs --yes'); await board.automations.remove(id); return { ok: true, data: { deletedId: id } }; }
    throw new Error('invalid automation action');
  }
  if (request.cmd === 'note-add') {
    const card = await board.addRoutineNote(args.title, args.work ?? '', args.board, args.from, args.from === undefined ? await sessionName(board, request.session, request.pane).catch(() => undefined) || undefined : undefined);
    return args.keep === true ? { ok: true, card } : startNote(board, request, args, card.id);
  }
  if (request.cmd === 'note-start') return startNote(board, request, args, args.noteId);
  if (request.cmd === 'note-close') {
    const by = request.session ? await sessionName(board, request.session, request.pane) : ownerLabel(board.config);
    return { ok: true, card: await board.closeNote(args.noteId, args.reason, args.givenTo, by) };
  }
  if (request.cmd === 'ask-close') {
    if (typeof args.questionId !== 'string' || typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('questionId and reason required');
    if (request.session && board.questionCard(args.questionId) !== board.cardForSession(await sessionName(board, request.session, request.pane))) throw new Error('question belongs to another card');
    return board.closeQuestion(args.questionId, args.reason, board.replacement(args.questionId, args.replacedBy) ? 'system' : request.session ? 'session' : 'outside');
  }
  // Iteration 13: open questions with staleness facts, and the daily routine's verdict on one (log-only until `on`).
  if (request.cmd === 'questions') return { ok: true, questions: board.questionFacts() };
  if (request.cmd === 'ask-facts') {
    if (typeof args.questionId !== 'string') throw new Error('questionId required');
    if (request.session && board.questionCard(args.questionId) !== board.cardForSession(await sessionName(board, request.session, request.pane))) throw new Error('question belongs to another card');
    const by = request.session ? await sessionName(board, request.session, request.pane) : 'outside';
    return { ok: true, question: await board.setQuestionFacts(args.questionId, Object.fromEntries(['due', 'amount', 'impact'].filter(key => key in args).map(key => [key, args[key]])), by) };
  }
  if (request.cmd === 'ask-options') {
    if (typeof args.questionId !== 'string') throw new Error('questionId required');
    // Like ask-facts: a session sets its own card's options; a caller outside tmux (the host's backfill) is recorded as backfill.
    if (request.session && board.questionCard(args.questionId) !== board.cardForSession(await sessionName(board, request.session, request.pane))) throw new Error('question belongs to another card');
    return { ok: true, question: await board.setQuestionOptions(args.questionId, args, request.session ? 'session' : 'backfill') };
  }
  // Iteration 13: one line on another card (the coordination rule's trace); no wake, no note, no move.
  if (request.cmd === 'card-line') {
    const by = request.session ? await sessionName(board, request.session, request.pane) : typeof args.from === 'string' && args.from.trim() ? args.from.trim().slice(0, 80) : 'fuera de tmux';
    return { ok: true, card: await board.addCardLine(args.to, args.text, by) };
  }
  if (request.cmd === 'close-stale') return board.closeStale(args.questionId, args.reason, request.session ? await sessionName(board, request.session, request.pane).catch(() => 'tmux') : 'outside');
  const id = typeof args.card === 'string' ? args.card : board.cardForSession(await sessionName(board, args.session || request.session, request.pane));
  if (!board.card(id)) await board.refresh();
  if (request.cmd === 'whoami') return { ok: true, cardId: id };
  const moving = request.cmd === 'ask' && args.silent === true && args.legacyId !== undefined;
  const card = board.card(id) || (['ask', 'page-publish'].includes(request.cmd || '') && typeof args.card !== 'string' ? await board.attachSession(id).catch(error => { if (moving) return null; throw error; }) : null);
  if (!card && !moving) throw new Error('card not found');
  if (request.cmd === 'note') return { ok: true, card: await board.patch(id, { ...(args.work !== undefined ? { work: String(args.work) } : {}), ...(args.touches !== undefined ? { touches: String(args.touches).split(',').map(item => item.trim()).filter(Boolean) } : {}), ...(args.requestedBy !== undefined ? { requestedBy: String(args.requestedBy) } : {}) }) };
  if (request.cmd === 'done') return { ok: true, card: card?.kind === 'note' ? await board.closeNote(id, args.reason) : await board.deliver(id, args.reason, args.result) };
  if (request.cmd === 'link') return { ok: true, card: await board.addCardLink(id, args.title, args.url) };
  if (request.cmd === 'clear') return { ok: true, card: await board.patch(id, { need: null, needReason: '' }) };
  if (request.cmd === 'ask') {
    const question = await board.ask(id, String(args.text || ''), args.recommendation as string | undefined, args.context as string | undefined, args.page as string | undefined, args.label as string | undefined, { askedAt: args.askedAt as string | undefined, silent: args.silent === true, notifyId: args.notifyId, legacyId: args.legacyId, for: args.for, due: args.due, amount: args.amount, impact: args.impact, options: args.options, recommended: args.recommended, multi: args.multi, message: args.message, factsBy: request.session ? await sessionName(board, request.session, request.pane) : 'outside' });
    // Iteration 13, NEW MACHINERY (log-only first): what the question carries of the decision format; never refuses.
    if (args.silent === true) return { ok: true, questionId: question.id };
    const format = askFormat(args);
    const held = await board.recordAskFormat(question.id, format);
    const hint = askHint(format, question.id, held);
    return { ok: true, questionId: question.id, ...(hint ? { hint } : {}) };
  }
  if (request.cmd === 'page-publish') return { ok: true, ...await board.publishPage(id, args.file, args.title, args.key, args.question, args.recommendation, args.context) };
  throw new Error('unknown command');
}
export async function startAgentSocket(board: BoardService): Promise<NetServer> {
  const path = socketPath(board.config);
  await mkdir(dirname(path), { recursive: true });
  const probe = await new Promise<'live' | 'stale' | 'missing'>(resolve => {
    const connection = createConnection(path);
    connection.once('connect', () => { connection.end(); resolve('live'); });
    connection.once('error', error => resolve((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'stale'));
  });
  if (probe === 'live') throw new Error('agent socket already in use');
  if (probe === 'stale') await unlink(path);
  // Half-open: a client may send its line and then shut down its write side (FIN); the answer must still reach it.
  const server = createServer({ allowHalfOpen: true }, socket => {
    let buffer = ''; let answering = false;
    socket.on('error', () => {});
    // a client that ends without a whole line gets no answer, and its socket must not stay open
    socket.on('end', () => { if (!answering) socket.end(); });
    socket.on('data', data => {
      // one request, one response: anything after the first whole line is ignored
      if (answering) return;
      buffer += data.toString();
      if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const line = buffer.slice(0, end); buffer = ''; answering = true;
      Promise.resolve().then(async () => {
        const request = JSON.parse(line);
        const card = typeof request.session === 'string' ? board.store.cards[request.session] : null;
        if (card?.deletedAt) throw new Error('Session name reserved for a deleted thread. Rename this tmux session before using forge.');
        if (card?.transport === 'protocol') {
          const saved = JSON.parse(await readFile(join(dirname(board.store.path), 'protocol', request.session, 'launch.json'), 'utf8'));
          const expected = Buffer.from(String(saved.token || '')), supplied = Buffer.from(String(request.token || ''));
          if (!expected.length || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new Error('invalid protocol identity');
        }
        return handleAgentRequest(board, request);
      }).then(result => socket.end(JSON.stringify(result) + '\n'), error => socket.end(JSON.stringify({ ok: false, error: String(error.message || error), ...(error instanceof ThreadReferenceError ? { code: error.code, candidates: error.candidates } : {}) }) + '\n'));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, () => { server.off('error', reject); resolve(); }); });
  await chmod(path, 0o600);
  return server;
}
