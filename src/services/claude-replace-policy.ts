import type { BotConfig } from '../bot-registry.js';
import { modelCatalogProbeContext } from '../dashboard/model-catalog-request.js';
import { readClaudeReplaceCatalogue } from '../adapters/cli/claude-model-catalog.js';

/**
 * 写路径权威的 Claude settings replace 名单解析（R20 收口，供 bots.json
 * 模型写入、群默认模型写入、会话 pin 等所有持久化边界复用）：
 * 从 Bot 配置推导共享 probe 上下文（与选择器/探测链路同源的 canProbe、
 * configDir、probeEnv/probeSettingsEnv 分层），再只读当前 settings 快照。
 *
 * 返回当前生效的严格声明名单；以下情况一律返回 null（无严格约束、放行既有
 * 校验链）：非原生 Claude 形态、probe 不可探测（readIsolation/重定向根
 * 不可重建）、显式网关 ANTHROPIC_BASE_URL、replace 关闭/无 picker、任何异常。
 */
export function freshClaudeStrictModels(
  botConfig: BotConfig | undefined,
  selectionKey: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): readonly string[] | null {
  try {
    // R21：Bot 级 customModelsOnly 是更高优先级的独占轴（Bot customModels
    // 名单由 bots.json 写入路径的 custom-only 锁内校验把关）；群默认/会话等
    // 复用本 helper 的路径也必须一致地不再叠加 Claude settings replace 名单，
    // 否则 custom 名单内的合法值会被另一套名单误拒。
    if (botConfig?.customModelsOnly === true) return null;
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

/** 模型值是否被当前 Claude replace 名单允许；无严格名单约束时放行。 */
export function isModelAllowedByClaudeReplace(
  botConfig: BotConfig | undefined,
  selectionKey: string,
  model: string | null | undefined,
): boolean {
  if (!model) return true;
  const list = freshClaudeStrictModels(botConfig, selectionKey);
  return !list || list.includes(model);
}
