import type { TraexQuotaEvidence } from './traex-quota.js';
import {
  reasoningEffortsForCliModel,
  type CodexReasoningEffort,
} from './codex-reasoning-effort.js';
import { parseTestMsEnv } from '../utils/timing.js';

export const TRAEX_AUTO_MODEL_ID = 'auto';
export const TRAEX_AUTO_MODEL_DEFAULT_QUEUE_TIMEOUT_MS = 30_000;
export const TRAEX_AUTO_MODEL_MIN_QUEUE_TIMEOUT_MS = 5_000;
export const TRAEX_AUTO_MODEL_MAX_QUEUE_TIMEOUT_MS = 300_000;
export const TRAEX_AUTO_MODEL_DEFAULT_SWITCH_COOLDOWN_MS = 60_000;
export const TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT = 100;
export const TRAEX_AUTO_MODEL_MAX_OVERLOAD_THRESHOLD_PERCENT = 65_535;
export const TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS = 8_000;
export const TRAEX_AUTO_MODEL_CONTINUATION_GRANT_TIMEOUT_MS = 30_000;
export const TRAEX_AUTO_MODEL_MIN_PREFLIGHT_TIMEOUT_MS = 100;
export const TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS = 30_000;

export interface TraexAutoModelSettings {
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  modelBackendVariant?: 'standard' | 'max';
}

export interface TraexAutoModelPreviousSettings extends TraexAutoModelSettings {
  model?: string;
}

export interface TraexAutoModelConfig {
  enabled: true;
  models: string[];
  /** Durable empty-pool tombstone after confirmed catalog removal. Never
   * launch a native default or enlarge the user's allowlist in this state. */
  catalogUnavailable?: true;
  /** Omitted preserves the original capacity/queue policy. */
  trigger?: 'capacity' | 'quota';
  /** Keys are concrete model ids. An explicit empty entry follows that model's
   * native defaults; absence preserves legacy shared settings. */
  modelSettings?: Record<string, TraexAutoModelSettings>;
  /** Off by default: a topic retains its selected model across turns. */
  reselectPerTurn?: boolean;
  /** Off by default for compatibility. Capacity mode only. */
  preflightLoadCheck?: boolean;
  /** A load is overloaded only when it is strictly greater than this value. */
  overloadThresholdPercent?: number;
  /** Bounded native model/list read before an independent turn. */
  preflightTimeoutMs?: number;
  /** Unknown candidates never outrank a later known-available candidate. */
  unknownLoadPolicy?: 'skip';
  /** Deterministic fallback when every known pool load is above the threshold. */
  allOverloadedPolicy?: 'lowest_load';
  /** Dashboard restores these overrides when Auto is disabled. Missing fields
   * inherit defaults; older configs without a snapshot also inherit. This is
   * editor metadata and does not participate in the runtime switching policy. */
  previousSettings?: TraexAutoModelPreviousSettings;
  queueTimeoutMs: number;
  switchCooldownMs?: number;
}

export type TraexAutoModelConfigResult = {
  config?: TraexAutoModelConfig;
  error?: string;
};

/**
 * Strict normalizer for the experimental TraeX auto-model pool.
 *
 * The list is an allowlist, not a suggestion list: runtime fallback may only
 * use these entries and preserves their order. Invalid enabled configs are
 * rejected as a whole so a typo cannot silently widen or reorder the pool.
 * Capability tables can lag behind the CLI: validate setting syntax here,
 * leaving model-specific support to the live catalog in Dashboard saves.
 */
