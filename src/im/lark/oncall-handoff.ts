import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { OncallFormStore } from '../../services/oncall-form-store.js';
import { resolveEffectiveOncallPolicy, type OncallForwardMode } from '../../services/oncall-group-policy.js';
import {
  OncallGroupStore,
  oncallForwardingPending,
  oncallSourceEnabled,
  pendingOncallMessageIds,
  sourceGroupChatId,
  type OncallGroupRequest,
  type OncallGroupSource,
} from '../../services/oncall-group-store.js';
import { privateIntakeDeliveryId } from '../../services/oncall-private-intake.js';
import { withFileLock } from '../../utils/file-lock.js';
import { logger } from '../../utils/logger.js';
import { replyMessage } from './client.js';
import { extractLarkBusinessCode, LARK_CODE_FORWARD_RESTRICTED } from './lark-errors.js';
import { buildOncallGroupColumn } from './oncall-card-actions.js';
import { attachOncallGroupButton, type OncallCardContext } from './oncall-card-button.js';
import { assertPrivateOncallCardAccess, oncallCardUnchangeable } from './oncall-context.js';
import { getSession } from '../../services/session-store.js';
import { replyFooterHomeAnchorForRecord, stripReplyFooterSessionNameForRecord } from './reply-footer-home.js';

function sessionRowForFooter(sessionId: string | undefined) {
  if (!sessionId) return undefined;
  try { return getSession(sessionId); } catch { return undefined; }
}

/** Feedback readback drops button behaviors. Rebuild from current persisted
 * session state, including cards from earlier turns. */
export function reconcileOncallReplyCard(appId: string, messageId: string, card: Record<string, any>): Record<string, any> {
  const source = new OncallGroupStore(config.session.dataDir).findSource(appId, messageId);
  if (!source) return card;
  const raw = JSON.stringify(card);
  return JSON.parse(attachOncallGroupButton(raw, getBot(appId).config.oncallGroup, source.chatId, 'group', {
    appId, sessionId: source.sessionId, questionId: source.questionId, phase: 'final', nativeLink: source.nativeLink, messageId, privateIntake: source.privateIntake,
  }));
}

/** One permanent invitation per created group; failures never recreate a ticket. */
export async function prepareOncallGroupInvite(source: OncallGroupSource, beforeWrite?: () => void): Promise<void> {
  const groups = new OncallGroupStore(config.session.dataDir);
  await withFileLock(join(config.session.dataDir, 'oncall-groups', `invite-${groups.handoffKey(source)}`), async () => {
    const request = groups.getRequest(source);
    if (request?.status !== 'succeeded' || !request.openChatId || (source.privateIntake && !request.pendingOriginReplyTo)) return;
    if (source.privateIntake) await assertPrivateOncallCardAccess(source, { open_id: source.privateIntake.ownerOpenId });
    beforeWrite?.();
    const { getChatInviteLink } = await import('./client.js');
    const inviteLink = request.inviteLink ?? await getChatInviteLink(source.appId, request.openChatId);
    if (!request.inviteLink) groups.finish(source, { status: 'succeeded', inviteLink }, request.attemptId);
    if (!request.pendingOriginReplyTo) return;
    const card = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: '人工 Oncall 群已创建' } },
      { tag: 'column_set', columns: [buildOncallGroupColumn({ href: inviteLink, status: '进入人工 Oncall 群', joinGroup: true })] },
    ] } });
    try {
      if (source.privateIntake) await assertPrivateOncallCardAccess(source, { open_id: source.privateIntake.ownerOpenId });
      beforeWrite?.();
      await replyMessage(source.appId, request.pendingOriginReplyTo, card, 'interactive', true,
        privateIntakeDeliveryId(source.appId, `origin-join:${request.openChatId}:${request.pendingOriginReplyTo}`),
        undefined, { beforeWrite });
    } catch (error) {
      if (oncallCardUnchangeable(error) !== 'gone') throw error;
    }
    groups.finish(source, { status: 'succeeded', pendingOriginReplyTo: undefined }, request.attemptId);
  });
}

export interface OncallCardRefreshOutcome {
  /** Message ids whose card patch was actually applied during this refresh. */
  patchedMessageIds: string[];
  /** Message ids whose card is expired/withdrawn and therefore could not be patched. */
  unchangeableMessageIds: string[];
}

