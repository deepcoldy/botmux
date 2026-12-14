import { createHash } from 'node:crypto';

import type { BotConfig } from '../bot-registry.js';
import { config } from '../config.js';
import { resolveBotCodexRpcInput } from '../services/codex-rpc-input-policy.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { resolveCliRuntime, snapshotCliRuntime } from '../adapters/cli/runtime.js';
import { rawCliExecutable, createCliAdapterSync, resolveEffectiveCliId } from '../adapters/cli/registry.js';
import { resolvePairedSpawnBackendType } from './persistent-backend.js';
import { resolveEffectiveQoderPermissionMode } from '../services/qoder-permission-mode.js';
import {
  DISPATCH_LAUNCH_BACKEND_TYPES,
  dispatchLaunchIdentityDigest,
  dispatchLaunchPolicyDigest,
  type DispatchLaunchBackendType,
  type DispatchLaunchIdentityV1,
  type DispatchLaunchOperationV1,
} from './dispatch-launch-contract.js';

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

/** Freeze exactly the target-controlled launch inputs supported by dispatch launch v1. */
export function resolveDispatchLaunchIdentity(bot: BotConfig, targetDefaults = false): DispatchLaunchIdentityV1 {
  const policy = bot.dispatchLaunchPolicy;
  if (!targetDefaults && !policy?.enabled) throw new Error('dispatch launch policy is unavailable');
  const codexRpcInput = resolveBotCodexRpcInput(bot, config.codexRpcInputDefault);
  if (!targetDefaults && (bot.cliId !== 'codex' || codexRpcInput || bot.existingAppServer !== undefined)) {
    throw new Error('dispatch launch v1 supports only the official Codex TUI');
  }
  if (bot.existingAppServer !== undefined) {
    throw new Error('existing app server cannot attest the requested host directory for a fresh session');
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
      workingDir: bot.defaultWorkingDir ?? bot.workingDir ?? null,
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
