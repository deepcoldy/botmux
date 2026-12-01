import { getBot, loadBotConfigs, type BotConfig } from '../bot-registry.js';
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
  const probe = runtimeApplies
    ? botOneShotProbeEnv(baseEnv, botConfig)
    : botConfig === undefined
      ? botOneShotProbeEnv(baseEnv, {})
      : undefined;
  const configDir = runtimeApplies ? botConfig.cliConfigDir : undefined;
  return {
    cliId,
    runtimeExecutable,
    // configDir 参与身份：同一 CLI 的不同 profile 是不同账户，缓存不能混。
    runtimeContext: runtimeApplies
      ? `${botConfig.larkAppId}:${cliId}:${runtimeExecutable ?? 'default'}${configDir ? `:${configDir}` : ''}`
      : undefined,
    probeEnv: probe?.env,
    probeSettingsEnv: probe?.settingsEnv,
    fingerprint: probe?.fingerprint,
    configDir,
    // Without a Bot we probe the host default CLI with the global sessionEnv layer.
    // With a Bot, only an exactly matching launch shape may be probed: an
    // unknown wrapper must not borrow the host's native catalogue. A native
    // Claude data root redirected by the worker is not visible to this probe.
    canProbe: (botConfig === undefined || runtimeApplies)
      && !(botConfig && runtimeApplies && redirectsClaudeDataAwayFromProbe(botConfig, baseEnv)),
  };
}

export interface DashboardBotConfigLookupDeps {
  getRegisteredBot?: (appId: string) => { config: BotConfig };
  loadConfigs?: () => readonly BotConfig[];
}

/**
 * Resolve a BotConfig for Dashboard read-only CLI probes (`/api/cli-options/*`).
 *
 * Standalone `__dashboard` processes do not register bots in the in-memory
 * daemon registry (`getBot` throws `Bot not registered`), and even when a
 * helper lazily registers a client (e.g. `federation-api`), that snapshot can
 * lag behind later `bots.json` saves from another daemon. Prefer fresh disk
 * config from `loadBotConfigs()` while keeping in-memory `apiOnly` (core-only)
 * configs authoritative (updated via `replaceCoreOnlyBotConfig` without disk)
 * and falling back to the live registry when disk lookup does not find it.
 */
export function resolveDashboardProbeBotConfig(
  appId: string | undefined,
  deps: DashboardBotConfigLookupDeps = {},
): BotConfig | undefined {
  const trimmed = appId?.trim();
  if (!trimmed) return undefined;
  let live: BotConfig | undefined;
  try {
    live = (deps.getRegisteredBot ?? getBot)(trimmed).config;
    if (live.apiOnly === true) return live;
  } catch {
    // Standalone dashboard processes do not populate the daemon bot registry.
  }
  try {
    const persisted = (deps.loadConfigs ?? loadBotConfigs)().find(bot => bot.larkAppId === trimmed);
    if (persisted) return persisted;
  } catch {
    // Fail-soft when bots.json is absent or unreadable.
  }
  return live;
}

/**
 * Resolve the model-catalogue probe context for a Dashboard HTTP request.
 *
 * When `appId` is explicitly supplied but cannot be resolved (deleted bot or
 * unreadable `bots.json`), fail closed (`canProbe: false`) instead of falling
 * back to the host default catalogue, which would otherwise bypass per-bot
 * sandbox/read-isolation guards.
 */
export function dashboardModelCatalogProbeContext(
  key: string,
  appId: string | undefined,
  baseEnv: NodeJS.ProcessEnv,
  deps: DashboardBotConfigLookupDeps = {},
): ModelCatalogProbeContext {
  const trimmed = appId?.trim();
  if (!trimmed) {
    return modelCatalogProbeContext(key, undefined, baseEnv);
  }
  const botConfig = resolveDashboardProbeBotConfig(trimmed, deps);
  if (!botConfig) {
    return {
      cliId: resolveCliSelection(key).cliId,
      runtimeExecutable: undefined,
      runtimeContext: undefined,
      probeEnv: undefined,
      probeSettingsEnv: undefined,
      fingerprint: undefined,
      configDir: undefined,
      canProbe: false,
    };
  }
  return modelCatalogProbeContext(key, botConfig, baseEnv);
}
