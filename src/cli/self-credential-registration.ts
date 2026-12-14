import {
  loadBotConfigs,
  registerBot,
  resolveHideLocalAddresses,
  resolveReplyFooterPreferences,
  resolveReplyStyleConfig,
  resolveShowUsageQuota,
  type BotConfig,
  type UsageDisplayMode,
} from '../bot-registry.js';
import {
  readSendCredJsonWithRetry,
  sendCredFilePath,
  underReadIsolation,
} from '../adapters/cli/read-isolation.js';
import type { FeedbackPolicyInput } from '../services/feedback-policy.js';
import { existsSync } from 'node:fs';

/**
 * Effective hosted verdict for a CLI invocation that must decide between the
 * direct Lark path and the authenticated host relay.
 *
 * Precedence: the current-spawn `BOTMUX_LARK_HOSTED` marker first (the worker
 * stamps/deletes it per spawn and the pane marker forces a cold spawn on a
 * transport mismatch); then the LIVE bots.json transport when it is readable
 * and matches this app — a stale per-spawn send-cred descriptor must not force
 * hosted after the bot switched back to direct; only when the live registry is
 * unavailable (filesystem isolation) do we fall back to the private cred
 * descriptor written for the isolated spawn.
 */
export function resolveCliHostedTransport(
  appId: string | undefined,
  cred: { larkHosted?: boolean } | undefined,
): boolean {
  if (process.env.BOTMUX_LARK_HOSTED === '1') return true;
  if (appId) {
    try {
      const live = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
      if (live) return live.larkTransport?.mode === 'hosted';
    } catch { /* bots.json denied/unreadable => isolated spawn */ }
  }
  return cred?.larkHosted === true;
}

/**
 * True when this non-isolated process can read a live hosted entry for the app.
 * registerSelfFromCredFile registers that entry directly, so a plain host pane
 * (no sandbox, hence no BOTMUX_SEND_RELAY) does not need the host relay.
 */
export function hasLiveHostedRegistration(appId: string | undefined): boolean {
  if (!appId || underReadIsolation()) return false;
  try {
    return loadBotConfigs().find(candidate => candidate.larkAppId === appId)?.larkTransport?.mode === 'hosted';
  } catch {
    return false;
  }
}

/** Under read isolation the CLI is denied bots.json, so the worker writes this
 *  bot's credential capability for the CURRENT isolated spawn. Hosted panes use
 *  only their authenticated relay; direct panes reconstruct the direct client.
 *  Non-isolated callers ignore the outliving file and register the live bots.json
 *  entry instead, so a transport/sandbox switch cannot reuse stale authority. */
export async function registerSelfFromCredFile(): Promise<void> {
  const appId = process.env.BOTMUX_LARK_APP_ID;
  const sd = process.env.SESSION_DATA_DIR;
  const hosted = process.env.BOTMUX_LARK_HOSTED === '1';
  // The file is an ISOLATED-session capability, not a durable transport record.
  // A non-isolated CLI can read the live registry and must never resurrect a
  // direct AppSecret (or refuse a direct bot) because of a stale sandbox file.
  if (!underReadIsolation()) {
    let live: BotConfig | undefined;
    const hasCredFile = !!(appId && sd && existsSync(sendCredFilePath(sd, appId)));
    if (appId) {
      try {
        live = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
      } catch { /* the normal command path reports an unreadable live registry */ }
    }
    if (live) {
      // A hosted marker paired with a direct live entry is a stale/remote
      // configuration conflict, never permission to reconstruct a direct client.
      if (hosted && live.larkTransport?.mode !== 'hosted') {
        throw new Error('托管凭据不可用：当前 hosted 会话与 live direct 配置冲突，请重建会话后重试');
      }
      // Preserve the old no-op for direct sessions that never had a cred file.
      // Hosted sessions and transition paths need the live registry to win;
      // registration failures must not leave a stale direct client in place.
      if (hosted || hasCredFile) registerBot(live);
      return;
    }
    // Remote hosted sandboxes have neither a live local registry nor a cred file.
    if (hosted && !process.env.BOTMUX_SEND_RELAY?.trim()) {
      throw new Error('托管凭据不可用：当前环境缺少认证宿主 relay，请从具备 daemon 回路的会话重试');
    }
    // No usable live registry: bots.json may be filesystem-denied even when the
    // BOTMUX_READ_ISOLATION hint is absent (minimal subprocess env). Fall through
    // to the own-cred file below; the live-wins branch above already prevents a
    // stale cred from resurrecting authority when the live registry IS readable.
  }
  // A current hosted pane uses only the authenticated host relay. In particular,
  // do not fall through to a stale direct file when its hosted rewrite failed.
  if (hosted) {
    if (!process.env.BOTMUX_SEND_RELAY?.trim()) {
      throw new Error('托管凭据不可用：当前环境缺少认证宿主 relay，请从具备 daemon 回路的会话重试');
    }
    return;
  }
  if (!appId || !sd) return;
  // send-cred lives in the bot's BOT_HOME (<BOTMUX_HOME>/bots/<appId>/send-cred.json);
  // sendCredFilePath takes SESSION_DATA_DIR and derives BOTMUX_HOME (its parent).
  // A short parse retry covers an in-place update without treating EPERM as transient.
  const cred = readSendCredJsonWithRetry(sendCredFilePath(sd, appId)) as {
    larkAppSecret?: string; larkHosted?: boolean; brand?: string; apiOnly?: boolean;
    feedback?: FeedbackPolicyInput;
  } | undefined;
  if (!cred) return;
  if (cred.larkHosted === true) {
    if (process.env.BOTMUX_SEND_RELAY?.trim()) return;
    throw new Error('托管凭据不可用：当前沙箱缺少认证宿主 relay，不能回退读取 AppSecret');
  }
  // apiOnly bots legitimately have an empty secret — don't bail on that, but DO
  // carry the apiOnly flag through so the reconstructed config keeps the
  // transport boundary (getBotClient throws for apiOnly). A non-apiOnly bot with
  // no secret is still a no-op (nothing to register).
  if (!cred.larkAppSecret && cred.apiOnly !== true) return;
  const hideLocalAddresses = resolveHideLocalAddresses(appId);
  const showUsageQuota = resolveShowUsageQuota(appId);
  registerBot({
    larkAppId: appId,
    larkAppSecret: cred.larkAppSecret ?? '',
    apiOnly: cred.apiOnly === true || undefined,
    cliId: 'claude-code',
    brand: cred.brand as 'feishu' | 'lark' | undefined,
    feedback: cred.feedback,
    replyStyle: resolveReplyStyleConfig(appId),
    ...resolveReplyFooterPreferences(appId),
    usageDisplay:
      process.env.BOTMUX_USAGE_DISPLAY === 'streaming'
      || process.env.BOTMUX_USAGE_DISPLAY === 'footer'
      || process.env.BOTMUX_USAGE_DISPLAY === 'off'
        ? process.env.BOTMUX_USAGE_DISPLAY as UsageDisplayMode
        : undefined,
    showUsageQuota: showUsageQuota ? undefined : false,
    hideLocalAddresses: hideLocalAddresses || undefined,
  });
}