export async function refreshOncallSessionCard(source: OncallGroupSource, options: {
  /** The reconcile loop prepares invitations itself, under its own backoff. */
  prepareInvite?: boolean;
  /** Called for each card that is past Lark's edit window. */
  onExpired?: (messageId: string) => void;
  beforeWrite?: () => void;
} = {}): Promise<OncallCardRefreshOutcome> {
  const started = performance.now();
  const groups = new OncallGroupStore(config.session.dataDir);
  if (options.prepareInvite !== false) {
    await prepareOncallGroupInvite(source, options.beforeWrite).catch(() => logger.warn('[oncall-group] Native group invitation is unavailable; retrying with the existing group'));
  }
  const beforeRefresh = groups.getRequest(source);
  const { TurnReplyCardStore } = await import('../../services/turn-reply-card.js');
  const client = await import('./client.js');
  const cards = new TurnReplyCardStore(config.session.dataDir);
  const failures: unknown[] = [];
  const outcome: OncallCardRefreshOutcome = { patchedMessageIds: [], unchangeableMessageIds: [] };
  const carriers = groups.sessionSources(source);
  for (const carrier of carriers) {
    const key = carrier.sessionId ? { larkAppId: carrier.appId, sessionId: carrier.sessionId,
      turnId: carrier.questionId, dispatchAttempt: carrier.dispatchAttempt } : undefined;
    const context: OncallCardContext = { appId: carrier.appId, sessionId: carrier.sessionId,
      questionId: carrier.questionId, phase: 'final', nativeLink: carrier.nativeLink, messageId: carrier.messageId, privateIntake: carrier.privateIntake };
    const compose = (raw: string) => attachOncallGroupButton(raw, getBot(carrier.appId).config.oncallGroup, carrier.chatId, 'group', context);
    // Record the id at the exact PATCH-success boundary: once the update API
    // resolves the card is visibly showing the new state, even if a later record
    // write or markCardsRefreshed bookkeeping fails. That later failure must not
    // make the caller send a duplicate post-ACK DM for content already on the card.
    const patch = async (id: string, card: string) => {
      if (options.beforeWrite) await client.updateMessage(carrier.appId, id, card, { beforeWrite: options.beforeWrite });
      else await client.updateMessage(carrier.appId, id, card);
      if (!outcome.patchedMessageIds.includes(id)) outcome.patchedMessageIds.push(id);
    };
    const record = key ? cards.read(key) : undefined;
    try {
      if (key && record?.messageId === carrier.messageId) {
        const { buildTurnReplyCard, replyCardPresentation } = await import('./turn-reply-card.js');
        const footerHomeAnchor = replyFooterHomeAnchorForRecord(record, sessionRowForFooter(record.sessionId));
        await cards.update(key, { kind: 'refresh' }, {
          beforeEffect: () => {
            options.beforeWrite?.();
            const current = groups.findSource(carrier.appId, carrier.messageId);
            if (current?.chatId !== carrier.chatId || current.questionId !== carrier.questionId) throw new Error('Reply card question changed');
          },
          send: async () => { throw new Error('An Oncall refresh cannot create a reply card'); },
          patch: (id, card) => patch(id, stripReplyFooterSessionNameForRecord(record, footerHomeAnchor, card)),
          isWithdrawn: () => false,
          render: state => compose(buildTurnReplyCard(state, { ...replyCardPresentation(getBot(carrier.appId).config, carrier.chatId), canStop: false })),
        });
        // The store may skip the PATCH when the rendered body is unchanged (the
        // card already shows the desired state); treat a settled update as visible.
        if (!outcome.patchedMessageIds.includes(carrier.messageId)) outcome.patchedMessageIds.push(carrier.messageId);
      } else if (carrier.cardJson) {
        // Legacy cards have no unified store record. Trust only the actual
        // delivery target captured with the source; rootId/sessionAnchorId is a
        // prepared anchor, and sources persisted without that proof fail closed.
        const raw = carrier.cardJson;
        const legacyRecord = { chatId: carrier.chatId, sessionId: carrier.sessionId, rootId: carrier.rootId,
          messageId: carrier.messageId, deliveredTarget: carrier.deliveredTarget };
        const footerHomeAnchor = replyFooterHomeAnchorForRecord(legacyRecord, sessionRowForFooter(carrier.sessionId));
        const cardKey = createHash('sha256').update(JSON.stringify([carrier.appId, carrier.messageId])).digest('hex');
        const lock = join(config.session.dataDir, 'oncall-groups', `card-${cardKey}`);
        await withFileLock(lock, async () => {
          options.beforeWrite?.();
          const card = stripReplyFooterSessionNameForRecord(legacyRecord, footerHomeAnchor, compose(raw));
          await patch(carrier.messageId, card);
        });
      }
    } catch (error) {
      const unchangeable = oncallCardUnchangeable(error);
      if (!unchangeable) failures.push(error);
      else {
        outcome.unchangeableMessageIds.push(carrier.messageId);
        if (unchangeable === 'expired') options.onExpired?.(carrier.messageId);
      }
    }
  }
  if (failures.length) {
    const aggregate = new AggregateError(failures, '部分结果卡的人工入口更新失败，将重试');
    (aggregate as AggregateError & { refreshOutcome?: OncallCardRefreshOutcome }).refreshOutcome = outcome;
    throw aggregate;
  }
  if (beforeRefresh && (beforeRefresh.status === 'succeeded' || beforeRefresh.cardRefreshPending)) {
    // Every exit after the PATCH boundary must carry the outcome: the cards are
    // already visibly updated, so a failure in mark/read/log bookkeeping must not
    // make the caller send a duplicate post-ACK DM. Wrap the whole tail, not each
    // statement, so a later read failure is covered too.
    try {
      groups.markCardsRefreshed(source, beforeRefresh, carriers.map(item => item.messageId));
      if (beforeRefresh.attemptId && beforeRefresh.cardRefreshPending && groups.getRequest(source)?.cardRefreshPending === false) {
        logger.info(`[oncall-group] Card refresh settled attempt=${beforeRefresh.attemptId} elapsedMs=${Math.round(performance.now() - started)}`);
      }
    } catch (error) {
      (error as Error & { refreshOutcome?: OncallCardRefreshOutcome }).refreshOutcome = outcome;
      throw error;
    }
  }
  return outcome;
}