export function normalizeTraexAutoModelConfig(raw: unknown): TraexAutoModelConfigResult {
  if (raw === undefined || raw === null || raw === false) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'traexAutoModel must be an object' };
  }
  const value = raw as Record<string, unknown>;
  if (value.enabled !== true) return {};
  if (value.trigger !== undefined && value.trigger !== 'capacity' && value.trigger !== 'quota') {
    return { error: 'traexAutoModel.trigger must be capacity or quota' };
  }
  if (!Array.isArray(value.models)) {
    return { error: 'traexAutoModel.models must be an array' };
  }
  if (value.models.length === 0 && value.catalogUnavailable !== true) {
    return {
      error: 'traexAutoModel.models must contain at least one model',
    };
  }

  const models: string[] = [];
  const seen = new Set<string>();
  for (const item of value.models) {
    if (typeof item !== 'string') {
      return { error: 'traexAutoModel.models entries must be strings' };
    }
    const model = item.trim();
    if (!model || model.length > 256) {
      return { error: 'traexAutoModel.models entries must be 1-256 characters' };
    }
    if (model.toLowerCase() === TRAEX_AUTO_MODEL_ID) {
      return { error: 'traexAutoModel.models cannot contain the virtual auto model' };
    }
    const key = model.toLowerCase();
    if (seen.has(key)) {
      return { error: `traexAutoModel.models contains duplicate model: ${model}` };
    }
    seen.add(key);
    models.push(model);
  }

  let modelSettings: Record<string, TraexAutoModelSettings> | undefined;
  if (value.modelSettings !== undefined) {
    if (!value.modelSettings || typeof value.modelSettings !== 'object' || Array.isArray(value.modelSettings)) {
      return { error: 'traexAutoModel.modelSettings must be an object' };
    }
    modelSettings = {};
    for (const [id, rawSettings] of Object.entries(value.modelSettings)) {
      const model = models.find(candidate => candidate.toLowerCase() === id.trim().toLowerCase());
      if (!model || !rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)
        || Object.prototype.hasOwnProperty.call(modelSettings, model)) {
        return { error: `traexAutoModel.modelSettings has an invalid model entry: ${id}` };
      }
      const settings = rawSettings as Record<string, unknown>;
      const effort = settings.reasoningEffort;
      const variant = settings.modelBackendVariant;
      if (effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort as string)) {
        return { error: `traexAutoModel.modelSettings.${id}.reasoningEffort is invalid` };
      }
      if (variant !== undefined && variant !== 'standard' && variant !== 'max') {
        return { error: `traexAutoModel.modelSettings.${id}.modelBackendVariant is invalid` };
      }
      // defineProperty safely preserves literal ids such as __proto__.
      Object.defineProperty(modelSettings, model, { enumerable: true, configurable: true, writable: true,
        value: {
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
          ...(variant !== undefined ? { modelBackendVariant: variant } : {}),
        },
      });
    }
  }

  let previousSettings: TraexAutoModelPreviousSettings | undefined;
  if (value.previousSettings !== undefined) {
    if (!value.previousSettings || typeof value.previousSettings !== 'object' || Array.isArray(value.previousSettings)) {
      return { error: 'traexAutoModel.previousSettings must be an object' };
    }
    const previous = value.previousSettings as Record<string, unknown>;
    if (previous.model !== undefined && (typeof previous.model !== 'string'
      || previous.model.trim().length > 256 || previous.model.trim().toLowerCase() === TRAEX_AUTO_MODEL_ID)) {
      return { error: 'traexAutoModel.previousSettings.model must be a normal model or empty' };
    }
    if (previous.reasoningEffort !== undefined
      && !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(previous.reasoningEffort as string)) {
      return { error: 'traexAutoModel.previousSettings.reasoningEffort is invalid' };
    }
    if (previous.modelBackendVariant !== undefined
      && previous.modelBackendVariant !== 'standard' && previous.modelBackendVariant !== 'max') {
      return { error: 'traexAutoModel.previousSettings.modelBackendVariant is invalid' };
    }
    previousSettings = {
      ...(typeof previous.model === 'string' && previous.model.trim() ? { model: previous.model.trim() } : {}),
      ...(previous.reasoningEffort !== undefined ? { reasoningEffort: previous.reasoningEffort as TraexAutoModelSettings['reasoningEffort'] } : {}),
      ...(previous.modelBackendVariant !== undefined ? { modelBackendVariant: previous.modelBackendVariant } : {}),
    };
  }

  const queueTimeoutMs = value.queueTimeoutMs === undefined
    ? TRAEX_AUTO_MODEL_DEFAULT_QUEUE_TIMEOUT_MS
    : value.queueTimeoutMs;
  if (!Number.isInteger(queueTimeoutMs)
    || (queueTimeoutMs as number) < TRAEX_AUTO_MODEL_MIN_QUEUE_TIMEOUT_MS
    || (queueTimeoutMs as number) > TRAEX_AUTO_MODEL_MAX_QUEUE_TIMEOUT_MS) {
    return {
      error: `traexAutoModel.queueTimeoutMs must be an integer between `
        + `${TRAEX_AUTO_MODEL_MIN_QUEUE_TIMEOUT_MS} and `
        + `${TRAEX_AUTO_MODEL_MAX_QUEUE_TIMEOUT_MS}`,
    };
  }
  const cooldown = value.switchCooldownMs;
  if (value.reselectPerTurn !== undefined && typeof value.reselectPerTurn !== 'boolean') {
    return { error: 'traexAutoModel.reselectPerTurn must be a boolean' };
  }
  if (value.preflightLoadCheck !== undefined && typeof value.preflightLoadCheck !== 'boolean') {
    return { error: 'traexAutoModel.preflightLoadCheck must be a boolean' };
  }
  const preflightLoadCheck = value.preflightLoadCheck === true;
  if (preflightLoadCheck && value.trigger === 'quota') {
    return { error: 'traexAutoModel.preflightLoadCheck is supported only for capacity mode' };
  }
  const overloadThresholdPercent = value.overloadThresholdPercent
    ?? TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT;
  if (!Number.isInteger(overloadThresholdPercent)
    || (overloadThresholdPercent as number) < 0
    || (overloadThresholdPercent as number) > TRAEX_AUTO_MODEL_MAX_OVERLOAD_THRESHOLD_PERCENT) {
    return { error: `traexAutoModel.overloadThresholdPercent must be an integer between 0 and ${TRAEX_AUTO_MODEL_MAX_OVERLOAD_THRESHOLD_PERCENT}` };
  }
  const preflightTimeoutMs = value.preflightTimeoutMs
    ?? TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS;
  if (!Number.isInteger(preflightTimeoutMs)
    || (preflightTimeoutMs as number) < TRAEX_AUTO_MODEL_MIN_PREFLIGHT_TIMEOUT_MS
    || (preflightTimeoutMs as number) > TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS) {
    return { error: `traexAutoModel.preflightTimeoutMs must be an integer between ${TRAEX_AUTO_MODEL_MIN_PREFLIGHT_TIMEOUT_MS} and ${TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS}` };
  }
  if (value.unknownLoadPolicy !== undefined && value.unknownLoadPolicy !== 'skip') {
    return { error: 'traexAutoModel.unknownLoadPolicy must be skip' };
  }
  if (value.allOverloadedPolicy !== undefined && value.allOverloadedPolicy !== 'lowest_load') {
    return { error: 'traexAutoModel.allOverloadedPolicy must be lowest_load' };
  }
  if (cooldown !== undefined && (!Number.isInteger(cooldown)
    || (cooldown as number) < 5_000 || (cooldown as number) > 300_000)) {
    return { error: 'traexAutoModel.switchCooldownMs must be an integer between 5000 and 300000' };
  }

  return {
    config: {
      enabled: true,
      models,
      ...(models.length === 0 && value.catalogUnavailable === true ? { catalogUnavailable: true as const } : {}),
      ...(value.trigger !== undefined ? { trigger: value.trigger as 'capacity' | 'quota' } : {}),
      ...(modelSettings ? { modelSettings } : {}),
      ...(value.reselectPerTurn !== undefined ? { reselectPerTurn: value.reselectPerTurn as boolean } : {}),
      ...(value.preflightLoadCheck !== undefined ? { preflightLoadCheck } : {}),
      ...(preflightLoadCheck || value.overloadThresholdPercent !== undefined
        ? { overloadThresholdPercent: overloadThresholdPercent as number } : {}),
      ...(preflightLoadCheck || value.preflightTimeoutMs !== undefined
        ? { preflightTimeoutMs: preflightTimeoutMs as number } : {}),
      ...(preflightLoadCheck || value.unknownLoadPolicy !== undefined
        ? { unknownLoadPolicy: 'skip' as const } : {}),
      ...(preflightLoadCheck || value.allOverloadedPolicy !== undefined
        ? { allOverloadedPolicy: 'lowest_load' as const } : {}),
      ...(previousSettings !== undefined ? { previousSettings } : {}),
      queueTimeoutMs: queueTimeoutMs as number,
      ...(cooldown !== undefined ? { switchCooldownMs: cooldown as number } : {}),
    },
  };
}

export function resolveTraexAutoModelSettings(
  config: TraexAutoModelConfig,
  model: string,
  legacy: TraexAutoModelSettings = {},
): TraexAutoModelSettings {
  const entry = config.modelSettings && Object.entries(config.modelSettings).find(
    ([key]) => key.toLowerCase() === model.toLowerCase(),
  );
  return { ...(entry ? entry[1] : legacy) };
}

export function traexAutoModelPreflightEnabled(config: TraexAutoModelConfig): boolean {
  return config.trigger !== 'quota' && config.preflightLoadCheck === true;
}

/** Prefer max/xhigh for the deep-reasoning models that advertise them, while
 * still honoring the actual highest effort of every other catalog model. */
