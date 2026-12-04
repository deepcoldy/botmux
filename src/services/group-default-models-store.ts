import { cliModelSupportsReasoningEffort } from './codex-reasoning-effort.js';
import { validateCodexServiceTier } from './codex-service-tier-catalog.js';
import { groupModelSettings } from '../core/group-default-models.js';
import { botOneShotEnv } from '../core/session-env-resolve.js';
import { checkCliAvailability } from '../setup/cli-availability.js';
import { AsyncSerialQueue } from '../utils/async-serial-queue.js';
import { getBot, type BotConfig } from '../bot-registry.js';
import { normalizeGroupDefaultModels, parseGroupDefaultModels } from '../core/group-default-models.js';
import { rmwBotEntry } from './config-store.js';
import { authorizeClaudeModelWrite } from './claude-replace-policy.js';

const configWrites = new AsyncSerialQueue();

function codexTierProbeFingerprint(
  entry: Partial<BotConfig>,
  setting: ReturnType<typeof groupModelSettings>,
): string {
  const effectiveModel = setting.model ?? (entry.cliId === 'codex' ? entry.model : undefined);
  const cliPath = entry.cliRuntime?.executable
    ?? (entry.cliRuntime ? undefined : entry.cliPathOverride);
  return JSON.stringify({
    cliId: entry.cliId ?? null,
    effectiveModel: effectiveModel ?? null,
    cliPath: cliPath ?? null,
    wrapperCli: entry.wrapperCli ?? null,
    env: entry.env ?? null,
    envPolicy: entry.envPolicy ?? null,
    codexProfile: entry.codexProfile ?? null,
  });
}

export async function setGroupDefaultModels(appId: string, chatId: string, raw: unknown) {
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(chatId)) throw new Error('invalid_chat_id');
  const models = parseGroupDefaultModels(raw);
  return configWrites.run(async () => {
    const bot = getBot(appId);
    const nextCodex = groupModelSettings(models.codex);
    const prevCodex = groupModelSettings(bot.config.groupDefaultModels?.[chatId]?.codex);
    const codexTierChanged = nextCodex.model !== prevCodex.model || nextCodex.serviceTier !== prevCodex.serviceTier;
    let probedFingerprint: string | null = null;
    if (codexTierChanged && nextCodex.serviceTier && nextCodex.serviceTier !== 'default') {
      if (bot.config.codexProfile) {
        return { ok: false as const, reason: 'unsupported_service_tier' };
      }
      probedFingerprint = codexTierProbeFingerprint(bot.config, nextCodex);
      const effectiveModel = nextCodex.model ?? (bot.config.cliId === 'codex' ? bot.config.model : undefined);
      const cliPath = bot.config.cliRuntime?.executable
        ?? (bot.config.cliRuntime ? undefined : bot.config.cliPathOverride);
      const availability = checkCliAvailability({ cliId: 'codex', cliPathOverride: cliPath });
      const tierCheck = await validateCodexServiceTier({
        cliBin: availability.resolvedPath ?? availability.command ?? '',
        env: botOneShotEnv(process.env, bot.config),
        model: effectiveModel,
        serviceTier: nextCodex.serviceTier,
        wrapperCli: bot.config.wrapperCli,
      });
      if (!tierCheck.ok) {
        return { ok: false as const, reason: `service_tier_${tierCheck.error}` };
      }
    }
    const result = await rmwBotEntry<
      ReturnType<typeof normalizeGroupDefaultModels>
      | 'model_not_in_custom_picker'
      | 'config_selection_changed'
      | 'unsupported_reasoning_effort'
      | 'unsupported_service_tier'
    >(appId, entry => {
      // R24/R26：锁内对 fresh entry 做最终校验（模型策略 + 推理强度）。
      // Dashboard 提交整个 per-chat map，先与已持久化条目逐字段 diff：
      // 未修改的既有条目（可能是旧策略下持久化的，或本身携带当前 effort
      // 矩阵不支持的组合，如 haiku+high）一律跳过，不得阻断无关 CLI 的
      // 更新（Kimi R25 review 6163394352 阻断 2）。所有判定都在 RMW 回调
      // 内对 fresh entry 进行，避免等锁期间配置翻转后用旧判定落盘。
      const existingChat = normalizeGroupDefaultModels(entry.groupDefaultModels)[chatId] ?? {};
      for (const [cli, value] of Object.entries(models)) {
        const setting = groupModelSettings(value);
        const prev = groupModelSettings((existingChat as Record<string, unknown>)[cli] as Parameters<typeof groupModelSettings>[0]);
        const unchanged = prev.model === setting.model
          && prev.reasoningEffort === setting.reasoningEffort
          && prev.serviceTier === setting.serviceTier;
        if (unchanged) continue;
        if (cli === 'codex' && setting.serviceTier && setting.serviceTier !== 'default') {
          if (entry.codexProfile) {
            return { write: false, result: 'unsupported_service_tier' };
          }
          if (!probedFingerprint || codexTierProbeFingerprint(entry as BotConfig, setting) !== probedFingerprint) {
            return { write: false, result: 'config_selection_changed' };
          }
        }
        // 推理强度预检只针对实际变更条目；回退模型用锁内 fresh entry 的
        // cliId/model（不再用锁外 bot.config 快照）。
        const effectiveModel = setting.model ?? (cli === entry.cliId ? entry.model : undefined);
        if (setting.reasoningEffort && !cliModelSupportsReasoningEffort(cli, effectiveModel, setting.reasoningEffort)) {
          return { write: false, result: 'unsupported_reasoning_effort' };
        }
        // 模型名单校验：统一授权器覆盖 customOnly 名单与 settings replace
        // 双轴、原生 Claude 形态门控。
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
    // write:false 的策略/强度拒绝经 rmwBotEntry 包成 { ok:true, result:<哨兵> }。
    if (
      result.result === 'model_not_in_custom_picker'
      || result.result === 'config_selection_changed'
      || result.result === 'unsupported_reasoning_effort'
      || result.result === 'unsupported_service_tier'
    ) {
      return { ok: false as const, reason: result.result };
    }
    bot.config.groupDefaultModels = result.result;
    return { ok: true as const, models };
  });
}
