// src/core/silent-turn-recheck.ts
//
// silentTurnRecheck（bot 级，默认关）：真人直接发给本 bot 的一轮以
// BOTMUX_NOTHING_TO_SEND 静默收尾时，让模型再看一遍那条消息，要回就现在回。每条消息只
// 补一次：补的那一轮用从原 turnId 推出来的固定 id，它的回复上下文随会话存盘，daemon
// 重启后重放原终态也看得到「已经补过」；补的那一轮自己再静默，照原样收尾。
//
// 「再起一轮、沿用原轮的发起人和回复位置」直接用授权完成后续跑的那条路
// （continueAfterExternalAuthorization），这里只管该不该补、问什么。身份准备必须放在
// 独占门外：短锁写回复上下文，锁外准备，短锁复核并发送，Stop/新消息才能及时介入。
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { localeForBot, t } from '../i18n/index.js';
import { getIdentity } from '../im/lark/identity-cache.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../platform/credential-grant-budget.js';
import * as sessionStore from '../services/session-store.js';
import { ProtectedResultStore } from '../services/protected-result-store.js';
import { TurnSendLedger } from '../services/turn-send-ledger.js';
import { logger } from '../utils/logger.js';
import { SESSION_CLOSE_ADMISSION_TIMEOUT_MS, tryWithBotTurnMutation } from './bot-turn-mutation-gate.js';
import { hasReportedCliInputBacklog } from './cli-input-backlog.js';
import {
  continueAfterExternalAuthorization,
  decideExternalAuthorizationContinuation,
  externalAuthorizationContinuationDeps,
  inheritExternalAuthorizationReplyContext,
  type ExternalAuthorizationContinuationDeps,
  type ExternalAuthorizationContinuationOutcome,
} from './external-authorization-continuation.js';
import { waitForTurnFinalOutputDeliveryDrain } from './final-output-delivery-drain.js';
import { effectiveReplyDelivery } from './reply-delivery.js';
import { pickTurnReplyTarget } from './reply-target.js';
import { sessionPromptInjection } from './prompt-injection.js';
import { isSubstituteTurn } from './reply-target.js';
import { sameMergedTurnGroup } from './turn-absorption-state.js';
import type { DaemonSession } from './types.js';

const RECHECK_TURN_PREFIX = 'bmx-silent-recheck:';
const PREPARE_TIMEOUT_MS = GRANT_ROUTE_CLIENT_TIMEOUT_MS;
const MUTATION_ACQUIRE_TIMEOUT_MS = SESSION_CLOSE_ADMISSION_TIMEOUT_MS;

export function silentRecheckTurnId(turnId: string): string {
  return `${RECHECK_TURN_PREFIX}${turnId}`;
}

/** 每个会话最近补的那一条：同一终态重复到达时共用同一个结果，不再补、也不抢着发回执。 */
const attempts = new WeakMap<DaemonSession, { turnId: string; taken: Promise<boolean> }>();

/** 原轮之后又进了别的输入（已提交、排队中、或 CLI 里还压着），那一轮自己会让模型往下看，不补。 */
function newerInputWaiting(ds: DaemonSession, turnId: string): boolean {
  return [ds.currentTurnId, ds.lastCliInputTurnId].some(id => id !== undefined && !sameMergedTurnGroup(ds, id, turnId))
    || !!ds.pendingPrompt || !!ds.pendingFollowUps?.length || !!ds.pendingFollowUpTurnIds?.length
    || ds.pendingRawInput !== undefined || ds.pendingFollowUpInput !== undefined
    || ds.session.queuedActivationPending === true
    || !!ds.session.queuedActivationTail?.some(entry => entry.turnId !== turnId)
    || hasReportedCliInputBacklog(ds);
}

/** A visible answer, or an unresolved provider effect that may already be one.
 * Evidence-read failures fail closed: a recheck is only for a PROVEN silent turn. */
function finalDeliveryEvidence(ds: DaemonSession, turnId: string): boolean {
  if (ds.turnTerminalCarriers?.has(turnId)) return true;
  try {
    const record = new TurnSendLedger(config.session.dataDir).read({
      larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId,
    });
    if (record?.final || record?.publication || record?.nonIdempotentSequence) return true;
  } catch { return true; }
  try {
    if (new ProtectedResultStore(config.session.dataDir)
      .hasUncertainFinal(ds.larkAppId, ds.session.sessionId, turnId)) return true;
  } catch { return true; }
  return false;
}