export function strongestTraexPreflightReasoningEffort(
  model: string,
  advertised?: readonly string[],
): CodexReasoningEffort | undefined {
  const efforts = advertised ?? reasoningEffortsForCliModel('traex', model);
  return (['max', 'xhigh', 'high', 'medium', 'low'] as const)
    .find(effort => efforts.includes(effort));
}

export function resolveTraexAutoModelRuntimeSettings(
  config: TraexAutoModelConfig,
  model: string,
  legacy: TraexAutoModelSettings = {},
  advertised?: readonly CodexReasoningEffort[],
): TraexAutoModelSettings {
  const settings = resolveTraexAutoModelSettings(config, model, legacy);
  if (!traexAutoModelPreflightEnabled(config)) return settings;
  const strongest = advertised === undefined && settings.reasoningEffort === 'max'
    ? 'max'
    : strongestTraexPreflightReasoningEffort(model, advertised);
  return strongest ? { ...settings, reasoningEffort: strongest } : settings;
}

export interface TraexAutoModelRuntimeState {
  model: string;
  waitingOnFinalModel: boolean;
  policyKey: string;
  nativeSessionId: string;
  skillCatalogFingerprint?: string;
  wikiIndexFingerprint?: string;
  sharedSettings?: TraexAutoModelSettings;
  quotaBlocks?: Array<{ model: string; resetAtMs?: number }>;
  stoppedRecoveryTurnId?: string;
  catalogRemovedModels?: string[];
  modelAccessRecovery?: {
    turnId: string;
    blockedModels: string[];
    queuedModels: string[];
    queuePositions?: Array<{ model: string; position: number; atMs: number }>;
  };
}

export function traexAutoModelPolicyKey(config: TraexAutoModelConfig): string {
  return JSON.stringify([config.models, config.reselectPerTurn === true,
    config.queueTimeoutMs, config.switchCooldownMs ?? TRAEX_AUTO_MODEL_DEFAULT_SWITCH_COOLDOWN_MS,
    config.models.map(model => {
      const settings = resolveTraexAutoModelSettings(config, model);
      return [Object.prototype.hasOwnProperty.call(config.modelSettings ?? {}, model),
        settings.reasoningEffort ?? null, settings.modelBackendVariant ?? null];
    }), ...(config.trigger === 'quota' ? ['quota'] : []),
    ...(traexAutoModelPreflightEnabled(config) ? [{
      preflightLoadCheck: true,
      overloadThresholdPercent: config.overloadThresholdPercent
        ?? TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT,
      preflightTimeoutMs: config.preflightTimeoutMs
        ?? TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
      unknownLoadPolicy: config.unknownLoadPolicy ?? 'skip',
      allOverloadedPolicy: config.allOverloadedPolicy ?? 'lowest_load',
    }] : [])]);
}

export function validTraexAutoModelRuntime(
  config: TraexAutoModelConfig, state: TraexAutoModelRuntimeState | undefined,
  nativeSessionId: string | undefined,
): state is TraexAutoModelRuntimeState {
  return !!state && !!nativeSessionId && state.nativeSessionId === nativeSessionId
    && state.policyKey === traexAutoModelPolicyKey(config)
    && typeof state.waitingOnFinalModel === 'boolean' && config.models.includes(state.model);
}

export type TraexAutoModelAction =
  | { kind: 'none' }
  | { kind: 'load_check'; turnId: string }
  | {
      kind: 'switch';
      reason: 'new_turn' | 'quota_exhausted' | 'capacity_timeout' | 'queued_backup' | 'queued_wait' | 'preflight_available' | 'preflight_lowest_load' | 'model_access_restricted' | 'catalog_unavailable';
      turnId: string;
      fromModel: string;
      toModel: string;
      toIndex: number;
      queuePosition?: number;
      loadPercent?: number;
      restrictionRecovery?: true;
      /** This switch is driven by a confirmed native 3004 capacity refusal.
       *  It selects the dedicated 3004 notice in the worker; the `reason` stays
       *  the scheduling decision so commitSwitch's final-wait latch is intact. */
      capacityFailure?: true;
    }
  | {
      kind: 'exhausted';
      turnId: string;
      model: string;
      modelCount: number;
      queuePosition?: number;
      loadPercent?: number;
      restrictionRecovery?: true;
    };

export type TraexAutoModelPreflightDecision =
  | {
      kind: 'keep';
      reason: 'disabled' | 'load_unavailable' | 'within_threshold';
      model: string;
      checkedModel: string;
      checkedLoadPercent?: number;
      loadPercent?: number;
    }
  | {
      kind: 'hold';
      reason: 'lowest_load';
      model: string;
      checkedModel: string;
      checkedLoadPercent: number;
      loadPercent: number;
    }
  | (Extract<TraexAutoModelAction, { kind: 'switch' }> & {
      reason: 'preflight_available' | 'preflight_lowest_load';
      checkedModel: string;
      checkedLoadPercent: number;
    });

/**
 * Worker-local ordered pool state.
 *
 * It intentionally never discovers or appends models. When the active model
 * stays queued, try later catalog-eligible models strictly in configured order
 * (load percentages are for display only and never skip candidates). If a
 * backup confirms queueing, move forward after brief confirmation; once normal
 * processing begins, stop backup probing. After trying all candidates, stay on
 * the last model to wait without cycling or backtracking by queue rank. A topic
 * keeps its model and final-wait decision unless per-turn reselection is
 * explicitly enabled.
 */
export class TraexAutoModelController {
  private currentIndex = 0;
  private turnId: string | undefined;
  private queueSinceMs: number | undefined;
  /** Latest live "this pane is parked in a capacity queue" observation. */
  private liveCapacityQueued = false;
  private exhausted = false;
  private lastSwitchAtMs: number | undefined;
  private queuePositions = new Map<number, { position: number; atMs: number }>();
  private loadCheckDone = false;
  private loadCheckPending = false;
  private searchingBackups = false;
  private progressSinceMs: number | undefined;
  private awaitingActivity = false;
  private quotaBlocks = new Map<string, { resetAtMs?: number }>();
  private modelAccessRecoveryTurnId: string | undefined;
  private stoppedRecoveryTurnId: string | undefined;
  private accessBlockedModels = new Set<number>();
  private accessQueuedModels = new Set<number>();
  private catalogModels: ReadonlySet<string> | undefined;
  private catalogRemovedModels = new Set<string>();
  private catalogReadFailed = false;
  private savedPolicyKey: string | undefined;

  readonly sharedSettings?: TraexAutoModelSettings;

