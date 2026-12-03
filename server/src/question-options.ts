import type { QuestionOption } from './types.js';

export function parseQuestionOptions(input: unknown, recommended?: unknown, multi?: unknown): { options?: QuestionOption[]; multi?: boolean } {
  if (input === undefined) {
    if (recommended !== undefined || multi !== undefined) throw new Error('options required for recommended or multi');
    return {};
  }
  if (input === null) {
    if (recommended !== undefined || multi !== undefined) throw new Error('options required for recommended or multi');
    return {};
  }
  if (!Array.isArray(input) || input.length < 2 || input.length > 4) throw new Error('options must contain 2 to 4 items');
  if (multi !== undefined && typeof multi !== 'boolean') throw new Error('multi must be boolean');
  if (recommended !== undefined && (!Number.isInteger(recommended) || (recommended as number) < 1 || (recommended as number) > input.length)) throw new Error(`recommended must be an option number from 1 to ${input.length}`);
  const seen = new Set<string>();
  const options = input.map((item, index): QuestionOption => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('option must have a label');
    const { label, consequence } = item as Record<string, unknown>;
    if (typeof label !== 'string' || !label.trim() || label.trim().length > 80) throw new Error('option label must be 1 to 80 characters');
    if (consequence !== undefined && (typeof consequence !== 'string' || consequence.length > 140)) throw new Error('option consequence must be at most 140 characters');
    const key = label.trim().toLocaleLowerCase();
    if (seen.has(key)) throw new Error('duplicate option label');
    seen.add(key);
    return { id: `o${index + 1}`, label: label.trim(), ...(consequence ? { consequence: consequence.trim() } : {}), ...(recommended === index + 1 ? { recommended: true } : {}) };
  });
  return { options, ...(multi ? { multi: true } : {}) };
}
