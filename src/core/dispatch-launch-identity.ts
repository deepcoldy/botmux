import { createHash } from 'node:crypto';

import { effectiveDefaultWorkingDir, type BotConfig } from '../bot-registry.js';
import { parseWorkingDirList } from '../utils/working-dir.js';
import { config } from '../config.js';
import { resolveBotCodexRpcInput } from '../services/codex-rpc-input-policy.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { resolveCliRuntime, snapshotCliRuntime } from '../adapters/cli/runtime.js';
import { rawCliExecutable, createCliAdapterSync, resolveEffectiveCliId } from '../adapters/cli/registry.js';
import { resolvePairedSpawnBackendType } from './persistent-backend.js';
import { resolveEffectiveQoderPermissionMode } from '../services/qoder-permission-mode.js';
import { botConfigSandboxMode } from '../adapters/cli/sandbox-mode.js';
import { isGuestRestrictingPolicy } from './guest-tool-policy.js';
import {
  DISPATCH_LAUNCH_BACKEND_TYPES,
  DISPATCH_LAUNCH_OVERRIDE_CLI_IDS,
  dispatchLaunchIdentityDigest,
  dispatchLaunchPolicyDigest,
  evaluateDispatchLaunchPolicy,
  isDispatchLaunchOverrideCliId,
  normalizeDispatchLaunchPolicy,
  resolveDispatchLaunchOverride,
  type DispatchLaunchBackendType,
  type DispatchLaunchEffectiveOverride,
  type DispatchLaunchFailure,
  type DispatchLaunchIdentityV1,
  type DispatchLaunchOperationV1,
  type DispatchLaunchRequestedOverride,
} from './dispatch-launch-contract.js';

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

// Use configured strings, never the resolving daemon's HOME or cwd. The
// default is ordered, but the remaining selectable roots form a set.
function workingDirIdentity(bot: BotConfig) {
  const workingDir = effectiveDefaultWorkingDir(bot) ?? bot.workingDir ?? null;
  const roots = new Set(parseWorkingDirList([bot.workingDir, bot.workingDirs]));
  if (workingDir) roots.delete(workingDir);
  return { workingDir, ...(roots.size ? { workingDirs: [...roots].sort() } : {}) };
}