  constructor(readonly config: TraexAutoModelConfig, restored?: TraexAutoModelRuntimeState,
    sharedSettings?: TraexAutoModelSettings) {
    if (config.models.length === 0) throw new Error('TraeX auto-model pool has no available models; change the pool in the console');
    this.sharedSettings = sharedSettings === undefined ? undefined : { ...sharedSettings };
    if (restored && restored.policyKey === traexAutoModelPolicyKey(config)
      && config.models.includes(restored.model)) {
      if (restored.sharedSettings) this.sharedSettings = { ...restored.sharedSettings };
      this.currentIndex = config.models.indexOf(restored.model);
      for (const model of restored.catalogRemovedModels ?? []) {
        if (typeof model === 'string') this.catalogRemovedModels.add(model.toLowerCase());
      }
      const access = restored.modelAccessRecovery;
      if (access && typeof access.turnId === 'string' && access.turnId
        && Array.isArray(access.blockedModels) && Array.isArray(access.queuedModels)) {
        this.turnId = this.modelAccessRecoveryTurnId = access.turnId;
        this.awaitingActivity = true;
        for (const model of access.blockedModels) {
          const index = config.models.indexOf(model);
          if (index >= 0) this.accessBlockedModels.add(index);
        }
        for (const model of access.queuedModels) {
          const index = config.models.indexOf(model);
          if (index >= 0 && !this.accessBlockedModels.has(index)) this.accessQueuedModels.add(index);
        }
        if (Array.isArray(access.queuePositions)) {
          const nowMs = Date.now();
          for (const evidence of access.queuePositions) {
            if (!evidence || typeof evidence !== 'object') continue;
            const index = config.models.indexOf(evidence.model);
            if (this.accessQueuedModels.has(index) && Number.isSafeInteger(evidence.position)
              && evidence.position >= 0 && Number.isFinite(evidence.atMs) && evidence.atMs >= 0
              && evidence.atMs <= nowMs && nowMs - evidence.atMs <= 10 * 60_000) {
              this.queuePositions.set(index, { position: evidence.position, atMs: evidence.atMs });
            }
          }
        }
      }
      // Legacy lowest-load / shortest-queue policies could persist
      // waitingOnFinalModel=true before later pool candidates were ever tried
      // (for example holding model[0] when all loads exceeded 100%). Under the
      // sequential try-then-wait policy, ordinary capacity mode may keep a
      // final-wait latch only when no later catalog-eligible model remains.
      const legacyPrematureFinalWait = !this.modelAccessRecoveryTurnId
        && this.nextCatalogEligibleIndex(this.currentIndex) >= 0;
      this.exhausted = restored.waitingOnFinalModel && !legacyPrematureFinalWait;
      if (this.modelAccessRecoveryTurnId) {
        this.searchingBackups = !this.exhausted;
      }
      if (typeof restored.stoppedRecoveryTurnId === 'string' && restored.stoppedRecoveryTurnId
        && (!this.turnId || this.turnId === restored.stoppedRecoveryTurnId)) {
        this.turnId = this.stoppedRecoveryTurnId = restored.stoppedRecoveryTurnId;
      }
      if (config.trigger === 'quota' && Array.isArray(restored.quotaBlocks)) {
        const nowMs = Date.now();
        for (const block of restored.quotaBlocks) {
          if (!block || typeof block !== 'object' || typeof block.model !== 'string') continue;
          if (!config.models.includes(block.model)) continue;
          const hasResetAt = typeof block.resetAtMs === 'number' && Number.isFinite(block.resetAtMs);
          if (hasResetAt && block.resetAtMs! <= nowMs) continue;
          this.quotaBlocks.set(block.model, hasResetAt ? { resetAtMs: block.resetAtMs } : {});
        }
      }
    }
  }

  runtimeState(nativeSessionId: string, nowMs = Date.now()): TraexAutoModelRuntimeState {
    if (this.config.trigger === 'quota') this.pruneExpiredQuotaBlocks(nowMs);
    return { model: this.currentModel(), waitingOnFinalModel: this.exhausted,
      policyKey: this.savedPolicyKey ?? traexAutoModelPolicyKey(this.config), nativeSessionId,
      ...(this.catalogRemovedModels.size ? { catalogRemovedModels: [...this.catalogRemovedModels] } : {}),
      ...(this.config.trigger === 'quota' ? { quotaBlocks: [...this.quotaBlocks].map(([model, block]) => ({ model, ...block })) } : {}),
      ...(this.stoppedRecoveryTurnId ? { stoppedRecoveryTurnId: this.stoppedRecoveryTurnId } : {}),
      ...(this.modelAccessRecoveryTurnId ? { modelAccessRecovery: {
        turnId: this.modelAccessRecoveryTurnId,
        blockedModels: [...this.accessBlockedModels].map(index => this.config.models[index]!),
        queuedModels: [...this.accessQueuedModels].map(index => this.config.models[index]!),
        queuePositions: [...this.queuePositions].filter(([index]) => this.accessQueuedModels.has(index)
          && !this.accessBlockedModels.has(index)).map(([index, evidence]) => ({
          model: this.config.models[index]!, ...evidence,
        })),
      } } : {}),
      ...(this.sharedSettings !== undefined ? { sharedSettings: { ...this.sharedSettings } } : {}) };
  }

  /** A live persistent pane may predate this controller after a worker update. */
  observeRunningModel(model: string): void {
    const index = this.config.models.findIndex(candidate => candidate.toLowerCase() === model.toLowerCase());
    if (index < 0 || index === this.currentIndex) return;
    this.currentIndex = index;
    this.exhausted = false;
    this.searchingBackups = false;
    this.queueSinceMs = undefined;
    this.liveCapacityQueued = false;
  }

  currentModel(): string {
    return this.config.models[this.currentIndex]!;
  }

  currentModelIndex(): number {
    return this.currentIndex;
  }

  observeModelCatalog(models: ReadonlySet<string>): void {
    if (models.size > 0) this.catalogModels = new Set([...models].map(model => model.toLowerCase()));
  }

  markCatalogPruned(removedModels: readonly string[], savedConfig: TraexAutoModelConfig): void {
    for (const model of removedModels) this.catalogRemovedModels.add(model.toLowerCase());
    this.savedPolicyKey = traexAutoModelPolicyKey(savedConfig);
  }

  catalogQueryFailed(turnId: string): void {
    if (turnId !== this.turnId) return;
    this.catalogReadFailed = true;
    this.loadCheckPending = false;
  }

  private catalogEligible(index: number): boolean {
    const key = this.config.models[index]?.toLowerCase();
    return !!key && !this.catalogRemovedModels.has(key) && (!this.catalogModels || this.catalogModels.has(key));
  }

  private nextCatalogEligibleIndex(fromIndex: number): number {
    for (let index = fromIndex + 1; index < this.config.models.length; index++) {
      if (this.catalogEligible(index)) return index;
    }
    return -1;
  }

  private catalogEligibleCount(): number {
    return this.config.models.filter((_, index) => this.catalogEligible(index)).length;
  }

