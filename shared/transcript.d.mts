export interface ConversationEvent { id: string; k: string; at?: string; [key: string]: unknown }
export function normalizeClaude(records: unknown[]): { events: ConversationEvent[]; model?: string; effort?: string };
export function normalizeCodex(records: unknown[]): { events: ConversationEvent[]; model?: string; effort?: string };
export function lastTurns(events: ConversationEvent[], turns: number): ConversationEvent[];
export function redact(text: string): string;
export function clip(text: string, chars?: number, lines?: number): string;
