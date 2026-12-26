import type { CliId } from '../adapters/cli/types.js';
import {
  normalizeRemoteRunnerBackendState,
  normalizeRemoteRunnerUsageReport,
} from '../adapters/backend/remote-runner-protocol.js';
import type { CardUsageSnapshot } from '../im/lark/md-card.js';
import { reasoningEffortsForCliModel } from '../services/codex-reasoning-effort.js';
import type { DaemonSession } from './types.js';

/**
 * The model the current spawn was actually launched with during the window
 * after a fresh respawn invalidates the previous generation's activeModel and
 * before the new CLI emits a live observation.
 *
 * Precedence mirrors the non-live branch of `resolveExpectedStatuslineModel`
 * in worker-pool: a one-shot `spawnModelOverride` (a per-trigger /restart
 * model choice) outranks the persisted `session.model` record —
 * `recordLaunchModel` deliberately never stamps the override into
 * `session.model` — then the session record, then the frozen init config
 * while the stale fence is down. The latched `activeModel` is intentionally
 * absent here; callers add it as the last-resort historical-seed fallback.
 */
export function resolveStaleWindowLaunchModel(ds: DaemonSession): string | undefined {
  return ds.spawnModelOverride?.trim()
    || ds.session.model?.trim()
    || (ds.statuslineActiveModelStale ? undefined : ds.initConfig?.model?.trim())
    || undefined;
}

/** Attach known runtime identity even when usage metrics are hidden/missing.
 * Never expose tokens.model: some CLIs put internal routing IDs there. This
 * does not read transcripts or infer effort from arbitrary model-name suffixes. */
export function withCardRuntimeIdentity(
  ds: DaemonSession,
  snapshot: CardUsageSnapshot,
  effectiveCliId: CliId | undefined = ds.session.cliId,
): CardUsageSnapshot {
  const activeModel = ds.activeModel?.trim();
  // Match resolveExpectedStatuslineModel: after a fresh respawn invalidates
  // the previous CLI's activeModel (or seeds pre-restart transcript/DB history
  // before the new CLI emits a live turn), prefer the explicit launch model.
  // The latched activeModel stays as the fallback when no launch model is
  // configured (historical-seed sessions).
  const runtimeModel = ds.statuslineActiveModelStale || ds.activeModelFromSeed
    ? resolveStaleWindowLaunchModel(ds) || activeModel
    : activeModel || ds.session.model?.trim();
  const candidate = ds.nativeReasoningObservation;
  const observed = candidate && candidate.cliId === effectiveCliId && candidate.nativeSessionId === ds.session.cliSessionId
    && candidate.workerGeneration === ds.workerGeneration
    && candidate.workerGeneration === ds.session.workerGeneration
    && (ds.localProcessAttestation?.cliSpawnGeneration === undefined
      || candidate.cliSpawnGeneration === ds.localProcessAttestation.cliSpawnGeneration) ? candidate : undefined;
  const staleObservation = candidate && candidate.cliId === effectiveCliId && !observed;
  // Antigravity reports effort only over ACP (its terminal transport has no
  // observation channel, so without an ACP reading it keeps showing the
  // configured launch effort). AtomCode is ACP-only, matching the other
  // strict-observation CLIs so restarts never resurrect a stale launch default.
  const strictEffort = ['claude-code', 'codex', 'traex', 'grok', 'pi', 'atomcode', 'qodercli', 'onlyloops'].includes(effectiveCliId ?? '')
    || (effectiveCliId === 'antigravity' && candidate?.cliId === 'antigravity');
  // CLI-local settings can change independently of the frozen launch preference.
  // Suppress the saved default where it doesn't represent the live effort.
  const fallbackEffort = (effectiveCliId !== 'grok' ? ds.activeReasoningEffort?.trim() : undefined)
    || (!strictEffort ? ds.session.reasoningEffort?.trim() : undefined);
  // Antigravity encodes tiers in model ids; Linbo local/peer models accept no
  // effort flag. Both may retain a preference for a later compatible model, but
  // a kept-but-not-sent level must not be reported as the running one.
  const filtersEffortByRuntimeModel = effectiveCliId === 'antigravity' || effectiveCliId === 'linbo';
  const reasoningEffort = filtersEffortByRuntimeModel && fallbackEffort
    && !(reasoningEffortsForCliModel(effectiveCliId, runtimeModel) as readonly string[]).includes(fallbackEffort)
    ? undefined : fallbackEffort;
  const remoteRunner = (ds.initConfig?.backendType ?? ds.session.backendType) === 'remote-runner';
  const remoteUsage = remoteRunner ? normalizeRemoteRunnerUsageReport(ds.session.remoteRunnerUsage) : undefined;
  const remoteState = remoteRunner ? normalizeRemoteRunnerBackendState(ds.session.remoteBackendState) : undefined;
  const remote = remoteUsage && remoteState && remoteUsage.generation === remoteState.generation
    ? remoteUsage.snapshot : undefined;
  // ZCode's own ledger reports the model and level that actually answered, on
  // the same footing as Grok's signals.json, and is fresher than the launch
  // config — so it outranks every other source here.
  const zcodeNative = effectiveCliId === 'zcode';
  // Kimi: alias + thinking effort from its wire log's `llm.request`.
  const nativeRuntime = effectiveCliId === 'grok' || effectiveCliId === 'minimax' || effectiveCliId === 'kimi' || zcodeNative;
  const nativeModel = nativeRuntime ? snapshot.model?.trim() : undefined;
  const nativeEffort = nativeRuntime ? snapshot.reasoningEffort?.trim() : undefined;
  const model = (zcodeNative ? nativeModel : undefined)
    || remote?.model?.trim()
    || (effectiveCliId === 'minimax' ? nativeModel : undefined)
    || (effectiveCliId === 'grok' ? observed?.model?.trim() || nativeModel : undefined)
    || runtimeModel || nativeModel;
  const effort = staleObservation ? undefined : observed ? observed.reasoningEffort ?? undefined : (zcodeNative ? nativeEffort : undefined)
    || remote?.reasoningEffort?.trim()
    || (effectiveCliId === 'minimax' ? nativeEffort : undefined)
    || (effectiveCliId === 'grok' ? nativeEffort : undefined)
    || reasoningEffort || nativeEffort;
  const effortSource = observed && observed.source !== 'native-summary' ? 'selected'
    : !observed && effort && (effectiveCliId === 'codex' || effectiveCliId === 'traex') ? 'last-execution' : undefined;
  const variant = remote?.modelBackendVariant?.trim() || (ds.activeModelBackendVariant !== undefined
    ? ds.activeModelBackendVariant : ds.session.modelBackendVariant);
  return {
    ...snapshot,
    ...(model ? { model } : {}),
    ...(effort ? { reasoningEffort: effort }
      : strictEffort ? { reasoningEffort: undefined } : {}),
    ...(strictEffort ? { reasoningEffortSource: effortSource } : {}),
    ...(ds.activeModelBackendVariant !== undefined
      ? { modelBackendVariant: variant || undefined }
      : variant ? { modelBackendVariant: variant } : {}),
  };
}