/** Freeze exactly the target-controlled launch inputs supported by dispatch launch v1. */
export function resolveDispatchLaunchIdentity(bot: BotConfig, targetDefaults = false): DispatchLaunchIdentityV1 {
  const policy = bot.dispatchLaunchPolicy;
  if (!targetDefaults && !policy?.enabled) throw new Error('dispatch launch policy is unavailable');
  // Dispatch sessions are bot-triggered and have no per-turn owner evidence or
  // restricted-lane birth transaction. Refuse the combination at prepare,
  // start and the final pre-fork identity fence instead of launching unrestricted.
  if (botConfigSandboxMode(bot) === 'readonly' || isGuestRestrictingPolicy(bot.guestToolPolicy)) {
    throw new Error('dispatch launch does not support readonly or guarded guest tool policy sessions');
  }
  const codexRpcInput = resolveBotCodexRpcInput(bot, config.codexRpcInputDefault);
  if (bot.existingAppServer !== undefined) {
    throw new Error(
      `existing app server mode (existingAppServer) for "${bot.cliId}" cannot attest the requested host directory or dispatch launch overrides; use a standalone process bot`,
    );
  }
  if (!targetDefaults && (!isDispatchLaunchOverrideCliId(bot.cliId) || codexRpcInput)) {
    throw new Error(
      codexRpcInput
        ? 'dispatch launch override does not support codexRpcInput mode'
        : `dispatch launch model/effort override supports ${DISPATCH_LAUNCH_OVERRIDE_CLI_IDS.join(', ')}; unsupported cliId "${bot.cliId}"`,
    );
  }
  const runtime = resolveCliRuntime({
    cliId: bot.cliId, cliRuntime: bot.cliRuntime, cliPathOverride: bot.cliPathOverride,
    context: 'dispatch launch target',
  });
  const effectiveCliId = resolveEffectiveCliId(bot.cliId, bot.dshRuntime);
  const backendType = resolvePairedSpawnBackendType(
    bot.cliId, undefined, bot.backendType, config.daemon.backendType,
  );
  if (!(DISPATCH_LAUNCH_BACKEND_TYPES as readonly string[]).includes(backendType)) {
    throw new Error(`backend ${backendType} cannot start a fresh worker in the verified host directory`);
  }
  if (targetDefaults && createCliAdapterSync(effectiveCliId, bot.cliPathOverride, {
    configDir: bot.cliConfigDir,
  }).remoteWorkspace) {
    throw new Error(`adapter ${effectiveCliId} runs tasks in a remote workspace, outside the verified host directory`);
  }
  const executable = bot.cliLaunchMode === 'forge-traex'
    ? 'forge'
    : runtime?.executable ?? rawCliExecutable(effectiveCliId, bot.cliPathOverride);
  if (!executable) throw new Error(`no local executable for adapter ${effectiveCliId}`);
  return {
    cliId: effectiveCliId,
    // A default Claude Code bot has no structured runtime descriptor (the
    // adapter resolves its bin at spawn); hash the absent snapshot as null so
    // the identity freeze does not throw on canonicalJson(undefined).
    cliRuntimeDigest: digest(snapshotCliRuntime(runtime) ?? null),
    executable,
    ...(bot.wrapperCli ? { wrapperCli: bot.wrapperCli } : {}),
    backendType: backendType as DispatchLaunchBackendType,
    codexRpcInput,
    existingAppServer: false,
    botConfigDigest: digest({
      cliId: bot.cliId,
      effectiveCliId,
      cliRuntime: snapshotCliRuntime(runtime),
      cliConfigDir: bot.cliConfigDir ?? null,
      wrapperCli: bot.wrapperCli ?? null,
      cliLaunchMode: bot.cliLaunchMode ?? null,
      dshRuntime: bot.cliId === 'dsh' ? bot.dshRuntime ?? 'official' : null,
      modelBackendVariant: bot.modelBackendVariant ?? null,
      backendType, model: bot.model ?? null, reasoningEffort: bot.reasoningEffort ?? null,
      ...workingDirIdentity(bot),
      // Qoder's startup permission mode changes the emitted --permission-mode
      // argv, so the final identity fence must cover its effective value
      // (including the disableCliBypass ceiling); otherwise a default->yolo
      // hot reload after preparation passes the digest unchanged.
      ...(bot.cliId === 'qodercli'
        ? {
          qoderEffectivePermissionMode: resolveEffectiveQoderPermissionMode({
            configuredMode: bot.qoderPermissionMode,
            disableCliBypass: bot.disableCliBypass === true,
          }),
        }
        : {}),
    }),
    policyDigest: policy ? dispatchLaunchPolicyDigest(policy) : digest('target-default-topic-start'),
  };
}

/** Only a synchronously accepted fork is proof of a launch; deferred/rejected is not. */
export function isDispatchLaunchWorkerForkAccepted(
  forkAccepted: boolean,
  admission: 'accepted' | 'deferred' | 'rejected' | undefined,
  workerGeneration: number | undefined,
): workerGeneration is number {
  return forkAccepted && admission === 'accepted' && typeof workerGeneration === 'number' && workerGeneration > 0;
}

/** Final synchronous fence used after all async worker preparation and before fork. */
export function assertDispatchLaunchWorkerIdentity(
  operation: Extract<DispatchLaunchOperationV1, { state: 'starting' }>,
  bot: BotConfig,
): void {
  const current = resolveDispatchLaunchIdentity(bot, operation.requestedOverride === null);
  if (dispatchLaunchIdentityDigest(current) !== dispatchLaunchIdentityDigest(operation.launchIdentity)) {
    throw new Error('target launch identity changed before worker fork');
  }
}

/**
 * Bot-config fields shared by the source and target daemons for a Path B
 * binding. Process-local launch defaults (resolved backend, global
 * codexRpcInput default, runtime/PATH resolution) are deliberately excluded:
 * the target daemon is the process that will spawn the worker, so its own
 * identity is validated at consume time. Comparing a source-derived full
 * identity would reject a valid launch when the two daemon processes use
 * different process defaults while reading the same bots.json.
 */