  catalogAdmissionDecision(turnId: string): TraexAutoModelAction {
    if (this.catalogEligible(this.currentIndex) || this.recoveryStopped(turnId)) return { kind: 'none' };
    const index = this.config.models.findIndex((_, i) => this.catalogEligible(i));
    if (index < 0) return { kind: 'exhausted', turnId, model: this.currentModel(), modelCount: 0 };
    return { kind: 'switch', reason: 'catalog_unavailable', turnId,
      fromModel: this.currentModel(), toModel: this.config.models[index]!, toIndex: index };
  }

  /** Read-only admission decision for one independent turn. Unknown loads are
   * skipped; if no known model is under the threshold, known loads are ranked
   * with pool order as the stable tie-breaker. The caller commits a switch only
   * after it has proven that the exact queued input and native session remain
   * eligible. */
  preflightDecision(
    turnId: string,
    loads: ReadonlyMap<string, number> | null,
    options: { preferFirstModel?: boolean } = {},
  ): TraexAutoModelPreflightDecision {
    const currentModel = this.currentModel();
    if (this.modelAccessRecoveryTurnId === turnId || this.recoveryStopped(turnId)) {
      return { kind: 'keep', reason: 'disabled', model: currentModel, checkedModel: currentModel };
    }
    const checkedIndex = options.preferFirstModel
      ? this.config.models.findIndex((_, i) => this.catalogEligible(i)) : this.currentIndex;
    if (checkedIndex < 0) {
      return {
        kind: 'keep',
        reason: traexAutoModelPreflightEnabled(this.config) ? 'load_unavailable' : 'disabled',
        model: currentModel,
        checkedModel: currentModel,
      };
    }
    const checkedModel = this.config.models[checkedIndex]!;
    if (!traexAutoModelPreflightEnabled(this.config)) {
      return { kind: 'keep', reason: 'disabled', model: currentModel, checkedModel };
    }
    const threshold = this.config.overloadThresholdPercent
      ?? TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT;
    const loadAt = (index: number): number | undefined => {
      if (!this.catalogEligible(index)) return undefined;
      const value = loads?.get(this.config.models[index]!.toLowerCase());
      return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
    };
    const checkedLoad = loadAt(checkedIndex);
    if (checkedLoad === undefined) {
      return { kind: 'keep', reason: 'load_unavailable', model: currentModel, checkedModel };
    }

    let selectedIndex = checkedIndex;
    let selectedLoad = checkedLoad;
    let reason: 'preflight_available' | 'preflight_lowest_load' = 'preflight_available';
    if (checkedLoad > threshold) {
      selectedIndex = -1;
      for (let index = 0; index < this.config.models.length; index++) {
        if (index === checkedIndex) continue;
        const candidateLoad = loadAt(index);
        if (candidateLoad !== undefined && candidateLoad <= threshold) {
          selectedIndex = index;
          selectedLoad = candidateLoad;
          break;
        }
      }
      if (selectedIndex < 0) {
        reason = 'preflight_lowest_load';
        selectedIndex = -1;
        selectedLoad = Infinity;
        for (let index = 0; index < this.config.models.length; index++) {
          const candidateLoad = loadAt(index);
          if (candidateLoad !== undefined && candidateLoad < selectedLoad) {
            selectedIndex = index;
            selectedLoad = candidateLoad;
          }
        }
        if (selectedIndex < 0) {
          selectedIndex = checkedIndex;
          selectedLoad = checkedLoad;
        }
      }
    }

    if (selectedIndex === this.currentIndex) {
      if (reason === 'preflight_lowest_load') {
        return { kind: 'hold', reason: 'lowest_load', model: currentModel, checkedModel,
          checkedLoadPercent: checkedLoad, loadPercent: selectedLoad };
      }
      return { kind: 'keep', reason: 'within_threshold', model: currentModel, checkedModel,
        checkedLoadPercent: checkedLoad, loadPercent: selectedLoad };
    }
    return {
      kind: 'switch', reason, turnId, fromModel: currentModel,
      toModel: this.config.models[selectedIndex]!, toIndex: selectedIndex,
      loadPercent: selectedLoad, checkedModel, checkedLoadPercent: checkedLoad,
    };
  }

  hasQuotaBlocks(nowMs = Date.now()): boolean {
    this.pruneExpiredQuotaBlocks(nowMs);
    return this.quotaBlocks.size > 0;
  }

  currentTurnId(): string | undefined {
    return this.turnId;
  }

  queueObserved(): boolean {
    return this.queueSinceMs !== undefined || this.exhausted;
  }

  /** Capacity still owns the live input surface: either a queue-confirmation
   *  window is open, or the pool was declared exhausted while the pane is
   *  STILL parked in the queue (the exhausted latch outlives queueSinceMs,
   *  which both walk-off branches clear at the moment of exhaustion). */
  capacityCurrentlyBlocking(): boolean {
    return this.queueSinceMs !== undefined || (this.exhausted && this.liveCapacityQueued);
  }

  /**
   * The pool is exhausted on a non-preferred model while per-turn reselection
   * is on: an independent follow-up turn must wait for the preferred-model
   * reset instead of being written into the current degraded model.
   *
   * Unlike {@link capacityCurrentlyBlocking} this deliberately ignores the
   * pane observation (`liveCapacityQueued`): the degraded CLI returns to its
   * composer and stops painting the capacity queue frame well before the
   * preferred relaunch, so a screen-only latch lets the follow-up slip through
   * as type-ahead onto the wrong model. The `exhausted` flag itself is cleared
   * by the reselection switch, so this cannot hold past the reset. Off when
   * reselection is disabled (the exhausted latch then correctly outlives the
   * pane for the whole session). */
  awaitingPreferredModelReset(): boolean {
    return this.exhausted === true
      && this.config.reselectPerTurn === true
      && this.currentIndex > 0;
  }

  /** A resumed continuation must show activity before queued corrections can
   * follow it; process startup alone does not finish a capacity transition. */
  awaitingModelActivity(): boolean {
    return this.awaitingActivity;
  }

  /** Clear only the predecessor activity latch without adopting the new turn.
   *  Used by ordinary (non-durable) inputs whose turn is registered at the
   *  write edge: keeping the predecessor id means a later flush still runs the
   *  independent-turn busy gate instead of the same-turn early return. */
  clearStaleActivityLatch(): void {
    this.awaitingActivity = false;
  }

  modelProgressConfirmed(): boolean {
    return this.progressSinceMs !== undefined && Date.now() - this.progressSinceMs >= 2_000;
  }

  modelAccessRecoveryActive(): boolean {
    return this.turnId !== undefined && this.modelAccessRecoveryTurnId === this.turnId;
  }

