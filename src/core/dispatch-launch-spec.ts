import type { BackendType } from '../adapters/backend/types.js';
import type { CliId } from '../adapters/cli/types.js';
import { CLAUDE_STATIC_FALLBACK_MARKER } from '../adapters/cli/claude-model-catalog.js';
import { QODER_STATIC_FALLBACK_MARKER } from '../services/qoder-model-catalog.js';
import { cliLaunchAcceptsReasoningEffort, isCodexReasoningEffort, type CodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import { botAcceptsLaunchModel } from './launch-model-capability.js';

export async function resolveDispatchLaunchSpec(input: {
  requested: { model?: string; reasoningEffort?: string };
  target: { cliId?: CliId; backendType?: BackendType; model?: string; reasoningEffort?: CodexReasoningEffort };
  detectModels: () => Promise<readonly string[] | null>;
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
  const catalog = await input.detectModels().catch(() => null);
  // R22：带静态回退标记的目录是离线静态回退（Claude 端点/磁盘来源缺失或
  // Qoder `--list-models` 不可用），不是运行时权威 live 目录。dispatch 的
  // 显式 model 启动校验不得据此放行静态模型。
  const catalogRecord = Array.isArray(catalog) ? (catalog as unknown as Record<string, unknown>) : undefined;
  const catalogIsStaticFallback = catalogRecord?.[CLAUDE_STATIC_FALLBACK_MARKER] === true
    || catalogRecord?.[QODER_STATIC_FALLBACK_MARKER] === true;
  if (catalogIsStaticFallback || !catalog?.includes(effectiveModel)) return { ok: false, error: `目标 Bot 的实时 model catalog 不包含 ${effectiveModel}。` };
  const requestedEffort = effort as CodexReasoningEffort | undefined;
  // Pi applies the bot default when a conversation starts, without freezing
  // that default as part of the dispatch receipt.
  let effectiveEffort = requestedEffort ?? (input.target.cliId === 'pi' ? undefined : input.target.reasoningEffort);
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
      return { ok: false, error: `模型 ${effectiveModel} 不支持 reasoning effort ${effectiveEffort}。` };
    }
  }
  return {
    ok: true,
    requested: { ...(model ? { model } : {}), ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}) },
    effective: { model: effectiveModel, ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}) },
  };
}
