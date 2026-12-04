// Shared wire and storage shape for an optional new-session entry rule.
import { lookupCliSelection } from '../setup/cli-selection.js';
import { isAgentId } from '../dashboard/agent-profiles-model.js';

export type EntryAgent =
  | { kind: 'cli'; selectionKey: string }
  | { kind: 'template'; agentId: string };

/**
 * A configured entry rule that cannot produce a launchable session (missing
 * template, unknown CLI, unsupported effort/config dir, or backend mismatch).
 * The ingress failure notice maps this class to the concrete reason instead of
 * the generic "please resend" text.
 */
export class EntryAgentConfigError extends Error {}

export function parseEntryAgent(value: unknown): EntryAgent | undefined {
  if (value == null) return undefined;
  if (typeof value === 'object') {
    if ('kind' in value && value.kind === 'cli' && 'selectionKey' in value
      && typeof value.selectionKey === 'string') {
      const option = lookupCliSelection(value.selectionKey);
      if (option) return { kind: 'cli', selectionKey: option.key };
    }
    if ('kind' in value && value.kind === 'template' && 'agentId' in value && isAgentId(value.agentId)) {
      return { kind: 'template', agentId: value.agentId };
    }
  }
  throw new Error('Invalid entry Agent: expected a known CLI selection key or Agent template ID');
}
