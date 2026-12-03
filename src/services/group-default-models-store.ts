import { cliModelSupportsReasoningEffort } from './codex-reasoning-effort.js';
import { groupModelSettings } from '../core/group-default-models.js';
import { AsyncSerialQueue } from '../utils/async-serial-queue.js';
import { getBot, type BotConfig } from '../bot-registry.js';
import { normalizeGroupDefaultModels, parseGroupDefaultModels } from '../core/group-default-models.js';
import { normalizeCustomModels } from '../core/model-value-pattern.js';
import { rmwBotEntry } from './config-store.js';
import { freshClaudeStrictModels } from './claude-replace-policy.js';

const configWrites = new AsyncSerialQueue();

type GroupModelPolicyRejection = 'model_not_in_custom_picker' | 'config_selection_changed';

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
    const result = await rmwBotEntry<ReturnType<typeof normalizeGroupDefaultModels> | GroupModelPolicyRejection>(appId, entry => {
      // R22：锁内最终模型策略校验（fresh entry）。
      for (const [cli, value] of Object.entries(models)) {
        const setting = groupModelSettings(value);
        if (cli !== 'claude-code' || !setting.model) continue;
        if (entry.customModelsOnly === true) {
          // Bot 级 custom-only 独占轴：群默认模型也必须在 Bot customModels 内。
          if (!normalizeCustomModels(entry.customModels)?.includes(setting.model)) {
            return { write: false, result: 'model_not_in_custom_picker' as const };
          }
        } else {
          // settings replace 权威名单（probe/canProbe/显式网关边界同源）。
          const strict = freshClaudeStrictModels(entry as BotConfig, cli, process.env);
          if (strict && !strict.includes(setting.model)) {
            return { write: false, result: 'config_selection_changed' as const };
          }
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
