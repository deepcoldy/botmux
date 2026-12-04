import type { BotConfig } from '../bot-registry.js';
import { botOneShotProbeEnv } from '../core/session-env-resolve.js';
import { resolveSandboxMode } from '../adapters/cli/sandbox-mode.js';
import { credentialSourceForcesBotHome } from '../services/cli-credential-source.js';
import { runtimeExecutableForBotSelection } from '../services/model-catalog.js';
import { parseLauncherCommand } from '../core/cli-launcher-command.js';
import { isRemoteBackendType } from '../core/persistent-backend.js';
import {
  lookupCliSelection,
  lookupCliSelectionForBotShape,
  resolveCliSelection,
} from '../setup/cli-selection.js';

export interface ModelCatalogProbeContext {
  cliId: ReturnType<typeof resolveCliSelection>['cliId'];
  runtimeExecutable: string | undefined;
  runtimeContext: string | undefined;
  probeEnv: NodeJS.ProcessEnv | undefined;
  /** Botmux-owned overlay, separate from the inherited part of probeEnv. */
  probeSettingsEnv: NodeJS.ProcessEnv | undefined;
  fingerprint: string | undefined;
  /** Per-bot CLI profile dir. Probes must read this account, not `~/.claude`. */
  configDir: string | undefined;
  /** False when this Bot's persisted launch shape can't be probed safely. */
  canProbe: boolean;
  wrapperCli?: string;
  model?: string;
  requireRuntimeCatalog?: boolean;
}

/**
 * Native Claude redirects oncall/read-isolation and credential-source launches
 * into BOT_HOME only at worker spawn time. A Dashboard/one-shot probe cannot
 * reconstruct the per-session (especially assistant-owner) root, so it must
 * fail closed instead of reading the source profile or host ~/.claude.
 */
function redirectsClaudeDataAwayFromProbe(bot: BotConfig, baseEnv: NodeJS.ProcessEnv): boolean {
  if (bot.cliId !== 'claude-code' || bot.wrapperCli) return false;
  try {
    const mode = resolveSandboxMode({
      configSandbox: bot.sandbox,
      readIsolation: bot.readIsolation,
      envValue: baseEnv.BOTMUX_SANDBOX,
    });
    const sandboxRequested = mode !== 'off';
    return mode === 'oncall' || (mode !== 'scratch' && credentialSourceForcesBotHome({
      sourceDir: bot.credentialsSourceDir,
      cliId: bot.cliId,
      sandboxRequested,
      home: baseEnv.HOME,
    }));
  } catch {
    return true;
  }
}

/**
 * Derive Bot-specific inputs for the exact selected launch shape. Custom
 * Codex-compatible launchers use their saved command and environment; other
 * custom shapes and mismatched selections remain unconfirmed.
 */
export function modelCatalogProbeContext(
  key: string,
  botConfig: BotConfig | undefined,
  baseEnv: NodeJS.ProcessEnv,
): ModelCatalogProbeContext {
  const cliId = resolveCliSelection(key).cliId;
  const requestedSelection = lookupCliSelection(key);
  const persistedSelection = botConfig
    ? lookupCliSelectionForBotShape(botConfig.cliId, botConfig.wrapperCli, botConfig.cliLaunchMode)
    : undefined;
  const runtimeApplies = botConfig !== undefined
    && requestedSelection !== undefined
    && persistedSelection?.key === requestedSelection.key;
  const customLauncher = botConfig?.wrapperCli && !persistedSelection && botConfig.cliId === cliId
    && requestedSelection && !requestedSelection.wrapperCli && !requestedSelection.cliLaunchMode;
  if (customLauncher) {
    const probe = botOneShotProbeEnv(baseEnv, botConfig!);
    const canProbe = cliId === 'codex' && !botConfig!.codexProfile
      && !botConfig!.readIsolation && botConfig!.codexAuthSync !== 'isolated'
      && !isRemoteBackendType(botConfig!.backendType ?? 'tmux');
    return {
      cliId, wrapperCli: botConfig!.wrapperCli, model: botConfig!.model,
      runtimeExecutable: parseLauncherCommand(botConfig!.wrapperCli!)[0],
      runtimeContext: JSON.stringify([botConfig!.larkAppId, botConfig!.wrapperCli, botConfig!.model]),
      probeEnv: probe.env, probeSettingsEnv: probe.settingsEnv, fingerprint: probe.fingerprint,
      configDir: undefined, canProbe, requireRuntimeCatalog: true,
    };
  }
  const runtimeExecutable = runtimeApplies
    ? runtimeExecutableForBotSelection(key, botConfig)
    : undefined;
  const probe = runtimeApplies ? botOneShotProbeEnv(baseEnv, botConfig) : undefined;
  const configDir = runtimeApplies ? botConfig.cliConfigDir : undefined;
  return {
    cliId,
    runtimeExecutable,
    // configDir 参与身份：同一 CLI 的不同 profile 是不同账户，缓存不能混。
    runtimeContext: runtimeApplies
      ? `${botConfig.larkAppId}:${cliId}:${runtimeExecutable ?? 'default'}${configDir ? `:${configDir}` : ''}`
      : undefined,
    probeEnv: probe?.env ?? (botConfig === undefined ? baseEnv : undefined),
    // R28：probeSettingsEnv 只承载真实 Botmux --settings overlay（Bot 路径的
    // botOneShotProbeEnv.settingsEnv）；无 Bot 宿主探测没有 overlay，不能把
    // baseEnv 同时塞进最高优先级 settingsEnv 层——合并序为 继承 env <
    // settings.json env < overlay，双重提升会让继承网关反向覆盖 settings.json
    // 自己的网关（Kimi R27 review 6163919405 阻断）。
    probeSettingsEnv: probe?.settingsEnv,
    fingerprint: probe?.fingerprint,
    configDir,
    // Without a Bot we probe the host default CLI (the pre-bot behaviour).
    // R27：宿主默认探测必须把调用方 baseEnv 原样作为 probeEnv 带出——读侧
    // 服务层 settings 快照/替换标志、adapter 探测、网关 override 判断与写侧
    // readClaudeReplaceCatalogue 共用同一环境；此前这里返回 undefined，
    // 读侧 catalogRoots 回退 homedir()/.claude 而写侧 helper 默认
    // process.env，显式 CLAUDE_CONFIG_DIR 下读写两个根、replace 被当成
    // append（Kimi R26 review 6163696342 阻断 1）。
    // With a Bot, only an exactly matching launch shape may be probed: an
    // unknown wrapper must not borrow the host's native catalogue. A native
    // Claude data root redirected by the worker is not visible to this probe.
    canProbe: (botConfig === undefined || runtimeApplies)
      && !(botConfig && runtimeApplies && redirectsClaudeDataAwayFromProbe(botConfig, baseEnv)),
  };
}
