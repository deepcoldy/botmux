import { createHash } from 'node:crypto';
import { effectiveBotDisplayName, getBot, type BotConfig } from '../bot-registry.js';
import { localeForBot, t } from '../i18n/index.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import { hostedOAuthTransportFor } from '../utils/hosted-oauth-transport.js';
import { isUsableOpenId } from '../utils/open-id.js';
import { isNonHumanResourceSender } from '../utils/lark-sender.js';
import { RESOURCE_DOWNLOAD_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import { logger } from '../utils/logger.js';
import { requestUserAuthorization } from '../utils/user-token.js';
import { outOfRangeEscalation, type OutOfRangeContext } from './auth-link-escalation.js';
import { AuthLinkWriteCancelledError, type AuthLinkDelivery } from './auth-link-delivery.js';
import { botAppUserOAuthConfigured } from './lark-tool-platform-credential.js';
import { deliverUserAuthorizationCard } from './user-authorization-card.js';

export type ResourceDownloadAuthorizationKind = 'attachment' | 'audio';
export type ResourceDownloadAuthorizationStatus = 'delivered' | 'throttled' | 'cancelled' | 'unavailable';

export interface ResourceDownloadAuthorizationInput {
  appId: string;
  senderOpenId?: string;
  /** Raw Lark sender_type; any non-user value is rejected as a human OAuth target. */
  senderType?: string;
  /** Positive bot classification, including known peer bots mislabeled as user. */
  senderIsBot?: boolean;
  /** Platform-stamped app id, used as a defense-in-depth bot signal. */
  senderAppId?: string;
  chatId: string;
  privateChat: boolean;
  kind: ResourceDownloadAuthorizationKind;
  /** Triggering message / topic anchors for the admin notice. */
  messageId?: string;
  rootMessageId?: string;
  threadId?: string;
  replyText: (text: string) => Promise<unknown>;
  replyCard: (cardJson: string, beforeWrite: () => void | Promise<void>) => Promise<string>;
  isCurrent?: () => boolean;
}

interface AuthorizationClaim {
  at: number;
  settled: boolean;
  inFlight: Promise<ResourceDownloadAuthorizationStatus>;
}

const RESEND_MS = 3 * 60_000;
const recent = new Map<string, AuthorizationClaim>();
const DELIVERED = new Set<AuthLinkDelivery>(['inline', 'dm', 'ephemeral', 'platform_dm']);

function clearClaim(key: string, claim: AuthorizationClaim): void {
  if (recent.get(key) === claim) recent.delete(key);
}

function oauthAuthoritySnapshot(cfg: BotConfig): Record<string, unknown> {
  return {
    appId: cfg.larkAppId,
    brand: normalizeBrand(cfg.brand),
    appSecret: cfg.larkAppSecret,
    openApiBaseUrl: cfg.openApiBaseUrl ?? null,
    clientAssertion: JSON.stringify(cfg.clientAssertion ?? null),
    larkTransport: JSON.stringify(cfg.larkTransport ?? { mode: 'direct' }),
  };
}

function sameOAuthAuthority(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function oauthAuthorityFingerprint(authority: Record<string, unknown>): string {
  // The map key must separate credential generations without retaining secrets
  // or client-assertion private material in an additional long-lived structure.
  return createHash('sha256').update(JSON.stringify(authority)).digest('hex');
}

/**
 * Issue the sender a grant to THIS bot application and deliver it privately.
 *
 * Resource downloads resolve user-token-<appId>-<openId>.json directly. The
 * central lark-cli credential policy and askPlatformToAuthorize deliberately do
 * not participate: a platform grant belongs to another application and would
 * never be read by downloadMessageResource. outOfRangeEscalation is only a
 * delivery relay and does not change the OAuth issuer.
 */
export async function offerResourceDownloadAuthorization(
  input: ResourceDownloadAuthorizationInput,
): Promise<ResourceDownloadAuthorizationStatus> {
  // Defense in depth: resource OAuth belongs to a human. A bot/app open_id is
  // app-scoped to the sender's application and cannot be authorized against
  // this receiver app; issuing a card here only creates an out-of-range loop.
  let selfBotOpenId: string | undefined;
  try {
    selfBotOpenId = getBot(input.appId).botOpenId;
  } catch {
    // Unregistered app falls back to caller-provided classification below.
  }
  if (isNonHumanResourceSender({ ...input, selfBotOpenId })) return 'cancelled';
  if (!isUsableOpenId(input.senderOpenId)) return 'unavailable';
  const senderOpenId = input.senderOpenId;
  let bot: ReturnType<typeof getBot>;
  let authority: Record<string, unknown>;
  let hostedOAuthAuthority = hostedOAuthTransportFor(input.appId);
  try {
    bot = getBot(input.appId);
    if (bot.config.larkAppId !== input.appId || !botAppUserOAuthConfigured(bot.config)) return 'unavailable';
    authority = oauthAuthoritySnapshot(bot.config);
  } catch {
    return 'unavailable';
  }

  const key = JSON.stringify([input.appId, senderOpenId, oauthAuthorityFingerprint(authority)]);
  const isCurrent = () => {
    try {
      if (input.isCurrent?.() === false) return false;
      const live = getBot(input.appId).config;
      return sameOAuthAuthority(authority, oauthAuthoritySnapshot(live))
        && hostedOAuthTransportFor(input.appId) === hostedOAuthAuthority;
    } catch { return false; }
  };
  let cancelledJoinRetries = 0;
  while (true) {
    const now = Date.now();
    for (const [candidateKey, claim] of recent) {
      if (claim.settled && now - claim.at >= RESEND_MS) recent.delete(candidateKey);
    }
    const existing = recent.get(key);
    if (!existing) break;
    const result = await existing.inFlight;
    // Cancellation belongs to the first turn, not to a concurrent newer turn.
    // Once the old claim has cleared, one still-current joiner may issue its own
    // grant. The single retry budget also covers a fresh claim installed by a
    // competing joiner, without unbounded recursion or a cancellation loop.
    if (result === 'cancelled' && cancelledJoinRetries === 0
      && isCurrent() && recent.get(key) !== existing) {
      cancelledJoinRetries += 1;
      continue;
    }
    return result === 'delivered' ? 'throttled' : result;
  }

  const claim = { at: Date.now(), settled: false } as AuthorizationClaim;
  recent.set(key, claim);
  const run = async (): Promise<ResourceDownloadAuthorizationStatus> => {
    const cfg = bot.config;
    const locale = localeForBot(input.appId);
    let authorization: Awaited<ReturnType<typeof requestUserAuthorization>>;
    try {
      if (!isCurrent()) {
        clearClaim(key, claim);
        return 'cancelled';
      }
      syncHostedOAuthTransport(cfg);
      hostedOAuthAuthority = hostedOAuthTransportFor(input.appId);
      if (!isCurrent()) {
        clearClaim(key, claim);
        return 'cancelled';
      }
      authorization = await requestUserAuthorization(
        cfg.larkAppId,
        cfg.larkAppSecret,
        normalizeBrand(cfg.brand),
        [...RESOURCE_DOWNLOAD_OAUTH_SCOPES],
        senderOpenId,
        isCurrent,
        cfg.openApiBaseUrl,
        cfg.clientAssertion,
      );
    } catch {
      // No provider write has been accepted by the delivery layer. A failed or
      // cancelled issuance must not silence the user's next explicit retry.
      clearClaim(key, claim);
      return isCurrent() ? 'unavailable' : 'cancelled';
    }

    try {
      const result = await deliverUserAuthorizationCard({
        appId: cfg.larkAppId,
        botName: effectiveBotDisplayName(bot),
        openId: senderOpenId,
        locale,
        notice: t(input.kind === 'audio'
          ? 'daemon.audio_download_auth_notice'
          : 'daemon.download_auth_notice', undefined, locale),
        successDetail: t('daemon.download_auth_success', undefined, locale),
        privateChat: input.privateChat,
        authorization,
        chatId: input.chatId,
        replyText: input.replyText,
        replyCard: async (card, beforeWrite) => {
          const messageId = await input.replyCard(card, beforeWrite);
          // sessionReply uses '' for suppressed/no-transport sessions. Treating
          // that as inline success would skip the DM fallback and the watcher.
          if (!messageId) throw new Error('authorization card returned no message id');
          return messageId;
        },
        outOfRange: () => outOfRangeEscalation(cfg.larkAppId, senderOpenId, isCurrent, {
          chatId: input.chatId,
          chatType: input.privateChat ? 'p2p' : 'group',
          ...(input.messageId ? { messageId: input.messageId } : {}),
          ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
          ...(input.threadId ? { threadId: input.threadId } : {}),
          reason: input.kind === 'audio' ? 'resource_audio' : 'resource_attachment',
          scopes: RESOURCE_DOWNLOAD_OAUTH_SCOPES,
        } satisfies OutOfRangeContext),
        isCurrent,
        beforeWrite: () => {
          if (!isCurrent()) throw new AuthLinkWriteCancelledError();
        },
      });
      if (DELIVERED.has(result.delivery)) return 'delivered';
      if (result.delivery === 'dm_failed') {
        // A response lost after provider acceptance is indistinguishable from a
        // refusal before any write. Keep the short claim rather than duplicate a
        // potentially live grant/card; the next window can retry.
        return 'unavailable';
      }
      if (result.delivery === 'cancelled_before_write') {
        clearClaim(key, claim);
        return 'cancelled';
      }
      clearClaim(key, claim);
      return 'unavailable';
    } catch (error) {
      if (!isCurrent()) {
        clearClaim(key, claim);
        return 'cancelled';
      }
      // Delivery throws are uncommon because its send primitives are classified
      // internally. If one escapes, a provider write may already have happened;
      // retain the claim for the same uncertain-outcome reason as dm_failed.
      logger.warn(`[resource-auth] authorization card delivery failed for ${input.appId}: ${error instanceof Error ? error.name : 'unknown'}`);
      return 'unavailable';
    }
  };
  claim.inFlight = run().catch(() => {
    // The only code outside the narrower guards runs before OAuth issuance.
    // Convert it to the caller's legacy-fallback result instead of leaking a
    // rejected promise through an otherwise non-throwing notification API.
    clearClaim(key, claim);
    return isCurrent() ? 'unavailable' : 'cancelled';
  });
  claim.inFlight.then(() => {
    // The resend window starts when the retained outcome becomes known, not
    // when a potentially long issuer/delivery wait began. Cleared claims are no
    // longer reachable; delivered and uncertain dm_failed claims both need the
    // full post-settlement window.
    claim.at = Date.now();
    claim.settled = true;
  });
  return claim.inFlight;
}

/** Test isolation only: forget throttle windows and share no in-flight calls. */
export function __testOnly_resetResourceDownloadAuthorization(): void {
  recent.clear();
}