  requestRecoveryStop(turnId: string): boolean {
    if (turnId !== this.turnId) return false;
    this.stoppedRecoveryTurnId = turnId;
    return true;
  }

  recoveryStopped(turnId: string): boolean {
    return this.stoppedRecoveryTurnId === turnId;
  }

  /** Submission can leave the previous composer visible until the first
   * native activity frame. Keep follow-ups outside the CLI during that gap. */
  markInputSubmitted(turnId: string): void {
    if (turnId === this.turnId) this.awaitingActivity = true;
  }

  /** An unplanned process death can never paint the activity frame a
   *  submitted input was waiting for: the crash-restarted process evaluates
   *  the turn afresh, so its recovery input must not be held for a dead
   *  process's frame. A PLANNED model switch keeps the latch — its
   *  replacement owns the same waiting window and buffering contract. */
  noteProcessExited(planned: boolean): void {
    if (!planned) this.awaitingActivity = false;
  }

  /**
   * Register a new turn while keeping the current model and clearing the
   * predecessor activity latch, without running catalog/quota selection.
   *
   * Used by at-most-once (`noReplay`) inputs, which must not trigger a model
   * switch from the reset gate (that would change their delivery semantics).
   * Unlike {@link beginTurn} with `retainCurrentModel`, a catalog-unavailable
   * current model does NOT bail out before registration: the write-edge
   * catalog admission still fences the literal write and rotates/requeues.
   */
  private resetTurnRecoveryState(turnId: string): void {
    if (this.stoppedRecoveryTurnId !== turnId) this.stoppedRecoveryTurnId = undefined;
    this.catalogReadFailed = false;
    if (this.modelAccessRecoveryTurnId !== turnId) {
      if (this.modelAccessRecoveryTurnId) this.exhausted = false;
      this.modelAccessRecoveryTurnId = undefined;
      this.accessBlockedModels.clear();
      this.accessQueuedModels.clear();
      this.queuePositions.clear();
    }
  }

  beginRetainedTurn(turnId: string): void {
    if (!turnId || this.turnId === turnId) return;
    this.resetTurnRecoveryState(turnId);
    this.commitRetainedTurn(turnId);
  }

  private commitRetainedTurn(turnId: string): void {
    this.turnId = turnId;
    // A different admitted turn no longer waits for its predecessor's first
    // activity. Same-turn planned switches return above and keep their latch;
    // an actual preferred-model switch is committed through commitSwitch.
    this.awaitingActivity = false;
    this.queueSinceMs = undefined;
    this.liveCapacityQueued = false;
    if (this.config.reselectPerTurn) this.exhausted = false;
    this.searchingBackups = false;
    this.progressSinceMs = undefined;
    this.queuePositions.clear();
    this.loadCheckDone = false;
    this.loadCheckPending = false;
  }

  beginTurn(turnId: string, options: { retainCurrentModel?: boolean } = {}): TraexAutoModelAction {
    if (!turnId || this.turnId === turnId) return { kind: 'none' };
    const catalogChoice = this.catalogAdmissionDecision(turnId);
    if (catalogChoice.kind !== 'none') return catalogChoice;
    const fromModel = this.currentModel();
    if (this.config.trigger === 'quota' && !options.retainCurrentModel) {
      const nowMs = Date.now();
      const toIndex = this.config.models.findIndex((model, index) =>
        this.catalogEligible(index) && !this.quotaBlocked(model, nowMs));
      if (toIndex < 0) {
        this.resetTurnRecoveryState(turnId);
        this.commitRetainedTurn(turnId);
        return { kind: 'exhausted', turnId, model: fromModel, modelCount: this.catalogEligibleCount() };
      }
      if (toIndex === this.currentIndex) {
        this.resetTurnRecoveryState(turnId);
        this.commitRetainedTurn(turnId);
        return { kind: 'none' };
      }
      return { kind: 'switch', reason: 'new_turn', turnId, fromModel, toModel: this.config.models[toIndex]!, toIndex };
    }
    const preferredIndex = this.config.models.findIndex((_, i) => this.catalogEligible(i));
    if (options.retainCurrentModel || !this.config.reselectPerTurn || preferredIndex < 0 || this.currentIndex === preferredIndex) {
      this.resetTurnRecoveryState(turnId);
      this.commitRetainedTurn(turnId);
      return { kind: 'none' };
    }
    return {
      kind: 'switch',
      reason: 'new_turn',
      turnId,
      fromModel,
      toModel: this.config.models[preferredIndex]!,
      toIndex: preferredIndex,
    };
  }

  private pruneExpiredQuotaBlocks(nowMs: number): void {
    if (!Number.isFinite(nowMs)) return;
    for (const [model, block] of this.quotaBlocks) {
      if (block.resetAtMs !== undefined && block.resetAtMs <= nowMs) {
        this.quotaBlocks.delete(model);
      }
    }
  }

  private quotaBlocked(model: string, nowMs: number): boolean {
    const block = this.quotaBlocks.get(model);
    if (!block) return false;
    if (block.resetAtMs !== undefined && Number.isFinite(nowMs) && block.resetAtMs <= nowMs) {
      this.quotaBlocks.delete(model);
      return false;
    }
    return true;
  }

  /** Native failure wins over an older catalog's optimistic reading. Only
   * later entries are eligible in this recovery; no load ranking or wraparound. */
  refreshQuotaEvidence(quotas: ReadonlyMap<string, TraexQuotaEvidence> | null, nowMs = Date.now()): void {
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    this.pruneExpiredQuotaBlocks(effectiveNowMs);
    for (const model of this.config.models) {
      const evidence = quotas?.get(model.toLowerCase());
      if (evidence?.depleted === true) {
        if (typeof evidence.resetAtMs === 'number' && Number.isFinite(evidence.resetAtMs)) {
          if (evidence.resetAtMs <= effectiveNowMs) continue;
          this.quotaBlocks.set(model, { resetAtMs: evidence.resetAtMs });
        } else {
          this.quotaBlocks.set(model, {});
        }
      } else if (evidence?.depleted === false) {
        this.quotaBlocks.delete(model);
      }
    }
  }

  observeQuotaFailure(turnId: string, quotas: ReadonlyMap<string, TraexQuotaEvidence> | null,
    nowMs = Date.now()): TraexAutoModelAction {
    if (this.config.trigger !== 'quota' || turnId !== this.turnId || this.recoveryStopped(turnId)) return { kind: 'none' };
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    this.refreshQuotaEvidence(quotas, effectiveNowMs);
    if (!this.quotaBlocks.has(this.currentModel())) this.quotaBlocks.set(this.currentModel(), {});
    for (let index = this.currentIndex + 1; index < this.config.models.length; index++) {
      if (!this.catalogEligible(index) || this.quotaBlocked(this.config.models[index]!, effectiveNowMs)) continue;
      return { kind: 'switch', reason: 'quota_exhausted', turnId, fromModel: this.currentModel(),
        toModel: this.config.models[index]!, toIndex: index };
    }
    return { kind: 'exhausted', turnId, model: this.currentModel(), modelCount: this.catalogEligibleCount() };
  }

