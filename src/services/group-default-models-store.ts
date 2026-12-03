import { cliModelSupportsReasoningEffort } from './codex-reasoning-effort.js';
import { groupModelSettings } from '../core/group-default-models.js';
import { AsyncSerialQueue } from '../utils/async-serial-queue.js';
import { getBot, type BotConfig } from '../bot-registry.js';
import { normalizeGroupDefaultModels, parseGroupDefaultModels } from '../core/group-default-models.js';
import { rmwBotEntry } from './config-store.js';
import { authorizeClaudeModelWrite } from './claude-replace-policy.js';

const configWrites = new AsyncSerialQueue();

export async function setGroupDefaultModels(appId: string, chatId: string, raw: unknown) {
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(chatId)) throw new Error('invalid_chat_id');
  const models = parseGroupDefaultModels(raw);
  return configWrites.run(async () => {
    const bot = getBot(appId);
    // 推理强度的纯函数预检保留在锁外（不依赖 fresh entry）；模型名单校验
    // 必须在 RMW 回调内对 fresh entry 做（R22），避免等锁期间 settings/
    // customOnly 翻转后用旧判定落盘。
    for (const [cli, value] of Object.entries(models)) {
      const setting = groupModelSettings(value);
      const effectiveModel = setting.model ?? (cli === bot.config.cliId ? bot.config.model : undefined);
      if (setting.reasoningEffort && !cliModelSupportsReasoningEffort(cli, effectiveModel, setting.reasoningEffort)) {
        return { ok: false as const, reason: 'unsupported_reasoning_effort' };
      }
    }
    const result = await rmwBotEntry<ReturnType<typeof normalizeGroupDefaultModels> | 'model_not_in_custom_picker' | 'config_selection_changed'>(appId, entry => {
      // R24：锁内最终模型策略校验（fresh entry + 统一授权器，覆盖
      // customOnly 名单与 settings replace 双轴、原生 Claude 形态门控）。
      // 只校验本次请求相对已持久化群配置实际变更的条目：Dashboard 会提交
      // 整个 per-chat map，未修改的既有条目（可能是旧策略下持久化的）不得
      // 阻断无关 CLI 的更新。
      const existingChat = normalizeGroupDefaultModels(entry.groupDefaultModels)[chatId] ?? {};
      for (const [cli, value] of Object.entries(models)) {
        const setting = groupModelSettings(value);
        const prev = groupModelSettings((existingChat as Record<string, unknown>)[cli] as Parameters<typeof groupModelSettings>[0]);
        const unchanged = prev.model === setting.model && prev.reasoningEffort === setting.reasoningEffort;
        if (unchanged) continue;
        const decision = authorizeClaudeModelWrite(entry as BotConfig, cli, setting.model);
        if (!decision.allowed) {
          return { write: false, result: decision.reason };
        }
      }
      const groups = normalizeGroupDefaultModels(entry.groupDefaultModels);
      if (Object.keys(models).length) groups[chatId] = models;
      else delete groups[chatId];
      if (Object.keys(groups).length) entry.groupDefaultModels = groups;
      else delete entry.groupDefaultModels;
      // The queue keeps memory publication in the same order as disk writes.
      return { write: true, result: groups };
    });
    if (!result.ok) return result;
    // write:false 的策略拒绝经 rmwBotEntry 包成 { ok:true, result:<哨兵> }。
    if (result.result === 'model_not_in_custom_picker' || result.result === 'config_selection_changed') {
      return { ok: false as const, reason: result.result };
    }
    bot.config.groupDefaultModels = result.result;
    return { ok: true as const, models };
  });
}
