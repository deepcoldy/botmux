/**
 * Pure worker lifecycle decision seams extracted from `src/worker.ts`.
 *
 * Each helper isolates a high-risk lifecycle decision that previously lived
 * inline inside `worker.ts` closures so it can be unit-tested behaviorally
 * without reading `src/` source text:
 *
 *   1. `applyLaunchSettingsFromIpc` — unifies `restart` and `message` IPC
 *      tri-state launch-setting patches (`env` / `model` / `larkToolBinding` /
 *      `startupCommands` / `replyDelivery` / ...) into `lastInitConfig` before
 *      any restart merge guard (#681 / #773).
 *   2. `decideFirstPromptTimeoutGateAction` — ensures only the hard cap
 *      (`forced === true`) releases a holding ready gate or cancels the
 *      first-flush settle window; the 15s soft timeout keeps both armed.
 *   3. `decideResumeFallbackToFresh` — classifies Tier-0 (`no-exact-id`),
 *      Tier-1 (`probe-missing`), and Tier-2 (`restart-loop`) resume demotions
 *      and computes `lost` suppression for first-turn Claude launch recovery.
 *   4. `fenceToGeneration` / `createBackendGenerationFence` — wraps backend
 *      callbacks (`onData`, `onAgentStatus`, `onScreenResync`, `onPaneSizeChange`,
 *      `onTaskDone`, `onTurnFinal`, `onPendingFinal`, `onExit`) so a stale
 *      generation firing after `kill()` can never touch the current turn (#588).
 *   5. `decideSandboxPaneRelayReattachSafety` — decides whether an isolated
 *      persistent pane still has an attachable relay outbox and matching tree
 *      flavour on Linux (inode-bound bwrap) and macOS (Seatbelt oncall).
 *   6. `shouldUseBwrapArgsFile` — selects `--args` file compaction for tmux /
 *      hc cold spawns whose long bwrap command lines otherwise hit tmux limits
 *      (#1580).
 */
