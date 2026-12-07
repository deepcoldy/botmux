import { isAgentId } from '../dashboard/agent-profiles-model.js';
import type { EntryAgent } from './entry-agent.js';
import type { Session } from '../types.js';

export interface AgentAlias { alias: string; agentId: string }
export interface ExplicitTemplate extends AgentAlias { kind: 'explicit-template' }
// A revoked alias can replay an already accepted durable delivery, never start a turn.
export type ConnectorAgent = EntryAgent | ExplicitTemplate | { kind: 'template-replay-only' };
export function requiresTemplateProtocol(agent?: ConnectorAgent) {
  return agent?.kind === 'explicit-template' || agent?.kind === 'template-replay-only';
}

const aliasPattern = /^[a-z][a-z0-9_-]{0,31}$/;
export function parseAlias(value: unknown): AgentAlias {
  if (!value || typeof value !== 'object' || !('alias' in value) || typeof value.alias !== 'string'
    || !aliasPattern.test(value.alias) || !('agentId' in value) || !isAgentId(value.agentId)) {
    throw new Error('Invalid Agent alias or template ID');
  }
  return { alias: value.alias, agentId: value.agentId };
}

export function parseAgentAliases(value: unknown): AgentAlias[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw new Error('Expected a list of Agent aliases');
  const aliases = value.map(parseAlias);
  if (new Set(aliases.map(item => item.alias)).size !== aliases.length) throw new Error('Duplicate Agent alias');
  return aliases.length ? aliases : undefined;
}

export function explicitTemplate(aliases: AgentAlias[], alias: unknown): ExplicitTemplate {
  const binding = aliases.find(item => item.alias === alias);
  if (!binding) throw new Error('Unknown Agent alias for this entry');
  return { kind: 'explicit-template', ...binding };
}

export function matchesOpeningTemplate(session: Session, selected: ExplicitTemplate): boolean {
  const agent = session.entryAgentHit?.agent ?? session.cliLaunchSnapshot?.entryAgent;
  return agent?.kind === 'template' && agent.agentId === selected.agentId;
}
