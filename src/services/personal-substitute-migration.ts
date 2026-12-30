import {
  getBot,
  loadBotConfigsCached,
  type BotConfig,
} from '../bot-registry.js';
import {
  writePersonalSubstituteMigrationConfig,
  readGlobalConfig,
  type PersonalSubstituteGlobalConfig,
} from '../global-config.js';
import { normalizePersonalSubstituteConfig } from '../core/personal-substitute-config.js';
import { checkPersonalSubstituteRevision } from '../core/personal-substitute-revision.js';
import { validatePersonalSubstituteTargetBot } from '../core/personal-substitute-target-policy.js';
import { isActivePersonalSubstitute } from '../core/personal-substitute-runtime.js';
import { guestToolPolicyChangeRequiresConfirmation, resolveGuestToolPolicy, widensPersonalSubstituteAudience, type GuestToolPolicy } from '../core/guest-tool-policy.js';
import { rmwBotEntry } from './config-store.js';
import { stripRetiredSubstituteModeFields } from './substitute-mode-normalize.js';
import { logger } from '../utils/logger.js';

export interface PersonalSubstituteMigrationFailure {
  larkAppId: string;
  reason: string;
}

export interface PersonalSubstituteMigrationResult {
  ok: true;
  config: PersonalSubstituteGlobalConfig;
  clearedBotAppIds: string[];
  failed: PersonalSubstituteMigrationFailure[];
}

export interface PersonalSubstituteMigrationDeps {
  loadBots: () => readonly BotConfig[];
  readCurrent: () => PersonalSubstituteGlobalConfig | undefined;
  writeGlobal: (
    config: PersonalSubstituteGlobalConfig,
    expectedCurrent: PersonalSubstituteGlobalConfig | undefined,
  ) => void | Promise<void>;
  /** Dashboard's live platform capability gate; legacy-only migrations skip it. */
  validatePlatform?: (config: PersonalSubstituteGlobalConfig) => Promise<{ ok: true } | { ok: false; error: string }>;
  clearLegacyOwner: (larkAppId: string) => Promise<void>;
}

function legacyToGlobal(bot: BotConfig): PersonalSubstituteGlobalConfig {
  const legacy = bot.substituteMode;
  return {
    enabled: true,
    targetBotAppId: bot.larkAppId,
    enableGroup: true,
    enableDm: false,
    ...(legacy?.chats?.length ? { chatScope: 'allowlist' as const, chats: [...legacy.chats] } : {}),
    ...(legacy?.excludedChats?.length ? { excludedChats: [...legacy.excludedChats] } : {}),
    allowExternal: false,
    ...(legacy?.targets?.length ? { targets: structuredClone(legacy.targets) } : {}),
    ...(legacy?.replyMode ? { replyMode: legacy.replyMode } : {}),
    ...(legacy?.disableControlCard !== undefined ? { disableControlCard: legacy.disableControlCard } : {}),
    ...(legacy?.keywords?.length ? { keywords: [...legacy.keywords] } : {}),
    ...(legacy?.ignoredSenderOpenIds?.length ? { ignoredSenderOpenIds: [...legacy.ignoredSenderOpenIds] } : {}),
    ...(legacy?.ignoreMentionsBetweenTargets !== undefined
      ? { ignoreMentionsBetweenTargets: legacy.ignoreMentionsBetweenTargets } : {}),
    ...(legacy?.ownerSendSignature ? { ownerSendSignature: legacy.ownerSendSignature } : {}),
    // New global sessions default to the hard read-only preset. An explicit old
    // false remains an informed choice; external chats still force the cropped set.
    readOnlyTools: legacy?.readOnlyTools !== false,
  };
}

async function clearLegacyOwnerProduction(larkAppId: string): Promise<void> {
  const result = await rmwBotEntry<boolean>(larkAppId, entry => {
    const mode = entry.substituteMode as Record<string, unknown> | undefined;
    if (!mode || mode.replyAsOwner !== true) return { write: false, result: false };
    const nextMode = stripRetiredSubstituteModeFields({ ...mode });
    delete nextMode.replyAsOwner;
    entry.substituteMode = nextMode;
    return { write: true, result: true };
  });
  if (!result.ok) throw new Error(result.reason);
  if (!result.result) return;
  try {
    const bot = getBot(larkAppId);
    const latest = loadBotConfigsCached().find(candidate => candidate.larkAppId === larkAppId);
    if (latest) bot.config.substituteMode = latest.substituteMode;
  } catch { /* Offline daemon receives the explicit reload broadcast. */ }
}

export function defaultPersonalSubstituteMigrationDeps(): PersonalSubstituteMigrationDeps {
  return {
    loadBots: loadBotConfigsCached,
    readCurrent: () => readGlobalConfig({ fresh: true }).personalSubstitute,
    writeGlobal: (config, expectedCurrent) => {
      writePersonalSubstituteMigrationConfig(config, { current: expectedCurrent });
    },
    clearLegacyOwner: clearLegacyOwnerProduction,
  };
}

