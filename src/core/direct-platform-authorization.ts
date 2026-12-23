import type { BotConfig } from '../bot-registry.js';
import { getBot } from '../bot-registry.js';
import type { DaemonSession } from './types.js';
import type { PlatformAuthorizationRequestArgs } from './platform-authorization-request.js';
import { readPlatformBinding } from '../platform/binding.js';
import {
  getCredentialRequestStatus,
} from '../platform/credential-request-client.js';
import type { TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import { personOf } from '../services/person-directory.js';
import { sendEphemeralCard, sendUserMessage, updateMessage } from '../im/lark/client.js';
import { buildPlatformAuthorizationCard } from '../im/lark/platform-authorization-card.js';
import { localeForBot } from '../i18n/index.js';
import { retryTransientTurnIdentity } from './turn-cli-identity.js';
import { recallProvenIdentityContent } from './cli-identity.js';
import { isLarkToolBound } from './lark-tool-binding.js';
import {
  activePlatformCredentialBindingKey,
  platformBindingUrlForTransport,
  resolvePlatformIdentity,
} from './platform-credential-source.js';
import { findActiveBySessionId } from './worker-pool.js';
import {
  platformAuthorizationContinuation,
  type AuthorizationCompletion,
} from './platform-authorization-continuation.js';

export interface DirectPlatformAuthorizationDeliveryOptions {
  ds: DaemonSession;
  botConfig: Pick<BotConfig, 'larkAppId' | 'larkTransport' | 'triggerUserAuth' | 'larkToolBinding'>;
  openId: string;
  /** Identity publication turn for the selected speaker. */
  turnId: string;
  /** Original attended CLI turn. Omit for schedule-creation prechecks. */
  continuationTurnId?: string;
  /** 仅供 /lark-tool-identity 的本人回合按需校验绑定的 Lark 身份。 */
  boundLarkOnDemand?: boolean;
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
  const authEpoch = options.boundLarkOnDemand === true ? readCliAuthEpoch(openId) : undefined;
  const initialUnionId = options.boundLarkOnDemand === true ? personOf(openId)?.unionId : undefined;
  const initialUnionEpoch = initialUnionId ? readCliAuthEpoch(initialUnionId) : undefined;
  const larkBindingEnabled = botConfig.larkToolBinding !== false;
  const authorizationRouteCurrent = () => {
    try {
      const live = getBot(ds.larkAppId).config;
      return live.larkAppId === botConfig.larkAppId
        && (authEpoch === undefined || (readCliAuthEpoch(openId) === authEpoch
          && (live.larkToolBinding !== false) === larkBindingEnabled))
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

  const deliver: NonNullable<PlatformAuthorizationRequestArgs['inPlaceDelivery']> = async request => {
    const autoContinue = !!continuationTurnId && !schedule && request.tools.length > 0;
    // 优先沿用最早的身份快照，不能把请求在途期间的跨应用撤权当成新基线。
    const unionId = options.boundLarkOnDemand === true
      ? initialUnionId ?? request.unionId ?? personOf(openId)?.unionId : undefined;
    const unionEpoch = initialUnionId ? initialUnionEpoch
      : unionId ? (request.unionId === unionId ? request.unionEpoch : undefined) ?? readCliAuthEpoch(unionId) : undefined;
    const unionConsistent = !initialUnionId || !request.unionId || request.unionId === initialUnionId;
    const requestCurrent = () => waitCurrent() && unionConsistent
      && (unionId === undefined || (unionEpoch !== undefined && readCliAuthEpoch(unionId) === unionEpoch));
    if (options.boundLarkOnDemand === true && !requestCurrent()) throw new Error('authorization context changed');
    const binding = readPlatformBinding();
    const machineName = binding?.name || binding?.machineId || 'this machine';
    let botName = ds.larkAppId;
    try { botName = getBot(ds.larkAppId).botName || botName; } catch { /* id remains a safe label */ }
    const uuid = `platform-authorization:${ds.session.sessionId}:${turnId}:${request.requestId}`;
    let delivery: { kind: 'ephemeral' | 'message'; messageId: string };
    const completeCard = async (completion: AuthorizationCompletion) => {
      const done = buildPlatformAuthorizationCard({ ...cardInput, completion }, locale);
      const beforeWrite = () => {
        if (!requestCurrent()) throw new Error('authorization wait superseded');
        // The controller rechecks liveness before deciding the outcome, but a
        // human turn / new CLI input / queued follow-up can land in the window
        // before the actual Lark write. For an uncertain/manual result the old
        // card must not be delivered after that intervention; a confirmed
        // submission stays truthful and keeps the weaker route fence.
        if (completion !== 'submitted'
          && (ds.lastHumanMessageAt !== humanAt || ds.lastCliInputTurnId !== lastInputAt
            || ds.pendingPrompt || ds.pendingFollowUps?.length || ds.pendingFollowUpTurnIds?.length)) {
          throw new Error('authorization wait superseded');
        }
      };
      if (delivery.kind === 'message') {
        try {
          await updateMessage(ds.larkAppId, delivery.messageId, done, { beforeWrite });
          return;
        } catch {
          // A withdrawn/expired ordinary card gets a short private completion
          // notice instead of leaving the person without any completion signal.
          // Reuse the rendered card body so an uncertain result keeps its
          // check-first wording rather than being downgraded to a generic success.
          let notice = locale === 'en' ? '✅ Platform authorization completed.' : '✅ 平台授权已完成。';
          try {
            const body = JSON.parse(done)?.elements?.[0]?.text?.content;
            if (typeof body === 'string' && body.trim()) notice = body;
          } catch { /* keep the generic notice */ }
          await sendUserMessage(ds.larkAppId, openId, notice,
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
      humanAt, lastInputAt, tools: request.tools,
      ...(options.boundLarkOnDemand === true ? { preserveWiderWait: true } : {}),
      isCurrent: requestCurrent,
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
      if (!requestCurrent()) throw new Error('authorization context changed');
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
  if (options.boundLarkOnDemand === true) {
    deliver.acceptsAuthority = (unionId, unionEpoch) => authorizationRouteCurrent()
      && (!initialUnionId || (unionId === initialUnionId && unionEpoch === initialUnionEpoch));
  }
  return deliver;
}

/** 自动续跑需要本轮的正向身份证据。手动卡和定时任务只展示平台的完成状态。 */
async function refreshPlatformAuthorizationIdentity(
  options: Pick<DirectPlatformAuthorizationDeliveryOptions,
    'ds' | 'botConfig' | 'openId' | 'turnId' | 'sessionDataDir' | 'boundLarkOnDemand'>,
  tools: readonly TriggerUserAuthTool[],
  requireUsableIdentity: boolean,
): Promise<boolean> {
  if (!tools.length) return false;
  if (!requireUsableIdentity) return true;
  // 绑定的 lark-cli 按调用取 grant，publishToolIdentity 不写 proven 快照。
  if (options.boundLarkOnDemand === true && tools.length === 1 && tools[0] === 'lark-cli') {
    const { botConfig, sessionDataDir, openId, turnId } = options;
    const { sessionId } = options.ds.session;
    if (isLarkToolBound(botConfig, sessionDataDir, sessionId)) {
      const grant = await resolvePlatformIdentity({ botConfig, tool: 'lark-cli', openId, sessionId, turnId });
      return grant.state === 'granted';
    }
  }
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
