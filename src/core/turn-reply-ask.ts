import { config } from '../config.js';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { getBot, normalizeUsageDisplay } from '../bot-registry.js';
import { localeForBot } from '../i18n/index.js';
import { getAskSnapshot } from './ask-broker.js';
import type { AskCardShell, AskResult, CreateAskInput, PendingAsk } from './ask-types.js';
import { AskDispatchError, NATIVE_STANDALONE_ASK_ORIGIN, hasAskCardShell } from './ask-types.js';
import { isHookPermissionAskWithAutoApprove } from './ask-hook/types.js';
import type { DaemonSession } from './types.js';
import { patchReplyCardWithAuditRedaction, replyCardSandboxBlocked, replyFooterHomeAnchorForRecord, stripReplyFooterSessionNameForRecord } from './turn-reply-card.js';
import { TurnReplyCardStore, replyCardIsTerminal, replyCardTurnStartedAtMs, type TurnReplyCardTransport } from '../services/turn-reply-card.js';
import { buildTurnReplyCard, replyCardPresentation } from '../im/lark/turn-reply-card.js';
import { getSession } from '../services/session-store.js';
import { supportsTaskSummary } from '../services/task-progress-activity.js';
import { isBotTaskProgressEnabled, readRenderableSessionTaskProgress, replyCardPlanStart } from './task-progress-display.js';
import { askPresentation, type AskPresentation } from '../im/lark/ask-card-look.js';
import { MessageWithdrawnError, replyMessage, sendMessage, uploadFile } from '../im/lark/client.js';
import { isLarkOutboundCancelledError, isLarkTransportDisabledError } from '../im/lark/outbound-cancel.js';
import { patchPublishedGroupCard, readGroupContextAuthorOrigin } from '../services/group-context-publication.js';
import type { GroupContextDeliveryBinding } from '../services/group-context-delivery-store.js';

/** Ask presentations that hold nothing on the client between clicks: one click answers
 * (`quick`), or the answer is a chat reply (`text_reply`). */
const DRAFTLESS_PRESENTATIONS: ReadonlySet<AskPresentation> = new Set(['quick', 'text_reply']);

/** Only the authenticated, currently running turn can admit an inline Ask.
 * Only draftless asks are embedded: the reply card is re-PATCHed from server state on every
 * progress/phase/tool update, and Feishu replaces the whole card, so unsubmitted ticks and notes
 * of a form (choice or input) would be reset. Forms are sent as their own card instead.
 * Large choice sets retain standalone presentation without truncation.
 * A mention needs a new message: an inline Ask arrives by PATCH, which never notifies.
 * A caller-chosen card shell (title, colour, body, button row, timeout default) only exists on
 * the standalone card, so such an Ask is never embedded. */
export function replyCardAskTarget(
  ds: DaemonSession | undefined,
  input: Pick<CreateAskInput, 'sessionId' | 'larkAppId' | 'chatId' | 'rootMessageId' | 'questions' | 'mentionedOpenId' | 'originKind'
    | keyof AskCardShell> & { intoRootMessageId?: string },
  origin: { originTurnId?: unknown; originDispatchAttempt?: unknown },
): CreateAskInput['replyCardTarget'] {
  if (input.originKind === NATIVE_STANDALONE_ASK_ORIGIN) return undefined;
  // 显式 `--into` 指定了独立话题落点：强制独立确认卡，避免被 PATCH 进当前轮位于群顶层或其他话题的回复卡。
  if (input.intoRootMessageId) return undefined;
  // 含「以后本 Bot 自动允许」的权限确认卡在终态需要原地保留「关闭自动允许」按钮，
  // 不能嵌进会折叠进执行过程面板的回复卡，走独立确认卡。
  if (isHookPermissionAskWithAutoApprove(input)) return undefined;
  const sameAnchor = ds && ((ds.scope ?? ds.session.scope) === 'chat'
    ? input.rootMessageId === null || input.rootMessageId === ds.chatId
    : input.rootMessageId === ds.session.rootMessageId);
  if (!ds || typeof origin.originTurnId !== 'string' || origin.originTurnId !== ds.replyCardRunningTurnId
    || input.sessionId !== ds.session.sessionId || input.larkAppId !== ds.larkAppId || input.chatId !== ds.chatId
    || !sameAnchor
    || input.mentionedOpenId
    || hasAskCardShell(input)
    || input.questions[0]?.diff !== undefined // only the standalone Ask can display a patch
    || !DRAFTLESS_PRESENTATIONS.has(askPresentation(input))
    || input.questions.reduce((sum, q) => sum + q.options.length, 0) > 16
    || Buffer.byteLength(JSON.stringify(input.questions), 'utf8') > 3000) return undefined;
  if (replyCardSandboxBlocked(ds)) return undefined;
  const dispatchAttempt = typeof origin.originDispatchAttempt === 'number' ? origin.originDispatchAttempt : undefined;
  const target = { turnId: origin.originTurnId, dispatchAttempt };
  const record = new TurnReplyCardStore(config.session.dataDir).read({
    larkAppId: input.larkAppId, sessionId: input.sessionId, ...target,
  });
  if (!record || record.mode !== 'unified' || record.withdrawn || replyCardIsTerminal(record) || record.finalDelivered
    || (!record.messageId && record.nativeCot && !record.nativeCotReady)) return undefined;
  const groupContextAuthorOrigin = readGroupContextAuthorOrigin({
    appId: ds.larkAppId, chatId: ds.chatId, sessionId: ds.session.sessionId, turnId: target.turnId,
    nativeSessionId: ds.session.cliSessionId, workerGeneration: ds.session.workerGeneration,
    cliId: ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId,
  });
  return groupContextAuthorOrigin ? { ...target, groupContextAuthorOrigin } : target;
}

