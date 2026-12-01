export interface ConversationEvent { id: string; k: string; at?: string; [key: string]: unknown }
export class ClaudeNormalizer {
  constructor(window?: number);
  readonly events: ConversationEvent[];
  readonly model?: string;
  readonly effort?: string;
  /** Byte offset of the oldest event still in the window. */
  readonly oldest: number;
  offsetOf(event: ConversationEvent): { src?: number; upd?: number } | undefined;
  push(records: unknown[], offsets?: number[]): { changed: ConversationEvent[]; evicted: string[]; removed: string[] };
}
export function normalizeClaude(records: unknown[]): { events: ConversationEvent[]; model?: string; effort?: string };
export function isSubswitchHandoff(text: unknown): boolean;
export function isUsageLimitError(text: unknown): boolean;
export function queuedText(content: string): string;
export function claudeTaskNotice(row: unknown): { id: string | null; tool: string | null; status: string | null; summary: string | null; result: string | null } | null;
export function normalizeCodex(records: unknown[]): { events: ConversationEvent[]; model?: string; effort?: string };
export class CodexNormalizer {
  constructor(window?: number);
  readonly events: ConversationEvent[];
  readonly oldest: number;
  offsetOf(event: ConversationEvent): { src?: number; upd?: number } | undefined;
  push(records: unknown[], offsets?: number[]): { changed: ConversationEvent[]; evicted: string[] };
}
export function lastTurns(events: ConversationEvent[], turns: number): ConversationEvent[];
export function redact(text: string): string;
export function clip(text: string, chars?: number, lines?: number): string;
export function configureLifecycle(options?: { ownerTag?: string; parse?: (raw: string, helpers: { redact: (text: string) => string; short: (text: string, length?: number) => string }) => Record<string, unknown> | null }): void;
