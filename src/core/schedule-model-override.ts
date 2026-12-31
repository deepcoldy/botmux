/**
 * Per-task model / reasoning-effort resolution for scheduled tasks.
 *
 * A schedule stores `model` / `reasoningEffort` as plain user intent, captured
 * possibly months before the run and validated against the bot as it was THEN.
 * By fire time the bot may run another CLI entirely, or the pinned model may not
 * offer that effort level. This resolves the intent against the live bot config
 * and reports what it had to drop.
 *
 * Dropping is deliberate: a scheduled run that refuses to fire because a model
 * name went stale is strictly worse than one that runs on the bot's default and
 * says so — the same fail-soft rule `sessionAgentConfig` already applies to a
 * session-level effort whose model stopped supporting it.
 */
import type { CliId } from '../adapters/cli/types.js';
import { cliModelSupportsReasoningEffort } from '../services/codex-reasoning-effort.js';
import type { ScheduleReasoningEffort } from '../services/schedule-store.js';
import type { GroupDefaultModels } from './group-default-models.js';
import { allowsTaskModelOverride } from './launch-model-capability.js';
import { resolveGroupAwareDefaultModel } from './session-model.js';

export interface ScheduleModelOverrideTarget {
  chatId?: string;
  scope: 'thread' | 'chat';
  chatType: 'group' | 'p2p';
  groupDefaultModelsSnapshot?: GroupDefaultModels | null;
  /** Exact launch model resolved by the caller from the real session (group
   *  defaults plus launch-time routes such as Codex defaultTasks). Present —
   *  even when undefined — wins over the group-default lookup. */
  launchModel?: string;
}

export type ScheduleModelOverrideBotConfig = {
  cliId?: CliId;
  model?: string;
  groupDefaultModels?: Record<string, GroupDefaultModels>;
};

/** Default models that an effort-only override can actually launch with. A
 * multi-chat task must be valid for EVERY independently-created target session. */
export function resolveScheduleDefaultModels(
  botCfg: ScheduleModelOverrideBotConfig | undefined,
  targets?: readonly ScheduleModelOverrideTarget[],
): Array<string | undefined> {
  const effectiveTargets = targets?.length ? targets : [undefined];
  return [...new Set(effectiveTargets.map(target => {
    if (!target) return botCfg?.model;
    if (Object.prototype.hasOwnProperty.call(target, 'launchModel')) return target.launchModel;
    return resolveGroupAwareDefaultModel(botCfg, target, botCfg?.cliId, botCfg?.model);
  }))];
}

export interface ScheduleModelOverride {
  /** Feeds DaemonSession.spawnModelOverride — absent means "bot's model". */
  model?: string;
  /** Feeds session.reasoningEffort — absent means "bot's effort". */
  reasoningEffort?: ScheduleReasoningEffort;
  /** Human-readable reasons an intent was dropped; the caller logs them. Empty
   *  when the task asked for nothing, or got everything it asked for. */
  warnings: string[];
}

/**
 * Resolve a task's stored override against the bot that will actually run it.
 *
 * The CLI policy mirrors the trigger API (`trigger-session.ts`), independently
 * of bot-level reasoning controls and general adapter model support.
 */
export function resolveScheduleModelOverride(
  task: { model?: string; reasoningEffort?: ScheduleReasoningEffort },
  botCfg: ScheduleModelOverrideBotConfig,
  targets?: readonly ScheduleModelOverrideTarget[],
): ScheduleModelOverride {
  const model = task.model?.trim() || undefined;
  const requestedEffort = task.reasoningEffort;
  if (!model && !requestedEffort) return { warnings: [] };

  if (!allowsTaskModelOverride(botCfg.cliId)) {
    return {
      warnings: [
        `CLI ${botCfg.cliId ?? '(unset)'} does not support per-task model/effort; `
        + 'running on the bot configuration instead',
      ],
    };
  }

  const warnings: string[] = [];
  // An explicit task model outranks every session default. Without one, use the
  // same group/scope precedence as launch, and require every fan-out target to
  // accept the effort instead of validating only the primary chat's model.
  const effectiveModels = model ? [model] : resolveScheduleDefaultModels(botCfg, targets);
  let reasoningEffort = requestedEffort;
  const unsupportedModels = requestedEffort
    ? effectiveModels.filter(candidate =>
      !cliModelSupportsReasoningEffort(botCfg.cliId, candidate, requestedEffort))
    : [];
  if (reasoningEffort && unsupportedModels.length > 0) {
    warnings.push(
      `model ${unsupportedModels.map(candidate => candidate ?? '(CLI default)').join(' / ')} does not support reasoning effort `
      + `${reasoningEffort}; running without it`,
    );
    reasoningEffort = undefined;
  }

  return { ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}), warnings };
}
