import type { BotConfig } from '../bot-registry.js';
import { getBot } from '../bot-registry.js';
import type { DaemonSession } from './types.js';
import type { PlatformAuthorizationRequestArgs } from './platform-authorization-request.js';
import { readPlatformBinding } from '../platform/binding.js';
import {
  getCredentialRequestStatus,
} from '../platform/credential-request-client.js';
import type { TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import { sendEphemeralCard, sendUserMessage, updateMessage } from '../im/lark/client.js';
import { buildPlatformAuthorizationCard } from '../im/lark/platform-authorization-card.js';
import { localeForBot } from '../i18n/index.js';
import { retryTransientTurnIdentity } from './turn-cli-identity.js';
import { recallProvenIdentityContent } from './cli-identity.js';
import {
  activePlatformCredentialBindingKey,
  platformBindingUrlForTransport,
} from './platform-credential-source.js';
import { findActiveBySessionId } from './worker-pool.js';
import {
  platformAuthorizationContinuation,
  type AuthorizationCompletion,
} from './platform-authorization-continuation.js';

export interface DirectPlatformAuthorizationDeliveryOptions {
  ds: DaemonSession;
  botConfig: Pick<BotConfig, 'larkAppId' | 'larkTransport' | 'triggerUserAuth'>;
  openId: string;
  /** Identity publication turn for the selected speaker. */
  turnId: string;
  /** Original attended CLI turn. Omit for schedule-creation prechecks. */
  continuationTurnId?: string;
  sessionDataDir: string;
  isCurrent?: () => boolean;
  schedule?: boolean;
  /** Test seams; production uses the process singleton and machine-auth client. */
  continuation?: typeof platformAuthorizationContinuation;
  getStatus?: typeof getCredentialRequestStatus;
}

/** Build the optional direct-Bot delivery callback. Hosted Bots deliberately
 * return undefined and keep their existing HostedConsent/platform card route. */
export function directPlatformAuthorizationDelivery(
  options: DirectPlatformAuthorizationDeliveryOptions,
): PlatformAuthorizationRequestArgs['inPlaceDelivery'] {
  const { ds, botConfig, openId, turnId, continuationTurnId, schedule } = options;
  if (botConfig.larkTransport?.mode === 'hosted' || !ds.chatId || !openId) return undefined;
  const locale = localeForBot(ds.larkAppId);
  const continuation = options.continuation ?? platformAuthorizationContinuation;
  const getStatus = options.getStatus ?? getCredentialRequestStatus;
  const worker = ds.worker;
  const generation = ds.workerGeneration;
  const humanAt = ds.lastHumanMessageAt;
  const lastInputAt = ds.lastCliInputTurnId;
  const selectedPlatformUrl = platformBindingUrlForTransport(botConfig.larkTransport);
  const bindingKey = activePlatformCredentialBindingKey(selectedPlatformUrl);
  const policyKey = JSON.stringify(botConfig.triggerUserAuth ?? null);
  const authorizationRouteCurrent = () => {
    try {
      const live = getBot(ds.larkAppId).config;
      return live.larkAppId === botConfig.larkAppId
        && JSON.stringify(live.triggerUserAuth ?? null) === policyKey
        && activePlatformCredentialBindingKey(platformBindingUrlForTransport(live.larkTransport)) === bindingKey;
    } catch { return false; }
  };
  // This post-registration fence intentionally does NOT require managedTurnOrigin
  // to remain present: the original CLI turn must be allowed to finish before its
  // continuation can be admitted. Live credential policy/binding and replacement
  // session/worker fences remain in force for every poll and dispatch attempt.
  const waitCurrent = () => {
    const live = findActiveBySessionId(ds.session.sessionId);
    return live === ds && ds.session.status === 'active' && ds.worker === worker
      && ds.workerGeneration === generation && !!worker && !worker.killed && worker.connected !== false
      && authorizationRouteCurrent();
  };
  const beforeInitialWrite = () => {
    if (options.isCurrent?.() === false || !waitCurrent()
      || ds.lastHumanMessageAt !== humanAt || ds.lastCliInputTurnId !== lastInputAt) {
      throw new Error('authorization context changed');
    }
  };

  return async request => {
    const autoContinue = !!continuationTurnId && !schedule;
    const binding = readPlatformBinding();
    const machineName = binding?.name || binding?.machineId || 'this machine';
    let botName = ds.larkAppId;
    try { botName = getBot(ds.larkAppId).botName || botName; } catch { /* id remains a safe label */ }
    const uuid = `platform-authorization:${ds.session.sessionId}:${turnId}:${request.requestId}`;
    let delivery: { kind: 'ephemeral' | 'message'; messageId: string };
    const completeCard = async (completion: AuthorizationCompletion) => {
      const done = buildPlatformAuthorizationCard({ ...cardInput, completion }, locale);
      const beforeWrite = () => { if (!waitCurrent()) throw new Error('authorization wait superseded'); };
      if (delivery.kind === 'message') {
        try {
          await updateMessage(ds.larkAppId, delivery.messageId, done, { beforeWrite });
          return;
        } catch {
          // A withdrawn/expired ordinary card gets a short private completion
          // notice instead of leaving the person without any completion signal.
          await sendUserMessage(ds.larkAppId, openId,
            locale === 'en' ? '✅ Platform authorization completed.' : '✅ 平台授权已完成。',
            'text', `${uuid}:done`, undefined, { beforeWrite });
          return;
        }
      }
      // Legacy ephemeral cards cannot be PATCHed. Send a second, requester-only
      // completion card; its builder omits the authorization URL and button.
      await sendEphemeralCard(ds.larkAppId, ds.chatId, openId, done, { beforeWrite });
    };
    // Register before rendering so a rejected redelivery gets a manual card.
    // Polling stays held until a card write succeeds; failure rolls back only
    // this delivery's registration on the process-wide shared controller.
    const registration = {
      ds, openId, turnId: continuationTurnId ?? turnId, requestId: request.requestId,
      humanAt, lastInputAt, isCurrent: waitCurrent,
      status: () => getStatus(request.requestId),
      refresh: () => refreshPlatformAuthorizationIdentity(options, request.tools, autoContinue),
      completeCard,
      autoContinue,
      deferStart: true,
    };
    const registered = continuation.register(registration);
    // autoContinue is gated on registration: a rejected redelivery renders the
    // direct manual hint. The initial card intentionally uses the cautious
    // pending wording rather than promising a restart (the write can still be
    // in flight when the wait is superseded); the completion card confirms
    // continuation only after worker submission.
    const cardInput = {
      services: request.tools, botName, machineName,
      authorizeUrl: request.authorizeUrl, schedule,
      autoContinue: autoContinue && registered,
    };
    const card = buildPlatformAuthorizationCard(cardInput, locale);
    const beforeCardWrite = () => {
      beforeInitialWrite();
      if (registered && !continuation.registrationCurrent(registration)) {
        throw new Error('authorization registration changed before card write');
      }
    };
    let started = false;
    try {
      if (ds.chatType === 'p2p') {
        const messageId = await sendUserMessage(ds.larkAppId, openId, card, 'interactive', uuid, undefined, {
          beforeWrite: beforeCardWrite,
        });
        delivery = { kind: 'message', messageId };
      } else {
        const messageId = await sendEphemeralCard(ds.larkAppId, ds.chatId, openId, card, {
          beforeWrite: beforeCardWrite,
        });
        if (!messageId) throw new Error('ephemeral card returned no message id');
        delivery = { kind: 'ephemeral', messageId };
      }
      started = registered ? continuation.start(registration) : false;
    } catch (error) {
      continuation.cancel(registration);
      throw error;
    }
    return { autoContinue: cardInput.autoContinue && started };
  };
}

/** Force the existing transient-refusal path to reacquire short-lived grants.
 * Attended continuation requires positive per-turn identity evidence: the retry
 * helper deliberately never throws, so a normal return alone proves nothing.
 * Schedule/manual cards only render the platform's ready verdict and do not
 * claim that credentials were installed into a blocked turn. */
async function refreshPlatformAuthorizationIdentity(
  options: Pick<DirectPlatformAuthorizationDeliveryOptions,
    'ds' | 'botConfig' | 'openId' | 'turnId' | 'sessionDataDir'>,
  tools: readonly TriggerUserAuthTool[],
  requireUsableIdentity: boolean,
): Promise<boolean> {
  if (!requireUsableIdentity) return true;
  for (const tool of tools) {
    await retryTransientTurnIdentity({
      sessionDataDir: options.sessionDataDir,
      sessionId: options.ds.session.sessionId,
      turnId: options.turnId,
      tool,
      botConfig: options.botConfig as BotConfig,
      force: true,
      currentPolicy: () => {
        try { return getBot(options.ds.larkAppId).config.triggerUserAuth; }
        catch { return undefined; }
      },
    });
    const current = recallProvenIdentityContent(
      options.sessionDataDir, options.ds.session.sessionId, options.turnId, tool,
    );
    if (!current?.includes("BOTMUX_IDENTITY_MODE='user'")) return false;
  }
  return true;
}
