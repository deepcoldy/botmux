import type { HostReadOnlyMcpTools } from './plugins/mcp/read-only-policy.js';
import { parsePluginImUserBridgeContribution } from './plugins/im-user-bridge/protocol.js';
import type { PluginRegistryFile } from './plugins/types.js';
import {
  effectiveReadOnlyToolOptions,
  type ReadOnlyToolOptions,
} from './read-only-tool-options.js';

export type SubstituteChatTrust = 'internal' | 'external' | 'unknown';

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
    guestGuard?: SubstituteReadOnlySessionMarker;
    personalSubstituteSessionLane?: import('./personal-substitute-session-lane.js').PersonalSubstituteSessionLane;
    substituteTranscriptDelivery?: boolean;
    substituteOwnerSession?: boolean;
    substitutePersonalSession?: true;
    substitutePersonalBridge?: true;
  },
  trigger: {
    readOnly?: SubstituteReadOnlyTurnPolicy;
    guestGuard?: SubstituteReadOnlyTurnPolicy;
    personalSubstitute?: true;
    sessionLane?: import('./personal-substitute-session-lane.js').PersonalSubstituteSessionLane;
    replyAsOwner?: boolean;
    personalEvidence?: { bridge?: unknown };
    ownerPolicy?: { personal: boolean };
  } | undefined,
): void {
  if (!trigger) return;
  if (trigger.readOnly) session.substituteReadOnly = { schemaVersion: 1, ...trigger.readOnly };
  if (trigger.guestGuard) session.guestGuard = { schemaVersion: 1, ...trigger.guestGuard };
  if (trigger.personalSubstitute && trigger.sessionLane) {
    session.personalSubstituteSessionLane = trigger.sessionLane;
  }
  if (trigger.replyAsOwner || trigger.readOnly) session.substituteTranscriptDelivery = true;
  if (trigger.replyAsOwner) session.substituteOwnerSession = true;
  if (trigger.replyAsOwner && trigger.ownerPolicy?.personal) session.substitutePersonalSession = true;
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
  // Claude Code uses a default-deny PreToolUse plugin. Codex App retains its
  // native isolatedDynamicTools contract. Ordinary Codex read-only still allows
  // shell credential reads and deep-merges host MCP config, so it fails closed.
  if (bot.cliId === 'codex') return 'cli_unsupported';
  if (bot.cliId !== 'claude-code' && bot.cliId !== 'codex-app') return 'cli_unsupported';
  if (bot.codexRpcInput) return 'launcher_unsupported';
  // Profiles can re-enable execution surfaces or replace the sanitized config.
  if (bot.cliId === 'codex-app' && bot.codexProfile) return 'launcher_unsupported';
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

/** Host-side reads must obey the same external/unknown trust crop as plugin
 * reads. The Gateway also enforces these flags on direct calls, so a legacy or
 * tampered tools/list response cannot restore the cropped capabilities. */
export function substituteReadOnlyToolOptions(
  options: ReadOnlyToolOptions | undefined,
  turn: SubstituteReadOnlyTurnPolicy,
): ReadOnlyToolOptions {
  const effective = effectiveReadOnlyToolOptions(options);
  if (!turn.external) return effective;
  return { ...effective, larkRead: false, ghRead: false, extensionsRead: false };
}
