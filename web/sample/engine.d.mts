// Types for engine.mjs (the shared in-memory board used by the mock API and the maqueta fake).
export interface Result { status: number; error?: string; card?: any; options?: { cardId: string; title: string; session: string; activityAt: string | null; creator: boolean }[] }
export interface Engine {
  cards: any[];
  external: any[];
  dismissed: Set<string>;
  out(c: any): any;
  /** Iteration 9: the general switch is on and the card is a Claude session. */
  hasConversation(c: any): boolean;
  state(extra?: Record<string, unknown>): any;
  find(id: string): any;
  touch(c: any): any;
  answer(cardId: string, questionId: string, text: string): Result;
  answerOutside(itemId: string, text: string): Result;
  message(cardId: string, text: string): Result;
  seen(cardId: string): Result;
  give(noteId: string, cardId: string): Result;
  /** Iteration 11: the note becomes approved work `target` owes (newest last). */
  addPending(target: any, note: any, by?: string): void;
  placeInbox(place: object): Result & { inbox?: any[]; inboxQuestionOrder?: string[] };
  order(cardId: string, before: string | null): Result;
  move(cardId: string, to: string, before?: string | null): Result;
  end(cardId: string, force: boolean): Result;
  remove(cardId: string): Result;
  deletedList(): unknown[];
  restore(cardId: string): Result;
  unread(cardId: string): Result;
  next(after: string): Result & { cardId?: string | null };
  manual: Record<string, string[]>;
  giveOptions(noteId: string): Result;
  /** Iteración 16: the owner's order of the list. */
  place(cardId: string, place: object): Result;
  listMode(list: string, mode: string, shown?: string[]): Result & { lists?: any };
  pinOrder(c: any, pinned: boolean): void;
  dismissQuestion(questionId: string): Result;
  pageAnswer(questionId: string, text: string): Result;
  openPage(questionId: string): boolean;
  attachments(questionId: string, text: string, uploads: unknown, finished: Map<string, { question: string; path: string }>): string | null;
}
export function createEngine(opts: {
  boards: any[];
  cards: any[];
  external?: any[];
  /** The general conversation switch (docs/ref-api.md iteration 9); off when absent. */
  conversation?: boolean;
  replyMs?: number;
  later?: (fn: () => void, ms: number) => unknown;
  onChange?: () => void;
  reply?: (card: any, text: string) => string;
}): Engine;
export function clip(text: string, n: number): string;
export function readable(text: string): string;