import {
  applyRespawnConfigPatch,
  respawnConfigPatchFromMessage,
  type RespawnPatchResult,
  type RespawnPatchTarget,
} from './respawn-config-patch.js';
import { applyWorkerLaunchModel } from './worker-launch-model.js';
import type { CodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import type { QoderReasoningEffort } from '../services/qoder-model-catalog.js';
import type { QoderPermissionMode } from '../services/qoder-permission-mode.js';
import type { ClaudeAdvisorLaunch } from '../services/claude-advisor-session.js';
import type { CodexModelPinApply } from '../services/codex-model-selection.js';
import type { TraexAutoModelConfig } from '../services/traex-auto-model.js';
import type { TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import type { ResumeFallbackTier } from '../services/resume-fallback-notice.js';

// ── 1. IPC launch-settings merge ─────────────────────────────────────────────

export type LaunchSettingsIpcTarget = RespawnPatchTarget & {
  reasoningEffort?: CodexReasoningEffort;
  qoderReasoningEffort?: QoderReasoningEffort;
  codexAppResumePin?: 'model' | 'model-effort';
  reasoningEffortOptional?: boolean;
  claudeAdvisor?: ClaudeAdvisorLaunch;
  codexModelPinApply?: CodexModelPinApply;
};

export interface RestartLaunchSettingsIpcMessage {
  type: 'restart';
  updateWorkingDir?: string;
  env?: Record<string, string> | null;
  envUnset?: string[] | null;
  envFingerprint?: string;
  model?: string | null;
  codexModelRoute?: import('./codex-route-config.js').CodexGateway | null;
  reasoningEffort?: CodexReasoningEffort | null;
  qoderReasoningEffort?: QoderReasoningEffort | null;
  codexAppResumePin?: 'model' | 'model-effort' | null;
  reasoningEffortOptional?: boolean;
  claudeAdvisor?: ClaudeAdvisorLaunch | null;
  codexModelPinApply?: CodexModelPinApply | null;
  codexRpcInput?: boolean;
  traexAutoModel?: TraexAutoModelConfig | null;
  larkToolBinding?: boolean | null;
  triggerUserAuth?: TriggerUserAuthConfig | null;
  startupCommands?: string[] | null;
  launchShell?: string | null;
  replyDelivery?: 'send' | 'transcript';
  qoderPermissionMode?: QoderPermissionMode | null;
  disableCliBypass?: boolean;
}

export interface MessageLaunchSettingsIpcMessage {
  type: 'message';
  model?: string | null;
  codexModelRoute?: import('./codex-route-config.js').CodexGateway | null;
  reasoningEffort?: CodexReasoningEffort | null;
  qoderReasoningEffort?: QoderReasoningEffort | null;
  codexAppResumePin?: 'model' | 'model-effort' | null;
  reasoningEffortOptional?: boolean;
  claudeAdvisor?: ClaudeAdvisorLaunch | null;
  larkToolBinding?: boolean | null;
  triggerUserAuth?: TriggerUserAuthConfig | null;
  startupCommands?: string[] | null;
  launchShell?: string | null;
  replyDelivery?: 'send' | 'transcript';
  qoderPermissionMode?: QoderPermissionMode | null;
  disableCliBypass?: boolean;
}

export type LaunchSettingsIpcMessage =
  | RestartLaunchSettingsIpcMessage
  | MessageLaunchSettingsIpcMessage;

export interface ApplyLaunchSettingsOptions {
  /** Only applies when `msg.type === 'message'`: whether the worker is
   *  crash-parked and about to respawn its CLI on this message. */
  parkedRespawnPending?: boolean;
}

/**
 * Fold the daemon's latest launch settings from a `restart` or `message` IPC
 * into `lastInitConfig` in place, honoring tri-state semantics (`undefined`
 * retains the fork snapshot, `null` explicitly clears / disables, a value
 * overrides). Must be called before any restart-coalescing guard so a merged
 * restart still carries updated settings into the pending respawn (#681 / #773).
 */
export function applyLaunchSettingsFromIpc(
  lastInitConfig: LaunchSettingsIpcTarget | null | undefined,
  msg: LaunchSettingsIpcMessage,
  opts?: ApplyLaunchSettingsOptions,
): RespawnPatchResult {
  if (!lastInitConfig) {
    return { traexReconfigure: false, startupCommandsChanged: false };
  }
  applyWorkerLaunchModel(lastInitConfig, msg);
  if (msg.type === 'message') {
    return applyRespawnConfigPatch(
      lastInitConfig,
      respawnConfigPatchFromMessage(msg, opts?.parkedRespawnPending === true),
    );
  }
  return applyRespawnConfigPatch(lastInitConfig, {
    workingDir: msg.updateWorkingDir,
    env: msg.env,
    envUnset: msg.envUnset,
    envFingerprint: msg.envFingerprint,
    model: msg.model,
    codexModelRoute: msg.codexModelRoute,
    codexRpcInput: msg.codexRpcInput,
    traexAutoModel: msg.traexAutoModel,
    larkToolBinding: msg.larkToolBinding,
    triggerUserAuth: msg.triggerUserAuth,
    startupCommands: msg.startupCommands,
    launchShell: msg.launchShell,
    replyDelivery: msg.replyDelivery,
    qoderPermissionMode: msg.qoderPermissionMode,
    disableCliBypass: msg.disableCliBypass,
  });
}

// ── 2. First-prompt timeout ready-gate / settle decision ─────────────────────

export interface FirstPromptTimeoutGateDecision {
  /** Release the ready gate before flushing (only when `forced && gateHolding`). */
  releaseGate: boolean;
  /** Cancel an in-flight first-flush settle window so the hard cap bounds the write (only when `forced`). */
  cancelSettle: boolean;
}

/**
 * Decide ready-gate and first-flush settle actions at `releaseFirstPromptTimeout`
 * (and its busy-defer type-ahead branch).
 *
 * A soft timeout (15s, `forced: false`) must NEVER release an armed ready gate
 * (which protects against startup selectors swallowing the first message) and
 * must preserve the post-release settle window. Only the hard cap
 * (`forced: true`) opens a still-holding gate and cancels settle.
 */
export function decideFirstPromptTimeoutGateAction(input: {
  forced: boolean;
  gateHolding: boolean;
}): FirstPromptTimeoutGateDecision {
  return {
    releaseGate: input.forced && input.gateHolding,
    cancelSettle: input.forced,
  };
}

// ── 3. Resume-to-fresh fallback decision ─────────────────────────────────────

export interface ResumeFallbackDecisionInput {
  resume: boolean;
  cliSessionId?: string;
  resumeRequiresCliSessionId: boolean;
  willReattachPersistent: boolean;
  sharedClient?: boolean;
  consecutiveInWorkerRestarts?: number;
  keepsExactResumeAcrossRestarts?: boolean;
  codexAutoUpgradeRestoring?: boolean;
  hasExactResumeSessionId?: boolean;
  skipTier1ScratchProbe?: boolean;
  /**
   * Lazy adapter probe (`cliAdapter.checkResumeTargetExists`). Only invoked
   * when Tier-1 probing is eligible (not skipped by reattach, sharedClient,
   * Tier-2 force-fresh, missing exact id, or scratch overlay deferral).
   * Returning `false` triggers Tier-1 fallback; `true` or `undefined` keeps resume.
   */
  probeResumeTarget?: () => boolean | undefined;
  /** True for Claude-family spawns that have a JSONL transcript directory. */
  hasClaudeDataDir?: boolean;
  /** True if the session's CLI transcript JSONL was ever observed on disk. */
  cliTranscriptEverExisted?: boolean;
}

export interface ResumeFallbackDecision {
  /** Whether to drop `--resume` and start a fresh CLI session. */
  demote: boolean;
  /**
   * Whether the daemon should warn the user that prior conversation context was
   * lost. False for Claude-family first-turn launch recovery where no JSONL
   * transcript ever existed on disk (Tier-1 / Tier-2 only).
   */
  lost: boolean;
  tier?: ResumeFallbackTier;
  reason?: string;
  missingExactResumeId: boolean;
  tier2ForceFresh: boolean;
  tier1ProbeFalse: boolean;
}

/**
 * Evaluate the worker's three-tier resume fallback policy in `spawnCli`:
 *
 *  - Tier 2 (`restart-loop`): 2+ consecutive in-worker restarts without a
 *    shared/exact-resume lock force a fresh session to break crash loops.
 *  - Tier 0 (`no-exact-id`): an adapter declaring `resumeRequiresCliSessionId`
 *    cannot resume without a persisted `cliSessionId` (no `--continue` guess).
 *  - Tier 1 (`probe-missing`): when neither Tier 2 nor Tier 0 fires (and the
 *    probe is not bypassed by reattach/sharedClient/scratch), invoke the
 *    adapter's target-existence probe; explicit `false` demotes to fresh.
 */
export function decideResumeFallbackToFresh(
  input: ResumeFallbackDecisionInput,
): ResumeFallbackDecision {
  const sharedClient = input.sharedClient === true;
  const consecutiveRestarts = input.consecutiveInWorkerRestarts ?? 0;
  const tier2ForceFresh = input.resume
    && !sharedClient
    && consecutiveRestarts >= 2
    && !input.keepsExactResumeAcrossRestarts
    && !input.codexAutoUpgradeRestoring
    && !input.hasExactResumeSessionId;
  const missingExactResumeId = input.resume
    && !input.willReattachPersistent
    && !input.cliSessionId
    && input.resumeRequiresCliSessionId === true;

  let tier1ProbeFalse = false;
  if (
    input.resume
    && !sharedClient
    && !tier2ForceFresh
    && !input.willReattachPersistent
    && !missingExactResumeId
    && !input.skipTier1ScratchProbe
  ) {
    const probe = input.probeResumeTarget?.();
    if (probe === false) tier1ProbeFalse = true;
  }

  const demote = input.resume
    && !input.willReattachPersistent
    && (tier1ProbeFalse || tier2ForceFresh || missingExactResumeId);

  if (!demote) {
    return {
      demote: false,
      lost: false,
      missingExactResumeId,
      tier2ForceFresh,
      tier1ProbeFalse,
    };
  }

  const tier: ResumeFallbackTier = tier2ForceFresh
    ? 'restart-loop'
    : missingExactResumeId
      ? 'no-exact-id'
      : 'probe-missing';
  const reason = tier2ForceFresh
    ? `consecutive restart x${consecutiveRestarts} — 2nd failed resume attempt`
    : missingExactResumeId
      ? 'no persisted CLI session id — this CLI can only resume a precise session (no --continue fallback)'
      : 'adapter confirmed resume target does not exist on disk';
  const lost = !(
    (tier1ProbeFalse || tier2ForceFresh)
    && input.hasClaudeDataDir === true
    && !input.cliTranscriptEverExisted
  );

  return {
    demote: true,
    lost,
    tier,
    reason,
    missingExactResumeId,
    tier2ForceFresh,
    tier1ProbeFalse,
  };
}

// ── 4. Backend generation fence ──────────────────────────────────────────────

export interface BackendGenerationFence<TBackend extends object> {
  /** True iff `observedBackend` is still the worker's active backend instance. */
  isCurrent(): boolean;
  /** Wrap `cb` so invocations after generation replacement are dropped (optionally invoking `onStale`). */
  guard<Args extends unknown[], Result>(
    cb: (...args: Args) => Result,
    onStale?: (...args: Args) => void,
  ): (...args: Args) => Result | undefined;
}

/**
 * Fence a backend callback to the exact `observedBackend` generation.
 *
 * A killed/replaced backend (e.g. RiffBackend resolving an in-flight
 * `fetchAndEmitOutput().finally(taskDoneCb)` after `kill()`, or a delayed
 * `onExit` / `onTurnFinal`) must never reach `markPromptReady` or mutate the
 * replacement generation's turn state (#588).
 */
export function fenceToGeneration<TBackend extends object, Args extends unknown[], Result>(
  observedBackend: TBackend | null | undefined,
  getCurrentBackend: () => TBackend | null | undefined,
  cb: (...args: Args) => Result,
  onStale?: (...args: Args) => void,
): (...args: Args) => Result | undefined {
  return (...args: Args): Result | undefined => {
    if (getCurrentBackend() !== observedBackend) {
      onStale?.(...args);
      return undefined;
    }
    return cb(...args);
  };
}

/**
 * Create a reusable generation fence bound to `observedBackend` and a live
 * `getCurrentBackend` reader.
 */
export function createBackendGenerationFence<TBackend extends object>(
  observedBackend: TBackend,
  getCurrentBackend: () => TBackend | null | undefined,
): BackendGenerationFence<TBackend> {
  return {
    isCurrent: () => getCurrentBackend() === observedBackend,
    guard: <Args extends unknown[], Result>(
      cb: (...args: Args) => Result,
      onStale?: (...args: Args) => void,
    ) => fenceToGeneration(observedBackend, getCurrentBackend, cb, onStale),
  };
}

// ── 5. Sandbox persistent-pane relay reattach safety ─────────────────────────

export interface SandboxPaneRelayReattachInput<TFlavour extends string = string> {
  platform: NodeJS.Platform | string;
  sandboxRequested: boolean;
  scratchRequested: boolean;
  credentialOnlyBwrap: boolean;
  isolationMarkerMatches: boolean;
  requestedTreeFlavour: TFlavour | null;
  /** Lazy reader for Linux bwrap's persisted tree flavour (called only when `paneRelayBoundByInode`). */
  readRecordedTreeFlavour: () => TFlavour | null;
  /** Lazy non-creating attach probe for a Linux scratch tree. */
  canAttachScratch: () => boolean;
  /** Lazy non-creating attach probe for a direct/Seatbelt sandbox relay outbox. */
  canAttachSandboxOutbox: () => boolean;
  /** Lazy non-creating attach probe for a Linux credential-only relay outbox. */
  canAttachCredentialOnlyOutbox: () => boolean;
}

export interface SandboxPaneRelayReattachDecision<TFlavour extends string = string> {
  paneRelayBoundByInode: boolean;
  paneRequiresSeatbeltRelay: boolean;
  recordedTreeFlavour: TFlavour | null;
  paneRelayReattachable: boolean;
  isolationMarkerReattachSafe: boolean;
  /** Reason a live pane with a matching isolation marker cannot reattach (`null` if reattachable). */
  mismatchReason: 'tree-flavour-mismatch' | 'relay-outbox-missing' | null;
}

/**
 * Decide whether an existing isolated persistent pane still has a live,
 * flavour-matching relay outbox and is therefore safe to warm-reattach instead
 * of killing and cold-spawning.
 *
 *  - Linux (`bwrap`): oncall, scratch, and credential-only panes bind their
 *    outbox by inode at spawn; if the directory disappeared or its recorded
 *    flavour disagrees with `requestedTreeFlavour`, warm reattach would leave
 *    the pane unable to talk to the successor worker.
 *  - macOS (`darwin`): non-scratch Seatbelt oncall panes require a host relay
 *    outbox; a missing relay forces a single cold spawn.
 *  - Other combinations do not bind a host relay outbox.
 */
export function decideSandboxPaneRelayReattachSafety<TFlavour extends string = string>(
  input: SandboxPaneRelayReattachInput<TFlavour>,
): SandboxPaneRelayReattachDecision<TFlavour> {
  const paneRelayBoundByInode = input.platform === 'linux'
    && (input.sandboxRequested || input.credentialOnlyBwrap);
  const paneRequiresSeatbeltRelay = input.platform === 'darwin'
    && input.sandboxRequested
    && !input.scratchRequested;
  const recordedTreeFlavour = paneRelayBoundByInode
    ? input.readRecordedTreeFlavour()
    : null;

  let paneRelayReattachable: boolean;
  if (!paneRelayBoundByInode && !paneRequiresSeatbeltRelay) {
    paneRelayReattachable = true;
  } else if (paneRequiresSeatbeltRelay) {
    paneRelayReattachable = input.canAttachSandboxOutbox();
  } else {
    paneRelayReattachable = recordedTreeFlavour === input.requestedTreeFlavour
      && (input.scratchRequested
        ? input.canAttachScratch()
        : input.sandboxRequested
          ? input.canAttachSandboxOutbox()
          : input.canAttachCredentialOnlyOutbox());
  }

  const mismatchReason = paneRelayReattachable
    ? null
    : (recordedTreeFlavour && recordedTreeFlavour !== input.requestedTreeFlavour)
      ? 'tree-flavour-mismatch'
      : 'relay-outbox-missing';

  return {
    paneRelayBoundByInode,
    paneRequiresSeatbeltRelay,
    recordedTreeFlavour,
    paneRelayReattachable,
    isolationMarkerReattachSafe: input.isolationMarkerMatches && paneRelayReattachable,
    mismatchReason,
  };
}

// ── 6. Sandbox bwrap args-file backend selection ─────────────────────────────

/**
 * Use a bwrap `--args` file for backends whose pane-creation command passes
 * through tmux (direct `tmux` and `hc`), preventing long bwrap argument lists
 * from hitting tmux command-line length limits (#1580).
 */
export function shouldUseBwrapArgsFile(backendType: string): boolean {
  return backendType === 'tmux' || backendType === 'hc';
}
