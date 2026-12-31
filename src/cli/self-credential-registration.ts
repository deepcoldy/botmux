import {
  DEFAULT_COST_DISPLAY,
  loadBotConfigs,
  parseBotPricingEnv,
  registerBot,
  resolveBotPricingOverrides,
  resolveCostDisplay,
  resolveEffectiveGuestToolPolicy,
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
import { assertHostedCredentialFileReady } from '../im/lark/hosted/hosted-credential.js';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { linuxIsolationDetected } from '../core/linux-isolation.js';
import {
  managedOriginIsolationSentinelAccess,
  managedOriginLegacyIsolationProbeAccess,
} from '../core/managed-origin-capability.js';
import type { ManagedOriginAttestation } from '../core/managed-origin-attestation.js';

export type CliLiveBotLookup =
  | { status: 'loaded'; live: BotConfig | undefined }
  | { status: 'unavailable' };

/** A preflight refusal, not a credential I/O failure. cmdSend translates this
 * exact class to its established exit-2 contract; unit callers can still assert
 * the throw without terminating their process. */
export class DirectCredentialAttestationRequiredError extends Error {
  readonly name = 'DirectCredentialAttestationRequiredError';
}

/** The one live-registry lookup shared by transport selection, self registration
 * and the history/quoted host bypass. An unreadable registry is never treated as
 * proof that a hosted credential may be used locally. */
export function lookupCliLiveBotConfig(appId: string | undefined): CliLiveBotLookup {
  if (!appId) return { status: 'unavailable' };
  try {
    return {
      status: 'loaded',
      live: loadBotConfigs().find(candidate => candidate.larkAppId === appId),
    };
  } catch {
    return { status: 'unavailable' };
  }
}

/** A normal (non-read-isolated) host pane has no sandbox outbox, but it can use
 * the same live hosted registration as `botmux send`. Require both the live
 * hosted entry and its exact local credential-file checks; every other state
 * remains on the authenticated relay / fail-closed path. */
export function canUseLiveHostedCredentialWithoutRelay(lookup: CliLiveBotLookup): boolean {
  if (underReadIsolation() || lookup.status !== 'loaded') return false;
  const transport = lookup.live?.larkTransport;
  if (transport?.mode !== 'hosted' || !transport.credentialRef) return false;
  try {
    assertHostedCredentialFileReady(transport.credentialRef);
    return true;
  } catch {
    return false;
  }
}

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
  liveLookup?: CliLiveBotLookup,
): boolean {
  if (process.env.BOTMUX_LARK_HOSTED === '1') return true;
  const resolvedLive = liveLookup ?? lookupCliLiveBotConfig(appId);
  if (resolvedLive.status === 'loaded' && resolvedLive.live) {
    return resolvedLive.live.larkTransport?.mode === 'hosted';
  }
  return cred?.larkHosted === true;
}

/** Whether this process may use the private cred channel designed for an
 * isolated spawn. The host-stamped hint is the normal path. The kernel probes
 * preserve the existing MINIMAL-SUBPROCESS contract when that hint is lost:
 * Linux carries the inherited seccomp stamp, and the Seatbelt profiles deny a
 * fixed host-readable sentinel (or the legacy dashboard-secret probe).
 *
 * This is compatibility classification, NOT a new unforgeable security claim:
 * the pre-existing BOTMUX_READ_ISOLATION hint remains accepted, and the CLI
 * already uses these same probes to classify marker-less sandboxed sends. */
export function hasReadIsolationCredChannel(): boolean {
  if (underReadIsolation() || linuxIsolationDetected()) return true;
  let osHome: string;
  try { osHome = userInfo().homedir; } catch { return false; }
  if (!osHome) return false;
  return managedOriginLegacyIsolationProbeAccess(osHome) === 'sandbox_denied'
    || managedOriginIsolationSentinelAccess(osHome) === 'sandbox_denied';
}

/** Under read isolation the CLI is denied bots.json, so the worker writes this
 *  bot's credential capability for the CURRENT isolated spawn. Hosted panes use
 *  only their authenticated relay; direct panes reconstruct the direct client.
 *  Non-isolated callers normally register the live bots.json entry instead. If
 *  the registry is unavailable, a marker-less host-proven subprocess may pass
 *  the attestation ALREADY acquired by cmdSend: only a matching session/app
 *  proof with explicit current transport-enabled can authorize the direct file. */
