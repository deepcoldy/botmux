import { checkAskFormValues, hasAskForm, type AskFormProblem } from '../../core/ask-form.js';
import { buildDiffCard, parseUnifiedDiff } from './md-card.js';
import { capChars } from './ask-option-descriptions.js';
import { ASK_FORM_CANCEL_ACTION, readDropdownFormButton, renderAskFormBody } from './ask-form-elements.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AskCardDispatcher,
  AskClickOutcome,
  AskResult,
  PendingAsk,
} from '../../core/ask-types.js';
import { AskDispatchError, hasAskCardShell, isNativeAsyncAskOrigin } from '../../core/ask-types.js';
import { applyAskForm, cancelAskForm, getAskSnapshot, isPermissionAskOriginCurrent, submitAsk, submitAskChoices, submitAskForm, toggleAsk, tryResolveAsk } from '../../core/ask-broker.js';
import { sanitizeAskAnswererLabel } from '../../core/ask-args.js';
import { askChoiceProblem } from '../../core/ask-choice.js';
import { logger } from '../../utils/logger.js';
import { t, localeForBot, type Locale } from '../../i18n/index.js';
import {
  ASK_CARD_ELEMENT_LIMIT, ASK_DENSITIES, askCardConfig, askLocalizedFooter, askPresentation, askReplyHint, buildAskChoiceBody, buildAskListBody,
  buildAskSettledBody, countCardElements, deadlineLine, escapeAnswerText, escapeQuestion, larkCardText, markdownNode, pendingHeader, plainText, settledHeader, submittedByLine,
  askActorName, askActorText, askRowLayoutApplies, shellPendingFooterLine, shellSettledFooterLine,
  type AskDensity, type LarkLocalizedText,
} from './ask-card-look.js';
import { formValueTypes, parseAskChoiceFormValue } from './ask-choice-form.js';
import { getBot } from '../../bot-registry.js';
import { replyMessage, sendMessage, sendUserMessage, updateMessage, uploadFile } from './client.js';
import {
  isLarkOutboundCancelledError,
  isLarkTransportDisabledError,
  wireRejectionMayHaveCommitted,
} from './outbound-cancel.js';
import { getLarkGatePriorAttemptErrors, TRANSIENT_LARK_CODES } from './api-gate.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from './turn-reply-card-size.js';
import { larkCodeFromMessage, structuredLarkCode } from './lark-errors.js';
import { requestGrantForAskClicker } from './ask-grant-request.js';
import { getIdentity } from './identity-cache.js';
import { isBotAdmin } from './grant-owner.js';
import { publishReplyCardAsk, replyCardAskCanAct, replyCardAskSettlementState, settleReplyCardAsk } from '../../core/turn-reply-ask.js';
import {
  isHookPermissionAsk,
  isPermissionApprovalAsk,
  PERMISSION_ALLOW_ALWAYS_KEY,
  permissionAnswerAllowsAlways,
} from '../../core/ask-hook/types.js';
import {
  setBotAutoApprovePermissionRequests,
  type PermissionAutoApproveWriteResult,
} from '../../services/permission-auto-approve-store.js';
import { BoundedMap } from '../../utils/bounded-map.js';

/** 旧单选即答动作（保留兼容旧卡片回调；Task 5 新增 ask_submit 路径）。 */
export const ASK_SELECT_ACTION = 'ask_select';

/** 新多问 Submit 动作（form 内提交按钮携带此 action）。 */
export const ASK_SUBMIT_ACTION = 'ask_submit';

/** 旧 Card 1.0 的累积勾选动作；输入表单使用独立 Card 2.0 提交。 */
export const ASK_TOGGLE_ACTION = 'ask_toggle';
export const ASK_FORM_ACTION = 'ask_form_submit';

/** One submit for a whole checker form: every checker (`opt_<i>_<j>`) and own-answer input
 *  (`custom_<i>`) arrives in `form_value`. A new action name, so a daemon that predates it
 *  ignores the click instead of reading it as an older submit. */
export const ASK_CHOICE_SUBMIT_ACTION = 'ask_choice_submit';

/** Stateless card action on a settled permission card to turn off per-bot
 *  `autoApprovePermissionRequests` (binds `lark_app_id`; survives daemon restarts). */
export const PERMISSION_AUTO_APPROVE_DISABLE_ACTION = 'permission_auto_approve_disable';

import { parseAskCustomFields, supportsAskCustomInput } from '../../core/ask-custom-input.js';
import { permissionAskSettleStatus } from './ask-permission-status.js';

/** Worst-case placeholder for ask dispatchUuid (ask- + 40 hex = 44 chars,
 * ask-persist-store.ts dispatchUuidForAsk). Used when an ask lacks a real
 * dispatchUuid so the byte budget still reflects the wire payload. */
const ASK_DISPATCH_UUID_WORST_CASE = 'ask-'.padEnd(44, '0');

export interface AskCardActionData {
  context?: { open_message_id?: string };
  open_message_id?: string;
  operator?: { open_id?: string };
  action?: {
    name?: string;
    value?: Record<string, unknown>;
    form_value?: Record<string, unknown>;
  };
}

export interface AskCardDispatcherDeps {
  sendMessage?: typeof sendMessage;
  sendUserMessage?: typeof sendUserMessage;
  replyMessage?: typeof replyMessage;
  updateMessage?: typeof updateMessage;
  uploadFile?: typeof uploadFile;
}

/** Card message IDs whose 「关闭自动允许」 button was already processed; prevents a
 *  queued async `onSettle` PATCH from overwriting the grey "已关闭自动允许" card back
 *  to the green "已开启 + 关闭自动允许" card. */
const disabledPermissionCards = new BoundedMap<string, number>(256);

/** 点击处理的可注入依赖（供单测替换授权卡、管理员校验与持久化写入）。 */
export interface AskCardActionDeps {
  requestGrant?: typeof requestGrantForAskClicker;
  larkAppId?: string;
  isBotAdmin?: (larkAppId: string, openId: string | undefined) => boolean;
  /** Optional display-name lookup for the designated responder in unauthorized-click toasts.
   *  Defaults to the local identity cache (`getIdentity(larkAppId, openId)?.name`). */
  resolveAnswererName?: (larkAppId: string, openId: string) => string | undefined;
  setAutoApprovePermissionRequests?: (
    larkAppId: string,
    enabled: boolean,
    options?: { expectedEpoch?: number },
  ) => Promise<PermissionAutoApproveWriteResult>;
}

