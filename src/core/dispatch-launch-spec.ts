import type { BackendType } from '../adapters/backend/types.js';
import type { CliId } from '../adapters/cli/types.js';
import { CLAUDE_STATIC_FALLBACK_MARKER } from '../adapters/cli/claude-model-catalog.js';
import { QODER_STATIC_FALLBACK_MARKER } from '../services/qoder-model-catalog.js';
import { cliLaunchAcceptsReasoningEffort, isCodexReasoningEffort, reasoningEffortsForCliModel, type CodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import { botAcceptsLaunchModel } from './launch-model-capability.js';

/**
 * Explicit outcome of a caller-side dispatch model catalog probe:
 * - `live`: confirmed runtime catalog models (must include the requested model)
 * - `unprobed`: caller intentionally skipped probing (e.g. Claude credential
 *   isolation, wrapper launcher, or redirected root); defers model validation
 *   to the target daemon's authoritative `dispatchLaunchPolicy.allowedModels`
 * - `static_fallback`: degraded offline static fallback (must fail closed)
 * - `failed`: probe threw or returned no catalog on a probeable CLI (must fail closed)
 */
export type DispatchModelProbeOutcome =
  | { status: 'live'; models: readonly string[] }
  | { status: 'unprobed'; reason?: string }
  | { status: 'static_fallback' }
  | { status: 'failed'; error?: string };

function normalizeProbeOutcome(
  raw: readonly string[] | null | undefined | DispatchModelProbeOutcome,
): DispatchModelProbeOutcome {
  if (raw === null || raw === undefined) return { status: 'failed' };
  if (Array.isArray(raw)) {
    const record = raw as unknown as Record<string, unknown>;
    if (record[CLAUDE_STATIC_FALLBACK_MARKER] === true
        || record[QODER_STATIC_FALLBACK_MARKER] === true) {
      return { status: 'static_fallback' };
    }
    return { status: 'live', models: raw };
  }
  return raw as DispatchModelProbeOutcome;
}

export async function resolveDispatchLaunchSpec(input: {
  requested: { model?: string; reasoningEffort?: string };
  target: { cliId?: CliId; backendType?: BackendType; model?: string; reasoningEffort?: CodexReasoningEffort };
  detectModels: () => Promise<readonly string[] | null | DispatchModelProbeOutcome>;
}): Promise<
  | { ok: true; requested: { model?: string; reasoningEffort?: CodexReasoningEffort }; effective: { model: string; reasoningEffort?: CodexReasoningEffort } }
  | { ok: false; error: string }
> {
  const model = input.requested.model?.trim();
  const effort = input.requested.reasoningEffort?.trim().toLowerCase();
  if (input.requested.model !== undefined && !model) return { ok: false, error: '--model 需要非空 catalog id。' };
  if (input.requested.reasoningEffort !== undefined && !isCodexReasoningEffort(effort)) {
    return { ok: false, error: '--reasoning-effort 只接受 low|medium|high|xhigh|max|ultra。' };
  }
  if (effort && input.target.cliId === 'pi') {
    return { ok: false, error: 'Pi 会话恢复时沿用会话自己的推理强度，dispatch 不支持固定 --reasoning-effort。' };
  }
  if (!botAcceptsLaunchModel(input.target)) return { ok: false, error: `目标 Bot 的 ${input.target.cliId ?? 'unknown'} 启动路径不支持显式 model。` };
  const effectiveModel = model ?? input.target.model?.trim();
  if (!effectiveModel) return { ok: false, error: '指定 --reasoning-effort 时目标 Bot 必须有可解析的 model。' };
  if (model !== undefined) {
    let outcome: DispatchModelProbeOutcome;
    try {
      outcome = normalizeProbeOutcome(await input.detectModels());
    } catch (error) {
      outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.status === 'static_fallback') {
      return { ok: false, error: `目标 Bot 的实时 model catalog 不可用（仅静态回退），无法校验 ${effectiveModel}。` };
    }
    if (outcome.status === 'failed') {
      return { ok: false, error: `目标 Bot 的实时 model catalog 探测失败，无法校验 ${effectiveModel}。` };
    }
    if (outcome.status === 'live' && !outcome.models.includes(effectiveModel)) {
      return { ok: false, error: `目标 Bot 的实时 model catalog 不包含 ${effectiveModel}。` };
    }
    // outcome.status === 'unprobed': caller intentionally skipped probing due to
    // credential isolation / wrapper; target dispatchLaunchPolicy.allowedModels
    // remains authoritative.
  }
  const requestedEffort = effort as CodexReasoningEffort | undefined;
  const supportedEfforts = reasoningEffortsForCliModel(input.target.cliId, effectiveModel);
  // Pi applies the bot default when a conversation starts, without freezing
  // that default as part of the dispatch receipt. Models that encode their own
  // tier or disallow standalone effort (e.g. Antigravity tier/orchestrator ids,
  // Claude Haiku) never inherit the target bot's default effort on a model-only
  // override.
  let effectiveEffort = requestedEffort
    ?? (input.target.cliId === 'pi' || supportedEfforts.length === 0 ? undefined : input.target.reasoningEffort);
  // The target's own saved pair passed config load; judge it by the same keep-rule.
  const inheritedPair = !requestedEffort && effectiveModel === input.target.model?.trim();
  if (effectiveEffort && input.target.cliId !== 'traex'
      && !cliLaunchAcceptsReasoningEffort(input.target.cliId, effectiveModel, effectiveEffort, inheritedPair)) {
    // An *inherited* Antigravity level is reconciled at launch: tier/orchestrator
    // ids encode the tier in the model id and the static table refutes out-of-table
    // levels, so omit the inherited value for this override instead of rejecting
    // the model choice. An explicitly requested incompatible effort still fails
    // closed below.
    if (!requestedEffort && input.target.cliId === 'antigravity') {
      effectiveEffort = undefined;
    } else {
      return {
        ok: false,
        error: supportedEfforts.length === 0
          ? `模型 ${effectiveModel} 不支持独立 --reasoning-effort（模型自带档位或不支持思考强度）。`
          : `模型 ${effectiveModel} 不支持 reasoning effort ${effectiveEffort}。`,
      };
    }
  }
  return {
    ok: true,
    requested: { ...(model ? { model } : {}), ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}) },
    effective: { model: effectiveModel, ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}) },
  };
}
