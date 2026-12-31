import { readFileSync } from 'node:fs';
import {
  BotConfigLoadError,
  BotConfigNotFoundError,
  canRegisterBotConfig,
  getLoadedConfigPath,
  loadBotConfigs,
  type BotConfig,
} from '../bot-registry.js';
import { isBotEntryDisabled } from '../core/bot-entry-disabled.js';
import { LarkOutboundCancelledError } from '../im/lark/outbound-cancel.js';
import { resolveSessionById, type ResolveSessionByIdDeps, type ResolveSessionByIdResult } from './resolve-session-by-id.js';

export interface CliSendBotSnapshot {
  appId: string;
  registeredIdentityKey: string;
  configPath?: string;
}

export interface CliSendActiveSessionTarget {
  sessionId: string;
  larkAppId?: string;
}

export interface CliSendLivenessDeps {
  loadConfigs?: () => BotConfig[];
  canRegister?: (cfg: BotConfig) => boolean;
  readRawBotEntries?: (configPath: string) => unknown[] | undefined;
  resolveSession?: (sessionId: string, deps: ResolveSessionByIdDeps) => Promise<ResolveSessionByIdResult>;
}

/**
 * Stable transport-identity fingerprint for a bot's outbound Lark client.
 *
 * Deliberately excludes benign operational metadata (`botName`, `allowedUsers`,
 * `cliId`, `replyStyle`, `brandLabel`, etc.) so routine config edits or
 * disabling an unrelated bot never falsely abort an in-flight upload/send.
 */
export function botTransportIdentityKey(
  cfg: Pick<
    BotConfig,
    'larkAppId' | 'larkAppSecret' | 'clientAssertion' | 'larkTransport' | 'brand' | 'openApiBaseUrl' | 'apiOnly'
  >,
): string {
  return JSON.stringify([
    cfg.larkAppId,
    cfg.larkAppSecret ?? '',
    cfg.clientAssertion ?? null,
    cfg.larkTransport ?? { mode: 'direct' },
    cfg.brand === 'lark' ? 'lark' : 'feishu',
    (cfg.openApiBaseUrl ?? '').trim().replace(/\/+$/, ''),
    cfg.apiOnly === true,
  ]);
}

/**
 * Snapshot the enabled, transport-capable `bots.json` identity for `appId` at
 * `botmux send` startup. Returns `undefined` when the send is env-pinned (Riff)
 * or `bots.json` is unavailable/unreadable at startup (read isolation), so
 * those modes rely on their existing attestation/env contracts without false
 * rejections.
 */
export function captureCliSendBotSnapshot(
  appId: string,
  opts: {
    skip?: boolean;
    registeredConfig?: BotConfig;
    loadConfigs?: () => BotConfig[];
    canRegister?: (cfg: BotConfig) => boolean;
    getConfigPath?: () => string | undefined;
  } = {},
): CliSendBotSnapshot | undefined {
  if (opts.skip || !appId) return undefined;
  if (opts.registeredConfig) {
    if (
      opts.registeredConfig.larkAppId !== appId
      || isBotEntryDisabled(opts.registeredConfig)
      || opts.registeredConfig.apiOnly === true
    ) {
      return undefined;
    }
    return {
      appId,
      registeredIdentityKey: botTransportIdentityKey(opts.registeredConfig),
      configPath: (opts.getConfigPath ?? getLoadedConfigPath)(),
    };
  }
  const load = opts.loadConfigs ?? loadBotConfigs;
  const canRegister = opts.canRegister ?? canRegisterBotConfig;
  let configs: BotConfig[];
  try {
    configs = load();
  } catch {
    return undefined;
  }
  // `cmdSend` iterates `loadBotConfigs()`, skips disabled rows, and skips rows
  // whose `registerBot(cfg)` throws — so the last registrable entry for `appId`
  // owns the active client.
  const registrableRows = configs.filter(
    cfg => cfg.larkAppId === appId && !isBotEntryDisabled(cfg) && canRegister(cfg),
  );
  if (registrableRows.length === 0) return undefined;
  const effective = registrableRows[registrableRows.length - 1]!;
  if (effective.apiOnly === true) return undefined;
  return {
    appId,
    registeredIdentityKey: botTransportIdentityKey(effective),
    configPath: (opts.getConfigPath ?? getLoadedConfigPath)(),
  };
}

function defaultReadRawBotEntries(configPath: string): unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf-8'));
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isInvalidJsonConfigError(err: unknown): boolean {
  if (err instanceof BotConfigLoadError && err.reason === 'invalid_json') return true;
  if (err instanceof SyntaxError) return true;
  if (err instanceof Error) {
    let cause: unknown = err.cause;
    for (let depth = 0; depth < 4 && cause !== undefined; depth++) {
      if (cause instanceof SyntaxError) return true;
      if (cause instanceof BotConfigLoadError && cause.reason === 'invalid_json') return true;
      cause = cause instanceof Error ? cause.cause : undefined;
    }
    if (/^Invalid JSON in bot config file\b/i.test(err.message)) return true;
  }
  return false;
}

const TRANSIENT_JSON_RETRY_DELAYS_MS = [15, 30] as const;

