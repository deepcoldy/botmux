// Shared wire and storage shape for an optional new-session entry rule.
import { lookupCliSelection } from '../setup/cli-selection.js';
import { isAgentId } from '../dashboard/agent-profiles-model.js';
import { selectWeighted } from '../utils/weighted-choice.js';
import { GROUP_CHAT_ID_RE } from './group-ipc-options.js';
import type { SessionEntryAgentHit } from '../types.js';

export type EntryAgentStatsRow = SessionEntryAgentHit & { count: number };

export type EntryAgentChoice =
  | { kind: 'cli'; selectionKey: string }
  | { kind: 'template'; agentId: string };

/**
 * A configured entry rule that cannot produce a launchable session (missing
 * template, unknown CLI, unsupported effort/config dir, or backend mismatch).
 * The ingress failure notice maps this class to the concrete reason instead of
 * the generic "please resend" text.
 */
export class EntryAgentConfigError extends Error {}

export interface WeightedEntryCandidate {
  agent: EntryAgentChoice;
  weight: number;
}

export type EntryAgent = EntryAgentChoice | {
  kind: 'weighted';
  candidates: WeightedEntryCandidate[];
  groups?: { chatId: string; candidates: WeightedEntryCandidate[] }[];
};

function parseChoice(value: unknown): EntryAgentChoice {
  if (value && typeof value === 'object' && 'kind' in value) {
    if (value.kind === 'cli' && 'selectionKey' in value && typeof value.selectionKey === 'string') {
      const option = lookupCliSelection(value.selectionKey);
      if (option) return { kind: 'cli', selectionKey: option.key };
    }
    if (value.kind === 'template' && 'agentId' in value && isAgentId(value.agentId)) {
      return { kind: 'template', agentId: value.agentId };
    }
  }
  throw new Error('Invalid entry Agent: expected a known CLI selection key or Agent template ID');
}

function parseCandidates(value: unknown, scope: string): WeightedEntryCandidate[] {
  if (!Array.isArray(value)) throw new Error(`Invalid entry Agent: expected candidates for ${scope}`);
  const seen = new Set<string>();
  let total = 0;
  return value.map(candidate => {
    const weight = candidate?.weight;
    if (!Number.isSafeInteger(weight) || weight <= 0) throw new Error(`Invalid entry Agent weight in ${scope}: expected a positive integer`);
    total += weight;
    if (!Number.isSafeInteger(total)) throw new Error(`Invalid entry Agent total weight in ${scope}`);
    const agent = parseChoice(candidate.agent);
    const key = agent.kind === 'cli' ? 'cli:' + agent.selectionKey : 'template:' + agent.agentId;
    if (seen.has(key)) throw new Error(`Duplicate entry Agent in ${scope}: ${key}`);
    seen.add(key);
    return { agent, weight };
  });
}

export function parseEntryAgent(value: unknown): EntryAgent | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || !('kind' in value) || value.kind !== 'weighted') return parseChoice(value);

  const rawGroups = 'groups' in value ? value.groups : [];
  if (!Array.isArray(rawGroups)) throw new Error('Invalid entry Agent groups: expected a list');
  const seen = new Set<string>();
  const groups = rawGroups.map(group => {
    const chatId = typeof group?.chatId === 'string' ? group.chatId.trim() : '';
    if (!GROUP_CHAT_ID_RE.test(chatId)) throw new Error('Invalid entry Agent group: expected a Feishu chat ID (oc_…)');
    if (seen.has(chatId)) throw new Error(`Duplicate entry Agent group: ${chatId}`);
    seen.add(chatId);
    const candidates = parseCandidates(group.candidates, chatId);
    if (!candidates.length) throw new Error(`Missing entry Agent candidates for group ${chatId}`);
    return { chatId, candidates };
  });
  const candidates = parseCandidates('candidates' in value ? value.candidates : undefined, 'default');
  if (!groups.length && !candidates.length) throw new Error('Missing entry Agent candidates');
  return { kind: 'weighted', candidates, ...(groups.length ? { groups } : {}) };
}

/** Pick only when this request owns creation. An unmatched group-only rule inherits the Bot default. */
export function selectEntryAgent(rule: EntryAgent, chatId?: string, random = Math.random): EntryAgentChoice | undefined {
  if (rule.kind !== 'weighted') return rule;
  const pool = rule.groups?.find(group => group.chatId === chatId)?.candidates ?? rule.candidates;
  if (!pool.length) return undefined;
  return selectWeighted(pool, random, 'entry Agent').agent;
}