export async function registerSelfFromCredFile(
  sharedLiveLookup?: CliLiveBotLookup,
  hostAttestation?: ManagedOriginAttestation,
): Promise<void> {
  const appId = process.env.BOTMUX_LARK_APP_ID;
  const sd = process.env.SESSION_DATA_DIR;
  const hosted = process.env.BOTMUX_LARK_HOSTED === '1';
  // The file is an ISOLATED-session capability, not a durable transport record.
  // A non-isolated CLI can read the live registry and must never resurrect a
  // direct AppSecret (or refuse a direct bot) because of a stale sandbox file.
  if (!hasReadIsolationCredChannel()) {
    // The history/quoted relay gate may hand over the exact lookup it already
    // validated. Reusing that snapshot makes the gate verdict and registration
    // atomic: if bots.json changes between the two reads (entry removed or made
    // unreadable), registration must not fall through to a stale direct
    // send-cred.json and reconstruct an old AppSecret after a hosted verdict.
    const liveLookup = sharedLiveLookup ?? lookupCliLiveBotConfig(appId);
    const live = liveLookup.status === 'loaded' ? liveLookup.live : undefined;
    const hasCredFile = !!(appId && sd && existsSync(sendCredFilePath(sd, appId)));
    if (live) {
      // A hosted marker paired with a direct live entry is a stale/remote
      // configuration conflict, never permission to reconstruct a direct client.
      if (hosted && live.larkTransport?.mode !== 'hosted') {
        throw new Error('托管凭据不可用：当前 hosted 会话与 live direct 配置冲突，请重建会话后重试');
      }
      // Preserve the old no-op for direct sessions that never had a cred file.
      // Hosted sessions and transition paths need the live registry to win;
      // registration failures must not leave a stale direct client in place.
      // A snapshot the session-tool gate already validated as hosted must be
      // registered even without the spawn marker or a cred file.
      const verifiedHostedSnapshot = sharedLiveLookup !== undefined
        && live.larkTransport?.mode === 'hosted';
      if (hosted || hasCredFile || verifiedHostedSnapshot) registerBot(live);
      return;
    }
    // A current hosted pane uses only the authenticated host relay. It never
    // needs a local direct credential, so an old file must not disable this
    // path even when the live registry is unavailable.
    if (hosted) {
      if (!process.env.BOTMUX_SEND_RELAY?.trim()) {
        throw new Error('托管凭据不可用：当前环境缺少认证宿主 relay，请从具备 daemon 回路的会话重试');
      }
      return;
    }
    // Without an isolation signal, a direct file is not self-authenticating.
    // Refuse the pre-apiOnly stale-secret shape unless the caller supplies the
    // daemon proof it ALREADY obtained for this exact session/app and that
    // proof explicitly says transport is currently enabled. Absence of the new
    // field (old daemon), a proof for another app/session, or apiOnly/virtual
    // no-transport all fail closed. cmdSend reuses this same proof for its later
    // permission and pre-provider-effect revalidation, so no extra challenge or
    // timing window is introduced for host-proven minimal subprocesses.
    const hostProvenDirect = hostAttestation !== undefined
      && hostAttestation.sessionId === process.env.BOTMUX_SESSION_ID
      && hostAttestation.larkAppId === appId
      && hostAttestation.larkTransportEnabled === true;
    if (hasCredFile && !hostProvenDirect) {
      throw new DirectCredentialAttestationRequiredError(
        'botmux 无法确认当前 Bot 的传输配置：bots.json 不可读，且检测到遗留的 send-cred 凭据；'
        + '已拒绝使用旧凭据恢复飞书传输。请恢复 bots.json 可读性，或在当前读隔离会话内重试。',
      );
    }
    // No usable live registry and no cred file: preserve the minimal-process
    // no-op; there is no credential authority to register.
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
    larkAppSecret?: string;
    larkHosted?: boolean;
    clientAssertion?: import('../im/lark/client-assertion.js').LarkClientAssertionConfig;
    openApiBaseUrl?: string;
    brand?: string;
    apiOnly?: boolean;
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
  // no secret and no clientAssertion is still a no-op (nothing to register).
  if (!cred.larkAppSecret && !cred.clientAssertion && cred.apiOnly !== true) return;
  const hideLocalAddresses = resolveHideLocalAddresses(appId);
  const guestToolPolicy = resolveEffectiveGuestToolPolicy(appId);
  const showUsageQuota = resolveShowUsageQuota(appId);
  const costDisplay = resolveCostDisplay(appId);
  // Sandboxed sends cannot read bots.json: prefer the host-transported pricing
  // snapshot, else any registry pricing already loaded in this process.
  const pricing = parseBotPricingEnv(process.env.BOTMUX_CARD_PRICING)
    ?? resolveBotPricingOverrides(appId);
  registerBot({
    larkAppId: appId,
    larkAppSecret: cred.larkAppSecret ?? '',
    ...(cred.clientAssertion ? { clientAssertion: cred.clientAssertion } : {}),
    ...(cred.openApiBaseUrl ? { openApiBaseUrl: cred.openApiBaseUrl } : {}),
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
    costDisplay: costDisplay === DEFAULT_COST_DISPLAY ? undefined : costDisplay,
    ...(pricing ? { pricing } : {}),
    hideLocalAddresses: hideLocalAddresses || undefined,
    guestToolPolicy,
  });
}
