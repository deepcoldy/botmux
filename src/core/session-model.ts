import { routeModel } from './codex-model-route.js';
import { modelPinView, cliMatchesBot, modelPinMatchesCli, type ModelPin } from './model-pin.js';
import { isPinSuspendedForAdopt } from './shared-adopt.js';
import { cliModelMayKeepReasoningEffort, reasoningEffortsForCliModel, type CodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import { isQoderReasoningEffort, type QoderReasoningEffort } from '../services/qoder-model-catalog.js';
import { isLinboLocalModel } from '../linbo-protocol.js';
import { isGroupModelCliId, groupModelSettings, type GroupDefaultModels, type GroupModelSettings } from './group-default-models.js';
import type { CliId } from '../adapters/cli/types.js';
import { supportsCodexModelSelection } from '../services/codex-model-selection.js';
import {
  TRAEX_AUTO_MODEL_ID,
  validTraexAutoModelRuntime,
  type TraexAutoModelConfig,
  type TraexAutoModelRuntimeState,
} from '../services/traex-auto-model.js';
import type { QuotaFallbackSessionState } from '../services/quota-fallback-chain.js';

/** Minimal shape of the runtime session needed to resolve a launch model. */
export type LaunchModelSession = {
  session: {
    cliId?: CliId;
    cliLaunchSnapshot?: import('../types.js').SessionCliLaunchSnapshotV1;
    model?: string;
    codexModelSelection?: import('../services/codex-model-selection.js').CodexModelSelection;
    modelPin?: ModelPin;
    qoderEffortIntent?: { effort: import('../services/qoder-model-catalog.js').QoderReasoningEffort; model?: string };
    cliSessionId?: string;
    traexAutoModelRuntime?: TraexAutoModelRuntimeState;
    quotaFallback?: QuotaFallbackSessionState;
    groupDefaultModels?: GroupDefaultModels;
    scope?: 'thread' | 'chat';
    chatType?: 'group' | 'p2p';
    adoptedFrom?: unknown;
    backendType?: string;
    existingAppServerEndpoint?: string;
    dispatchLaunchSpec?: { effective: { model: string; reasoningEffort?: CodexReasoningEffort } };
  };
  spawnModelOverride?: string;
  /** Live in-memory adopt flag, present on a DaemonSession (not on a durable row). */
  adoptedFrom?: unknown;
  initConfig?: { adoptMode?: boolean };
};

/** Scope is checked at launch: some creation paths assign it after creating the row. */
export function resolveSessionGroupSettings(ds: LaunchModelSession, cliId: string | undefined): GroupModelSettings {
  const isTopic = ds.session.scope !== 'chat' && ds.session.chatType !== 'p2p' && !ds.session.adoptedFrom;
  return isTopic && isGroupModelCliId(cliId)
    ? groupModelSettings(ds.session.groupDefaultModels?.[cliId]) : {};
}

export type GroupAwareDefaultModelTarget = {
  chatId?: string;
  scope: 'thread' | 'chat';
  chatType: 'group' | 'p2p';
  /** Present = use the session's immutable creation snapshot; null = it had no
   * group defaults. Absent = resolve the current bot config for preflight. */
  groupDefaultModelsSnapshot?: GroupDefaultModels | null;
};

export function resolveGroupAwareDefaultSettings(
  botCfg: { groupDefaultModels?: Record<string, GroupDefaultModels> } | undefined,
  target: GroupAwareDefaultModelTarget,
  cliId: CliId | undefined,
): GroupModelSettings {
  const groupDefaultModels = target.groupDefaultModelsSnapshot !== undefined
    ? target.groupDefaultModelsSnapshot ?? undefined
    : target.chatId ? botCfg?.groupDefaultModels?.[target.chatId] : undefined;
  return resolveSessionGroupSettings({
    session: {
      cliId,
      scope: target.scope,
      chatType: target.chatType,
      groupDefaultModels,
    },
  }, cliId);
}

/** Resolve the default model of a NEW session from the same group snapshot and
 * scope rules used at launch. Callers handling an entry Agent must keep that
 * Agent's higher-precedence default instead of calling this with a bot fallback. */
export function resolveGroupAwareDefaultModel(
  botCfg: { groupDefaultModels?: Record<string, GroupDefaultModels> } | undefined,
  target: GroupAwareDefaultModelTarget,
  cliId: CliId | undefined,
  fallbackModel: string | undefined,
): string | undefined {
  return resolveGroupAwareDefaultSettings(botCfg, target, cliId).model ?? fallbackModel;
}

/** Minimal shape of the live bot config needed to resolve a launch model. */
export type LaunchModelBotConfig = {
  cliId?: CliId;
  model?: string;
  traexAutoModel?: TraexAutoModelConfig;
};

export type SessionLaunchModelChoice = {
  codexAppResumePin?: 'model' | 'model-effort';
  model?: string;
  traexAutoModel?: TraexAutoModelConfig;
  /** A durable pool state that forbids launching any out-of-pool default. */
  blocked?: 'catalog_empty';
};

export class SessionLaunchModelBlockedError extends Error {
  readonly blocked = 'catalog_empty' as const;
  constructor() {
    super('catalog_empty');
    this.name = 'SessionLaunchModelBlockedError';
  }
}

export function isSessionLaunchModelBlockedError(error: unknown): error is SessionLaunchModelBlockedError {
  return error instanceof SessionLaunchModelBlockedError
    || (error instanceof Error && (error as SessionLaunchModelBlockedError).blocked === 'catalog_empty');
}

/** Launch callers must opt into the blocked state explicitly instead of
 * interpreting an empty pool as an absent model/policy. */
export function assertSessionLaunchModelChoiceAllowed(choice: SessionLaunchModelChoice): SessionLaunchModelChoice {
  if (choice.blocked) throw new SessionLaunchModelBlockedError();
  return choice;
}

/**
 * Resolve both the concrete launch model and the optional virtual-auto policy.
 *
 * `auto` is reserved as a BotMux virtual model for TraeX. It is never forwarded
 * to the CLI. A valid ordered allowlist resolves it to the first model; a
 * missing/invalid policy resolves to no model instead of accidentally asking
 * TraeX or a future provider to interpret a different `auto` meaning.
 */
export function resolveSessionLaunchModelChoice(
  ds: LaunchModelSession,
  botCfg?: LaunchModelBotConfig,
): SessionLaunchModelChoice {
  const cliId = ds.session.cliId ?? botCfg?.cliId;
  let logicalModel: string | undefined;
  if (ds.session.dispatchLaunchSpec) {
    logicalModel = ds.session.dispatchLaunchSpec.effective.model;
  } else if (ds.session.quotaFallback && ds.session.quotaFallback.cliId === cliId) {
    logicalModel = ds.session.quotaFallback.model;
  } else if (ds.spawnModelOverride) {
    logicalModel = ds.spawnModelOverride;
  } else if (supportsCodexModelSelection(ds.session) && ds.session.codexModelSelection?.override
    && ds.session.codexModelSelection.nativeSessionId === ds.session.cliSessionId) {
    // A confirmed in-terminal /model choice outranks a BotMux pin: applying a
    // pin also drives the native CLI to that model, so once the native setting
    // catches up the override self-clears and the pin resumes governing.
    logicalModel = ds.session.codexModelSelection.override;
  } else if (ds.session.modelPin && modelPinMatchesCli(ds.session, botCfg) && !isPinSuspendedForAdopt(ds)) {
    logicalModel = ds.session.modelPin.model;
    // Carry provenance, not just the resolved name: a default must never
    // override the native model of an existing Codex App thread.
    if (cliId === 'codex-app') {
      // Claim model-effort only when the pinned level is actually keepable on
      // the resolved model; resolveSessionLaunchEffort would otherwise drop it
      // (historical/upgrade pin), and the marker must not promise an effort
      // the runner will not send. The incompatible case stays model-only so
      // resume preserves the thread's native level; the pin view still shows
      // the downgrade note.
      const pinnedEffort = ds.session.modelPin.effort;
      const effortApplicable = !!pinnedEffort
        && cliModelMayKeepReasoningEffort(cliId, logicalModel, pinnedEffort);
      return {
        model: logicalModel, codexAppResumePin: effortApplicable ? 'model-effort' : 'model',
      };
    }
  } else if (ds.session.cliLaunchSnapshot?.entryAgent) {
    logicalModel = ds.session.cliLaunchSnapshot.model ?? undefined;
  } else {
    const groupModel = resolveSessionGroupSettings(ds, cliId).model;
    if (groupModel) {
      logicalModel = groupModel;
    } else if (!botCfg) {
      logicalModel = ds.session.model;
    } else {
      const sessionCliId = ds.session.cliId;
      logicalModel = cliMatchesBot({ cliId: sessionCliId }, botCfg) ? botCfg.model : ds.session.model;
    }
  }

  if (cliId !== 'traex' || logicalModel?.trim().toLowerCase() !== TRAEX_AUTO_MODEL_ID) {
    const route = cliId === 'codex' && !ds.session.dispatchLaunchSpec && !ds.spawnModelOverride
      && ds.session.quotaFallback?.cliId !== cliId && !isPinSuspendedForAdopt(ds);
    return { model: route ? routeModel(ds.session, logicalModel, resolveSessionGroupSettings(ds, cliId).model ?? botCfg?.model) : logicalModel };
  }
  const auto = botCfg?.traexAutoModel;
  if (!auto?.enabled) return {};
  if (auto.models.length === 0) return { traexAutoModel: auto, blocked: 'catalog_empty' };
  const runtime = ds.session.traexAutoModelRuntime;
  return {
    model: validTraexAutoModelRuntime(auto, runtime, ds.session.cliSessionId) ? runtime.model : auto.models[0],
    traexAutoModel: auto,
  };
}

/**
 * The model botmux passes to the CLI for a given session's next spawn.
 *
 * Unlike `cliId` / `cliRuntime` / `wrapperCli` — which are frozen onto the
 * session at creation so a live conversation never has its runtime swapped
 * underneath it — sessions without a topic pin or group model use the LIVE bot config on every
 * spawn, resume included. Rationale: the model configured in the dashboard is
 * an explicit human choice, and it used to be silently outranked forever by
 * whatever default the session happened to inherit when it was created (the old
 * `session.model` freeze), so a long-running session could never be moved off
 * its original model.
 *
 * Precedence:
 *   1. a persisted dispatch launch specification.
 *   2. the quota fallback chain step this session moved to, while its CLI is
 *      the session's CLI (`undefined` model = that CLI's default).
 *   3. `spawnModelOverride` — an explicit per-trigger choice (trigger API
 *      `options.model`), in-memory only, see DaemonSession.
 *   4. a confirmed native Codex model override, bound to this conversation
 *      (local Codex PTY/tmux only). Applying a BotMux pin also drives the
 *      native CLI to that model, at which point the override self-clears, so a
 *      pin resumes governing once the native setting catches up.
 *   5. an explicit `modelPin` — only while the selected CLI matches and the session is
 *      not a shared adopt. A pin is a user action, never a frozen copy of a bot
 *      default (#773), and can be cleared.
 *   6. the entry Agent's frozen model, or the group default for an ordinary topic.
 *      Later group edits never alter this snapshot.
 *   7. the live bot config, **only when the session's frozen `cliId` still
 *      matches the bot's** — a session pinned to another CLI (a bot that
 *      switched CLI later, or a Codex App thread takeover that forces
 *      `codex-app`) must not be handed a model string meant for a different
 *      CLI.
 *   8. the model this session was last launched with (`session.model`, stamped
 *      by sessionAgentConfig on every spawn), as a last resort for exactly that
 *      mismatch case: it is the value that CLI actually ran with. Never
 *      consulted while the live config applies, which is what makes a dashboard
 *      edit effective on old sessions.
 *
 * A shared-adopt session (external pane or codex --remote viewer) never gets
 * relaunched with botmux args: its pin is retained but suspended for the whole
 * resolution (model and effort), and reactivates when the adoption ends.
 *
 * `undefined` → botmux passes no model flag and the CLI resolves its own
 * default (for `claude --resume`, that means the model recorded in the
 * transcript).
 */
export function resolveSessionLaunchModel(
  ds: LaunchModelSession,
  botCfg?: LaunchModelBotConfig,
): string | undefined {
  return resolveSessionLaunchModelChoice(ds, botCfg).model;
}

/** Latest explicit Qoder-only intent outranks legacy Codex fields, but only for
 * the same model and a managed (non-adopted) Qoder launch. */
export function resolveQoderEffortIntent(
  ds: LaunchModelSession,
  botCfg: LaunchModelBotConfig | undefined,
  model: string | undefined,
): QoderReasoningEffort | undefined {
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? botCfg?.cliId;
  const intent = ds.session.qoderEffortIntent;
  if (cliId !== 'qodercli' || !intent || !isQoderReasoningEffort(intent.effort) || isPinSuspendedForAdopt(ds)) return;
  if (intent.model?.trim() && intent.model.trim().toLowerCase() !== model?.trim().toLowerCase()) return;
  return intent.effort;
}

/** A topic override is used only for the model it was chosen for. */
export function resolveTopicReasoningEffort(
  session: { topicReasoningEffort?: { model: string; effort: CodexReasoningEffort } },
  cliId: string, model: string | undefined, fallback: CodexReasoningEffort | undefined,
): CodexReasoningEffort | undefined {
  const selected = session.topicReasoningEffort;
  return cliId === 'traex' && selected && typeof selected.model === 'string'
    && selected.model.trim().toLowerCase() === model?.trim().toLowerCase()
    && reasoningEffortsForCliModel(cliId, model).includes(selected.effort) ? selected.effort : fallback;
}

/** Pin effort follows only its model, including when a one-shot override wins. */
export function resolveSessionLaunchEffort(
  ds: LaunchModelSession & { session: { topicReasoningEffort?: { model: string; effort: CodexReasoningEffort } } },
  botCfg: LaunchModelBotConfig | undefined, model: string | undefined,
  fallback: CodexReasoningEffort | undefined,
): CodexReasoningEffort | undefined {
  const cliId = ds.session.cliId ?? botCfg?.cliId ?? '';
  if (resolveQoderEffortIntent(ds, botCfg, model)) return undefined;
  // Keeping a Linbo preference on disk is independent of whether this launch
  // may send it. Local/peer models always omit the launch effort, including a
  // same-model pin or dispatch spec that carries the retained value.
  if (cliId === 'linbo' && isLinboLocalModel(model)) return undefined;
  // Antigravity's verified standalone-effort table is exactly low/medium/high.
  // Empty for ids that encode the tier in the model id (hyphenated tier slugs,
  // orchestrator, -thinking, parenthesized labels): the flag must be omitted.
  // For an effort-capable base model the table still refutes a legacy/out-of-
  // table level (xhigh/max/ultra), which must not reach the ACP runner's
  // thought_level validation. This sanitizes the launch-only value; the saved
  // session preference is deliberately left intact for a later model switch.
  let launchFallback = fallback;
  let agyLevels: readonly CodexReasoningEffort[] | undefined;
  if (cliId === 'antigravity') {
    agyLevels = reasoningEffortsForCliModel(cliId, model);
    if (model && agyLevels.length === 0) return undefined;
    if (launchFallback && !agyLevels.includes(launchFallback)) launchFallback = undefined;
  }
  // A saved Claude / Qoder / Linbo preference survives an incompatible launch model.
  // Cold resume and in-worker restart omit it until the model supports it.
  const compatible = (cliId === 'claude-code' || cliId === 'qodercli' || cliId === 'linbo') && launchFallback && !cliModelMayKeepReasoningEffort(cliId, model, launchFallback)
    ? undefined : launchFallback;
  const prior = resolveTopicReasoningEffort(ds.session, cliId, model, compatible);
  const pin = ds.session.modelPin;
  if (pin && ds.session.dispatchLaunchSpec) {
    const specEffort = ds.session.dispatchLaunchSpec.effective.reasoningEffort;
    return cliId === 'antigravity' && specEffort && agyLevels && !agyLevels.includes(specEffort)
      ? undefined : specEffort;
  }
  if (!pin || !modelPinMatchesCli(ds.session, botCfg) || isPinSuspendedForAdopt(ds)) return prior;
  // Claude gateways can assign different capabilities to case-distinct IDs.
  const sameModel = cliId === 'claude-code' ? pin.model === model : pin.model.toLowerCase() === model?.toLowerCase();
  if (!sameModel) return prior;
  if (!pin.effort) {
    if (cliId !== 'antigravity' || !prior) return prior;
    // Antigravity tier models encode the level in the final id segment
    // (`gemini-4-neon-high`, `claude-opus-5-5-medium`, …); agy rejects or
    // overrides a stale --effort that disagrees with that variant. A model-only
    // pin must derive the level from the id instead of inheriting the previous
    // session model's. Levels without a supported --effort value (xhigh/max in
    // the verified table) resolve to undefined so --model selects the tier.
    // `-thinking` ids never reach this regex: the final-model gate above drops
    // their effort before the pin branch runs.
    const variant = /-(low|medium|high|xhigh|max)$/.exec(pin.model.trim().toLowerCase())?.[1];
    if (!variant) return prior;
    return reasoningEffortsForCliModel(cliId, model).find(level => level === variant);
  }
  // Same keep-rule as config load: a pinned Codex level the table cannot refute
  // was catalogue-verified by /modelpin; the worker's launch check decides.
  return cliModelMayKeepReasoningEffort(cliId, model, pin.effort) ? pin.effort
    : prior && cliModelMayKeepReasoningEffort(cliId, model, prior) ? prior : undefined;
}

/** All presentation surfaces describe the same resolved launch, never just the row. */
export function resolveSessionModelPinView(
  ds: LaunchModelSession & { activeModel?: string; activeReasoningEffort?: string; session: { reasoningEffort?: CodexReasoningEffort; topicReasoningEffort?: { model: string; effort: CodexReasoningEffort } } },
  botCfg?: LaunchModelBotConfig,
) {
  const model = resolveSessionLaunchModel(ds, botCfg);
  const effort = resolveQoderEffortIntent(ds, botCfg, model)
    ?? resolveSessionLaunchEffort(ds, botCfg, model, ds.session.reasoningEffort);
  const cliId = ds.session.cliId ?? botCfg?.cliId ?? '';
  let currentEffort = (cliId === 'claude-code' || cliId === 'qodercli') ? ds.activeReasoningEffort
    : resolveTopicReasoningEffort(ds.session, cliId, ds.activeModel, undefined) ?? ds.session.reasoningEffort ?? ds.activeReasoningEffort;
  // A retained Antigravity / Linbo preference describes a later compatible
  // launch, not a tier/local runtime that cannot receive the flag.
  if ((cliId === 'antigravity' || cliId === 'linbo') && currentEffort) {
    const currentEffortModel = ds.activeModel?.trim() || model;
    if (!(reasoningEffortsForCliModel(cliId, currentEffortModel) as readonly string[]).includes(currentEffort)) {
      currentEffort = undefined;
    }
  }
  return modelPinView(ds.session, botCfg, { spawnModelOverride: ds.spawnModelOverride, model, effort,
    currentModel: ds.activeModel, currentEffort, adopted: isPinSuspendedForAdopt(ds) });
}