  /** A native access refusal excludes only the attempted model, not its family.
   * Queue candidates must have real queue evidence before a final wait. */
  recordUnavailableModel(turnId: string): boolean {
    if (turnId !== this.turnId || this.recoveryStopped(turnId)) return false;
    this.modelAccessRecoveryTurnId = turnId;
    this.accessBlockedModels.add(this.currentIndex);
    this.accessQueuedModels.delete(this.currentIndex);
    this.queuePositions.delete(this.currentIndex);
    for (const index of this.queuePositions.keys()) {
      if (!this.accessBlockedModels.has(index)) this.accessQueuedModels.add(index);
    }
    this.exhausted = false;
    this.searchingBackups = true;
    this.queueSinceMs = undefined;
    this.liveCapacityQueued = false;
    this.loadCheckPending = false;
    return true;
  }

  observeModelAccessFailure(turnId: string, loads: ReadonlyMap<string, number> | null): TraexAutoModelAction {
    if (!this.recordUnavailableModel(turnId)) return { kind: 'none' };
    return this.selectModelAccessCandidate(turnId, loads);
  }

  /** A failed 3004 terminal cannot wait in its old queue. Exclude that model
   * for this recovery sequence, sharing the persisted bounded candidate set.
   * The scheduling reason (model_access_restricted / queued_wait) is preserved
   * so commitSwitch derives the correct final-wait latch; the capacityFailure
   * marker only selects the dedicated 3004 notice in the worker. */
  observeCapacityFailure(turnId: string, loads: ReadonlyMap<string, number> | null): TraexAutoModelAction {
    const action = this.observeModelAccessFailure(turnId, loads);
    return action.kind === 'switch'
      ? { ...action, capacityFailure: true }
      : action;
  }

  private selectModelAccessCandidate(turnId: string, loads: ReadonlyMap<string, number> | null): TraexAutoModelAction {
    const loadAt = (index: number): number | undefined => {
      const value = loads?.get(this.config.models[index]!.toLowerCase());
      return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
    };
    const blocked = (index: number) => this.accessBlockedModels.has(index)
      || this.quotaBlocked(this.config.models[index]!, Date.now());
    const untried: number[] = [];
    for (let offset = 1; offset <= this.config.models.length; offset++) {
      const index = (this.currentIndex + offset) % this.config.models.length;
      if (this.catalogEligible(index) && !blocked(index) && !this.accessQueuedModels.has(index)) untried.push(index);
    }
    const index = untried[0];
    if (index !== undefined) {
      const percent = loadAt(index);
      return { kind: 'switch', reason: 'model_access_restricted', restrictionRecovery: true,
        turnId, fromModel: this.currentModel(), toModel: this.config.models[index]!, toIndex: index,
        ...(percent !== undefined ? { loadPercent: percent } : {}) };
    }
    const queued = [...this.accessQueuedModels].filter(candidate => this.catalogEligible(candidate) && !blocked(candidate))
      .sort((a, b) => a - b);
    if (!queued.length) {
      this.exhausted = true;
      return { kind: 'exhausted', restrictionRecovery: true, turnId,
        model: this.currentModel(), modelCount: this.catalogEligibleCount() };
    }
    // Keep the current queued model without backtracking; only when the current
    // model itself is blocked (cannot wait in place) fall back deterministically
    // to the last previously queued unblocked candidate and hold it.
    const target = queued.includes(this.currentIndex) ? this.currentIndex : queued.at(-1)!;
    const targetLoad = loadAt(target);
    const evidence = { ...(targetLoad !== undefined ? { loadPercent: targetLoad } : {}) };
    if (target === this.currentIndex) {
      this.queueSinceMs = undefined;
      this.exhausted = true;
      return { kind: 'exhausted', restrictionRecovery: true, turnId,
        model: this.currentModel(), modelCount: queued.length, ...evidence };
    }
    return { kind: 'switch', reason: 'queued_wait', restrictionRecovery: true, turnId,
      fromModel: this.currentModel(), toModel: this.config.models[target]!, toIndex: target, ...evidence };
  }

  /** Advance only after the host has admitted the exact native-session restart.
   * Refused proposals leave the real running model and controller in agreement. */
  commitSwitch(action: Extract<TraexAutoModelAction, { kind: 'switch' }>, nowMs = Date.now()): boolean {
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const admissionSwitch = action.reason === 'new_turn'
      || action.reason === 'catalog_unavailable'
      || action.reason === 'preflight_available'
      || action.reason === 'preflight_lowest_load';
    const crossTurnAdmission = admissionSwitch && action.turnId !== this.turnId;
    if (action.fromModel !== this.currentModel()
      || this.config.models[action.toIndex] !== action.toModel
      || !this.catalogEligible(action.toIndex)
      || (!crossTurnAdmission && this.accessBlockedModels.has(action.toIndex))
      || (this.config.trigger === 'quota' && this.quotaBlocked(action.toModel, effectiveNowMs))
      || this.recoveryStopped(action.turnId)
      || (!admissionSwitch && action.turnId !== this.turnId)) {
      return false;
    }
    if (crossTurnAdmission || action.reason === 'new_turn') {
      this.resetTurnRecoveryState(action.turnId);
      this.queuePositions.clear();
    }
    this.currentIndex = action.toIndex;
    this.turnId = action.turnId;
    this.queueSinceMs = undefined;
    this.liveCapacityQueued = false;
    this.exhausted = action.reason === 'queued_wait';
    const preflight = action.reason === 'preflight_available' || action.reason === 'preflight_lowest_load'
      || action.reason === 'catalog_unavailable';
    this.searchingBackups = action.reason !== 'new_turn' && !preflight && !this.exhausted;
    this.awaitingActivity = action.reason !== 'new_turn' && !preflight;
    this.progressSinceMs = undefined;
    // Admission happens before inference and is not a completed queue episode;
    // it must not consume the runtime queue fallback's cooldown window.
    this.lastSwitchAtMs = preflight ? undefined : effectiveNowMs;
    this.loadCheckDone = false;
    this.loadCheckPending = false;
    return true;
  }