/** Global authority is committed BEFORE any legacy cleanup. A crash or failed
 * cleanup therefore leaves duplicate suppression active and is safe to retry. */
export async function migratePersonalSubstitute(
  input: { targetBotAppId: string; revision?: unknown; config?: PersonalSubstituteGlobalConfig; confirmAccessExpansion?: boolean },
  deps: PersonalSubstituteMigrationDeps = defaultPersonalSubstituteMigrationDeps(),
): Promise<PersonalSubstituteMigrationResult> {
  const bots = deps.loadBots();
  const target = bots.find(bot => bot.larkAppId === input.targetBotAppId);
  if (!target) throw new Error('personalSubstitute_target_unknown');
  const current = deps.readCurrent();
  checkPersonalSubstituteRevision(current, input.revision, input.config);
  const expectedCurrent = structuredClone(current);
  if (current?.enabled === true && current.targetBotAppId
      && current.targetBotAppId !== input.targetBotAppId) {
    throw new Error('personalSubstitute_target_conflict');
  }
  // An active current block belongs to a retry/continuation. A missing or
  // disabled placeholder must not defeat the selected Bot's legacy policy on a
  // first one-click migration.
  const candidate = input.config ?? (isActivePersonalSubstitute(current) ? current! : legacyToGlobal(target));
  const normalized = normalizePersonalSubstituteConfig({
    // A migration retry from an older form must not reset the selected Bot's format.
    ...(current?.targetBotAppId === target.larkAppId && current.replyFormat ? { replyFormat: current.replyFormat } : {}),
    ...candidate,
    // Browser forms intentionally omit hidden migration authority. Carry the
    // current locked semantics, or the selected legacy Bot's equivalent marker.
    ...(current?.legacyUniqueOwnerRequired !== undefined
      ? { legacyUniqueOwnerRequired: current.legacyUniqueOwnerRequired }
      : target.legacyUniqueOwnerRequired === true ? { legacyUniqueOwnerRequired: true } : {}),
    enabled: true,
    targetBotAppId: input.targetBotAppId,
    ...((candidate.targets === undefined || candidate.targets.length === 0)
      ? { targets: structuredClone(target.substituteMode?.targets ?? []) } : {}),
  }, { strict: true })!;

  // Compare the actual pre-migration owner-reply policy with the post-migration
  // Bot projection. Copying readOnlyTools=true must not make an explicit Bot off
  // look like a harmless migration when it really removes the old restriction.
  const currentAuthorityActive = isActivePersonalSubstitute(current);
  const currentTargets = current?.targets !== undefined ? current.targets : target.substituteMode?.targets;
  const currentActive = currentAuthorityActive && (currentTargets?.length ?? 0) > 0;
  // Once the global authority owns this Bot, legacy owner replies are suppressed
  // even when its targets are empty. That suppressed state is not "beforeActive".
  const legacyActive = !currentAuthorityActive && target.substituteMode?.replyAsOwner === true;
  const beforeActive = currentActive || legacyActive;
  const beforeMode: GuestToolPolicy = currentActive
    ? resolveGuestToolPolicy(target, current!).mode
    : target.substituteMode?.readOnlyTools === true ? 'readonly' : 'off';
  const afterMode = resolveGuestToolPolicy(target, normalized).mode;
  const toolExpansion = afterMode === 'readonly' ? false
    : !beforeActive || guestToolPolicyChangeRequiresConfirmation(beforeMode, afterMode);
  const beforeAudience: PersonalSubstituteGlobalConfig = currentActive && current ? current : {
    enabled: legacyActive,
    targetBotAppId: target.larkAppId,
    enableDm: false,
  };
  if ((toolExpansion || widensPersonalSubstituteAudience(beforeAudience, normalized))
      && input.confirmAccessExpansion !== true) {
    throw new Error('personalSubstitute_confirm_access_expansion');
  }
  const validation = validatePersonalSubstituteTargetBot(target, normalized);
  if (!validation.ok) throw new Error(validation.error);
  if (deps.validatePlatform && normalized.transport === 'platform') {
    const platform = await deps.validatePlatform(normalized);
    if (!platform.ok) throw new Error(platform.error);
  }

  await deps.writeGlobal(normalized, expectedCurrent);
  const clearedBotAppIds: string[] = [];
  const failed: PersonalSubstituteMigrationFailure[] = [];
  // Re-read after the global commit: a concurrent per-bot edit is neither
  // copied blindly nor left capable of a second owner identity.
  const legacyBotIds = deps.loadBots()
    .filter(bot => bot.substituteMode?.replyAsOwner === true)
    .map(bot => bot.larkAppId);
  for (const larkAppId of legacyBotIds) {
    try {
      await deps.clearLegacyOwner(larkAppId);
      clearedBotAppIds.push(larkAppId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failed.push({ larkAppId, reason });
      logger.warn(`[personal-substitute:migrate] legacy cleanup failed bot=${larkAppId}: ${reason}; global mutual exclusion remains active`);
    }
  }
  return { ok: true, config: normalized, clearedBotAppIds, failed };
}
