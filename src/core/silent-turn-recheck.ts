// src/core/silent-turn-recheck.ts
//
// silentTurnRecheck（bot 级，默认关）：真人直接发给本 bot 的一轮以
// BOTMUX_NOTHING_TO_SEND 静默收尾时，让模型再看一遍那条消息，要回就现在回。每条消息只
// 补一次：补的那一轮用从原 turnId 推出来的固定 id，它的回复上下文随会话存盘，daemon
// 重启后重放原终态也看得到「已经补过」；补的那一轮自己再静默，照原样收尾。
//
// 「再起一轮、沿用原轮的发起人和回复位置」直接用授权完成后续跑的那条路
// （continueAfterExternalAuthorization），这里只管该不该补、问什么。
import { getBot } from '../bot-registry.js';
import { localeForBot, t } from '../i18n/index.js';
import { getIdentity } from '../im/lark/identity-cache.js';
import { logger } from '../utils/logger.js';
import { hasReportedCliInputBacklog } from './cli-input-backlog.js';
import { continueAfterExternalAuthorization, externalAuthorizationContinuationDeps } from './external-authorization-continuation.js';
import { effectiveReplyDelivery } from './reply-delivery.js';
import { sessionPromptInjection } from './prompt-injection.js';
import { isSubstituteTurn } from './reply-target.js';
import { sameMergedTurnGroup } from './turn-absorption-state.js';
import type { DaemonSession } from './types.js';

const RECHECK_TURN_PREFIX = 'bmx-silent-recheck:';

export function silentRecheckTurnId(turnId: string): string {
  return `${RECHECK_TURN_PREFIX}${turnId}`;
}

/** 每个会话最近补的那一条：同一终态重复到达时共用同一个结果，不再补、也不抢着发回执。 */
const attempts = new WeakMap<DaemonSession, { turnId: string; taken: Promise<boolean> }>();

/** 原轮之后又进了别的输入（已提交、排队中、或 CLI 里还压着），那一轮自己会让模型往下看，不补。 */
function newerInputWaiting(ds: DaemonSession, turnId: string): boolean {
  return [ds.currentTurnId, ds.lastCliInputTurnId].some(id => id !== undefined && !sameMergedTurnGroup(ds, id, turnId))
    || !!ds.pendingPrompt || !!ds.pendingFollowUps?.length || !!ds.pendingFollowUpTurnIds?.length
    || hasReportedCliInputBacklog(ds);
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
 * 不该补，调用方照现状收尾；否则等结果：true = 已经再起一轮，原轮的「无需回复」提示不发；
 * false = 没起成（来了新消息、会话在迁移…），照现状收尾。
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
  const taken = continueAfterExternalAuthorization(ds, { turnId, wait: { openId, turnIds: [turnId] } }, {
    ...externalAuthorizationContinuationDeps,
    supportsBackend: () => true,
    keepRootlessChatTurn: true,
    prompt: () => recheckPrompt(ds, turnId, openId),
    continuationTurnId: () => recheckTurnId,
  }, {
    // 起之前每一步都再看一眼：来了新消息就让新消息走；用户点了停止，停止会整个换掉这份记录。
    fence: () => newerInputWaiting(ds, turnId) || ds.directlyAddressedTurns !== addressed ? 'wait_superseded' : undefined,
    reserve: async () => true,
    onDispatch: () => {},
  }).catch((error: unknown) => (error instanceof Error ? error.message : String(error))).then(outcome => {
    logger.info(`[silent-recheck] session=${ds.session.sessionId.slice(0, 8)} source=${turnId} turn=${recheckTurnId}: ${outcome}`);
    if (outcome !== 'submitted') return false;
    // 同一张状态卡接着显示补的这一轮，「无需回复 / 已回复」也由它的终态来写。
    ds.currentTurnId = recheckTurnId;
    return true;
  });
  attempts.set(ds, { turnId, taken });
  return taken;
}