  endTurn(turnId: string): void {
    if (this.turnId !== turnId) return;
    this.stoppedRecoveryTurnId = undefined;
    if (this.modelAccessRecoveryTurnId) this.exhausted = false;
    this.modelAccessRecoveryTurnId = undefined;
    this.accessBlockedModels.clear();
    this.accessQueuedModels.clear();
    this.awaitingActivity = false;
    this.turnId = undefined;
    this.queueSinceMs = undefined;
    // liveCapacityQueued describes the PANE, not the turn: a structured
    // terminal does not repaint the queued pane, so keep that fact across
    // endTurn until the next beginTurn/commitSwitch/observeRunningModel.
    this.searchingBackups = false;
    this.progressSinceMs = undefined;
    this.queuePositions.clear();
    this.loadCheckDone = false;
    this.loadCheckPending = false;
  }

  /** Read once per attempted model after sustained queueing (to reconcile
   * catalog membership and capture display-only load percentages). Load
   * readings never skip candidates or trigger lowest-load holding: advance
   * strictly to the next catalog-eligible model in pool order, or hold on the
   * final candidate without cycling. */
  resolveModelLoads(turnId: string, loads: ReadonlyMap<string, number> | null): TraexAutoModelAction {
    if (turnId !== this.turnId || !this.loadCheckPending || this.recoveryStopped(turnId)) return { kind: 'none' };
    this.loadCheckPending = false;
    if (this.catalogReadFailed) return { kind: 'none' };
    if (this.queueSinceMs === undefined) return { kind: 'none' };
    this.loadCheckDone = true;
    const catalogChoice = this.catalogAdmissionDecision(turnId);
    if (catalogChoice.kind !== 'none') return catalogChoice;
    if (this.modelAccessRecoveryTurnId === turnId) return this.selectModelAccessCandidate(turnId, loads);
    if (!loads) return { kind: 'none' };
    const loadAt = (index: number): number | undefined => {
      const value = loads.get(this.config.models[index]!.toLowerCase());
      return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
    };
    const nextIndex = this.nextCatalogEligibleIndex(this.currentIndex);
    if (nextIndex < 0) {
      this.queueSinceMs = undefined;
      this.exhausted = true;
      const currentLoad = loadAt(this.currentIndex);
      return {
        kind: 'exhausted',
        turnId,
        model: this.currentModel(),
        modelCount: this.catalogEligibleCount(),
        ...(currentLoad !== undefined ? { loadPercent: currentLoad } : {}),
      };
    }
    const percent = loadAt(nextIndex);
    return {
      kind: 'switch',
      reason: this.searchingBackups ? 'queued_backup' : 'capacity_timeout',
      turnId,
      fromModel: this.currentModel(),
      toModel: this.config.models[nextIndex]!,
      toIndex: nextIndex,
      ...(percent !== undefined ? { loadPercent: percent } : {}),
    };
  }

  observeCapacityQueue(input: {
    turnId: string | undefined;
    queued: boolean;
    progressing?: boolean;
    nowMs: number;
    queuePosition?: number;
  }): TraexAutoModelAction {
    if (!Number.isFinite(input.nowMs)) return { kind: 'none' };
    if (input.turnId && (this.recoveryStopped(input.turnId) || this.catalogReadFailed)) return { kind: 'none' };
    if (this.config.trigger === 'quota' && !this.modelAccessRecoveryTurnId) {
      if (input.turnId === this.turnId && (input.queued || input.progressing)) this.awaitingActivity = false;
      return { kind: 'none' };
    }
    // Record the live viewport fact before any early return: the exhausted
    // latch outlives queueSinceMs, so "still parked in the queue" is an
    // observation of the current pane, independent of turn-id ownership.
    this.liveCapacityQueued = input.queued;
    if (!input.turnId || input.turnId !== this.turnId) return { kind: 'none' };
    if (this.lastSwitchAtMs !== undefined && input.nowMs < this.lastSwitchAtMs) {
      this.lastSwitchAtMs = input.nowMs;
    }
    if (input.queued || input.progressing) this.awaitingActivity = false;
    if (!input.queued) {
      this.queueSinceMs = undefined;
      // Startup frames alone do not prove that a backup has left its queue.
      if (input.progressing) {
        if (this.progressSinceMs === undefined || input.nowMs < this.progressSinceMs) {
          this.progressSinceMs = input.nowMs;
        }
        if (input.nowMs - this.progressSinceMs >= 2_000) this.searchingBackups = false;
      } else this.progressSinceMs = undefined;
      return { kind: 'none' };
    }
    this.progressSinceMs = undefined;
    if (!this.accessBlockedModels.has(this.currentIndex)) this.accessQueuedModels.add(this.currentIndex);
    if (Number.isSafeInteger(input.queuePosition) && input.queuePosition! >= 0) {
      this.queuePositions.set(this.currentIndex, { position: input.queuePosition!, atMs: input.nowMs });
    }
    if (this.exhausted || this.loadCheckPending) return { kind: 'none' };
    if (this.queueSinceMs === undefined || input.nowMs < this.queueSinceMs) {
      this.queueSinceMs = input.nowMs;
      return { kind: 'none' };
    }
    const confirmationMs = this.searchingBackups
      ? (parseTestMsEnv('BOTMUX_TEST_TRAEX_BACKUP_CONFIRM_MS') ?? 1_000)
      : (parseTestMsEnv('BOTMUX_TEST_TRAEX_QUEUE_TIMEOUT_MS') ?? this.config.queueTimeoutMs);
    if (input.nowMs - this.queueSinceMs < confirmationMs) {
      return { kind: 'none' };
    }
    const switchCooldownMs = parseTestMsEnv('BOTMUX_TEST_TRAEX_SWITCH_COOLDOWN_MS')
      ?? (this.config.switchCooldownMs ?? TRAEX_AUTO_MODEL_DEFAULT_SWITCH_COOLDOWN_MS);
    if (!this.searchingBackups && this.lastSwitchAtMs !== undefined && input.nowMs - this.lastSwitchAtMs
      < switchCooldownMs) {
      return { kind: 'none' };
    }
    if (!this.loadCheckDone) {
      this.loadCheckPending = true;
      return { kind: 'load_check', turnId: input.turnId };
    }

    if (this.modelAccessRecoveryTurnId === input.turnId) {
      this.queueSinceMs = undefined;
      return this.selectModelAccessCandidate(input.turnId, null);
    }
    const nextIndex = this.nextCatalogEligibleIndex(this.currentIndex);
    this.queueSinceMs = undefined;
    if (nextIndex < 0) {
      this.exhausted = true;
      return {
        kind: 'exhausted',
        turnId: input.turnId,
        model: this.currentModel(),
        modelCount: this.catalogEligibleCount(),
      };
    }

    const fromModel = this.currentModel();
    return {
      kind: 'switch',
      reason: this.searchingBackups ? 'queued_backup' : 'capacity_timeout',
      turnId: input.turnId,
      fromModel,
      toModel: this.config.models[nextIndex]!,
      toIndex: nextIndex,
    };
  }
}
