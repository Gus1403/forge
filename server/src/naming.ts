import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BoardService } from './cards.js';
import type { Card } from './types.js';
import { ConversationService } from './conversation.js';
import { pickHome } from './agents.js';

const run = promisify(execFile);
const JOINING = new Set(['a', 'al', 'and', 'con', 'de', 'del', 'el', 'en', 'for', 'in', 'la', 'las', 'los', 'of', 'on', 'or', 'para', 'por', 'the', 'to', 'un', 'una', 'y']);
export function validTitle(raw: string): string | null {
  const value = raw.trim();
  if (value.length > 80 || /[\r\n"'“”‘’`]|[.!?…]$/.test(value)) return null;
  const words = value.split(/\s+/u);
  if (words.length < 3 || words.length > 5 || !/^\p{Lu}[\p{L}\p{N}-]*$/u.test(words[0]) || words.some(word => !/^[\p{L}\p{N}-]+$/u.test(word)) || JOINING.has(words.at(-1)!.toLowerCase())) return null;
  if (words.slice(1).every(word => /^\p{Lu}/u.test(word))) return null;
  return value;
}

/** One bounded, no-tools Claude CLI call; the logged-in subscription supplies authentication without an API key. */
export class AutoNamer {
  private running = new Set<string>();
  private active = 0;
  private queue: string[] = [];
  private conversation: ConversationService;
  private unsubscribe: () => void;
  constructor(private board: BoardService) {
    this.conversation = new ConversationService(board, false);
    this.unsubscribe = board.subscribe(state => {
      if (board.config.naming?.enabled === false) return;
      for (const card of state.cards) if (this.eligible(card) && !this.running.has(card.id) && !this.queue.includes(card.id)) this.queue.push(card.id);
      this.drain();
    });
  }
  private eligible(card: Card | undefined) {
    return !!card && card.kind === 'session' && card.nameSource === 'first-words' && !!card.createdAt && card.conversation && !!card.sessionId && card.activity.state !== 'turn' && !this.board.store.cards[card.id]?.namingAttempted;
  }
  private drain() {
    while (this.active < 2 && this.queue.length) {
      const id = this.queue.shift()!;
      if (!this.eligible(this.board.card(id))) continue;
      this.active++; this.running.add(id);
      void this.name(id).finally(() => { this.active--; this.running.delete(id); this.drain(); });
    }
  }
  private async firstExchange(id: string) {
    let before: string | null = null, events: any[] = [];
    for (let page = 0; page < 10; page++) {
      const result = await this.conversation.page(id, before, 100, true);
      events = [...result.events, ...events];
      if (!result.before) break;
      before = result.before;
    }
    const user = events.find(event => event.k === 'user' && typeof event.text === 'string');
    const answer = user && events.find(event => event.k === 'text' && typeof event.md === 'string' && Date.parse(event.at || '') >= Date.parse(user.at || ''));
    return user && answer ? { user: user.text.slice(0, 1500), answer: answer.md.slice(0, 1500) } : null;
  }
  private async name(id: string) {
    let exchange;
    try { exchange = await this.firstExchange(id); }
    catch {
      const saved = this.board.store.cards[id];
      if (saved) { saved.namingAttempted = true; await this.board.store.save().catch(() => {}); }
      const model = this.board.config.naming?.model || 'haiku';
      await appendFile(join(dirname(this.board.store.path), 'naming.jsonl'), JSON.stringify({ card: id, ms: 0, ok: false, model, costUsd: null }) + '\n', { mode: 0o600 }).catch(() => {});
      console.error(`automatic naming failed: ${id}`);
      return;
    }
    if (!exchange || !this.eligible(this.board.card(id))) return;
    const saved = this.board.store.cards[id];
    if (!saved) return;
    saved.namingAttempted = true;
    await this.board.store.save();
    const started = Date.now(); let ok = false; let costUsd: number | null = null;
    const model = this.board.config.naming?.model || 'haiku';
    try {
      const cwd = join(dirname(this.board.store.path), 'naming-cwd');
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      const prompt = `Give this new work session a specific title in the language of the owner's message. Return only 3 to 5 words, sentence case, no quotes, no final punctuation, and never end on a joining word.\nOwner message:\n${exchange.user}\nFirst answer:\n${exchange.answer}`;
      // the account a new thread would start on, never one fixed login
      const agent = this.board.config.agents.claude, home = agent && await pickHome(this.board.config, 'claude');
      const call = run('claude', ['-p', '--model', model, '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--effort', 'low', '--output-format', 'json', '--system-prompt', 'Return only a concise title. Never use tools.', prompt], { cwd, timeout: 30000, maxBuffer: 32768, env: { ...process.env, ...(home && { [agent.homeEnv]: home }) } });
      call.child.stdin?.end(); // the CLI waits seconds for input on an open pipe
      const { stdout } = await call;
      const result = JSON.parse(stdout);
      costUsd = typeof result.total_cost_usd === 'number' ? result.total_cost_usd : null;
      const title = validTitle(result.result || '');
      const latest = this.board.store.cards[id];
      if (title && latest?.nameSource === 'first-words' && !latest.deletedAt) {
        latest.name = this.board.availableName(title, true); latest.nameSource = 'auto'; latest.updatedAt = this.board.now().toISOString(); await this.board.store.save(); await this.board.refresh(); ok = true;
      }
    } catch { /* The failed attempt is recorded below; names do not retry. */ }
    finally {
      try { await appendFile(join(dirname(this.board.store.path), 'naming.jsonl'), JSON.stringify({ card: id, ms: Date.now() - started, ok, model, costUsd }) + '\n', { mode: 0o600 }); } catch { console.error('naming counter failed'); }
      if (!ok) console.error(`automatic naming failed: ${id}`);
    }
  }
  close() { this.unsubscribe(); this.conversation.close(); }
}