export function replyCardAskCanAct(ask: PendingAsk, messageId: string | undefined): boolean {
  if (!ask.replyCardTarget || !messageId) return false;
  const record = new TurnReplyCardStore(config.session.dataDir).read({
    larkAppId: ask.larkAppId, sessionId: ask.sessionId, ...ask.replyCardTarget,
  });
  return !!record && !record.withdrawn && record.messageId === messageId
    && (!replyCardIsTerminal(record) || record.disconnected === true)
    && record.asks?.some(entry => entry.ask.askId === ask.askId && entry.ask.nonce === ask.nonce) === true;
}

/** Classify the ask's target unified reply card state for settlement:
 *  - `'published'`: confirmed Feishu `messageId` exists
 *  - `'pending_create'`: no `messageId` yet, but an unresolved `pendingCreate`
 *    whose prior wire POST may have committed exists on disk
 *  - `'none'`: neither exists (e.g. rolled back on pre-wire cancel or never sent). */
export function replyCardAskSettlementState(ask: PendingAsk): 'published' | 'pending_create' | 'none' {
  if (!ask.replyCardTarget) return 'none';
  try {
    const store = new TurnReplyCardStore(config.session.dataDir);
    const key = { larkAppId: ask.larkAppId, sessionId: ask.sessionId, ...ask.replyCardTarget };
    const record = store.read(key);
    if (record?.messageId) return 'published';
    if (record?.pendingCreate) return 'pending_create';
    return 'none';
  } catch {
    return 'none';
  }
}

/** Settle a unified reply-card Ask ONLY if the card already has a confirmed
 *  `messageId` or an unresolved `pendingCreate` (checked under the store's
 *  write lock so a concurrent pre-wire cancellation rollback never creates a
 *  brand-new card). */
export async function settleReplyCardAsk(
  ask: PendingAsk,
  result: AskResult,
): Promise<string | undefined> {
  if (!ask.replyCardTarget) return undefined;
  const messageId = await publishReplyCardAsk(
    ask,
    result,
    false,
    false,
    undefined,
    undefined,
    { existingOnly: true },
  );
  return messageId || undefined;
}

/** Re-read broker state inside the same lock used by CLI/worker publishers.
 * Never return raw card JSON in a callback: it could overwrite a newer reply. */