export function createLarkAskCardDispatcher(
  deps: AskCardDispatcherDeps = {},
): AskCardDispatcher {
  const send = deps.sendMessage ?? sendMessage;
  const sendUser = deps.sendUserMessage ?? sendUserMessage;
  const reply = deps.replyMessage ?? replyMessage;
  const update = deps.updateMessage ?? updateMessage;
  // 惰性取用：只有超预算的卡才需要上传附件。
  const upload: typeof uploadFile = (...args) => (deps.uploadFile ?? uploadFile)(...args);
  type UncertainStandaloneCard = {
    uuid: string;
    replyRoot?: string;
    canReplyToRoot: boolean;
    deliveryTarget?: PendingAsk['deliveryTarget'];
    hasRegisteredBot: boolean;
    expectedBotClient: unknown;
    expectedBotUploadClient: unknown;
    createdAt: number;
    reconciling?: boolean;
  };
  const uncertainStandaloneCards = new BoundedMap<string, UncertainStandaloneCard>(512);
  const settledStandaloneAsks = new BoundedMap<string, true>(512);
  const UNCERTAIN_STANDALONE_CARD_TTL_MS = 10 * 60_000;

  const resolveReplyRoot = (a: PendingAsk): string | undefined =>
    typeof a.cardRootMessageId === 'string' && a.cardRootMessageId.startsWith('om_')
      ? a.cardRootMessageId
      : typeof a.rootMessageId === 'string' && a.rootMessageId.startsWith('om_')
        ? a.rootMessageId
        : undefined;

  // Deliver the full question + diff attachment to the same recipient/thread as
  // the card. The attachment uuid is derived from the stable dispatchUuid, so a
  // retry or a settle-time make-up send is idempotent (Feishu dedupes the uuid).
  const deliverFullAttachment = async (
    a: PendingAsk,
    beforeDeliver?: () => void,
    attachBeforeWrite = false,
    signal?: AbortSignal,
  ): Promise<void> => {
    const replyRoot = resolveReplyRoot(a);
    const canReplyToRoot = !a.deliveryTarget && replyRoot !== undefined;
    const uploadAttachment: typeof uploadFile = attachBeforeWrite && beforeDeliver
      ? (appId, source, opts) => upload(appId, source, {
          ...opts,
          beforeWrite: beforeDeliver,
          ...(signal ? { signal } : {}),
        })
      : upload;
    await sendPromptAttachment(a, uploadAttachment, (content, fileUuid) => {
      beforeDeliver?.();
      if (attachBeforeWrite && beforeDeliver) {
        return canReplyToRoot
          ? reply(a.larkAppId, replyRoot!, content, 'file', true, fileUuid, undefined, {
              beforeWrite: beforeDeliver,
              ...(signal ? { signal } : {}),
            })
          : a.deliveryTarget
            ? sendUser(
                a.larkAppId,
                a.deliveryTarget.openId,
                content,
                'file',
                fileUuid,
                undefined,
                { beforeWrite: beforeDeliver, ...(signal ? { signal } : {}) },
              )
            : send(a.larkAppId, a.chatId, content, 'file', fileUuid, undefined, {
                beforeWrite: beforeDeliver,
                ...(signal ? { signal } : {}),
              });
      }
      return canReplyToRoot
        ? reply(a.larkAppId, replyRoot!, content, 'file', true, fileUuid)
        : a.deliveryTarget
          ? sendUser(a.larkAppId, a.deliveryTarget.openId, content, 'file', fileUuid)
          : send(a.larkAppId, a.chatId, content, 'file', fileUuid);
    });
  };

  return {
    async send(ask, isLive, signal) {
      if (ask.chatId.startsWith('doc:') && !ask.deliveryTarget) {
        throw new AskDispatchError('Confirmation card cannot be delivered: document session has no verified recipient', false);
      }
      if (ask.deliveryTarget && (!ask.deliveryTarget.openId.startsWith('ou_')
        || ask.deliveryTarget.openId !== ask.answererOpenId)) {
        throw new AskDispatchError('Confirmation card cannot be delivered: invalid document author', false);
      }
      if (ask.literalPrompt && (ask.replyCardTarget || ask.questions.some(q => q.input || q.inputMode))) {
        throw new AskDispatchError('Exact-intent confirmation requires a standalone choice card', false);
      }
      if (ask.replyCardTarget) {
        try { return { messageId: await publishReplyCardAsk(ask, undefined, false, false, isLive, signal) }; }
        catch (err) {
          if (err instanceof AskDispatchError) throw err;
          if (isLive && !isLive()) throw new AskDispatchError('Ask no longer pending', false, { releasedBySettle: true });
          const { retryable, detail } = classifyAskDispatchError(err);
          throw new AskDispatchError(detail, retryable);
        }
      }
      const { json: cardJson, promptTruncated, descriptionsTruncated, diffTruncated, fits } = renderAskCard(ask);
      // Authoritative dead-card guard: a click-only ask (thread text is rejected)
      // must ship with real answer controls. At the size limit the renderer falls
      // back to a markdown-only list; sending that would leave a card nobody can
      // answer. Check the ACTUAL rendered card here (not a synthetic pre-render —
      // the wire budget depends on chat id / uuid / mention / envelope and flips
      // borderline cases). Throw before any attachment or send so no dead card is
      // posted; the broker invalidates the ask and the CLI reports the reason.
      if (ask.allowTextReply === false && !askCardBodyHasControls(cardJson)) {
        throw new AskDispatchError(
          'this click-only confirmation is too large to render clickable options; reduce the questions/options or allow text replies (remove --no-text-reply)',
          false,
          { code: CLICK_ONLY_CARD_NOT_INTERACTIVE },
        );
      }
      // The empty-submit confirm arms a DIFFERENT card variant (extra red
      // confirm button + warning). Adding those elements can push a borderline
      // card into the control-free list even though the initial card has controls.
      // For all-multiSelect asks the broker can reach needs_empty_confirm, so
      // verify that variant too before sending; otherwise the first empty submit
      // would synchronously replace the working card with a dead one.
      if (ask.allowTextReply === false && emptyConfirmArmedReachable(ask)) {
        const armedJson = renderAskCard(ask, undefined, { confirmEmptyArmed: true }).json;
        if (!askCardBodyHasControls(armedJson)) {
          throw new AskDispatchError(
            'this click-only confirmation is too large to render the empty-submit confirm controls; reduce the questions/options or allow text replies (remove --no-text-reply)',
            false,
            { code: CLICK_ONLY_CARD_NOT_INTERACTIVE },
          );
        }
      }
      if (ask.literalPrompt && (promptTruncated || descriptionsTruncated || !fits)) {
        throw new AskDispatchError('Exact-intent confirmation cannot be shortened', false);
      }
      // botmux 把 chat-scope session 的 routing anchor 也叫 rootMessageId,
      // 但在 chat-scope 下它实际是 chat_id (oc_...) 而非 message_id (om_...).
      // 飞书 /messages/{id}/reply 只接受 om_ — 用 oc_ 会 400 invalid message_id.
      // 所以这里要按前缀判断是否真的能 reply.
      const replyRoot = typeof ask.cardRootMessageId === 'string' && ask.cardRootMessageId.startsWith('om_')
        ? ask.cardRootMessageId
        : typeof ask.rootMessageId === 'string' && ask.rootMessageId.startsWith('om_')
          ? ask.rootMessageId
          : undefined;
      const canReplyToRoot = !ask.deliveryTarget && replyRoot !== undefined;
      // Pass the ask's stable dispatchUuid as the Feishu message uuid so a
      // re-send after a daemon restart (restart-resume) dedupes server-side and
      // returns the ORIGINAL message_id instead of posting a second card.
      const uuid = ask.dispatchUuid;
      const review = ask.questions[0]?.diff !== undefined;
      const truncated = promptTruncated || descriptionsTruncated || diffTruncated;
      if (review && !fits) throw new AskDispatchError('Diff confirmation exceeds the card limit', false);
      // 权限确认卡（hook 权限请求与 Codex App native-permission）批准的是真实
      // 操作：审批人看不到完整内容时不能发出「允许」按钮。isPermissionApprovalAsk
      // 是 isHookPermissionAsk 的超集（后者保留 daemon 派生 permissionRequest=false
      // 时排除 CoCo 普通 allow/deny 提问的语义）；renderAskCard 按真实 UTF-8 线预算
      // 测量，截到最小仍放不下时附件优先的降级也不安全，整卡不发。
      const permissionApproval = isPermissionApprovalAsk(ask);
      if (permissionApproval && truncated && !fits) {
        throw new AskDispatchError('Permission approval card cannot show the full operation', false);
      }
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
      } catch {
        // Pure unit tests with injected mock senders may not register a bot.
      }
      const shouldAttachBeforeWrite = Boolean(isLive || hasRegisteredBot);
      const ensureBotCurrent = () => {
        if (hasRegisteredBot) {
          let currentBot: ReturnType<typeof getBot>;
          try {
            currentBot = getBot(ask.larkAppId);
          } catch {
            throw new AskDispatchError('Ask bot client removed', false);
          }
          if (currentBot.config.apiOnly === true) {
            throw new AskDispatchError('Ask bot transport disabled', false);
          }
          if (currentBot.client !== expectedBotClient || currentBot.uploadClient !== expectedBotUploadClient) {
            throw new AskDispatchError('Ask bot client replaced', false);
          }
        }
      };
      const ensureLive = () => {
        if (isLive && !isLive()) {
          throw new AskDispatchError(
            review ? 'Review no longer pending' : 'Ask no longer pending',
            false,
            { releasedBySettle: true },
          );
        }
        ensureBotCurrent();
      };
      let cardPostMayHaveCommitted = false;
      const recordCardPossibleCommit = () => {
        cardPostMayHaveCommitted = true;
        // Never attempt UUID reconciliation without a stable dispatchUuid, and
        // never resurrect an ask that onSettle already reconciled/retired.
        if (!uuid || settledStandaloneAsks.has(ask.askId)) return;
        const now = Date.now();
        for (const [id, entry] of uncertainStandaloneCards) {
          if (now - entry.createdAt > UNCERTAIN_STANDALONE_CARD_TTL_MS) uncertainStandaloneCards.delete(id);
        }
        if (!uncertainStandaloneCards.has(ask.askId)) {
          uncertainStandaloneCards.set(ask.askId, {
            uuid,
            replyRoot,
            canReplyToRoot,
            deliveryTarget: ask.deliveryTarget,
            hasRegisteredBot,
            expectedBotClient,
            expectedBotUploadClient,
            createdAt: now,
          });
        }
      };
      const sendToRecipient = (content: string, type: string, uuid?: string, onPossibleCommit?: () => void) => {
        if (shouldAttachBeforeWrite) {
          const opts = {
            beforeWrite: ensureLive,
            ...(onPossibleCommit ? { onPossibleCommit } : {}),
            ...(signal ? { signal } : {}),
          };
          return ask.deliveryTarget
            ? sendUser(
                ask.larkAppId,
                ask.deliveryTarget.openId,
                content,
                type,
                uuid,
                undefined,
                opts,
              )
            : send(ask.larkAppId, ask.chatId, content, type, uuid, undefined, opts);
        }
        return ask.deliveryTarget
          ? sendUser(ask.larkAppId, ask.deliveryTarget.openId, content, type, uuid)
          : send(ask.larkAppId, ask.chatId, content, type, uuid);
      };
      const sendAttachment = () => deliverFullAttachment(ask, ensureLive, shouldAttachBeforeWrite, signal);
      const isCancelledOrTransportStop = (err: unknown): boolean =>
        (err instanceof AskDispatchError && (err.releasedBySettle || !err.retryable))
        || (isLive !== undefined && !isLive())
        || Boolean(signal?.aborted)
        || isLarkOutboundCancelledError(err)
        || isLarkTransportDisabledError(err);
      const attachmentFailed = (err: unknown) => logger.warn(`[ask:${ask.askId}] failed to send full-question attachment; sending truncated card only: ${
        err instanceof Error ? err.message : String(err)}`);
      try {
        // 问题正文或选项说明超出整卡预算时卡片内只展示截断版，全文先作为附件发出，
        // 让审批人始终能看到完整信息（对齐 turn reply card 的 sendOverflow）。
        // Diff 评审统一在首发就送完整附件：终态卡为压进 30KB 可能进一步截断
        // prompt/选项说明/diff，任何「见附件」提示都必须已有同收件人的真实文件兜底。
        // 附件先于卡片发送：瞬时失败整体按同一分类重试，附件 uuid 由 dispatchUuid
        // 派生，重试/重启重发都会被飞书去重；普通提问卡的确定性附件失败不阻断发卡
        // （宁可只看到截断版，也不能让提问整张发不出）。权限确认卡（hook 与
        // native-permission）例外：附件失败或全文不可见就整张不发，由 broker 以
        // 投递失败结束、bridge 回绝操作。
        const attachBeforeCard = review || (truncated && fits);
        if (attachBeforeCard) {
          try { await sendAttachment(); } catch (err) {
            if (isCancelledOrTransportStop(err) || permissionApproval || review || classifyAskDispatchError(err).retryable) throw err;
            attachmentFailed(err);
          }
        }
        ensureLive();
        let messageId: string;
        try {
          messageId = canReplyToRoot
            ? (shouldAttachBeforeWrite
                ? await reply(ask.larkAppId, replyRoot!, cardJson, 'interactive', true, uuid, undefined, {
                    beforeWrite: ensureLive,
                    onPossibleCommit: recordCardPossibleCommit,
                    ...(signal ? { signal } : {}),
                  })
                : await reply(ask.larkAppId, replyRoot!, cardJson, 'interactive', true, uuid))
            : await sendToRecipient(cardJson, 'interactive', uuid, recordCardPossibleCommit);
        } catch (cardErr) {
          const priorCommitted = getLarkGatePriorAttemptErrors(cardErr).some(wireRejectionMayHaveCommitted);
          const directCommitted = !isCancelledOrTransportStop(cardErr) && wireRejectionMayHaveCommitted(cardErr);
          if (cardPostMayHaveCommitted || priorCommitted || directCommitted) {
            recordCardPossibleCommit();
          }
          throw cardErr;
        }
        uncertainStandaloneCards.delete(ask.askId);
        // 截到最小仍超预算的卡大概率被飞书拒收：附件改在卡片送达后发，避免话题里只留下一个孤立文件；
        // 此时卡片已送达，附件失败只记日志，且若期间取消/停用则跳过附件投递并照常回传 messageId 以更新已发卡片。
        if (truncated && !fits) {
          let stillLive = true;
          try { ensureLive(); } catch { stillLive = false; }
          if (stillLive) {
            await sendAttachment().catch(err => {
              if (isCancelledOrTransportStop(err)) {
                logger.info(`[ask:${ask.askId}] skipped post-card attachment after cancel/disable`);
                return;
              }
              attachmentFailed(err);
            });
          }
        }
        if (review && !messageId) throw new AskDispatchError('Missing diff card receipt', false);
        return { messageId };
      } catch (err) {
        if (err instanceof AskDispatchError) {
          if (cardPostMayHaveCommitted && !err.mayHaveCommitted) {
            throw new AskDispatchError(err.message, err.retryable, {
              releasedBySettle: err.releasedBySettle,
              code: err.code,
              mayHaveCommitted: true,
            });
          }
          throw err;
        }
        if (isLive && !isLive()) {
          throw new AskDispatchError(
            review ? 'Review no longer pending' : 'Ask no longer pending',
            false,
            { releasedBySettle: true, ...(cardPostMayHaveCommitted ? { mayHaveCommitted: true } : {}) },
          );
        }
        // Re-throw as a typed AskDispatchError so the broker's bounded retry can
        // decide transient-vs-deterministic without importing HTTP types
        // (codex P1-3). The same uuid is reused on retry → server-side dedupe.
        const { retryable, detail } = classifyAskDispatchError(err);
        throw new AskDispatchError(detail, retryable, cardPostMayHaveCommitted ? { mayHaveCommitted: true } : {});
      }
    },
    async onSettle(ask, result) {
      if (ask.replyCardTarget) {
        const state = replyCardAskSettlementState(ask);
        if (!ask.cardMessageId && state === 'none') return;
        if (
          !ask.cardMessageId
          && state === 'pending_create'
          && result.kind === 'invalidated'
          && result.failureCode === 'card_delivery_failed'
        ) {
          return;
        }
        await settleReplyCardAsk(ask, result);
        return;
      }
      let targetMessageId = ask.cardMessageId;
      if (!targetMessageId) {
        if (settledStandaloneAsks.has(ask.askId)) return;
        const uncertain = uncertainStandaloneCards.get(ask.askId);
        if (!uncertain || uncertain.reconciling) return;
        settledStandaloneAsks.set(ask.askId, true);
        if (result.kind === 'invalidated' && result.failureCode === 'card_delivery_failed') {
          uncertainStandaloneCards.delete(ask.askId);
          return;
        }
        const ensureReconcileBotCurrent = () => {
          if (!uncertain.hasRegisteredBot) return;
          const currentBot = getBot(ask.larkAppId);
          if (currentBot.config.apiOnly === true) {
            throw new AskDispatchError('Ask bot transport disabled', false);
          }
          if (
            currentBot.client !== uncertain.expectedBotClient
            || currentBot.uploadClient !== uncertain.expectedBotUploadClient
          ) {
            throw new AskDispatchError('Ask bot client replaced', false);
          }
        };
        try {
          ensureReconcileBotCurrent();
        } catch {
          uncertainStandaloneCards.delete(ask.askId);
          return;
        }
        uncertain.reconciling = true;
        try {
          const terminalCardJson = buildAskCard(ask, result);
          const reconcileOpts = uncertain.hasRegisteredBot
            ? { beforeWrite: ensureReconcileBotCurrent }
            : undefined;
          // Reconcile under the EXACT SAME dispatchUuid (never minting a new
          // UUID and never reusing the aborted dispatch signal) with the
          // terminal settled card body: if Attempt #0 committed on Feishu,
          // Feishu deduplicates by uuid and returns the existing message_id so
          // the follow-up update() patches the live card to terminal state; if
          // Attempt #0 never committed, no clickable pending card is created.
          targetMessageId = uncertain.canReplyToRoot
            ? (reconcileOpts
                ? await reply(ask.larkAppId, uncertain.replyRoot!, terminalCardJson, 'interactive', true, uncertain.uuid, undefined, reconcileOpts)
                : await reply(ask.larkAppId, uncertain.replyRoot!, terminalCardJson, 'interactive', true, uncertain.uuid))
            : uncertain.deliveryTarget
              ? (reconcileOpts
                  ? await sendUser(ask.larkAppId, uncertain.deliveryTarget.openId, terminalCardJson, 'interactive', uncertain.uuid, undefined, reconcileOpts)
                  : await sendUser(ask.larkAppId, uncertain.deliveryTarget.openId, terminalCardJson, 'interactive', uncertain.uuid))
              : (reconcileOpts
                  ? await send(ask.larkAppId, ask.chatId, terminalCardJson, 'interactive', uncertain.uuid, undefined, reconcileOpts)
                  : await send(ask.larkAppId, ask.chatId, terminalCardJson, 'interactive', uncertain.uuid));
        } catch (err) {
          logger.warn(
            `[ask:${ask.askId}] failed to reconcile commit-unknown standalone card: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return;
        } finally {
          uncertainStandaloneCards.delete(ask.askId);
        }
      } else {
        uncertainStandaloneCards.delete(ask.askId);
      }
      if (!targetMessageId) return;
      if (
        result.kind === 'answered'
        && isHookPermissionAsk(ask)
        && permissionAnswerAllowsAlways(result)
        && disabledPermissionCards.has(`${ask.larkAppId}:${targetMessageId}`)
      ) {
        return;
      }
      try {
        // The full question/options/diff attachment was already delivered at
        // first send for every diff review (stable uuid), so any truncation the
        // terminal card introduces here — prompt, descriptions or diff — is backed.
        await update(ask.larkAppId, targetMessageId, buildAskCard(ask, result));
      } catch (err) {
        logger.warn(
          `[ask:${ask.askId}] failed to patch settled card: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    },
  };
}


/**
 * Classify a Feishu card-send failure into "worth retrying" vs "give up now"
 * (codex P1-3). PURE + exported so the retry decision is unit-tested directly
 * (executable decision seam) rather than asserted against source text.
 *
 * Retryable (transient — a re-send with the same uuid may succeed / dedupe):
 *   - a well-known transient Lark business code (TRANSIENT_LARK_CODES), checked
 *     FIRST so it wins even on an HTTP 400 or a 2xx-body business error
 *   - no HTTP response at all (network reset, DNS, timeout)
 *   - HTTP 429 (rate limited) or any 5xx (server-side)
 * Not retryable (deterministic — re-sending repeats the same failure):
 *   - HTTP 4xx other than 429 (bad request, permission, not found)
 *   - message withdrawn (target gone)
 *   - anything we can't positively classify → fail closed (retry is unsafe when
 *     we can't prove idempotency).
 *
 * Extraction mirrors bot-registry.formatLarkError: status at `response.status`
 * or `.status`; Feishu code at `response.data.code` / `.code` / message tail.
 */
export function classifyAskDispatchError(err: unknown): { retryable: boolean; detail: string } {
  const e = err as {
    isAxiosError?: boolean; name?: string; message?: string;
    response?: { status?: number; data?: { code?: number; msg?: string } };
    status?: number; code?: number; config?: unknown;
  } | null | undefined;

  const detail =
    (e && (e.response?.data?.msg || e.message)) ||
    (typeof err === 'string' ? err : 'unknown dispatch error');

  // A whitelisted transient business code is retryable regardless of HTTP
  // status / error shape (codex P1-3) — check it before the status branches.
  // Structured code first (axios `response.data.code` / top-level `code` /
  // LarkApiError.code), then the `(code: NNN)` tail of `detail`. NOTE the text
  // scanned is `detail` (= `response.data.msg || message`, or the bare string
  // when a string was thrown), NOT api-gate.extractLarkBusinessCode's
  // `err.message` — a deliberate boundary difference kept from the original.
  const larkCode = structuredLarkCode(e) ?? larkCodeFromMessage(typeof detail === 'string' ? detail : '');
  if (larkCode !== undefined && TRANSIENT_LARK_CODES.has(larkCode)) {
    return { retryable: true, detail: `lark code ${larkCode} (transient): ${detail}` };
  }

  const looksAxios =
    !!e && (e.isAxiosError === true || e.name === 'AxiosError' || (!!e.config && (!!e.response || e.status != null)));

  if (looksAxios) {
    const status = e!.response?.status ?? e!.status;
    if (status === undefined) return { retryable: true, detail: `no-response: ${detail}` }; // network/transport
    if (status === 429 || (status >= 500 && status <= 599)) return { retryable: true, detail: `http ${status}: ${detail}` };
    return { retryable: false, detail: `http ${status}: ${detail}` }; // deterministic 4xx
  }

  // Non-axios (plain Error / string) without a transient code. MessageWithdrawn
  // and other `res.code !== 0` 2xx-body throws land here — HTTP already
  // succeeded, so a re-send repeats the same deterministic outcome. Fail closed.
  return { retryable: false, detail: `non-transport: ${detail}` };
}

export function isAskCardAction(action?: string): boolean {
  return action === ASK_SELECT_ACTION || action === ASK_SUBMIT_ACTION || action === ASK_TOGGLE_ACTION || action === ASK_FORM_ACTION
    || action === ASK_CHOICE_SUBMIT_ACTION || action === PERMISSION_AUTO_APPROVE_DISABLE_ACTION;
}

/** A draft is kept only when the card that shows it still fits a reply / card request. */
function askDraftFits(draft: PendingAsk): boolean {
  return turnReplyCardRequestBytes(buildAskCard(draft), draft.deliveryTarget?.openId ?? draft.chatId,
    draft.dispatchUuid ?? ASK_DISPATCH_UUID_WORST_CASE) <= TURN_REPLY_CARD_MAX_BYTES - (draft.replyCardTarget ? 4000 : 0);
}

/** Says which question breaks which rule; the card and the user's ticks stay as they are. */
function choiceProblemToast(
  questions: PendingAsk['questions'], selections: ReadonlyArray<ReadonlyArray<string>>, texts: ReadonlyArray<string | null>, locale: Locale,
): { toast: { type: string; content: string } } | undefined {
  return problemToast(askChoiceProblem(questions, selections, texts), locale);
}

function problemToast(problem: AskFormProblem | undefined, locale: Locale): { toast: { type: string; content: string } } | undefined {
  if (!problem) return undefined;
  const key = problem.kind === 'too_many' ? 'card.ask.toast.too_many'
    : problem.kind === 'invalid_input' ? 'card.ask.toast.invalid_input' : 'card.ask.toast.unanswered';
  return { toast: { type: 'warning', content: t(key, { n: problem.questionIndex + 1 }, locale) } };
}

function unreadableFormToast(askId: string, fieldTypes: Record<string, string>, locale: Locale): { toast: { type: string; content: string } } {
  logger.warn(`[ask:${askId}] submitted form has an option field of unknown shape; nothing was answered: ${JSON.stringify(fieldTypes)}`);
  return { toast: { type: 'warning', content: t('card.ask.toast.unreadable', undefined, locale) } };
}

/** Input form: turn ticked checkers / dropdown picks into the `q<i>` values the form validator reads. */
function inputFormValues(ask: PendingAsk, formValue: unknown): ReturnType<typeof parseAskChoiceFormValue> | { kind: 'values'; values: Record<string, unknown> } {
  const parsed = parseAskChoiceFormValue(ask.questions, formValue);
  if (parsed.kind !== 'ok') return parsed;
  const values = { ...parsed.fields };
  ask.questions.forEach((q, i) => {
    if (q.input || Object.hasOwn(values, `q${i}`)) return; // an older select_static card sends q<i> itself
    const keys = parsed.selections[i]!;
    values[`q${i}`] = q.multiSelect || keys.length !== 1 ? keys : keys[0];
  });
  return { kind: 'values', values };
}

export async function handleAskCardAction(
  data: AskCardActionData,
  deps: AskCardActionDeps = {},
): Promise<{ toast: { type: string; content: string } } | Record<string, unknown> | undefined> {
  const named = readDropdownFormButton(data.action?.name);
  const value: Record<string, unknown> | undefined = named ?? data.action?.value;
  const action = asString(value?.action);
  if (action !== ASK_FORM_CANCEL_ACTION && !isAskCardAction(action)) return undefined;

  if (action === PERMISSION_AUTO_APPROVE_DISABLE_ACTION) {
    return handleDisablePermissionAutoApproveAction(data, deps);
  }

  const askId = asString(value?.ask_id);
  const nonce = asString(value?.nonce);
  const by = data.operator?.open_id;
  // Resolve the bot locale from the pending ask (best-effort — a stale/missing
  // ask falls back to the process-default locale).
  const locale = localeForBot(askId ? getAskSnapshot(askId)?.larkAppId : undefined);
  if (!askId || !nonce || !by) {
    return staleToast(locale);
  }
  const pending = getAskSnapshot(askId);
  if ((named && pending?.layout !== 'dropdown') || (!named && action === ASK_FORM_CANCEL_ACTION)) return staleToast(locale);
  if (deps.larkAppId && pending && pending.larkAppId !== deps.larkAppId) return staleToast(locale);
  if (pending?.replyCardTarget && !replyCardAskCanAct(pending, data.context?.open_message_id ?? data.open_message_id)) return staleToast(locale);

  /** unauthorized 不再是死胡同：
   *  - 若因指定答复人锁（`answererOpenId !== by` 且非允许代答的任务主人）被拒，不向 owner 弹授权卡，
   *    直接返回指名提示「仅 {who} 可提交此确认」（优先 `answererLabel`，其次本地身份缓存，找不到则回落通用无权限文案）。
   *  - 其余 unauthorized（一般 canTalk 拒绝）复用对话路径的授权卡向 owner 申请。
   *  - 其余 outcome 原样交给 toastForOutcome。 */
  const outcomeResponse = (outcome: AskClickOutcome) => {
    if (outcome !== 'unauthorized') return toastForOutcome(outcome, locale);
    if (pending?.answererOpenId && pending.answererOpenId !== by && pending.ownerAnswererOpenId !== by) {
      return answererLockedToast(pending, locale, deps);
    }
    return escalateUnauthorized(askId, nonce, by, locale, deps);
  };

  if (action === ASK_FORM_CANCEL_ACTION) {
    const outcome = cancelAskForm({ askId, nonce, by });
    if (outcome !== 'accepted') return outcomeResponse(outcome);
    const result = getAskSnapshot(askId)?.result;
    return result ? settledCardResponse(askId, result) : undefined;
  }

  if (action === ASK_FORM_ACTION) {
    const read = pending && hasAskForm(pending.questions) ? inputFormValues(pending, data.action?.form_value) : undefined;
    if (read?.kind === 'stale') return staleToast(locale);
    if (read?.kind === 'unreadable') return unreadableFormToast(askId, read.fieldTypes, locale);
    const outcome = submitAskForm({ askId, nonce, by, values: read?.kind === 'values' ? read.values : data.action?.form_value });
    if (outcome === 'invalid_form' && pending && read?.kind === 'values') {
      const checked = checkAskFormValues(pending.questions, read.values);
      const named = checked.ok ? undefined : problemToast(checked.problem, locale);
      if (named) return named;
    }
    if (outcome !== 'accepted') return outcomeResponse(outcome);
    const result = getAskSnapshot(askId)?.result;
    return result ? settledCardResponse(askId, result) : undefined;
  }
  // Stale controls from another presentation cannot reset a user's form draft.
  if (pending && hasAskForm(pending.questions)) return staleToast(locale);
  if (action === ASK_CHOICE_SUBMIT_ACTION) {
    if (!pending) return staleToast(locale);
    const formValue = data.action?.form_value;
    const read = parseAskChoiceFormValue(pending.questions, formValue);
    if (read.kind === 'stale') return staleToast(locale);
    if (read.kind === 'unreadable') return unreadableFormToast(askId, read.fieldTypes, locale);
    if (!read.sawChoiceField && pending.questions.some(q => q.options.length)) {
      // Unticked checkers may legitimately be left out; a form that never carries any is the
      // unverified wire shape going wrong. Field names and types only, never the values.
      logger.warn(`[ask:${askId}] choice form submitted without any option field: ${JSON.stringify(formValueTypes(formValue))}`);
    }
    const prep = needsPermissionAllowAlways(pending, nonce, by, read.selections, Object.keys(read.fields).length === 0)
      ? await preparePermissionAllowAlways(pending, by, locale, deps)
      : undefined;
    if (prep?.kind === 'reject') return prep.response;
    const outcome = submitAskChoices({ askId, nonce, by, selections: read.selections, fields: read.fields,
      revision: asNumber(value?.revision), confirmEmpty: value?.confirm_empty === 'true' || value?.confirm_empty === true,
      canRenderDraft: askDraftFits });
    if (outcome === 'accepted') {
      const result = getAskSnapshot(askId)?.result;
      return result ? settledCardResponse(askId, result) : undefined;
    }
    if (prep?.revertOnReject) await prep.revertOnReject();
    if (outcome === 'needs_empty_confirm') return armEmptyConfirmResponse(askId, locale);
    if (outcome === 'draft_conflict') {
      const current = getAskSnapshot(askId);
      if (current) return refreshedDraftResponse(current, locale, true);
    }
    if (outcome === 'invalid_choice') {
      const texts = supportsAskCustomInput(pending) ? parseAskCustomFields(read.fields, pending.questions) ?? [] : [];
      return choiceProblemToast(pending.questions, read.selections, texts, locale) ?? toastForOutcome(outcome, locale);
    }
    return outcomeResponse(outcome);
  }
  if (value?.custom_form === 'v1' && (action === ASK_TOGGLE_ACTION || action === ASK_SUBMIT_ACTION)) {
    const outcome = applyAskForm({ askId, nonce, by, revision: asNumber(value.revision),
      fields: data.action?.form_value ?? {},
      canRenderDraft: askDraftFits,
      ...(action === ASK_TOGGLE_ACTION ? { toggle: { questionIndex: asNumber(value.question_index), key: asString(value.key) ?? '', custom: value.custom_choice === 'true' } } : {}),
      confirmEmpty: value.confirm_empty === 'true',
    });
    if (outcome === 'needs_empty_confirm') return armEmptyConfirmResponse(askId, locale);
    const updated = getAskSnapshot(askId);
    if (outcome === 'accepted') return settledCardResponse(askId, updated?.result!);
    if ((outcome === 'toggled' || outcome === 'draft_conflict') && updated) {
      return refreshedDraftResponse(updated, locale, outcome === 'draft_conflict');
    }
    if (outcome === 'invalid_custom') return { toast: { type: 'warning', content: t('card.ask.toast.invalid_custom', undefined, locale) } };
    return outcomeResponse(outcome);
  }

  // 旧单选即答路径：按钮直接携带 key，调用 tryResolveAsk（单问单选便捷封装）。
  // accepted 时直接返回终态卡片，让飞书在回调响应里同步替换——不依赖 onSettle 异步 PATCH
  // （异步 PATCH 在飞书侧常因回调已返回而被忽略，导致卡片停在未作答态）。
  if (action === ASK_SELECT_ACTION) {
    const selected = asString(value?.key);
    if (!selected) return staleToast(locale);
    const prep = needsPermissionAllowAlways(pending, nonce, by, [[selected]])
      ? await preparePermissionAllowAlways(pending, by, locale, deps)
      : undefined;
    if (prep?.kind === 'reject') return prep.response;
    const outcome = tryResolveAsk({ askId, nonce, selected, by });
    if (outcome !== 'accepted') {
      if (prep?.revertOnReject) await prep.revertOnReject();
      return outcomeResponse(outcome);
    }
    return settledCardResponse(askId, {
      kind: 'answered',
      answers: [[selected]],
      by,
      comment: null,
      timedOut: false,
    });
  }

  if (action === ASK_TOGGLE_ACTION) {
    const questionIndex = asNumber(value?.question_index);
    const key = asString(value?.key);
    if (!Number.isInteger(questionIndex) || !key) return staleToast(locale);
    const outcome = pending && supportsAskCustomInput(pending)
      ? applyAskForm({ askId, nonce, by, revision: 0, fields: {}, toggle: { questionIndex, key },
        canRenderDraft: draft => turnReplyCardRequestBytes(buildAskCard(draft), draft.chatId, draft.dispatchUuid)
          <= TURN_REPLY_CARD_MAX_BYTES - (draft.replyCardTarget ? 4000 : 0) })
      : toggleAsk({ askId, nonce, questionIndex, key, by });
    if (outcome === 'draft_conflict') {
      const current = getAskSnapshot(askId);
      if (current) return refreshedDraftResponse(current, locale, true);
    }
    if (outcome !== 'toggled') return outcomeResponse(outcome);
    const updated = getAskSnapshot(askId);
    if (!updated) return staleToast(locale);
    if (updated.replyCardTarget) return inlineAskResponse(updated);
    const toggleJson = buildAskCard(updated);
    if (updated.allowTextReply === false && !askCardBodyHasControls(toggleJson)) {
      return { toast: cardVariantTooLargeToast(locale) };
    }
    return JSON.parse(toggleJson) as Record<string, unknown>;
  }

  // 新 Submit 路径：优先从按钮累积态提交；兼容旧 form_value 回调。
  // 同 ASK_SELECT_ACTION：accepted 时同步返回终态卡片。
  if (action === ASK_SUBMIT_ACTION) {
    // 空提交二次确认标志。飞书按钮 value 回传只可靠保留字符串（对齐 settings-card 的
    // next_value:'true' 与 toggle 的 String(i)），故按字符串判定；同时容忍真布尔，
    // 兼容潜在的非飞书调用方。true = 用户已在 arm 卡片上再点了一次，允许空提交落地。
    const confirmEmpty = value?.confirm_empty === 'true' || value?.confirm_empty === true;
    const formValue = data.action?.form_value ?? {};
    if (Object.keys(formValue).length > 0) {
      // 推断问题数量：找最大 qN 的 N+1
      const questionCount = guessQuestionCount(formValue);
      const selections = parseFormSelections(formValue, questionCount);
      const prep = needsPermissionAllowAlways(pending, nonce, by, selections)
        ? await preparePermissionAllowAlways(pending, by, locale, deps)
        : undefined;
      if (prep?.kind === 'reject') return prep.response;
      const outcome = submitAsk({ askId, nonce, by, selections, confirmEmpty });
      if (outcome !== 'accepted') {
        if (prep?.revertOnReject) await prep.revertOnReject();
        if (outcome === 'needs_empty_confirm') return armEmptyConfirmResponse(askId, locale);
        return outcomeResponse(outcome);
      }
      return settledCardResponse(askId, {
        kind: 'answered',
        answers: selections,
        by,
        comment: null,
        timedOut: false,
      });
    }
    // 累积按钮路径。submitAsk 在鉴权 + nonce + 单选约束全过后，若「全多选且全空」返回
    // needs_empty_confirm（防手滑）——空提交二次确认的判定全在 broker 内，卡片不再自行
    // 预检（否则会绕过 nonce/canTalk，且需重复 mixed-question 规则）。
    // Pin selections before awaiting allow_always persistence so a concurrent
    // ASK_TOGGLE_ACTION cannot flip the settled choice from allow_always to deny.
    const pinnedSelections = pending?.selections?.map(s => [...s]);
    const prep = needsPermissionAllowAlways(pending, nonce, by, pinnedSelections ?? [])
      ? await preparePermissionAllowAlways(pending, by, locale, deps)
      : undefined;
    if (prep?.kind === 'reject') return prep.response;
    const outcome = submitAsk({
      askId,
      nonce,
      by,
      ...(prep ? { selections: pinnedSelections } : {}),
      confirmEmpty,
    });
    if (outcome !== 'accepted') {
      if (prep?.revertOnReject) await prep.revertOnReject();
      if (outcome === 'needs_empty_confirm') return armEmptyConfirmResponse(askId, locale);
      return outcomeResponse(outcome);
    }
    const updated = getAskSnapshot(askId);
    if (updated?.result) return settledCardResponse(askId, updated.result);
    const answers = (prep ? pinnedSelections : updated?.selections) ?? updated?.questions.map(() => []) ?? [];
    return settledCardResponse(askId, {
      kind: 'answered',
      answers,
      by,
      comment: null,
      timedOut: false,
    });
  }
  return staleToast(locale);
}

/**
 * 空提交二次确认的卡片响应：重渲染当前 pending ask，arm 一个红色「确认空提交」按钮
 * + 警示条，并附 warning toast。
 *
 * 关键：必须包成 `{ card: { type: 'raw', data } }` —— event-dispatcher 的
 * shapeCardActionResult 认「已整形响应」的标志是顶层 `toast`/`card`/`deferredCard`
 * 之一；若把 card 字段摊在顶层再塞个 toast，它只认 toast、raw card 不会被 patch，
 * 用户只看到 toast、arm 按钮不出现（外层整形契约）。这里同时带 card + toast，二者都生效。
 */
function armEmptyConfirmResponse(askId: string, locale?: Locale): Record<string, unknown> | undefined {
  const ask = getAskSnapshot(askId);
  if (!ask) return staleToast(locale);
  const emptyConfirmToast = { type: 'warning' as const, content: t('card.ask.toast.empty_confirm_needed', undefined, locale) };
  if (ask.replyCardTarget) return {
    ...inlineAskResponse(ask, undefined, true),
    toast: emptyConfirmToast,
  };
  const armedJson = buildAskCard(ask, undefined, { confirmEmptyArmed: true });
  // Never synchronously replace a controllable card with a control-free size
  // fallback. Return a toast only so Lark keeps the previous answerable card.
  if (ask.allowTextReply === false && !askCardBodyHasControls(armedJson)) {
    return { toast: cardVariantTooLargeToast(locale) };
  }
  return {
    card: {
      type: 'raw',
      data: JSON.parse(armedJson) as Record<string, unknown>,
    },
    toast: emptyConfirmToast,
  };
}

/**
 * 构建 settled 终态卡片响应，让飞书在卡片回调响应里**同步**替换原卡片。
 *
 * 为什么需要这个：ASK_SELECT / ASK_SUBMIT 成功 settle 后，若只返回 `undefined`
 * （toastForOutcome('accepted')），飞书不会原地更新卡片，只能依赖 settle() 里
 * dispatcher.onSettle 异步调 updateMessage 去 PATCH——但异步 PATCH 在飞书侧常因
 * 回调响应已返回而被忽略/时序竞争，导致卡片停在未作答态。
 * 这里直接返回终态卡片 JSON，飞书在同一次回调响应里替换，与 ASK_TOGGLE / grant
 * card 的同步替换路径一致。onSettle 仍保留作兜底（双重更新同内容，幂等无害）。
 */
function settledCardResponse(askId: string, result: AskResult): Record<string, unknown> | undefined {
  const updated = getAskSnapshot(askId);
  if (!updated) return undefined;
  if (updated.replyCardTarget) return inlineAskResponse(updated, result);
  return JSON.parse(buildAskCard(updated, result)) as Record<string, unknown>;
}

function refreshedDraftResponse(ask: PendingAsk, locale: Locale, conflict = false): Record<string, unknown> {
  if (ask.replyCardTarget) return { ...inlineAskResponse(ask), ...(conflict ? { toast: {
    type: 'warning', content: t('card.ask.toast.draft_conflict', undefined, locale),
  } } : {}) };
  const json = buildAskCard(ask);
  // Defense-in-depth: a draft/toggle re-render must never patch in a control-free
  // list for a click-only ask. Keep the previous card and surface a toast.
  if (ask.allowTextReply === false && !askCardBodyHasControls(json)) {
    return { toast: conflict
      ? { type: 'warning', content: t('card.ask.toast.draft_conflict', undefined, locale) }
      : cardVariantTooLargeToast(locale) };
  }
  const response = { card: { type: 'raw' as const, data: JSON.parse(json) as Record<string, unknown> } };
  return { ...response, ...(conflict ? { toast: {
    type: 'warning', content: t('card.ask.toast.draft_conflict', undefined, locale),
  } } : {}) };
}

function inlineAskResponse(ask: PendingAsk, result?: AskResult, confirmEmptyArmed = false): Record<string, unknown> {
  return { afterAck: async () => { await publishReplyCardAsk(ask, result, confirmEmptyArmed, true); } };
}

/**
 * 构建 ask 卡片 JSON 字符串（Card JSON 2.0）。
 *
 * 未 settle：每问一个灰底分区（题型小字、问题、选项行、可选的「自己写答案」输入框），整张卡一个
 * form、一个「提交」按钮，勾选只在客户端本地生效；单问单选且无自填、无预选的卡保留「点一下即提交」。
 * 已 settle：保留每问的题型、问题与作答（✓ 选项 / 自填内容 / 输入值），审批人仍能回看问了什么、答了什么。
 */
export function buildAskCard(ask: PendingAsk, result?: AskResult, opts?: { confirmEmptyArmed?: boolean }): string {
  return renderAskCard(ask, result, opts).json;
}

// Build once, outside the binary search for a fitting prompt. The panel rows
// share send --diff's escaping, line limits and preview budget. `budgetBytes`
// shrinks the panel preview (used when a settled card also carries a long answer);
// `summaryOnly` drops every panel and keeps just the localized summary line.
function askDiffPreview(ask: PendingAsk, opts: { budgetBytes?: number; summaryOnly?: boolean } = {}) {
  const diff = ask.questions[0]?.diff;
  if (diff === undefined) return undefined;
  try {
    const files = parseUnifiedDiff(diff);
    if (!files.some(f => f.added || f.removed || f.notes.length)) throw new Error('Empty diff');
    const { card, stats, preview } = buildDiffCard(files, opts.budgetBytes !== undefined
      ? { previewBudgetBytes: opts.budgetBytes } : {});
    const truncated = preview.truncated || files.some(f => f.binary);
    const locale = localeForBot(ask.larkAppId);
    const summaryLine = (loc: Locale) => {
      const summary = t('card.ask.diff_summary', { files: files.length, added: stats.added!, removed: stats.removed! }, loc);
      // A reduced/summary preview can never show the whole patch; point at the attachment.
      return (truncated || opts.summaryOnly || opts.budgetBytes !== undefined)
        ? summary + ' ' + t('card.ask.diff_attachment', undefined, loc)
        : summary;
    };
    const localizedLead = markdownNode(larkCardText(locale, summaryLine, true));
    const plainLead = markdownNode(larkCardText(locale, summaryLine, false));
    if (opts.summaryOnly) return { truncated: true, elements: [localizedLead], plainElements: [plainLead] };
    const tail = card.body.elements.slice(1);
    return { truncated, elements: [localizedLead, ...tail], plainElements: [plainLead, ...tail] };
  } catch {
    throw new AskDispatchError('Cannot render this unified diff', false);
  }
}

/**
 * 按飞书卡片请求体 30KB 上限（与 turn reply card 同一把尺子）与 Card 2.0 每卡 200 个元素的上限渲染 ask 卡：
 * 先选能放进元素上限的最密排布（每选项一行 → 裸勾选框 → 每问一个下拉框 → 去掉分区与题型小字），
 * 再在该排布内按字节预算截断：问题正文与选项说明默认完整渲染；整卡超预算时先让选项说明让路（统一截到
 * 能放下的最大长度），说明全省略仍放不下才截问题正文——批准的效力取决于正文。任一截断（含下拉框排布
 * 放不下的说明）都由发送方把全文作为文件发出。`fits` 为 false 表示截到最小仍超预算。纯函数、只依赖
 * ask 本身，首发 / 重绘 / settle PATCH 得到一致的结果。
 */
export interface AskCardRenderResult {
  json: string;
  promptTruncated: boolean;
  descriptionsTruncated: boolean;
  fits: boolean;
  diffTruncated?: boolean;
}

export function renderAskCard(
  ask: PendingAsk,
  result?: AskResult,
  opts?: { confirmEmptyArmed?: boolean },
): AskCardRenderResult {
  const preview = askDiffPreview(ask);
  const measureUuid = ask.dispatchUuid ?? ASK_DISPATCH_UUID_WORST_CASE;
  const receiveId = ask.deliveryTarget?.openId ?? ask.chatId;
  const fits = (json: string) => turnReplyCardRequestBytes(json, receiveId, measureUuid) <= TURN_REPLY_CARD_MAX_BYTES;
  const longestDescription = Math.max(0, ...ask.questions.flatMap(q => q.options.map(o => o.description?.length ?? 0)));
  const longestPrompt = Math.max(0, ...ask.questions.map(q => q.prompt.length));
  type Rendered = { json: string; promptTruncated: boolean; descriptionsTruncated: boolean; fits: boolean };
  const withinElements = (json: string) => countCardElements(JSON.parse(json)) <= ASK_CARD_ELEMENT_LIMIT;
  let last: Rendered | undefined;
  const densities = !result && ask.layout === 'dropdown' ? (['dropdown'] as const) : ASK_DENSITIES;
  for (const density of densities) {
    const render = (promptCap: number, descriptionCap: number, includeI18n = true) => renderAskCardWithCap(
      ask, result, opts, promptCap, descriptionCap, density,
      includeI18n ? preview?.elements : preview?.plainElements, undefined, includeI18n,
    );
    const fitBytes = (): Rendered => {
      // Drop secondary-locale `i18n_content` before truncating any user text or
      // dropping controls, so translations can never shrink a card's capacity.
      const fullI18n = render(Infinity, Infinity, true);
      if (fits(fullI18n.json) && withinElements(fullI18n.json)) {
        return { json: fullI18n.json, promptTruncated: false, descriptionsTruncated: fullI18n.descriptionsTruncated, fits: true };
      }
      const full = render(Infinity, Infinity, false);
      if (fits(full.json)) return { json: full.json, promptTruncated: false, descriptionsTruncated: full.descriptionsTruncated, fits: true };
      if (longestDescription > 0) {
        const withoutDescriptions = render(Infinity, 0, false).json;
        if (fits(withoutDescriptions)) return { promptTruncated: false, descriptionsTruncated: true, fits: true,
          json: largestFitting(1, longestDescription - 1, cap => render(Infinity, cap, false).json, fits) ?? withoutDescriptions };
      }
      const json = largestFitting(0, longestPrompt - 1, cap => render(cap, 0, false).json, fits);
      return { json: json ?? render(0, 0, false).json, promptTruncated: true, descriptionsTruncated: longestDescription > 0, fits: json !== undefined };
    };
    // Cutting text never removes an element (a cut prompt may add its notice line), so an
    // uncut render over the element limit rules this density out before any byte fitting.
    // Measure with `includeI18n: false` so `i18n_text_tag_list` (+2 tags) never triggers a
    // premature density downgrade.
    if (density !== densities.at(-1) && !withinElements(render(Infinity, Infinity, false).json)) continue;
    last = fitBytes();
    if (density === densities.at(-1) || (last.fits && withinElements(last.json))) break;
  }
  const base: AskCardRenderResult = { ...last!, fits: last!.fits && ((!preview && ask.layout !== 'dropdown') || withinElements(last!.json)), diffTruncated: !!preview?.truncated };
  // A settled card must always PATCH into its terminal state: the answer is already
  // accepted, so an over-budget card (large diff preview + long answer text) must be
  // degraded here rather than rejected by Feishu and left showing controls.
  if (result && !base.fits) return fitSettledOverflow(ask, result, opts, fits, withinElements, preview);
  return base;
}

/** Bound the answer text shown on a settled card. The full answer remains in the
 *  broker result / transcript; the card only needs a readable excerpt. */
const SETTLED_VALUE_CAP_LADDER = [12_000, 5_000, 2_000, 700, 240, 80] as const;
/** Progressively smaller diff previews before collapsing to the summary line. */
const SETTLED_DIFF_BUDGET_LADDER = [9_000, 3_500, 1_200] as const;

/** Guaranteed-fitting terminal-card fitter for the overflow case. Tries richer
 *  densities first, then smaller diff previews, then shorter answer excerpts;
 *  the last rung drops the diff panels and caps the answer to a few dozen chars,
 *  which is far below the wire limit regardless of prompt/answer length. */
function fitSettledOverflow(
  ask: PendingAsk,
  result: AskResult,
  opts: { confirmEmptyArmed?: boolean } | undefined,
  fits: (json: string) => boolean,
  withinElements: (json: string) => boolean,
  fullPreview: { truncated: boolean; elements: Record<string, unknown>[]; plainElements: Record<string, unknown>[] } | undefined,
): AskCardRenderResult {
  const longestDescription = Math.max(0, ...ask.questions.flatMap(q => q.options.map(o => o.description?.length ?? 0)));
  const longestPrompt = Math.max(0, ...ask.questions.map(q => q.prompt.length));
  const hasDiff = ask.questions[0]?.diff !== undefined;
  type DiffVariant = { elements?: Record<string, unknown>[]; truncated: boolean };
  // Richest first so the settled card keeps as much of the patch as the budget allows.
  const diffVariants: DiffVariant[] = [];
  if (hasDiff) {
    if (fullPreview) diffVariants.push({ elements: fullPreview.plainElements, truncated: fullPreview.truncated });
    for (const budget of SETTLED_DIFF_BUDGET_LADDER) {
      try { const p = askDiffPreview(ask, { budgetBytes: budget }); if (p) diffVariants.push({ elements: p.plainElements, truncated: true }); } catch { /* skip unrenderable variant */ }
    }
    try { const summary = askDiffPreview(ask, { summaryOnly: true }); if (summary) diffVariants.push({ elements: summary.plainElements, truncated: true }); } catch { /* fall through */ }
    diffVariants.push({ elements: [], truncated: true });
  } else {
    diffVariants.push({ elements: undefined, truncated: false });
  }
  for (const density of ASK_DENSITIES) {
    for (const diff of diffVariants) {
      for (const valueCap of SETTLED_VALUE_CAP_LADDER) {
        const render = (promptCap: number, descriptionCap: number) =>
          renderAskCardWithCap(ask, result, opts, promptCap, descriptionCap, density, diff.elements, valueCap, false);
        const full = render(Infinity, Infinity);
        if (fits(full.json) && withinElements(full.json)) {
          return { json: full.json, promptTruncated: false, descriptionsTruncated: full.descriptionsTruncated, fits: true, diffTruncated: diff.truncated };
        }
        // Fit option descriptions, then the prompt, with the answer/diff caps fixed.
        let candidate: string | undefined;
        if (longestDescription > 0) {
          candidate = largestFitting(0, longestDescription - 1, cap => render(Infinity, cap).json, fits);
        }
        const promptJson = largestFitting(0, longestPrompt - 1, cap => render(cap, 0).json, fits);
        candidate = promptJson ?? candidate;
        if (candidate && fits(candidate) && withinElements(candidate)) {
          return { json: candidate, promptTruncated: promptJson !== undefined, descriptionsTruncated: longestDescription > 0, fits: true, diffTruncated: diff.truncated };
        }
      }
    }
  }
  // Last-resort minimal terminal card: independent of the rich renderer's caps.
  return { json: buildMinimalSettledCard(ask, result), promptTruncated: true, descriptionsTruncated: true, fits: true, diffTruncated: true };
}

/** Tiny terminal card used only if every bounded rich render still overflowed. */
function buildMinimalSettledCard(ask: PendingAsk, result: AskResult): string {
  const locale = localeForBot(ask.larkAppId);
  const raw = result.kind === 'answered'
    ? (result.comment || result.customAnswers?.find(Boolean) || result.inputs?.find(Boolean) || '')
    : result.kind === 'invalidated' ? (result.reason || '') : '';
  const excerpt = raw ? escapeAnswerText(capChars(raw, 120)) : '';
  const elements: Record<string, unknown>[] = [];
  if (excerpt) elements.push({ tag: 'markdown', content: excerpt });
  if (ask.questions[0]?.diff !== undefined) {
    try { const summary = askDiffPreview(ask, { summaryOnly: true }); if (summary) elements.push(...summary.elements); } catch { /* ignore */ }
  }
  elements.push(askLocalizedFooter(locale, loc => ({
    first: result.kind === 'answered' ? submittedByLine(result.by, ask, loc) : deadlineLine(ask, loc),
  }), true));
  return JSON.stringify({ schema: '2.0', config: askCardConfig(), header: settledHeader(ask, result, locale, undefined, true), body: { vertical_spacing: '12px', elements } });
}

const ASK_CONTROL_TAGS = new Set([
  'button', 'form', 'select_static', 'multi_select_static', 'checkbox', 'checker',
  'picker', 'date_picker', 'time_picker', 'datetime_picker', 'select_person', 'multi_select_person',
]);

/** Count answer controls inside a rendered card JSON body. Quick one-click rows
 *  are `interactive_container` nodes carrying ask_select `behaviors`; ordinary
 *  densities use button/form/select/checkbox tags. */
function countAskInteractiveNodes(node: unknown): number {
  if (!node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) return node.reduce<number>((sum, child) => sum + countAskInteractiveNodes(child), 0);
  const rec = node as Record<string, unknown>;
  let count = ASK_CONTROL_TAGS.has(typeof rec.tag === 'string' ? rec.tag : '') ? 1 : 0;
  if (rec.tag === 'interactive_container' && Array.isArray(rec.behaviors) && rec.behaviors.length > 0) count += 1;
  for (const value of Object.values(rec)) count += countAskInteractiveNodes(value);
  return count;
}

/** Whether a rendered card JSON still contains at least one answer control.
 *  The size fallback (`density === 'list'`) renders markdown only, so this is
 *  the ground-truth test that a click-only ask can actually be answered. It is
 *  applied to the REAL rendered card in the dispatcher — a synthetic pre-render
 *  cannot reproduce the wire byte budget (chat id / uuid / mention / envelope),
 *  which flips borderline cases in both directions. */
export function askCardBodyHasControls(json: string): boolean {
  let card: { body?: { elements?: unknown } } | undefined;
  try { card = JSON.parse(json) as typeof card; } catch { return false; }
  return countAskInteractiveNodes(card?.body?.elements) > 0;
}

/** Stable failure code for a click-only ask whose real card lost all controls
 *  to the size fallback. Surfaced via AskResult.failureCode to the CLI. */
export const CLICK_ONLY_CARD_NOT_INTERACTIVE = 'click_only_card_not_interactive';

/** Whether the broker can reach the `needs_empty_confirm` armed re-render for a
 *  choice-only ask: its accumulation path only arms when EVERY question is
 *  multiSelect and the submitted set is empty (see submitAskWith). */
function emptyConfirmArmedReachable(ask: PendingAsk): boolean {
  return ask.questions.length > 0 && ask.questions.every(q => q.multiSelect);
}

/** Warning toast shown when a synchronous re-render variant cannot keep
 *  controls for a click-only ask; the previous card is left in place. */
function cardVariantTooLargeToast(locale?: Locale): { type: 'warning'; content: string } {
  return { type: 'warning', content: t('card.ask.toast.card_variant_too_large', undefined, locale) };
}

/** 二分出 `renderAt(cap)` 仍放得进预算的最大 cap（渲染体积随 cap 单调不减）。 */
function largestFitting(lo: number, hi: number, renderAt: (cap: number) => string, fits: (json: string) => boolean): string | undefined {
  let best: string | undefined;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const json = renderAt(mid);
    if (fits(json)) { best = json; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

/** 显式 ask 的 `--mention`：只在待答的群内卡上点名；settle 后的卡和发给文档作者的私聊卡不带。 */
function askMention(ask: PendingAsk, result: AskResult | undefined): string | undefined {
  return !result && !ask.deliveryTarget && ask.mentionedOpenId && /^ou_[A-Za-z0-9_-]+$/.test(ask.mentionedOpenId)
    ? `<at id=${ask.mentionedOpenId}></at>` : undefined;
}

function capPrompt(prompt: string, cap: number, locale?: Locale): string {
  if (prompt.length <= cap) return prompt;
  let head = prompt.slice(0, cap);
  // 不切断 UTF-16 代理对，避免产生孤立代理导致整卡 JSON 非法。
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head}…\n\n${t('card.ask.prompt_truncated', undefined, locale)}`;
}

/** 完整问题正文与选项说明（附件内容）。 */
export function askPromptAttachmentText(ask: PendingAsk): string {
  const locale = localeForBot(ask.larkAppId);
  const separator = locale === 'en' ? ': ' : '：';
  const questions = ask.questions.map((q, i) => {
    const lines = [`## ${t('card.ask.question_n', { n: i + 1 }, locale)}`, '', q.prompt];
    if (q.options.length) lines.push('', ...q.options.map(o => o.description
      ? `- ${o.label}${separator}${o.description.replace(/\n/g, '\n  ')}` : `- ${o.label}`));
    return lines.join('\n');
  }).join('\n\n') + '\n';
  const diff = ask.questions[0]?.diff;
  return diff === undefined ? questions : questions + '\n## Diff\n\n' + diff;
}

async function sendPromptAttachment(
  ask: PendingAsk,
  upload: typeof uploadFile,
  deliver: (content: string, uuid: string | undefined) => Promise<string>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-'));
  try {
    const path = join(dir, `ask-${ask.askId.replace(/[^\w-]/g, '_').slice(0, 40)}-question.md`);
    writeFileSync(path, askPromptAttachmentText(ask), { mode: 0o600 });
    const fileKey = await upload(ask.larkAppId, path);
    if (ask.questions[0]?.diff !== undefined && !fileKey) throw new Error('Missing diff attachment key');
    const uuid = ask.dispatchUuid
      ? `askf_${createHash('sha256').update(ask.dispatchUuid).digest('hex').slice(0, 32)}`
      : undefined;
    const receipt = await deliver(JSON.stringify({ file_key: fileKey }), uuid);
    if (ask.questions[0]?.diff !== undefined && !receipt) throw new Error('Missing diff attachment receipt');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function renderAskCardWithCap(
  ask: PendingAsk,
  result: AskResult | undefined,
  opts: { confirmEmptyArmed?: boolean } | undefined,
  promptCap: number,
  descriptionCap: number,
  density: AskDensity,
  diffElements?: Record<string, unknown>[],
  valueCap?: number,
  includeI18n = true,
): { json: string; descriptionsTruncated: boolean } {
  const locale = localeForBot(ask.larkAppId);
  const now = Date.now();
  const mention = askMention(ask, result);
  const presentation = askPresentation(ask);
  const prompt = (text: string) => (isPermissionApprovalAsk(ask) || ask.literalPrompt
    ? escapeAnswerText
    : escapeQuestion)(capPrompt(text, promptCap, locale));
  const elements: Array<Record<string, unknown>> = [];
  if (ask.deliveryTarget) {
    elements.push(markdownNode(larkCardText(locale, loc => t('card.ask.document_origin', {
      document: ask.deliveryTarget!.fileToken, comment: ask.deliveryTarget!.commentId,
    }, loc), includeI18n), { text_size: 'notation' }));
  }
  if (diffElements) elements.push(...diffElements);
  // Caller Markdown (`--body-file`) above the question; mentions were removed on admission.
  // It is never shortened: the byte fitter cuts option descriptions and the question first.
  if (ask.bodyMarkdown) elements.push({ tag: 'markdown', content: ask.bodyMarkdown });
  const afterBody = elements.length;
  // Any card shell field switches to the shell look: compact footers, a status tag next to a
  // caller title, plain-language endings. Without one the card is exactly what it always was.
  const shell = hasAskCardShell(ask);
  const boldQuestion = ask.bodyMarkdown !== undefined;
  let header: Record<string, unknown>;
  let descriptionsTruncated: boolean;
  if (!result && density === 'list') {
    // Too large for any control within the element limit: list it, answer by chat reply.
    const body = buildAskListBody(ask, { locale, prompt, descriptionCap, boldQuestion, includeI18n });
    header = pendingHeader(ask, locale, 'text_reply', includeI18n);
    if (mention) elements.push({ tag: 'markdown', content: mention });
    // A click-only ask that reached the list fallback has no controls and text
    // replies are rejected: never tell the reader to answer in chat. The
    // dispatcher's post-render control gate rejects this card before send.
    const listHint = (loc: Locale) => ask.allowTextReply === false
      ? ''
      : ask.deliveryTarget || isNativeAsyncAskOrigin(ask.originKind)
        ? askReplyHint(ask, loc) ?? ''
        : t('card.ask.list_reply_hint', undefined, loc);
    elements.push(...body.elements, shell
      ? askLocalizedFooter(locale, loc => ({
        first: shellPendingFooterLine(ask, loc, listHint(loc), now),
        extraLines: [body.descriptionsTruncated ? t('card.ask.descriptions_truncated', undefined, loc) : ''],
      }), includeI18n)
      : askLocalizedFooter(locale, loc => ({
        first: deadlineLine(ask, loc),
        extraLines: [
          listHint(loc),
          body.descriptionsTruncated ? t('card.ask.descriptions_truncated', undefined, loc) : '',
        ],
      }), includeI18n));
    descriptionsTruncated = body.descriptionsTruncated;
  } else if (presentation === 'input_form') {
    const capped = { ...ask, questions: ask.questions.map(q => ({ ...q, prompt: capPrompt(q.prompt, promptCap, locale) })) };
    const body = renderAskFormBody(capped, locale, result, Math.min(300, promptCap),
      { mention, descriptionCap, density, boldQuestion, shell, includeI18n });
    header = result ? settledHeader(ask, result, locale, undefined, includeI18n) : pendingHeader(ask, locale, presentation, includeI18n);
    elements.push(...body.elements);
    descriptionsTruncated = body.descriptionsTruncated;
  } else if (result) {
    const permission = permissionAskSettleStatus(ask, result, locale);
    const permissionHeadline = permission?.headline
      ? larkCardText(locale, loc => permissionAskSettleStatus(ask, result, loc)?.headline ?? '', includeI18n)
      : undefined;
    // A long invalidation reason is terminal text too: bound it by the same
    // budget-aware cap as the answer so it cannot force the diff preview to shrink.
    const rawReason = result.kind === 'invalidated' ? (result.reason ?? '') : '';
    const reasonText = (loc: Locale) => valueCap !== undefined && rawReason.length > valueCap
      ? escapeAnswerText(capChars(rawReason, valueCap)) + t('card.ask.value_truncated', undefined, loc)
      : escapeAnswerText(rawReason);
    // A shell card says how it ended in its footer (see shellSettledFooterLine), not in the body.
    const detail: LarkLocalizedText | undefined = permission
      ? larkCardText(locale, loc => permissionAskSettleStatus(ask, result, loc)!.detail, includeI18n)
      : shell || result.kind !== 'invalidated' ? undefined
        : result.failureCode === 'claimant_gone'
          ? larkCardText(locale, loc => t('card.ask.invalidated_claimant_gone', undefined, loc), includeI18n)
          : result.failureCode === 'answer_undelivered'
            ? larkCardText(locale, loc => t('card.ask.invalidated_answer_undelivered', undefined, loc), includeI18n)
            : rawReason ? larkCardText(locale, reasonText, includeI18n) : undefined;
    // A button-row card settles flat (question, then 「✓ option」) like it was drawn.
    const settledDensity = askRowLayoutApplies(ask) && (density === 'rows' || density === 'compact') ? 'bare' : density;
    const body = buildAskSettledBody(ask, result, { locale, prompt, descriptionCap, detail, density: settledDensity, valueCap, boldQuestion, includeI18n });
    header = settledHeader(ask, result, locale, permissionHeadline, includeI18n);
    elements.push(...body.elements);
    if (permission?.autoApproveEnabled) {
      elements.push(buildDisablePermissionAutoApproveElement(ask.larkAppId, locale, includeI18n));
    }
    elements.push(askLocalizedFooter(locale, loc => ({
      first: shell ? shellSettledFooterLine(ask, result, loc, now) : result.kind === 'answered'
        ? submittedByLine(result.by, ask, loc) : deadlineLine(ask, loc),
    }), includeI18n));
    descriptionsTruncated = body.descriptionsTruncated;
  } else {
    const confirmEmptyArmed = !!opts?.confirmEmptyArmed;
    const body = buildAskChoiceBody(ask, { locale, density, prompt, descriptionCap, confirmEmptyArmed, boldQuestion, includeI18n });
    header = pendingHeader(ask, locale, presentation, includeI18n);
    if (mention) elements.push({ tag: 'markdown', content: mention });
    elements.push(...body.elements, shell
      ? askLocalizedFooter(locale, loc => ({
        first: shellPendingFooterLine(ask, loc, askReplyHint(ask, loc), now),
        extraLines: [body.descriptionsTruncated ? t('card.ask.descriptions_truncated', undefined, loc) : ''],
      }), includeI18n)
      : askLocalizedFooter(locale, loc => ({
        first: deadlineLine(ask, loc),
        extraLines: [
          askReplyHint(ask, loc) ?? '',
          body.descriptionsTruncated ? t('card.ask.descriptions_truncated', undefined, loc) : '',
        ],
      }), includeI18n));
    descriptionsTruncated = body.descriptionsTruncated;
  }
  // A rule between the caller Markdown and a question drawn without its grey block (a question
  // in a grey block is already set apart).
  if (ask.bodyMarkdown) {
    const next = elements.slice(afterBody).find(e => !(e.tag === 'markdown' && e.content === mention));
    const first = next?.tag === 'form' ? (next.elements as Array<Record<string, unknown>> | undefined)?.[0] : next;
    if (!(first?.tag === 'column_set' && first.background_style === 'qblock')) elements.splice(afterBody, 0, { tag: 'hr' });
  }
  return { descriptionsTruncated, json: JSON.stringify({
    schema: '2.0', config: askCardConfig(), header, body: { vertical_spacing: '12px', elements },
  }) };
}

/**
 * 从 form_value 中推断问题数量（取最大 qN 索引 + 1，最少 1）。
 */
function guessQuestionCount(formValue: Record<string, unknown>): number {
  let max = -1;
  for (const key of Object.keys(formValue)) {
    const m = key.match(/^q(\d+)$/);
    if (m) {
      const idx = parseInt(m[1]!, 10);
      if (idx > max) max = idx;
    }
  }
  return max >= 0 ? max + 1 : 1;
}

/**
 * 防御式解析 Lark form_value，将每个 q<i> 字段的编码选项解析为选中 key 数组。
 *
 * 字段值可能为：
 *  - string[]（multi_select_static 多选）
 *  - string（select_static 单选，或 comma/semicolon 分隔的字符串）
 *
 * 每个编码值格式为 `<questionIndex>::<key>`，只收集 prefix 匹配的条目并剥去前缀。
 * 导出供单元测试直接调用。
 */
export function parseFormSelections(
  formValue: Record<string, unknown>,
  questionCount: number,
): string[][] {
  const result: string[][] = [];
  for (let i = 0; i < questionCount; i++) {
    const raw = formValue[`q${i}`];
    // 规范化为字符串数组
    let tokens: string[];
    if (Array.isArray(raw)) {
      tokens = raw.filter((v): v is string => typeof v === 'string');
    } else if (typeof raw === 'string') {
      // 逗号或分号分隔的备用格式
      tokens = raw.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    } else {
      tokens = [];
    }
    // 筛选出 prefix 匹配 `i::` 的 token，剥去前缀取 key
    const prefix = `${i}::`;
    const keys = tokens
      .filter((t) => t.startsWith(prefix))
      .map((t) => t.slice(prefix.length));
    result.push(keys);
  }
  return result;
}

/**
 * 点击者没有答复权限时，向 owner 弹一张授权卡（复用对话路径那套 grant 卡 + pending 表），
 * 并把 toast 从死胡同「你没有权限」换成「已申请授权，通过后再点一次」。
 *
 * **授权通过后仍需再点一次**：ask 的答案取决于点的是哪个按钮，daemon 无从代替用户决定，
 * 所以不像对话路径那样重放触发消息（ask-grant-request 故意不挂 messageData）。这里
 * 也不动 broker 状态——unauthorized 本来就不改 ask，ask 保持 pending 等着被再点。
 *
 * ask 已失效 / 已 settle / nonce 不匹配时不发卡：授权也救不回一个已结束或不存在的 ask。
 * 这几条正常由 broker 先判（它的门序是 stale → already_settled → unauthorized），这里
 * 再自查一遍是纵深防御——把「不为已决的 ask 骚扰 owner」从对 broker 内部顺序的隐式依赖
 * 变成本函数自己的显式前置条件（pi review F2）。
 */
function escalateUnauthorized(
  askId: string,
  nonce: string,
  clickerOpenId: string,
  locale: Locale | undefined,
  deps: AskCardActionDeps,
): { toast: { type: string; content: string } } {
  const ask = getAskSnapshot(askId);
  if (!ask || ask.settled || ask.nonce !== nonce) return staleToast(locale);
  // A responder lock is not a missing group grant. Never ask the owner to
  // grant a forwarded-card clicker access to the document author's decision.
  if (ask.deliveryTarget) {
    return { toast: { type: 'warning', content: t('card.ask.toast.unauthorized', undefined, locale) } };
  }
  const requestGrant = deps.requestGrant ?? requestGrantForAskClicker;
  const outcome = requestGrant(
    {
      larkAppId: ask.larkAppId,
      chatId: ask.chatId,
      cardMessageId: ask.cardMessageId,
      rootMessageId: typeof ask.cardRootMessageId === 'string' && ask.cardRootMessageId.startsWith('om_')
        ? ask.cardRootMessageId
        : ask.rootMessageId,
      chatType: ask.chatType,
    },
    clickerOpenId,
  );
  switch (outcome) {
    case 'sent':
      return { toast: { type: 'info', content: t('card.ask.toast.grant_requested', undefined, locale) } };
    case 'pending':
      return { toast: { type: 'info', content: t('card.ask.toast.grant_pending', undefined, locale) } };
    case 'denied':
      // owner 已明确拒绝，还在冷却期 —— 说实话，别谎报「等 owner 处理」。
      return { toast: { type: 'warning', content: t('card.ask.toast.grant_denied', undefined, locale) } };
    case 'unavailable':
      // 发不出授权卡（开放模式无 owner / owner 关了自动发卡）→ 回落原文案。
      return { toast: { type: 'warning', content: t('card.ask.toast.unauthorized', undefined, locale) } };
  }
}

function toastForOutcome(outcome: AskClickOutcome, locale?: Locale): { toast: { type: string; content: string } } | undefined {
  switch (outcome) {
    case 'accepted':
      return undefined;
    case 'unauthorized':
      return { toast: { type: 'warning', content: t('card.ask.toast.unauthorized', undefined, locale) } };
    case 'already_settled':
      return { toast: { type: 'info', content: t('card.ask.toast.already_settled', undefined, locale) } };
    case 'stale':
      return staleToast(locale);
    case 'invalid_custom':
      return { toast: { type: 'warning', content: t('card.ask.toast.invalid_custom', undefined, locale) } };
    case 'draft_conflict':
      return { toast: { type: 'warning', content: t('card.ask.toast.draft_conflict', undefined, locale) } };
    case 'toggled':
      // 累积勾选，不弹 toast
      return undefined;
    case 'invalid_form':
    case 'invalid_choice':
      return { toast: { type: 'warning', content: locale === 'en' ? 'Complete the required fields and check their formats; your draft is unchanged.' : '请补齐必填项并检查格式；已填内容保留，尚未提交。' } };
    case 'needs_empty_confirm':
      // 正常路径由 handleAskCardAction 提前拦成 arm 卡片响应，不会走到这里；
      // 兜底给个 warning toast，避免静默。
      return { toast: { type: 'warning', content: t('card.ask.toast.empty_confirm_needed', undefined, locale) } };
  }
}

function answererLockedToast(
  pending: PendingAsk,
  locale: Locale | undefined,
  deps: AskCardActionDeps,
): { toast: { type: string; content: string } } {
  const answererOpenId = pending.answererOpenId;
  let rawWho = pending.answererLabel;
  if (!rawWho && answererOpenId) {
    try {
      rawWho = deps.resolveAnswererName
        ? deps.resolveAnswererName(pending.larkAppId, answererOpenId)
        : getIdentity(pending.larkAppId, answererOpenId)?.name;
    } catch {
      rawWho = undefined;
    }
  }
  const who = rawWho ? sanitizeAskAnswererLabel(rawWho) : undefined;
  return {
    toast: {
      type: 'warning',
      content: who
        ? t('card.ask.toast.unauthorized_only_answerer', { who }, locale)
        : t('card.ask.toast.unauthorized', undefined, locale),
    },
  };
}

function staleToast(locale?: Locale): { toast: { type: string; content: string } } {
  return { toast: { type: 'warning', content: t('card.ask.toast.stale', undefined, locale) } };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return Number.NaN;
}

type AllowAlwaysPrep =
  | { kind: 'proceed'; revertOnReject?: () => Promise<void> }
  | { kind: 'reject'; response: { toast: { type: string; content: string } } };

function needsPermissionAllowAlways(
  pending: PendingAsk | undefined,
  nonce: string,
  by: string,
  allSelections: ReadonlyArray<ReadonlyArray<string>>,
  emptyExtraFields = true,
): pending is PendingAsk {
  if (!pending || !isHookPermissionAsk(pending) || !emptyExtraFields) {
    return false;
  }
  // Strict single-question, single-option arity check: malformed/multi-selection
  // submissions must be rejected synchronously by the broker without touching disk.
  if (allSelections.length !== 1 || allSelections[0]?.length !== 1 || allSelections[0][0] !== PERMISSION_ALLOW_ALWAYS_KEY) {
    return false;
  }
  // Stale, settled, expired, origin-changed, or responder-locked asks fall through
  // to the broker without mutating bots.json so the caller receives the accurate outcome.
  if (pending.settled || pending.nonce !== nonce) return false;
  if (!isPermissionAskOriginCurrent(pending.askId)) return false;
  if (pending.deadlineAt !== 0 && Date.now() >= pending.deadlineAt) return false;
  if (pending.answererOpenId && pending.answererOpenId !== by) return false;
  return true;
}

async function preparePermissionAllowAlways(
  pending: PendingAsk,
  by: string,
  locale: Locale,
  deps: AskCardActionDeps,
): Promise<AllowAlwaysPrep> {
  const checkAdmin = deps.isBotAdmin ?? isBotAdmin;
  if (!checkAdmin(pending.larkAppId, by)) {
    return {
      kind: 'reject',
      response: {
        toast: {
          type: 'warning',
          content: t('card.ask.toast.permission_auto_approve_admin_only', undefined, locale),
        },
      },
    };
  }

  const setAutoApprove = deps.setAutoApprovePermissionRequests ?? setBotAutoApprovePermissionRequests;
  let saved: PermissionAutoApproveWriteResult;
  try {
    saved = await setAutoApprove(pending.larkAppId, true);
  } catch (err) {
    logger.warn(`[ask:${pending.askId}] failed to enable autoApprovePermissionRequests for ${pending.larkAppId}: ${err instanceof Error ? err.message : String(err)}`);
    return {
      kind: 'reject',
      response: {
        toast: {
          type: 'error',
          content: t('card.ask.toast.permission_auto_approve_save_failed', undefined, locale),
        },
      },
    };
  }
  if (!saved.ok) {
    logger.warn(`[ask:${pending.askId}] failed to enable autoApprovePermissionRequests for ${pending.larkAppId}: ${saved.reason}`);
    return {
      kind: 'reject',
      response: {
        toast: {
          type: 'error',
          content: t('card.ask.toast.permission_auto_approve_save_failed', undefined, locale),
        },
      },
    };
  }
  const savedEpoch = 'epoch' in saved ? saved.epoch : undefined;
  return {
    kind: 'proceed',
    revertOnReject: saved.changed
      ? async () => {
          const current = getAskSnapshot(pending.askId);
          if (current?.result?.kind === 'answered' && permissionAnswerAllowsAlways(current.result)) return;
          try {
            const rollback = await setAutoApprove(
              pending.larkAppId,
              false,
              savedEpoch !== undefined ? { expectedEpoch: savedEpoch } : undefined,
            );
            if (!rollback.ok) {
              logger.warn(`[ask:${pending.askId}] failed to rollback autoApprovePermissionRequests for ${pending.larkAppId}: ${rollback.reason}`);
            }
          } catch (err) {
            logger.warn(`[ask:${pending.askId}] failed to rollback autoApprovePermissionRequests for ${pending.larkAppId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      : undefined,
  };
}

function buildDisablePermissionAutoApproveElement(larkAppId: string, locale: Locale, includeI18n = true): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [{
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        type: 'default',
        size: 'small',
        text: plainText(larkCardText(locale, loc => t('card.ask.permission_disable_auto_approve_btn', undefined, loc), includeI18n)),
        behaviors: [{
          type: 'callback',
          value: {
            action: PERMISSION_AUTO_APPROVE_DISABLE_ACTION,
            lark_app_id: larkAppId,
          },
        }],
      }],
    }],
  };
}

/** 「由 <who> 关闭」: a known name as text; an unknown `ou_` keeps the native `<person>`
 *  tag (the historical behaviour) so a cold local cache never hides the admin's name. */
function disabledByLine(by: string, locale: Locale, larkAppId?: string): string {
  const grey = (text: string) => `<font color='grey'>${text}</font>`;
  if (/^ou_[A-Za-z0-9_-]+$/.test(by)) {
    const name = askActorName(by, { larkAppId });
    if (name) return grey(t('card.ask.footer.disabled_by', { by: askActorText(name) }, locale));
    const [before = '', after = ''] = t('card.ask.footer.disabled_by', { by: '\u0000' }, locale).split('\u0000');
    const person = `<person id='${by}' show_name=true show_avatar=false style='normal'></person>`;
    return `${before ? grey(before) : ''}${person}${after ? grey(after) : ''}`;
  }
  return grey(t('card.ask.footer.disabled_by', { by: askActorText(by) }, locale));
}

/** Terminal Card 2.0 rendered in-place after an admin clicks 「关闭自动允许」. */
export function buildPermissionAutoApproveDisabledCard(locale: Locale, by?: string, larkAppId?: string): string {
  const elements: Array<Record<string, unknown>> = [
    markdownNode(larkCardText(locale, loc => t('card.ask.permission_auto_approve_disabled_detail', undefined, loc), true)),
  ];
  if (by) {
    elements.push(askLocalizedFooter(locale, loc => ({ first: disabledByLine(by, loc, larkAppId) }), true));
  }
  return JSON.stringify({
    schema: '2.0',
    config: askCardConfig(),
    header: {
      title: plainText(larkCardText(locale, loc => t('card.ask.header.permission_auto_approve_disabled', undefined, loc), true)),
      template: 'grey',
      padding: '12px 12px 12px 12px',
    },
    body: {
      vertical_spacing: '12px',
      elements,
    },
  });
}

async function handleDisablePermissionAutoApproveAction(
  data: AskCardActionData,
  deps: AskCardActionDeps,
): Promise<{ toast: { type: string; content: string } } | Record<string, unknown>> {
  const targetAppId = asString(data.action?.value?.lark_app_id);
  const receivingAppId = deps.larkAppId;
  const by = data.operator?.open_id;
  const fallbackLocale = localeForBot(receivingAppId ?? targetAppId);

  // Require both a verified receiving app id and an exact match with the button's
  // target app id — never fall back to an untrusted payload lark_app_id.
  if (!receivingAppId || !targetAppId || targetAppId !== receivingAppId) {
    return staleToast(fallbackLocale);
  }
  const appId = receivingAppId;
  const locale = localeForBot(appId);

  const checkAdmin = deps.isBotAdmin ?? isBotAdmin;
  if (!by || !checkAdmin(appId, by)) {
    return {
      toast: {
        type: 'warning',
        content: t('card.ask.toast.permission_auto_approve_admin_only_disable', undefined, locale),
      },
    };
  }

  const setAutoApprove = deps.setAutoApprovePermissionRequests ?? setBotAutoApprovePermissionRequests;
  let saved: PermissionAutoApproveWriteResult;
  try {
    saved = await setAutoApprove(appId, false);
  } catch (err) {
    logger.warn(`[ask:permission-auto-approve:${appId}] failed to disable autoApprovePermissionRequests: ${err instanceof Error ? err.message : String(err)}`);
    return {
      toast: {
        type: 'error',
        content: t('card.ask.toast.permission_auto_approve_save_failed', undefined, locale),
      },
    };
  }
  if (!saved.ok) {
    logger.warn(`[ask:permission-auto-approve:${appId}] failed to disable autoApprovePermissionRequests: ${saved.reason}`);
    return {
      toast: {
        type: 'error',
        content: t('card.ask.toast.permission_auto_approve_save_failed', undefined, locale),
      },
    };
  }
  const cardMsgId = data.context?.open_message_id ?? data.open_message_id;
  if (cardMsgId) {
    disabledPermissionCards.set(`${appId}:${cardMsgId}`, Date.now());
  }
  return JSON.parse(buildPermissionAutoApproveDisabledCard(locale, by, appId)) as Record<string, unknown>;
}
