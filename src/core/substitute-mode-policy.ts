import type { HostReadOnlyMcpTools } from './plugins/mcp/read-only-policy.js';
import { parsePluginImUserBridgeContribution } from './plugins/im-user-bridge/protocol.js';
import type { PluginRegistryFile } from './plugins/types.js';
import type { WikiOntologyReadPrincipal } from './wiki/index.js';

export type SubstituteChatTrust = 'internal' | 'external' | 'unknown';

/** Deterministic Ring 0 mapping from substitute chat trust to Ontology read principal.
 * External or unknown chats strictly receive `public`-only projection with zero scopes;
 * internal chats receive at most `internal` with `['team', 'internal']` scopes (never
 * `confidential` or `secret`). */
export function substituteReadOnlyOntologyScope(
  turn: SubstituteReadOnlyTurnPolicy,
): 'external' | 'internal' {
  return turn.external === false && turn.trust === 'internal' ? 'internal' : 'external';
}

export function substituteReadOnlyOntologyPrincipal(
  turn: SubstituteReadOnlyTurnPolicy,
): WikiOntologyReadPrincipal {
  if (substituteReadOnlyOntologyScope(turn) === 'external') {
    return { maxClassification: 'public', scopes: [] };
  }
  return { maxClassification: 'internal', scopes: ['team', 'internal'] };
}

/** Frozen at session creation. `external !== false` is deliberately represented
 * by `external: true`: an unknown chat must never receive the internal grants. */
export interface SubstituteReadOnlyTurnPolicy {
  external: boolean;
  trust: SubstituteChatTrust;
  /** Authenticated bridge evidence is revalidated per inbound turn by the daemon;
   * workers must not try to re-prove a chat the Bot cannot see. */
  source?: 'im-user-bridge';
}

export interface SubstituteReadOnlySessionMarker extends SubstituteReadOnlyTurnPolicy {
  schemaVersion: 1;
}

/** Freeze launch and delivery authority when a substitute session is created.
 * Every cold-start shape must call this before its first worker fork. */
export function freezeSubstituteSessionPolicy(
  session: {
    substituteReadOnly?: SubstituteReadOnlySessionMarker;
    substituteTranscriptDelivery?: boolean;
    substituteOwnerSession?: boolean;
    substitutePersonalBridge?: true;
  },
  trigger: {
    readOnly?: SubstituteReadOnlyTurnPolicy;
    replyAsOwner?: boolean;
    personalEvidence?: { bridge?: unknown };
  } | undefined,
): void {
  if (!trigger) return;
  if (trigger.readOnly) session.substituteReadOnly = { schemaVersion: 1, ...trigger.readOnly };
  if (trigger.replyAsOwner || trigger.readOnly) session.substituteTranscriptDelivery = true;
  if (trigger.replyAsOwner) session.substituteOwnerSession = true;
  if (trigger.personalEvidence?.bridge) session.substitutePersonalBridge = true;
}

export function substituteReadOnlySupportReason(
  bot: {
    cliId?: string;
    wrapperCli?: string | null;
    cliLaunchMode?: unknown;
    backendType?: string;
    codexProfile?: string | null;
    codexRpcInput?: boolean | null;
    sandbox?: unknown;
  },
): string | undefined {
  // Codex 0.177's effective feature list keeps unified_exec and other execution
  // surfaces enabled even after their documented disable flags. Until a separate
  // audited CODEX_HOME and real tool-call proof exist, fail closed everywhere.
  if (bot.cliId !== 'claude-code') return 'cli_unsupported';
  if (bot.sandbox === 'scratch') return 'sandbox_unsupported';
  if (bot.wrapperCli || bot.cliLaunchMode) return 'launcher_unsupported';
  if (bot.backendType && bot.backendType !== 'hc' && bot.backendType !== 'tmux') return 'backend_unsupported';
  return undefined;
}

/** The persisted marker is launch authority, not a cosmetic label. A normal
 * existing session cannot be retroactively called read-only because its CLI
 * argv and MCP snapshot were already created without those restrictions. */
export function substituteReadOnlySessionAdmission(
  marker: SubstituteReadOnlySessionMarker | undefined,
  turn: SubstituteReadOnlyTurnPolicy,
): { ok: true; marker: SubstituteReadOnlySessionMarker } | { ok: false; reason: 'existing_unrestricted_session' | 'chat_trust_changed' } {
  if (!marker || marker.schemaVersion !== 1) return { ok: false, reason: 'existing_unrestricted_session' };
  // A session created with the external/unknown snapshot may continue with its
  // smaller grant set if the chat later becomes internal. The reverse transition
  // must stop: the internal snapshot still contains private-chat/document reads.
  if (marker.external === false && turn.external !== false) return { ok: false, reason: 'chat_trust_changed' };
  return { ok: true, marker };
}

function isLarkBridgePlugin(registry: PluginRegistryFile, pluginId: string): boolean {
  const contribution = registry.plugins[pluginId]?.contributions?.imUserBridge;
  if (contribution === undefined) return false;
  try {
    return parsePluginImUserBridgeContribution(contribution).platforms.includes('lark');
  } catch {
    // A malformed declaration is not evidence that the plugin is safe in an
    // external chat. Drop its grants rather than guessing from its id.
    return true;
  }
}

/** Administrator-approved reads are the only source of MCP authority. Internal
 * substitute sessions expose exactly those audited reads. External/unknown
 * sessions additionally remove every Lark bridge and Open Lark tool, including
 * private-message, document and contact reads. The current inbound message is
 * already in the model context; no cross-session Lark tool is needed to answer it. */
export function substituteReadOnlyMcpTools(
  policy: HostReadOnlyMcpTools | undefined,
  turn: SubstituteReadOnlyTurnPolicy,
  registry: PluginRegistryFile,
): HostReadOnlyMcpTools {
  const entries = Object.entries(policy ?? {}).flatMap(([pluginId, tools]) => {
    if (turn.external && (isLarkBridgePlugin(registry, pluginId)
      || tools.some(tool => tool.startsWith('open_lark_')))) return [];
    return [[pluginId, Object.freeze([...tools])] as const];
  });
  return Object.freeze(Object.fromEntries(entries));
}