function isOncallFormMessage(message: any): boolean {
  if (message.msg_type !== 'interactive') return false;
  const walk = (value: any): boolean => {
    if (!value || typeof value !== 'object') return false;
    if (value.element_id === 'botmux_oncall_form_state' || String(value.value?.action ?? '').startsWith('oncall_group_form_')) return true;
    return Object.values(value).some(item => typeof item === 'object' && walk(item));
  };
  try { return walk(JSON.parse(message.body?.content ?? '')); }
  catch { return false; }
}

/** Read the consultation's original container before claiming: a partial or failed scan
 * must not silently produce a ticket with an incomplete conversation. */
export async function snapshotOncallConversation(
  source: OncallGroupSource,
  options: { cutoffMs?: number; forwardMode?: OncallForwardMode } = {},
): Promise<{ messageIds: string[]; cutoffMs: number; forwardMode: OncallForwardMode }> {
  const cutoffMs = options.cutoffMs ?? Date.now();
  const forwardMode = options.forwardMode ?? resolveEffectiveOncallPolicy(getBot(source.appId).config.oncallGroup, sourceGroupChatId(source))?.forwardMode ?? 'individual';
  if (forwardMode === 'none') return { messageIds: [], cutoffMs, forwardMode };
  const client = await import('./client.js');
  const store = new OncallGroupStore(config.session.dataDir);
  const known = store.messageIds(source);
  const otherSessions = store.otherSessionScope(source);
  const excluded = otherSessions.messages;
  let messages: any[];
  let verifiedThread = false;
  const rootId = source.privateIntake?.rootMessageId ?? source.rootId;
  if (rootId?.startsWith('om_')) {
    const thread = await client.listThreadMessagesWithContext(source.appId, source.chatId, rootId, 0);
    messages = thread.messages;
    verifiedThread = thread.verifiedThread;
    if (source.privateIntake) {
      // A quoted DM can belong to the consultation without appearing in its Lark thread.
      const listed = new Set(messages.map(item => item.message_id));
      for (const id of known.filter(id => !listed.has(id))) {
        const detail = await client.getMessageDetail(source.appId, id, { userCardContent: false });
        const item = detail?.items?.find((row: any) => row.message_id === id && row.chat_id === source.chatId);
        if (!item) throw new Error('本次私聊的消息暂不可读取，请稍后重试');
        messages.push(item);
      }
    }
  } else {
    const firstId = known[0] ?? source.questionId;
    messages = await client.listChatMessagesUntil(source.appId, source.chatId, { stopAfter: item => item.message_id === firstId });
    if (!messages.some(item => item.message_id === firstId)) throw new Error('无法读取本次问题，请重试');
  }
  const first = messages.find(item => item.message_id === (known[0] ?? source.questionId));
  if (!first || !Number.isFinite(Number(first.create_time))) throw new Error('无法确定当前会话的开始位置，请重试');
  // A new session may reuse the topic container after a reset. Its first
  // registered message bounds the preceding session, even if clicked later.
  const nextSessionStart = verifiedThread ? Math.min(...messages.filter(item => otherSessions.starts.has(item.message_id) && Number(item.create_time) > Number(first.create_time)).map(item => Number(item.create_time))) : Infinity;
  const formMessageIds = new OncallFormStore(config.session.dataDir).publishedMessageIds(source);
  const members = new Set(known);
  messages = messages.filter(item => !item.deleted && !formMessageIds.has(item.message_id) && !isOncallFormMessage(item) && Number.isFinite(Number(item.create_time))
    && Number(item.create_time) >= Number(first.create_time) && Number(item.create_time) <= cutoffMs && Number(item.create_time) < nextSessionStart)
    .sort((a, b) => Number(a.create_time) - Number(b.create_time));
  messages = messages.filter(item => {
    if (!known.includes(item.message_id) && (excluded.has(item.message_id) || excluded.has(item.parent_id))) {
      excluded.add(item.message_id);
      return false;
    }
    if (verifiedThread || members.has(item.message_id) || members.has(item.parent_id) || members.has(item.root_id)) {
      members.add(item.message_id);
      return true;
    }
    return false;
  });
  const messageIds = [...new Set(messages.map(item => item.message_id).filter(id => typeof id === 'string' && /^om_[a-zA-Z0-9]+$/.test(id)))];
  if (!messageIds.includes(source.questionId) || !messageIds.includes(source.messageId)) throw new Error('原问题或回复卡暂不可读取，请稍后重试');
  if (source.privateIntake && source.sessionId?.startsWith('oncall-private-')) {
    return { messageIds: messageIds.filter(id => id !== rootId), cutoffMs, forwardMode };
  }
  return { messageIds, cutoffMs, forwardMode };
}

