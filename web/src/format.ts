import type { AgentOption, Card } from './types';

/** "claude-opus-5-5" -> "Opus 5.5", "gpt-6-sol" -> "GPT-6 Sol". Labels that are already readable pass through. */
export function modelName(model: string | null): string {
  if (!model) return '';
  if (/[A-Z\s]/.test(model)) return model;
  const parts = model.replace(/^claude-/, '').split('-').filter((p) => !/^\d{6,}$/.test(p));
  let out = '';
  parts.forEach((p, i) => {
    const num = /^\d+$/.test(p);
    const prev = parts[i - 1];
    if (i === 0) out = p.length <= 3 ? p.toUpperCase() : cap(p);
    else if (num && /^\d+$/.test(prev)) out += `.${p}`;
    else if (num && i === 1 && prev.length <= 3) out += `-${p}`;
    else out += ` ${num ? p : cap(p)}`;
  });
  return out;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function agentLabel(agent: string | null, agents: AgentOption[]): string {
  if (!agent) return '';
  return agents.find((a) => a.id === agent)?.label ?? cap(agent);
}

/** Card tag: short agent name (first word of its label) and model. */
export function agentTag(card: Card, agents: AgentOption[]): string {
  const label = agentLabel(card.agent, agents).split(' ')[0];
  return [label, modelName(card.model)].filter(Boolean).join(' · ');
}

/** Header and side panel: full agent label, model, account. */
export function agentLine(card: Card, agents: AgentOption[]): string {
  return [agentLabel(card.agent, agents), modelName(card.model), card.account].filter(Boolean).join(' · ');
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}