export async function publishReplyCardAsk(
  ask: PendingAsk,
  result?: AskResult,
  confirmEmptyArmed = false,
  forcePatch = false,
  isLive?: () => boolean,
  signal?: AbortSignal,
  options?: { existingOnly?: boolean },
): Promise<string> {
  if (!ask.replyCardTarget) throw new Error('Missing reply-card Ask target');
  const store = new TurnReplyCardStore(config.session.dataDir);
  const key = { larkAppId: ask.larkAppId, sessionId: ask.sessionId, ...ask.replyCardTarget };
  let groupContextAuthorOrigin: GroupContextDeliveryBinding | undefined;
  let hasRegisteredBot = false;
  let expectedBotClient: unknown;
  let expectedBotUploadClient: unknown;
  try {
    const bot = getBot(ask.larkAppId);
    if (bot && (bot.client || bot.uploadClient)) {
      hasRegisteredBot = true;
      expectedBotClient = bot.client;
      expectedBotUploadClient = bot.uploadClient;
    }
  } catch { /* mock tests may not register a bot */ }
  const beforeEffect = () => {
    if (isLive && !isLive()) {
      throw new AskDispatchError('Ask no longer pending', false, { releasedBySettle: true });
    }
    if (signal?.aborted) {
      throw new AskDispatchError('Ask dispatch aborted', false, { releasedBySettle: true });
    }
    const record = store.read(key);
    const bot = getBot(ask.larkAppId);
    if (bot.config.apiOnly) {
      throw new AskDispatchError('Ask bot transport disabled', false);
    }
    if (!record || record.chatId !== ask.chatId) {
      throw new Error('Ask reply-card destination unavailable');
    }
    if (hasRegisteredBot && (bot.client !== expectedBotClient || bot.uploadClient !== expectedBotUploadClient)) {
      throw new AskDispatchError('Ask bot client replaced', false);
    }
  };
  let writeMayHaveCommitted = false;
  const markPossibleCommit = () => { writeMayHaveCommitted = true; };
  const isCancelError = (error: unknown): boolean =>
    (error instanceof AskDispatchError && (error.releasedBySettle || !error.retryable))
    || (isLive !== undefined && !isLive())
    || Boolean(signal?.aborted)
    || (error instanceof Error && error.name === 'AbortError')
    || isLarkOutboundCancelledError(error)
    || isLarkTransportDisabledError(error);
  const sleepAbortable = (ms: number): Promise<void> => new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const replyRoot = typeof ask.cardRootMessageId === 'string' && ask.cardRootMessageId.startsWith('om_')
    ? ask.cardRootMessageId
    : typeof ask.rootMessageId === 'string' && ask.rootMessageId.startsWith('om_')
      ? ask.rootMessageId
      : undefined;
  const initialRecord = store.read(key);
  if (!initialRecord) throw new Error('Ask reply-card destination unavailable');
  const footerHomeAnchor = replyFooterHomeAnchorForRecord(initialRecord);
  const deliveredTarget = replyRoot
    ? { mode: 'thread' as const, rootMessageId: replyRoot, chatId: ask.chatId }
    : { mode: 'plain' as const, chatId: ask.chatId };
  const transport: TurnReplyCardTransport = {
    forcePatch,
    beforeEffect,
    isPreWireCancellation: error => !writeMayHaveCommitted && isCancelError(error),
    deliveredTarget: () => deliveredTarget,
    send: (body, uuid) => {
      const safeBody = stripReplyFooterSessionNameForRecord(store.read(key), footerHomeAnchor, body, deliveredTarget);
      const opts = {
        beforeWrite: beforeEffect,
        onPossibleCommit: markPossibleCommit,
        ...(signal ? { signal } : {}),
        ...(groupContextAuthorOrigin ? { groupContextAuthorOrigin } : {}),
      };
      return replyRoot
        ? replyMessage(ask.larkAppId, replyRoot, safeBody, 'interactive', true, uuid, undefined, opts)
        : sendMessage(ask.larkAppId, ask.chatId, safeBody, 'interactive', uuid, undefined, opts);
    },
    patch: (messageId, body) => {
      const safeBody = stripReplyFooterSessionNameForRecord(store.read(key), footerHomeAnchor, body, deliveredTarget);
      return patchReplyCardWithAuditRedaction(ask.larkAppId, safeBody, `ask turn=${ask.replyCardTarget!.turnId.substring(0, 8)}`,
        card => patchPublishedGroupCard(
          ask.larkAppId,
          ask.chatId,
          messageId,
          card,
          replyRoot,
          groupContextAuthorOrigin,
          beforeEffect,
          { ...(signal ? { signal } : {}), onPossibleCommit: markPossibleCommit },
        ));
    },
    isWithdrawn: error => error instanceof MessageWithdrawnError,
    sendOverflow: async (text, uuid) => {
      const path = join(store.directory, `${store.id(key)}-reply.md`);
      atomicWriteFileSync(path, text, { mode: 0o600, followTargetSymlink: false });
      const fileKey = await uploadFile(ask.larkAppId, path, {
        beforeWrite: beforeEffect,
        ...(signal ? { signal } : {}),
      });
      beforeEffect();
      const content = JSON.stringify({ file_key: fileKey });
      const opts = {
        beforeWrite: beforeEffect,
        onPossibleCommit: markPossibleCommit,
        ...(signal ? { signal } : {}),
      };
      return replyRoot
        ? replyMessage(ask.larkAppId, replyRoot, content, 'file', true, uuid, undefined, opts)
        : sendMessage(ask.larkAppId, ask.chatId, content, 'file', uuid, undefined, opts);
    },
    render: record => {
      const cfg = getBot(ask.larkAppId).config;
      const sess = (() => { try { return getSession(record.sessionId); } catch { return undefined; } })();
      const cliId = sess?.cliLaunchSnapshot?.cliId ?? sess?.cliId ?? cfg.cliId;
      const hidden = sess?.hiddenThinkingTurns?.includes(record.turnId);
      const taskProgress = readRenderableSessionTaskProgress({
        larkAppId: ask.larkAppId,
        sessionId: record.sessionId,
        // This render rewrites the already-published Ask card, not the session's
        // current route. Keep the query on that exact destination after a transfer
        // or when the session row has disappeared.
        chatId: ask.chatId,
        rootMessageId: replyRoot,
        cliId,
        planSinceMs: replyCardPlanStart(cliId, record, hidden),
        turnStartedAtMs: replyCardTurnStartedAtMs(record),
        cliSessionId: sess?.cliSessionId,
        cwd: sess?.workingDir,
      });
      return buildTurnReplyCard(record, {
        ...replyCardPresentation(cfg, ask.chatId), locale: localeForBot(ask.larkAppId),
        // Ask publication has no live worker capability snapshot.
        canStop: cliId !== 'remote-runner' && replyCardPresentation(cfg, ask.chatId).canStop && cfg.codexRpcInput !== true,
        showLiveUsage: normalizeUsageDisplay(cfg) === 'streaming',
        codexSummary: supportsTaskSummary(cliId) && !hidden && isBotTaskProgressEnabled(ask.larkAppId),
        ...(taskProgress ? { taskProgress } : {}),
      });
    },
  };
  for (let attempt = 0; ; attempt++) {
    writeMayHaveCommitted = false;
    try {
      const delivered = await store.update(key, () => {
        const latest = getAskSnapshot(ask.askId) ?? ask;
        const record = store.read(key);
        // Only a new authored question carries native coverage. User answers,
        // toggles and recovered terminal cards remain independent revisions.
        groupContextAuthorOrigin = !latest.cardMessageId && !latest.settled && !latest.result && !result
          && !confirmEmptyArmed && !forcePatch && record && !record.finalCard && !replyCardIsTerminal(record)
          ? latest.replyCardTarget?.groupContextAuthorOrigin : undefined;
        return {
          kind: 'ask',
          entry: {
            ask: latest,
            result: latest.result ?? result,
            confirmEmptyArmed: confirmEmptyArmed && !!latest.selections?.every(keys => keys.length === 0),
          },
          ...(options?.existingOnly ? { existingOnly: true } : {}),
        };
      }, transport);
      if (options?.existingOnly && !delivered.delivered && !delivered.messageId) return '';
      if (!delivered.messageId) throw new Error('Ask reply card was not delivered');
      return delivered.messageId;
    } catch (error) {
      if (isCancelError(error)) {
        if ((isLive && !isLive()) || signal?.aborted) {
          throw new AskDispatchError('Ask no longer pending', false, {
            releasedBySettle: true,
            ...(writeMayHaveCommitted ? { mayHaveCommitted: true } : {}),
          });
        }
        throw error;
      }
      if (attempt >= 2 || store.read(key)?.withdrawn) throw error;
      await sleepAbortable(attempt === 0 ? 800 : 2000);
      if ((isLive && !isLive()) || signal?.aborted) {
        throw new AskDispatchError('Ask no longer pending', false, {
          releasedBySettle: true,
          ...(writeMayHaveCommitted ? { mayHaveCommitted: true } : {}),
        });
      }
    }
  }
}