async function loadConfigsWithBriefJsonRetry(
  load: () => BotConfig[],
): Promise<BotConfig[]> {
  let attempt = 0;
  for (;;) {
    try {
      return load();
    } catch (err) {
      if (attempt < TRANSIENT_JSON_RETRY_DELAYS_MS.length && isInvalidJsonConfigError(err)) {
        const delayMs = TRANSIENT_JSON_RETRY_DELAYS_MS[attempt++]!;
        await new Promise(resolve => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Create an async pre/post-upload & pre-write liveness fence for `botmux send`.
 *
 * Re-verifies:
 * 1. If the bot was loaded from `bots.json` at startup, it is still enabled,
 *    not `apiOnly`, not removed, and retains the same Feishu transport/credential
 *    identity (respecting duplicate App-ID rows where another enabled row exists).
 * 2. Any session (target or origin) that started in `'active'` status has not
 *    transitioned to `'closed'` (e.g., via `/close`).
 */
export function createCliSendLivenessGuard(input: {
  botSnapshot?: CliSendBotSnapshot;
  activeSessions?: ReadonlyArray<CliSendActiveSessionTarget>;
  dataDir?: string;
  deps?: CliSendLivenessDeps;
}): () => Promise<void> {
  const { botSnapshot, dataDir, deps } = input;
  const dedupedSessions = new Map<string, CliSendActiveSessionTarget>();
  for (const s of input.activeSessions ?? []) {
    if (s.sessionId && !dedupedSessions.has(s.sessionId)) {
      dedupedSessions.set(s.sessionId, s);
    }
  }
  const trackedSessions = [...dedupedSessions.values()];
  if (!botSnapshot && (trackedSessions.length === 0 || !dataDir)) {
    return async () => {};
  }

  const load = deps?.loadConfigs ?? loadBotConfigs;
  const canRegister = deps?.canRegister ?? canRegisterBotConfig;
  const readRawEntries = deps?.readRawBotEntries ?? defaultReadRawBotEntries;
  const resolveSess = deps?.resolveSession ?? resolveSessionById;

  return async () => {
    if (botSnapshot) {
      let configs: BotConfig[];
      try {
        configs = await loadConfigsWithBriefJsonRetry(load);
      } catch (err) {
        const errCode = (err as { code?: unknown } | null)?.code;
        const isNotFound = err instanceof BotConfigNotFoundError
          || errCode === 'ENOENT'
          || (err instanceof BotConfigLoadError && err.code === 'ENOENT')
          || (err instanceof Error && /\bENOENT\b|not found/i.test(err.message));
        if (isNotFound) {
          throw new LarkOutboundCancelledError(
            'bot_removed',
            `Bot ${botSnapshot.appId} 配置已移除，停止后续附件或消息投递`,
            { cause: err },
          );
        }
        throw new LarkOutboundCancelledError(
          'bot_identity_changed',
          `无法复核 Bot ${botSnapshot.appId} 实时配置，停止后续附件或消息投递`,
          { cause: err },
        );
      }
      const liveRows = configs.filter(
        cfg => cfg.larkAppId === botSnapshot.appId && !isBotEntryDisabled(cfg),
      );
      const registrableRows = liveRows.filter(cfg => canRegister(cfg));
      if (registrableRows.length === 0) {
        const hasDisabledInLoaded = configs.some(
          cfg => cfg.larkAppId === botSnapshot.appId && isBotEntryDisabled(cfg),
        );
        const rawEntries = !hasDisabledInLoaded && botSnapshot.configPath
          ? readRawEntries(botSnapshot.configPath)
          : undefined;
        const hasDisabledRow = hasDisabledInLoaded || Boolean(rawEntries?.some(entry =>
          Boolean(
            entry
            && typeof entry === 'object'
            && !Array.isArray(entry)
            && (entry as Record<string, unknown>).larkAppId === botSnapshot.appId
            && isBotEntryDisabled(entry),
          ),
        ));
        if (hasDisabledRow) {
          throw new LarkOutboundCancelledError(
            'bot_disabled',
            `Bot ${botSnapshot.appId} 已在 bots.json 中停用，停止后续附件或消息投递`,
          );
        }
        if (liveRows.length > 0) {
          throw new LarkOutboundCancelledError(
            'bot_identity_changed',
            `Bot ${botSnapshot.appId} 已无有效可注册配置，停止后续附件或消息投递`,
          );
        }
        throw new LarkOutboundCancelledError(
          'bot_removed',
          `Bot ${botSnapshot.appId} 已从 bots.json 中移除，停止后续附件或消息投递`,
        );
      }
      // Match `cmdSend`'s last-registrable-row-wins semantics: ignore trailing
      // rows that fail `registerBot`, while letting any valid appended/rotated
      // row or `apiOnly: true` override earlier rows for the same App ID.
      const effective = registrableRows[registrableRows.length - 1]!;
      if (effective.apiOnly === true) {
        throw new LarkOutboundCancelledError(
          'bot_api_only',
          `Bot ${botSnapshot.appId} 已切换为 apiOnly，停止后续附件或消息投递`,
        );
      }
      if (botTransportIdentityKey(effective) !== botSnapshot.registeredIdentityKey) {
        throw new LarkOutboundCancelledError(
          'bot_identity_changed',
          `Bot ${botSnapshot.appId} 凭据或 OpenAPI 传输配置已变更，停止后续附件或消息投递`,
        );
      }
    }

    if (dataDir && trackedSessions.length > 0) {
      for (const target of trackedSessions) {
        const resolved = await resolveSess(target.sessionId, {
          dataDir,
          env: target.larkAppId
            ? { ...process.env, BOTMUX_LARK_APP_ID: target.larkAppId }
            : process.env,
          ipcTimeoutMs: 500,
        });
        if (resolved.ok && resolved.session.status === 'closed') {
          throw new LarkOutboundCancelledError(
            'session_closed',
            `会话 ${target.sessionId} 已关闭，停止后续附件或消息投递`,
          );
        }
      }
    }
  };
}