export async function forwardOncallConversation(source: OncallGroupSource, owns: () => boolean = () => true): Promise<void> {
  const mayForward = () => owns() && oncallSourceEnabled(getBot(source.appId).config.oncallGroup, source);
  const store = new OncallGroupStore(config.session.dataDir);
  const key = store.handoffKey(source);
  await withFileLock(join(config.session.dataDir, 'oncall-groups', `handoff-${key}`), async () => {
    let request = store.getRequest(source);
    if (!mayForward()) return;
    if (request?.status !== 'succeeded' || !request.openChatId || request.forwardMode === 'none' || request.handoffError === 'restricted_merge') return;
    if (source.privateIntake) await assertPrivateOncallCardAccess(source, { open_id: source.privateIntake.ownerOpenId });
    const targetChatId = request.openChatId;
    if (request.conversationScopePending) {
      // Repair the short-lived per-question format without losing receipts or
      // including messages posted after the original handoff was submitted.
      if (!Number.isFinite(request.submittedAtMs)) throw new Error('无法确认原交接时间，请管理员核对');
      const original = store.findSource(source.appId, request.sourceMessageId ?? '') ?? source;
      const snapshot = await snapshotOncallConversation(original, { cutoffMs: request.submittedAtMs, forwardMode: request.forwardMode ?? 'individual' });
      request = { ...request, messageIdsSnapshot: [...new Set([...snapshot.messageIds, ...(request.messageIdsSnapshot ?? [])])], conversationScopePending: false };
      store.finish(source, request, request.attemptId);
    }
    const { forwardMessage, mergeForwardMessages, isBotInChat } = await import('./client.js');
    if (!await isBotInChat(source.appId, targetChatId)) {
      store.finish(source, { ...request, handoffError: 'waiting_for_bot' }, request.attemptId);
      return;
    }
    if (request.handoffError) {
      request = { ...request, handoffError: undefined };
      store.finish(source, request, request.attemptId);
    }
    const forwardStarted = performance.now();
    const forwardedBefore = request.forwarded?.length ?? 0;
    while (true) {
      if (!mayForward()) return;
      const remaining = pendingOncallMessageIds(request);
      if (!remaining.length) break;
      const priorBatch = request.forwarding?.messageIds ?? (request.forwarding ? [request.forwarding.messageId] : undefined);
      // An expanded legacy snapshot must first resolve the old uncertain
      // batch with its original identity, before sending newly found messages.
      const batch: string[] = priorBatch?.length && priorBatch.every(id => remaining.includes(id))
        ? priorBatch : request.forwardMode === 'merge' ? remaining.slice(0, 100) : remaining.slice(0, 1);
      if (request.forwarding && (JSON.stringify(priorBatch) !== JSON.stringify(batch)
        || Date.now() - request.forwarding.startedAtMs >= 55 * 60_000)) {
        store.finish(source, { ...request, forwardingBlocked: true }, request.attemptId);
        break;
      }
      if (source.privateIntake) await assertPrivateOncallCardAccess(source, { open_id: source.privateIntake.ownerOpenId });
      request = { ...request, forwarding: request.forwarding ?? { messageId: batch[0], messageIds: batch, startedAtMs: Date.now() } };
      store.finish(source, request, request.attemptId);
      // Preserve the existing individual UUID across upgrades and retries.
      const identity = request.forwardMode === 'merge' ? ['merge', batch] : batch[0];
      const uuid = createHash('sha256').update(JSON.stringify([request.attemptId, identity])).digest('hex').slice(0, 32);
      try {
        const result: { messageId: string; invalidMessageIds: string[] } = request.forwardMode === 'merge'
          ? await mergeForwardMessages(source.appId, batch, targetChatId, uuid)
          : { messageId: await forwardMessage(source.appId, batch[0], targetChatId, uuid), invalidMessageIds: [] };
        const valid: string[] = batch.filter(id => !result.invalidMessageIds.includes(id));
        request = { ...request, forwarded: [...(request.forwarded ?? []), ...valid],
          forwardedMessageIds: { ...request.forwardedMessageIds, ...Object.fromEntries(valid.map(id => [id, result.messageId])) },
          forwarding: undefined, forwardingBlocked: false };
        store.finish(source, request, request.attemptId);
        if (valid.length !== batch.length) break;
      } catch (error) {
        const code = extractLarkBusinessCode(error);
        if (code === LARK_CODE_FORWARD_RESTRICTED) {
          // A rejected single original is known not to have been delivered.
          // A rejected merge does not identify which original is restricted.
          request = { ...request, forwarding: undefined, forwardingBlocked: false,
            ...(batch.length === 1 ? { restrictedMessageIds: [...(request.restrictedMessageIds ?? []), batch[0]] }
              : { handoffError: 'restricted_merge' }) };
          store.finish(source, request, request.attemptId);
          if (batch.length === 1) continue;
        }
        logger.warn(`[oncall-group] Original conversation forwarding incomplete (code=${code ?? 'unknown'}); group binding is retained`);
        break;
      }
    }
    const delivered = (request.forwarded?.length ?? 0) - forwardedBefore;
    if (request.attemptId && delivered > 0 && !oncallForwardingPending(request)) {
      logger.info(`[oncall-group] Conversation delivery settled attempt=${request.attemptId} elapsedMs=${Math.round(performance.now() - forwardStarted)}`);
    }
  }, { maxWaitMs: 60_000 });
}

/** Unified idempotent post-creation handoff: optionally refresh reply cards first,
 * forward the frozen conversation snapshot, then refresh cards with final handoff state. */
export async function settleCreatedOncallHandoff(
  source: OncallGroupSource,
  options: { refreshBeforeForward?: boolean } = {},
): Promise<void> {
  if (options.refreshBeforeForward) {
    await refreshOncallSessionCard(source).catch(() => {});
  }
  await forwardOncallConversation(source);
  await refreshOncallSessionCard(source).catch(() => {});
}

export function handoffOutcomeToast(request: OncallGroupRequest | undefined): { type: 'success' | 'warning'; content: string } {
  const noForward = request?.forwardMode === 'none';
  const complete = !!request && (noForward
    || (!request.conversationScopePending && request.handoffError !== 'restricted_merge' && pendingOncallMessageIds(request).length === 0));
  return {
    type: complete ? 'success' : 'warning',
    content: noForward ? '人工 Oncall 已发起，未自动转交对话'
      : request?.handoffError === 'restricted_merge' ? 'Oncall 群已创建，对话含受限消息，无法合并转交'
        : complete ? '人工 Oncall 已发起，对话交接已完成' : 'Oncall 群已创建，部分对话尚待转交，请查看最新回复卡',
  };
}