function recheckPrompt(ds: DaemonSession, turnId: string, openId: string): string {
  const locale = localeForBot(ds.larkAppId);
  const name = getIdentity(ds.larkAppId, openId)?.name?.replace(/[\r\n<>]+/g, ' ').trim().slice(0, 64) || openId;
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
  const transcript = effectiveReplyDelivery(ds.larkAppId, cliId, sessionPromptInjection(ds),
    { sessionSandbox: ds.session.sandbox, sessionEnv: ds.initConfig }) === 'transcript';
  return t(transcript ? 'ai.silent_recheck_transcript' : 'ai.silent_recheck', { name, turnId }, locale);
}

/**
 * 在 turn_terminal 里、确认这一轮是主动判静默且什么都没发之后调用。返回 undefined 表示
 * 不该补，调用方照现状收尾；否则等结果：true = 已经再起一轮，或 IPC 接受结果未知、
 * 必须保留补问的终态边界；两种情况下原轮的「无需回复」提示都不发；
 * false = 确定没起成（来了新消息、会话在迁移…），照现状收尾。
 */
export function recheckSilentTurn(ds: DaemonSession, turnId: string): Promise<boolean> | undefined {
  const prior = attempts.get(ds);
  if (prior?.turnId === turnId) return prior.taken;
  const recheckTurnId = silentRecheckTurnId(turnId);
  const context = ds.session.turnReplyContexts?.[turnId];
  const openId = context?.requesterOpenId;
  if (getBot(ds.larkAppId).config.silentTurnRecheck !== true
    || !ds.directlyAddressedTurns?.has(turnId) || turnId.startsWith(RECHECK_TURN_PREFIX)
    || !openId || context.requesterIsBot !== false || context.crossChatOrigin
    || ds.session.turnReplyContexts?.[recheckTurnId]
    || ds.authorizationWaitTurns?.has(turnId)
    // 私聊里问的是主人，机器人只是替他代答。
    || isSubstituteTurn(ds, turnId)
    // 这几类会话的输入有自己的准入和排队，不从旁边塞一轮进去。
    || ds.adoptedFrom || ds.session.vcMeetingReceiver || ds.session.workflowNode
    || ds.session.principalLane || ds.session.xpiSharedCwdAdmissionGroupId) return undefined;

  const addressed = ds.directlyAddressedTurns;
  addressed.delete(turnId);
  const completion = { turnId, wait: { openId, turnIds: [turnId] } };
  const { worker } = ds;
  let expired = false;
  let cancelled = false;
  const fence = (): 'wait_superseded' | 'wait_expired' | undefined => {
    if (expired) return 'wait_expired';
    return cancelled || getBot(ds.larkAppId).config.silentTurnRecheck !== true
      || ds.worker !== worker || newerInputWaiting(ds, turnId) || ds.directlyAddressedTurns !== addressed
      || finalDeliveryEvidence(ds, turnId)
      ? 'wait_superseded' : undefined;
  };
  const deps: ExternalAuthorizationContinuationDeps = {
    ...externalAuthorizationContinuationDeps,
    supportsBackend: () => true,
    keepRootlessChatTurn: true,
    prompt: () => recheckPrompt(ds, turnId, openId),
    continuationTurnId: () => recheckTurnId,
    // The real preparation already ran outside the mutation gate below.
    prepareIdentity: async () => {},
    mutationAcquireTimeoutMs: MUTATION_ACQUIRE_TIMEOUT_MS,
  };

  // 准备身份在锁外，可能比新消息自己的准备还晚写完：没提交之前一旦作废就一直作废，不许再写。
  const attempt: NonNullable<DaemonSession['silentRecheck']> = {
    turnId: recheckTurnId, abandoned: () => cancelled ||= fence() !== undefined, cancel: () => { cancelled = true; },
  };
  ds.silentRecheck = attempt;

  let stagedReplyTarget: unknown;
  let stagedReplyContext: unknown;
  const cleanupStagedContext = (): void => {
    let changed = false;
    // Admission may clone the whole map. Ownership is the fixed recheck id, not
    // object identity: delete only that entry and never restore an older map.
    if (stagedReplyTarget !== undefined && ds.session.replyTargets?.[recheckTurnId]) {
      const next = { ...ds.session.replyTargets };
      delete next[recheckTurnId];
      ds.session.replyTargets = next;
      changed = true;
    }
    if (stagedReplyContext !== undefined && ds.session.turnReplyContexts?.[recheckTurnId]) {
      const next = { ...ds.session.turnReplyContexts };
      delete next[recheckTurnId];
      ds.session.turnReplyContexts = next;
      changed = true;
    }
    if (changed) {
      try { sessionStore.updateSession(ds.session); } catch { /* a later session write retains the cleanup */ }
    }
  };

  const taken = (async (): Promise<ExternalAuthorizationContinuationOutcome> => {
    // final_output is ordered before turn_terminal, but its Lark round-trip may
    // still be in flight. Never mistake that window for a genuinely silent turn.
    await waitForTurnFinalOutputDeliveryDrain(ds, turnId);
    const afterDrain = fence();
    if (afterDrain) return afterDrain;
    const initial = decideExternalAuthorizationContinuation(ds, completion, deps);
    if (initial.kind === 'skip') return initial.reason!;

    // Only this short, synchronous section owns the bot-wide mutation gate. The
    // reply target is needed by the identity preparer; no active-turn marker is
    // left behind while that preparation waits outside the gate.
    const staged = await tryWithBotTurnMutation(ds.larkAppId, MUTATION_ACQUIRE_TIMEOUT_MS, () => {
      const gateFence = fence();
      if (gateFence) return gateFence;
      const decision = decideExternalAuthorizationContinuation(ds, completion, deps);
      if (decision.kind === 'skip') return decision.reason!;
      const priorReply = pickTurnReplyTarget(ds.session, turnId);
      const rootMessageId = priorReply?.rootMessageId
        ?? (ds.scope === 'chat' ? undefined : ds.session.rootMessageId);
      const now = new Date().toISOString();
      ds.session.replyTargets = {
        ...ds.session.replyTargets,
        [recheckTurnId]: {
          ...priorReply,
          ...(rootMessageId ? { rootMessageId } : {}),
          senderOpenId: openId,
          participants: priorReply?.participants ?? [{ openId, isBot: false }],
          updatedAt: now,
        },
      };
      stagedReplyTarget = ds.session.replyTargets[recheckTurnId];
      inheritExternalAuthorizationReplyContext(ds.session, turnId, recheckTurnId);
      stagedReplyContext = ds.session.turnReplyContexts?.[recheckTurnId];
      sessionStore.updateSession(ds.session);
      return 'prepared' as const;
    });
    if (!staged.acquired) return 'wait_expired';
    if (staged.value !== 'prepared') {
      cleanupStagedContext();
      return staged.value;
    }

    // This Promise.race owns NO admission/mutation lease. A late preparation can
    // never cross the fence below or send IPC, and its rejection stays handled.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'wait_expired'>(resolve => {
      timer = setTimeout(() => { expired = true; resolve('wait_expired'); }, PREPARE_TIMEOUT_MS);
    });
    try {
      const prepare = externalAuthorizationContinuationDeps.prepareIdentity!;
      const ready = await Promise.race([
        Promise.resolve(prepare(ds, recheckTurnId)).then(() => 'ready' as const),
        timeout,
      ]);
      if (ready !== 'ready') {
        cleanupStagedContext();
        return ready;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }

    const outcome = await continueAfterExternalAuthorization(ds, completion, deps, {
      fence,
      reserve: async () => true,
      onDispatch: () => {},
    });
    // A definite pre-dispatch failure rolls back this attempt. dispatch_unknown
    // keeps the continuation's own state: IPC may already have been accepted.
    if (outcome !== 'submitted' && outcome !== 'dispatch_unknown') cleanupStagedContext();
    return outcome;
  })().catch((error: unknown) => {
    // An exception after the continuation marker is equally commit-unknown;
    // never delete the only durable route to a potentially live answer.
    if (ds.authorizationContinuation?.turnId === recheckTurnId) return 'dispatch_unknown';
    cleanupStagedContext();
    return error instanceof Error ? error.message : String(error);
  }).then(outcome => {
    logger.info(`[silent-recheck] session=${ds.session.sessionId.slice(0, 8)} source=${turnId} turn=${recheckTurnId}: ${outcome}`);
    const accepted = outcome === 'submitted' || outcome === 'dispatch_unknown';
    // 补上以后，再来新消息也不影响这一轮自己的身份；没补成的一直作废。
    attempt.abandoned = () => !accepted;
    if (!accepted) return false;
    // 同一张状态卡接着显示补的这一轮，「无需回复 / 已回复」也由它的终态来写。
    // Unknown acceptance reserves that same outcome boundary rather than
    // immediately posting a contradictory silence receipt for the source turn.
    ds.currentTurnId = recheckTurnId;
    return true;
  });
  attempts.set(ds, { turnId, taken });
  return taken;
}