export function dispatchLaunchBindingConfigDigest(bot: BotConfig): string {
  return digest({
    cliId: bot.cliId,
    effectiveCliId: resolveEffectiveCliId(bot.cliId, bot.dshRuntime),
    cliPathOverride: bot.cliPathOverride ?? null,
    cliRuntime: bot.cliRuntime ?? null,
    cliConfigDir: bot.cliConfigDir ?? null,
    wrapperCli: bot.wrapperCli ?? null,
    cliLaunchMode: bot.cliLaunchMode ?? null,
    dshRuntime: bot.cliId === 'dsh' ? bot.dshRuntime ?? 'official' : null,
    modelBackendVariant: bot.modelBackendVariant ?? null,
    backendType: bot.backendType ?? null,
    codexRpcInput: bot.codexRpcInput ?? null,
    model: bot.model ?? null,
    reasoningEffort: bot.reasoningEffort ?? null,
    ...workingDirIdentity(bot),
    ...(bot.cliId === 'qodercli'
      ? {
        qoderPermissionMode: bot.qoderPermissionMode ?? null,
        disableCliBypass: bot.disableCliBypass ?? null,
      }
      : {}),
  });
}

function validateExplicitDispatchLaunchCapabilities(
  targetBot: BotConfig,
): DispatchLaunchFailure | undefined {
  if (targetBot.existingAppServer !== undefined) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_HARNESS',
      message: `existing app server mode (existingAppServer) for "${targetBot.cliId}" cannot attest the requested host directory or dispatch launch overrides; use a standalone process bot`,
    };
  }
  if (targetBot.codexRpcInput === true) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_HARNESS',
      message: 'dispatch launch override does not support codexRpcInput mode',
    };
  }
  if (!isDispatchLaunchOverrideCliId(targetBot.cliId)) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_HARNESS',
      message: `dispatch launch model/effort override supports ${DISPATCH_LAUNCH_OVERRIDE_CLI_IDS.join(', ')}; unsupported cliId "${targetBot.cliId}"`,
    };
  }
  return undefined;
}

/**
 * Shared target-side validation for binding Path B (both register and target
 * consume), reusing Path A's override and policy rules. Registration records a
 * bots.json-derived config digest; consumption revalidates the target's live
 * process identity and compares that shared config fingerprint.
 */
