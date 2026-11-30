import type { PendingAsk } from './ask-types.js';

export type AskOwnerBinding = Pick<PendingAsk,
  'larkAppId' | 'chatId' | 'rootMessageId' | 'sessionId' | 'originKind' | 'deliveryTarget' | 'nativeGatewayOrigin'>;

/** System approvals and private document questions retain their exact responder. */
export function allowsTaskOwnerAnswer(ask: AskOwnerBinding): boolean {
  return !ask.deliveryTarget && !ask.nativeGatewayOrigin
    && (ask.originKind === 'explicit' || ask.originKind === 'host_explicit');
}

/** Only host-certified creation evidence enables the ownerless bot-task fallback. */
export function hasBotOriginEvidence(session: {
  botOrigin?: true;
  creatorOpenId?: string;
  scheduledRun?: unknown;
  deferredScheduleRun?: unknown;
  messageListenerRun?: unknown;
}, isPeerBot: (creatorOpenId: string) => boolean): boolean {
  return session.botOrigin === true
    || (session.creatorOpenId !== undefined && isPeerBot(session.creatorOpenId))
    || session.scheduledRun !== undefined || session.deferredScheduleRun !== undefined
    || session.messageListenerRun !== undefined;
}

/** Resolve from the live host session, never the request body or another app's owner. */
export function createAskOwnerResolver(deps: {
  session: (sessionId: string) => {
    larkAppId: string; chatId: string; rootMessageId: string | null; ownerOpenId?: string; botOrigin?: boolean;
  } | undefined;
  /** Current permission owner of this app, used only for ownerless bot tasks. */
  botOwner: (appId: string) => string | undefined;
  canOperate: (appId: string, chatId: string, openId: string) => boolean;
  isPeerBot: (appId: string, openId: string) => boolean;
}): (ask: AskOwnerBinding) => string | undefined {
  return ask => {
    if (!allowsTaskOwnerAnswer(ask)) return undefined;
    const session = deps.session(ask.sessionId);
    if (!session || session.larkAppId !== ask.larkAppId || session.chatId !== ask.chatId
      || session.rootMessageId !== ask.rootMessageId) return undefined;
    const owner = session.ownerOpenId ?? (session.botOrigin === true ? deps.botOwner(ask.larkAppId) : undefined);
    return owner && !deps.isPeerBot(ask.larkAppId, owner)
      && deps.canOperate(ask.larkAppId, ask.chatId, owner) ? owner : undefined;
  };
}
