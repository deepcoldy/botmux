import type { BotConfig } from '../bot-registry.js';
import { modelCatalogProbeContext } from '../dashboard/model-catalog-request.js';
import { readClaudeReplaceCatalogue } from '../adapters/cli/claude-model-catalog.js';
import { normalizeCustomModels } from '../core/model-value-pattern.js';
import { resolveCliSelection } from '../setup/cli-selection.js';

/**
 * 写路径权威的 Claude settings replace 名单解析（R20 收口，供 bots.json
 * 模型写入、群默认模型写入、会话 pin 等所有持久化边界复用）：
 * 从 Bot 配置推导共享 probe 上下文（与选择器/探测链路同源的 canProbe、
 * configDir、probeEnv/probeSettingsEnv 分层），再只读当前 settings 快照。
 *
 * 仅对原生 Claude 选择键生效；以下情况一律返回 null（无 settings replace
 * 约束、放行既有校验链）：非 Claude/包装器形态、probe 不可探测
 * （readIsolation/重定向根不可重建）、显式网关 ANTHROPIC_BASE_URL、
 * replace 关闭/无 picker、任何异常。
 * Bot 级 customModelsOnly 是更高优先级的独占轴，由
 * {@link authorizeClaudeModelWrite} 单独处理。
 */
export function freshClaudeStrictModels(
  botConfig: BotConfig | undefined,
  selectionKey: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): readonly string[] | null {
  try {
    if (!isNativeClaudeSelectionKey(selectionKey)) return null;
    const probe = modelCatalogProbeContext(selectionKey, botConfig, baseEnv);
    if (!probe.canProbe) return null;
    const strict = readClaudeReplaceCatalogue({
      configDir: probe.configDir,
      env: probe.probeEnv,
      settingsEnv: probe.probeSettingsEnv,
    });
    return strict ? strict.models : null;
  } catch {
    return null;
  }
}

/** 选择键是否为原生（非 wrapper）Claude Code 形态。 */
export function isNativeClaudeSelectionKey(selectionKey: string): boolean {
  const selection = resolveCliSelection(selectionKey);
  return selection?.cliId === 'claude-code' && !selection.wrapperCli;
}

export type ClaudeModelWriteReason = 'model_not_in_custom_picker' | 'config_selection_changed';

export type ClaudeModelWriteDecision =
  | { allowed: true }
  | { allowed: false; reason: ClaudeModelWriteReason };

/**
 * 统一的 Claude 模型写入授权（R23/R24）：所有直接/间接持久化入口
 * （/modelpin 命令、Dashboard IPC 直写、applyConfigField 锁内、群默认、
 * 卡片 pin）都应经过这里。
 *
 * 优先级：
 *  1. 空 model（清除/解除固定）一律放行；
 *  2. 非原生 Claude 选择键（Codex、ttadk 等 wrapper）无 Claude 策略约束，放行
 *     ——不得被宿主/其它 profile 的 Claude replace 名单误拒；
 *  3. Bot `customModelsOnly=true`：Bot customModels 是独占名单，名单外拒绝
 *     （model_not_in_custom_picker），不再叠加 settings replace；
 *  4. 否则按当前 Claude settings replace 名单校验，名单外拒绝
 *     （config_selection_changed）；无 replace 约束放行。
 */
export function authorizeClaudeModelWrite(
  botConfig: BotConfig | undefined,
  selectionKey: string,
  model: string | null | undefined,
): ClaudeModelWriteDecision {
  if (!model) return { allowed: true };
  if (!isNativeClaudeSelectionKey(selectionKey)) return { allowed: true };
  if (botConfig?.customModelsOnly === true) {
    const allowed = normalizeCustomModels(botConfig.customModels);
    return allowed?.includes(model)
      ? { allowed: true }
      : { allowed: false, reason: 'model_not_in_custom_picker' };
  }
  const strict = freshClaudeStrictModels(botConfig, selectionKey);
  if (strict && !strict.includes(model)) {
    return { allowed: false, reason: 'config_selection_changed' };
  }
  return { allowed: true };
}

/** 模型值是否被当前 Claude 写入策略允许（无约束时放行）。 */
export function isModelAllowedByClaudeReplace(
  botConfig: BotConfig | undefined,
  selectionKey: string,
  model: string | null | undefined,
): boolean {
  return authorizeClaudeModelWrite(botConfig, selectionKey, model).allowed;
}