export function validateDispatchLaunchBindingTarget(input: {
  targetBot: BotConfig;
  requested: DispatchLaunchRequestedOverride;
  effective: DispatchLaunchEffectiveOverride;
  sourceLarkAppId?: string;
  expectedPolicyDigest?: string;
  expectedBindingConfigDigest?: string;
}): { ok: true; policyDigest?: string; bindingConfigDigest?: string } | (DispatchLaunchFailure & { reason: string }) {
  const { targetBot } = input;
  if (botConfigSandboxMode(targetBot) === 'readonly' || isGuestRestrictingPolicy(targetBot.guestToolPolicy)) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_HARNESS',
      reason: 'launch_identity_unsupported',
      message: 'dispatch launch does not support readonly or guarded guest tool policy sessions',
    };
  }
  const currentPolicy = targetBot.dispatchLaunchPolicy;
  if (input.expectedPolicyDigest !== undefined) {
    const currentDigest = currentPolicy ? dispatchLaunchPolicyDigest(currentPolicy) : undefined;
    if (currentDigest === undefined) {
      return {
        ok: false,
        errorCode: 'POLICY_DENIED',
        reason: 'policy_missing',
        message: 'target has no dispatch launch policy',
      };
    }
    if (currentDigest !== input.expectedPolicyDigest) {
      return {
        ok: false,
        errorCode: 'POLICY_CHANGED',
        reason: 'policy_digest_mismatch',
        message: 'target dispatch launch policy changed after registration',
      };
    }
  }
  const isRegistration = input.sourceLarkAppId !== undefined;
  const requiresManagedPolicy = isRegistration
    || input.expectedPolicyDigest !== undefined
    || input.expectedBindingConfigDigest !== undefined;
  if (requiresManagedPolicy && !currentPolicy?.enabled) {
    return {
      ok: false,
      errorCode: 'POLICY_DENIED',
      reason: currentPolicy ? 'policy_disabled' : 'policy_missing',
      message: currentPolicy
        ? 'dispatch launch is disabled by target policy'
        : 'target has no dispatch launch policy',
    };
  }
  const bindingConfigDigest = dispatchLaunchBindingConfigDigest(targetBot);
  if (isRegistration) {
    // Registration runs in the source daemon. Do not resolve its process-local
    // backend/RPC defaults as if they were target facts; the target revalidates
    // its own live identity when consuming the binding.
    const capabilityFailure = validateExplicitDispatchLaunchCapabilities(targetBot);
    if (capabilityFailure) {
      return { ...capabilityFailure, reason: 'launch_identity_unsupported' };
    }
  } else if (requiresManagedPolicy) {
    try {
      resolveDispatchLaunchIdentity(targetBot, false);
    } catch (error) {
      return {
        ok: false,
        errorCode: 'UNSUPPORTED_HARNESS',
        reason: 'launch_identity_unsupported',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (input.expectedBindingConfigDigest !== undefined
        && bindingConfigDigest !== input.expectedBindingConfigDigest) {
      return {
        ok: false,
        errorCode: 'LAUNCH_IDENTITY_CHANGED',
        reason: 'binding_config_digest_mismatch',
        message: 'target bot configuration changed after binding registration',
      };
    }
  } else {
    // Legacy binding without a stored policy digest: still enforce harness,
    // existingAppServer, and codexRpcInput boundaries against the live bot.
    const capabilityFailure = validateExplicitDispatchLaunchCapabilities(targetBot);
    if (capabilityFailure) {
      return { ...capabilityFailure, reason: 'launch_identity_unsupported' };
    }
    if (resolveBotCodexRpcInput(targetBot, config.codexRpcInputDefault)) {
      return {
        ok: false,
        errorCode: 'UNSUPPORTED_HARNESS',
        reason: 'launch_identity_unsupported',
        message: 'dispatch launch override does not support codexRpcInput mode',
      };
    }
  }
  const resolved = resolveDispatchLaunchOverride({
    cliId: targetBot.cliId,
    requested: input.requested,
    targetModel: targetBot.model,
    targetReasoningEffort: targetBot.reasoningEffort,
  });
  if (!resolved.ok) {
    return { ...resolved, reason: 'override_invalid' };
  }
  if (resolved.effective.model !== input.effective.model
      || resolved.effective.reasoningEffort !== input.effective.reasoningEffort) {
    return {
      ok: false,
      errorCode: 'LAUNCH_IDENTITY_CHANGED',
      reason: 'effective_override_drift',
      message: 'registered effective launch override no longer matches target configuration',
    };
  }
  if (input.sourceLarkAppId !== undefined) {
    const evaluation = evaluateDispatchLaunchPolicy({
      policy: currentPolicy,
      sourceLarkAppId: input.sourceLarkAppId,
      effective: resolved.effective,
    });
    if (!evaluation.ok) {
      return { ...evaluation, reason: 'policy_denied' };
    }
    return {
      ok: true,
      policyDigest: evaluation.policyDigest,
      bindingConfigDigest,
    };
  }
  if (currentPolicy !== undefined) {
    const normalized = normalizeDispatchLaunchPolicy(currentPolicy);
    if (!normalized.enabled) {
      return {
        ok: false,
        errorCode: 'POLICY_DENIED',
        reason: 'policy_disabled',
        message: 'dispatch launch is disabled by target policy',
      };
    }
    if (!normalized.allowedModels.includes(resolved.effective.model)) {
      return {
        ok: false,
        errorCode: 'MODEL_UNSUPPORTED',
        reason: 'model_not_allowed',
        message: 'effective model is not allowed by target policy',
      };
    }
    if (resolved.effective.reasoningEffort !== undefined
        && !normalized.allowedReasoningEfforts.includes(resolved.effective.reasoningEffort)) {
      return {
        ok: false,
        errorCode: 'REASONING_EFFORT_UNSUPPORTED',
        reason: 'reasoning_effort_not_allowed',
        message: 'effective reasoning effort is not allowed by target policy',
      };
    }
    return {
      ok: true,
      policyDigest: dispatchLaunchPolicyDigest(normalized),
    };
  }
  return { ok: true };
}
