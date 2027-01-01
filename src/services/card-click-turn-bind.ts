/**
 * Production wiring for a signed card-click turn.
 *
 * The clicker's open_id is the only turn sender. This file never reads
 * getOwnerOpenId, and it never copies the session owner or creator into the
 * caller or the reply-target sender.
 */
import { bindSessionWorkingDir } from '../core/session-working-dir.js';
import { assistantMultiUserGroupsOff, assistantSoloGroupAdmission, resolveAssistantSpawn } from '../core/assistant-spawn.js';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isCodexAppCliId } from '../adapters/cli/types.js';
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { cardClickTurnDir, cardClickTurnSecret } from './card-click-turn-secret.js';
import { localeForBot } from '../i18n/index.js';
import {
  canOperate,
  evaluateTalk,
  grantCommandRestriction,
  isKnownPeerBot,
  isTrustedSameOwnerSiblingBot,
} from '../im/lark/event-dispatcher.js';
import { isPlatformTeamBot } from './platform-team-store.js';
import { isTeamBot } from './team-bots-store.js';
import { getIdentity, resolveSender } from '../im/lark/identity-cache.js';
import { sendMessage } from '../im/lark/client.js';
import { extractLarkBusinessCode } from '../im/lark/lark-errors.js';
import { beginReplyTargetTurn } from '../core/reply-target.js';
import { isSilentMessageListenerSession } from '../core/message-listener-silence.js';
import { isSerialGroupInput } from '../core/trusted-session-controller.js';
import { activeSessionKey, sessionAnchorId, type DaemonSession } from '../core/types.js';
import { sessionAdmitsBotReadOnlyTurn, sessionBirthRoute } from '../core/bot-read-only-routing.js';
import { sessionPromptInjection } from '../core/prompt-injection.js';
import { plannedOpeningBackendType } from '../core/opening-backend.js';
import { markSessionActivity } from '../core/session-activity.js';
import { currentNextStepTurnId, currentReplyCardTurnId } from '../core/reply-card-turn-ownership.js';
import { buildFollowUpCliInput, buildNewTopicCliInput, rememberLastCliInput } from '../core/session-manager.js';
import { forkWorker, getCurrentCliVersion, sendWorkerInput, withActiveSessionKeyLock } from '../core/worker-pool.js';
import { ensureQueue } from './message-queue.js';
import { claimInitialUserTurn, releaseInitialUserTurn } from '../core/initial-user-turn.js';
import * as sessionStore from './session-store.js';
import { computeCodexAppSteerable } from '../utils/codex-app-steerable.js';
import { logger } from '../utils/logger.js';
import {
  buildCardClickTurnCard,
  CardClickNonceStore,
  issueCardClickTurn,
  parseCardClickTurnPost,
  type CardClickTurnClaims,
} from './card-click-turn.js';
import {
  acceptCardClickTurn,
  type CardClickBoundSession,
  type CardClickTurnRuntimeDeps,
} from './card-click-turn-runtime.js';
import type { TrustedCaller } from '../types.js';

const BOT_NOT_IN_CHAT = 230002;

export interface CardClickTurnBinderDeps {
  activeSessions: Map<string, DaemonSession>;
  /** Read at use time so a startup override of the session data dir is visible. */
  dataDir(): string;
  noteTurnReceived: (
    ds: DaemonSession,
    triggerMessageId: string,
    prompt: string | undefined,
    sender: { name?: string } | undefined,
    turnId: string,
  ) => Promise<void>;
  beginNewTurn: (ds: DaemonSession, title: string, turnId: string) => void;
  trustedCallerForInboundTurn: (
    larkAppId: string,
    senderOpenId: string,
    senderUnionId: string | undefined,
  ) => Promise<TrustedCaller | undefined>;
  /** Quota + prompt.submit gate for a talk-only p2p continuation click. */
  enforceTurnQuota?: CardClickTurnRuntimeDeps['enforceTalkQuota'];
}

function boundFrom(ds: DaemonSession): CardClickBoundSession {
  return {
    sessionId: ds.session.sessionId,
    anchorId: sessionAnchorId(ds),
    chatId: ds.chatId,
    chatType: ds.chatType,
    workingDir: ds.workingDir ?? ds.session.workingDir,
    live: ds,
  };
}

function liveSession(session: CardClickBoundSession): DaemonSession {
  return session.live as DaemonSession;
}

function directoryReady(dir: string): boolean {
  try { return existsSync(dir) && statSync(dir).isDirectory(); } catch { return false; }
}

export { cardClickTurnDir };

/**
 * Known bot/app evidence for a card clicker. A cache miss is not evidence.
 * The three union tables are authoritative bot sources even when the open_id
 * cache has never seen this operator. Do not call resolveSender here.
 */
export function cardClickOperatorIsBotOrApp(
  dataDir: string,
  larkAppId: string,
  openId: string,
  unionId?: string,
): boolean {
  if (openId && isKnownPeerBot(dataDir, larkAppId, openId)) return true;
  if (openId) {
    const cached = getIdentity(larkAppId, openId);
    if (cached?.type === 'bot' || cached?.type === 'app') return true;
  }
  const memberUnionId = unionId?.startsWith('on_') ? unionId : undefined;
  if (!memberUnionId) return false;
  return isTeamBot(dataDir, memberUnionId)
    || isPlatformTeamBot(dataDir, memberUnionId)
    || isTrustedSameOwnerSiblingBot(dataDir, larkAppId, memberUnionId);
}

export function createCardClickTurnBinder(deps: CardClickTurnBinderDeps) {
  const nonceStores = new Map<string, CardClickNonceStore>();
  const pendingCardTurns = new WeakMap<DaemonSession, Set<string>>();
  const nonceStore = (larkAppId: string) => {
    const existing = nonceStores.get(larkAppId);
    if (existing) return existing;
    const store = CardClickNonceStore.open(join(cardClickTurnDir(deps.dataDir(), larkAppId), 'nonces.json'));
    nonceStores.set(larkAppId, store);
    return store;
  };
  const secret = (larkAppId: string) => cardClickTurnSecret(deps.dataDir(), larkAppId);

  /** The clicker is an authenticated person: their session is the one their next message would reach. */
  const clickerRoute = (larkAppId: string, chatId: string, operatorOpenId: string) => sessionBirthRoute(
    larkAppId, chatId, { requestLarkAppId: larkAppId, requestUserOpenId: operatorOpenId, senderType: 'user' });

  function findSession(larkAppId: string, claims: CardClickTurnClaims, operatorOpenId: string): CardClickBoundSession | undefined {
    if (claims.sessionId) {
      for (const ds of deps.activeSessions.values()) {
        if (ds.session.sessionId === claims.sessionId && ds.larkAppId === larkAppId) return boundFrom(ds);
      }
      return undefined;
    }
    if (!claims.chatId) return undefined;
    const ds = deps.activeSessions.get(clickerRoute(larkAppId, claims.chatId, operatorOpenId).key);
    return ds ? boundFrom(ds) : undefined;
  }

  async function createSession(
    larkAppId: string,
    claims: CardClickTurnClaims,
    senderOpenId: string,
    chatType: 'group' | 'p2p',
  ): Promise<{ ok: true; session: CardClickBoundSession; created: boolean } | { ok: false; reason: string }> {
    if (!claims.chatId || !claims.workingDir) return { ok: false, reason: 'working_dir_required' };
    // 个人助理模式：会话归该 chat 的主人、cwd 在主人 work/（不用卡片里签的目录）；未认领不建。
    const assistantSpawn = resolveAssistantSpawn(larkAppId, claims.chatId, chatType, senderOpenId);
    if (assistantSpawn.kind === 'unclaimed') return { ok: false, reason: 'assistant_unclaimed' };
    const { key, botReadOnly } = clickerRoute(larkAppId, claims.chatId, senderOpenId);
    const registered = await withActiveSessionKeyLock(deps.activeSessions, key, async () => {
      const current = deps.activeSessions.get(key);
      if (current) return { ds: current, created: false };
      const title = claims.prompt.replace(/\s+/g, ' ').slice(0, 40) || 'card click';
      const session = sessionStore.createSession(
        claims.chatId!, claims.chatId!, title, chatType, 'chat', { source: 'ordinary-feishu', botReadOnly },
      );
      const now = Date.now();
      session.larkAppId = larkAppId;
      session.scope = 'chat';
      session.ownerOpenId = senderOpenId;
      session.creatorOpenId = senderOpenId;
      session.workingDir = assistantSpawn.kind === 'owner' ? assistantSpawn.workDir : claims.workingDir;
      if (assistantSpawn.kind === 'owner') session.assistantOwnerOpenId = assistantSpawn.openId;
      session.lastMessageAt = new Date(now).toISOString();
      sessionStore.updateSession(session);
      ensureQueue(claims.chatId!);
      const ds: DaemonSession = {
        session,
        worker: null,
        workerPort: null,
        workerToken: null,
        larkAppId,
        chatId: claims.chatId!,
        chatType,
        scope: 'chat',
        spawnedAt: now,
        cliVersion: getCurrentCliVersion(),
        lastMessageAt: now,
        hasHistory: false,
        workingDir: claims.workingDir,
        ownerOpenId: senderOpenId,
      };
      deps.activeSessions.set(key, ds);
      return { ds, created: true };
    });
    if (!registered) return { ok: false, reason: 'delivery_failed' };
    const existingDir = registered.ds.workingDir ?? registered.ds.session.workingDir;
    if (!registered.created && claims.workingDir && existingDir && existingDir !== claims.workingDir) {
      return { ok: false, reason: 'working_dir_mismatch' };
    }
    return { ok: true, session: boundFrom(registered.ds), created: registered.created };
  }

  async function discardCreatedSession(bound: CardClickBoundSession): Promise<void> {
    const ds = liveSession(bound);
    const key = activeSessionKey(ds);
    await withActiveSessionKeyLock(deps.activeSessions, key, async () => {
      if (deps.activeSessions.get(key) !== ds || ds.session.status !== 'active' || pendingCardTurns.has(ds)) return;
      if ((ds.worker && !ds.worker.killed) || ds.hasHistory || ds.session.cliSessionId
        || ds.pendingPrompt || ds.initialStartPending || ds.currentTurnId || ds.activeInteractiveTurn || ds.session.lastTurn) return;
      // close 是可能抛错的 durable 写入；只有成功落盘后才删除 registry，失败时保留可重试的同一对象。
      sessionStore.closeSession(ds.session.sessionId);
      deps.activeSessions.delete(key);
    });
  }

  function nextStepCurrent(session: CardClickBoundSession, turnId: string): boolean {
    const ds = liveSession(session);
    return deps.activeSessions.get(activeSessionKey(ds)) === ds
      && ds.session.status === 'active'
      && getBot(ds.larkAppId).config.replyCardNextStep !== false
      && currentNextStepTurnId(ds) === turnId;
  }

  async function assistantGroupAllowed(larkAppId: string, chatId: string, chatType: 'group' | 'p2p'): Promise<boolean> {
    if (chatType === 'p2p' || !assistantMultiUserGroupsOff(larkAppId)) return true;
    return assistantSoloGroupAdmission(larkAppId, chatId).then(admission => admission.ok, () => false);
  }

  async function startTurnInner(
    session: CardClickBoundSession,
    args: { senderOpenId: string; memberUnionId?: string; prompt: string; responseToTurnId?: string },
  ): Promise<
    { ok: true; turnId: string }
    | { ok: false; reason: string; delivered?: boolean }
  > {
    const ds = liveSession(session);
    const senderOpenId = args.senderOpenId;
    // Admission already rejected bots. This second read is what the daemon
    // passes into trustedCallerForInboundTurn, so a literal `false` cannot
    // vouch for a union-table bot the cache has never seen.
    if (cardClickOperatorIsBotOrApp(deps.dataDir(), ds.larkAppId, senderOpenId, args.memberUnionId)) {
      return { ok: false, reason: 'delivery_failed', delivered: false };
    }
    // Everything here is pre-IPC: a rejection/throw provably delivered nothing.
    let trustedCaller: TrustedCaller;
    let sender: Awaited<ReturnType<typeof resolveSender>>;
    try {
      const resolvedCaller = await deps.trustedCallerForInboundTurn(ds.larkAppId, senderOpenId, args.memberUnionId);
      if (!resolvedCaller || resolvedCaller.senderType !== 'user' || resolvedCaller.requestUserOpenId !== senderOpenId) {
        return { ok: false, reason: 'delivery_failed', delivered: false };
      }
      trustedCaller = resolvedCaller;
      sender = await resolveSender(ds.larkAppId, senderOpenId, 'user');
    } catch (err) {
      logger.warn(`[card-click-turn] identity resolution failed before dispatch: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'delivery_failed', delivered: false };
    }
    const turnId = `cct_${randomUUID()}`;
    if (args.responseToTurnId !== undefined && !nextStepCurrent(session, args.responseToTurnId)) {
      return { ok: false, reason: 'stale_next_step' };
    }
    const prior = {
      quoteTargetId: ds.session.quoteTargetId,
      quoteTargetSenderOpenId: ds.session.quoteTargetSenderOpenId,
      quoteTargetSenderIsBot: ds.session.quoteTargetSenderIsBot,
      lastCallerOpenId: ds.session.lastCallerOpenId,
      replyTarget: ds.session.replyTargets?.[turnId],
      hadReplyTargets: ds.session.replyTargets !== undefined,
      currentReplyTarget: ds.currentReplyTarget ? structuredClone(ds.currentReplyTarget) : undefined,
      sessionCurrentReplyTarget: ds.session.currentReplyTarget ? structuredClone(ds.session.currentReplyTarget) : undefined,
      turnReplyContext: ds.session.turnReplyContexts?.[turnId],
      hadTurnReplyContexts: ds.session.turnReplyContexts !== undefined,
      activeInteractiveTurn: ds.activeInteractiveTurn,
    };
    const rollback = () => {
      // Restore only state still owned by this cct turn. A different ingress may
      // have taken over while identity preparation was awaiting external work.
      if (ds.session.quoteTargetId === turnId) {
        ds.session.quoteTargetId = prior.quoteTargetId;
        ds.session.quoteTargetSenderOpenId = prior.quoteTargetSenderOpenId;
        ds.session.quoteTargetSenderIsBot = prior.quoteTargetSenderIsBot;
        ds.session.lastCallerOpenId = prior.lastCallerOpenId;
      }
      if (ds.session.replyTargets && (prior.replyTarget !== undefined || ds.session.replyTargets[turnId] !== undefined)) {
        if (prior.replyTarget === undefined) delete ds.session.replyTargets[turnId];
        else ds.session.replyTargets[turnId] = prior.replyTarget;
        if (!prior.hadReplyTargets && Object.keys(ds.session.replyTargets).length === 0) ds.session.replyTargets = undefined;
      }
      if (ds.currentReplyTarget?.turnId === turnId) ds.currentReplyTarget = prior.currentReplyTarget;
      if (ds.session.currentReplyTarget?.turnId === turnId) ds.session.currentReplyTarget = prior.sessionCurrentReplyTarget;
      if (ds.session.turnReplyContexts && (prior.turnReplyContext !== undefined || ds.session.turnReplyContexts[turnId] !== undefined)) {
        if (prior.turnReplyContext === undefined) delete ds.session.turnReplyContexts[turnId];
        else ds.session.turnReplyContexts[turnId] = prior.turnReplyContext;
        if (!prior.hadTurnReplyContexts && Object.keys(ds.session.turnReplyContexts).length === 0) ds.session.turnReplyContexts = undefined;
      }
      if (ds.activeInteractiveTurn?.turnId === turnId) ds.activeInteractiveTurn = prior.activeInteractiveTurn;
      try { sessionStore.updateSession(ds.session); } catch (err) {
        logger.warn(`[card-click-turn] rollback persist failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    ds.session.lastCallerOpenId = senderOpenId;
    ds.session.quoteTargetId = turnId;
    ds.session.quoteTargetSenderOpenId = senderOpenId;
    ds.session.quoteTargetSenderIsBot = false;
    beginReplyTargetTurn(ds, ds.scope === 'thread' ? ds.session.rootMessageId : undefined, turnId, new Date().toISOString(), {
      senderOpenId,
      participants: [{ openId: senderOpenId, isBot: false }],
      inThread: ds.scope === 'thread',
    });
    // Identity preparation can await Lark. A newer input may take over while
    // we wait, and its routing state must never be replaced by our rollback.
    const mayRollback = () => args.responseToTurnId === undefined
      || (deps.activeSessions.get(activeSessionKey(ds)) === ds
        && ds.session.status === 'active'
        && (currentReplyCardTurnId(ds) === undefined || currentReplyCardTurnId(ds) === args.responseToTurnId));
    try {
      await deps.noteTurnReceived(ds, turnId, args.prompt, sender, turnId);
    } catch (err) {
      if (mayRollback()) rollback();
      logger.warn(`[card-click-turn] noteTurnReceived failed for ${turnId}: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'delivery_failed' };
    }
    if (args.responseToTurnId !== undefined && !nextStepCurrent(session, args.responseToTurnId)) {
      if (mayRollback()) rollback();
      return { ok: false, reason: 'stale_next_step' };
    }
    // accept 后可能跨 ACK / 身份准备等待；最终复查后不再 await。
    if (!(await assistantGroupAllowed(ds.larkAppId, ds.chatId, ds.chatType))) {
      if (mayRollback()) rollback();
      return { ok: false, reason: 'delivery_failed' };
    }
    if (args.responseToTurnId !== undefined && !nextStepCurrent(session, args.responseToTurnId)) {
      if (mayRollback()) rollback();
      return { ok: false, reason: 'stale_next_step' };
    }
    // 等待期间被关闭 / 被其它会话替换时，绝不能继续 fork 到失联 row。
    if (deps.activeSessions.get(activeSessionKey(ds)) !== ds || ds.session.status !== 'active') {
      if (mayRollback()) rollback();
      return { ok: false, reason: 'delivery_failed' };
    }
    // Identity/turn-receipt awaits above can cross a talk/grant revocation
    // (blocklist, p2pOpen flip, grant expiry, restrictGrantCommands). Re-check
    // the same predicates the synchronous admission used, immediately before
    // IPC — mirroring the ordinary message path's canTalk recheck in daemon.ts.
    const recheckTalk = evaluateTalk(
      ds.larkAppId, ds.chatId, senderOpenId, undefined, args.memberUnionId, ds.chatType,
    );
    if (!recheckTalk.allowed) {
      if (mayRollback()) rollback();
      return { ok: false, reason: recheckTalk.reason === 'blocked' ? 'blocked' : 'not_allowed' };
    }
    if (grantCommandRestriction(ds.larkAppId, ds.chatId, senderOpenId, ds.chatType).blocked) {
      if (mayRollback()) rollback();
      return { ok: false, reason: 'grant_blocked' };
    }
    const bot = getBot(ds.larkAppId);
    const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? bot.config.cliId;
    const live = !!ds.worker && !ds.worker.killed;
    // A card can be the first business turn of an empty-started or restored
    // session too. The durable marker, not worker/history shape alone, decides
    // whether this payload must be a new-topic opening.
    const claimedOpening = claimInitialUserTurn(ds);
    const opening = claimedOpening || (!ds.hasHistory && !live);
    const hadPriorCliInput = !!(ds.lastCliInput ?? ds.session.lastCliInput);
    const openingResume = ds.hasHistory && !(claimedOpening && !hadPriorCliInput);
    let sent = false;
    let sendAttempted = false;
    try {
      const input = opening
        ? buildNewTopicCliInput(
          args.prompt, ds.session.sessionId, cliId, undefined, undefined, undefined, undefined, undefined,
          { name: bot.botName, openId: bot.botOpenId }, localeForBot(ds.larkAppId), sender,
          {
            promptInjection: sessionPromptInjection(ds),
            larkAppId: ds.larkAppId,
            chatId: ds.chatId,
            turnId,
            trustedCaller,
            sessionBackendType: plannedOpeningBackendType(ds, cliId, bot.config),
            selfMention: { name: bot.botName, openId: bot.botOpenId },
            ...(claimedOpening ? { freshColdOpening: !openingResume, larkToolResume: openingResume } : {}),
          },
        )
        : buildFollowUpCliInput(args.prompt, ds.session.sessionId, {
          cliId,
          sender,
          turnId,
          larkAppId: ds.larkAppId,
          chatId: ds.chatId,
          selfMention: { name: bot.botName, openId: bot.botOpenId },
          sessionBackendType: ds.session.backendType,
          promptInjection: sessionPromptInjection(ds),
          trustedCaller,
        });
      ds.activeInteractiveTurn = {
        turnId,
        caller: { ...trustedCaller },
        userPrompt: args.prompt,
      };
      // The verified clicker starts a human turn. Live workers read the
      // admission flag from options, while a fork reads it from the payload.
      // An opening has no active turn to cut into. Each follow-up still checks
      // the group's serial setting at its own admission.
      const steerable = isCodexAppCliId(cliId) && (opening || !isSerialGroupInput(ds, trustedCaller))
        && !ds.session.workflowNode && computeCodexAppSteerable({
          humanSender: true, adopted: !!(ds.adoptedFrom || ds.session.adoptedFrom),
          isForeignBot: false, isBotSenderType: false, explicitBotSteer: false,
          substituteTrigger: false, controlRewrite: false, crossChatFollowUp: false,
          messageListener: !!ds.session.messageListenerRun || isSilentMessageListenerSession(ds.session),
          vcMeetingReceiver: !!ds.session.vcMeetingReceiver, vcMeetingImTurnOrigin: false,
        });
      if (steerable) input.codexAppSteerable = true;
      sendAttempted = true;
      sent = live
        ? sendWorkerInput(ds, input, turnId, {
          trustedCaller,
          // A swallowed transport failure could mean the worker already
          // accepted the payload. Preserve it so the catch below classifies
          // the outcome as delivery_unknown and keeps the nonce consumed
          // instead of treating it as a provable pre-IPC rejection.
          throwOnSendError: true,
          ...(steerable ? { codexAppSteerable: true } : {}),
        })
        : forkWorker(ds, input, { resume: openingResume, turnId, trustedCaller });
      if (!sent) {
        rollback();
        return { ok: false, reason: 'delivery_failed', delivered: false };
      }
      try { deps.beginNewTurn(ds, args.prompt, turnId); } catch (err) {
        logger.warn(`[card-click-turn] beginNewTurn failed for ${turnId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        rememberLastCliInput(ds, args.prompt, input, turnId);
        markSessionActivity(ds, Date.now(), { human: true });
        sessionStore.updateSession(ds.session);
      } catch (err) {
        // The worker already accepted this input. A bookkeeping failure must
        // still acknowledge delivery so the card freezes without replaying it.
        logger.warn(`[card-click-turn] post-delivery bookkeeping failed for ${turnId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      logger.info(`[card-click-turn] ${ds.session.sessionId.slice(0, 8)} turn ${turnId} sender=${senderOpenId}`);
      return { ok: true, turnId };
    } catch (err) {
      // `sendAttempted`/`sent` means the worker handoff may already have
      // reached the worker; a throw then is an uncertain outcome. Report it as
      // delivered-unknown so the runtime keeps the nonce consumed instead of
      // allowing a duplicate prompt.
      if (sendAttempted || sent) {
        logger.warn(`[card-click-turn] uncertain post-handoff failure for ${turnId}: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, reason: 'delivery_unknown', delivered: true };
      }
      if (mayRollback()) rollback();
      logger.warn(`[card-click-turn] pre-dispatch failure for ${turnId}: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'delivery_failed', delivered: false };
    } finally {
      // Once accepted, later bookkeeping failures must not create a second opening.
      if (claimedOpening && !sent) releaseInitialUserTurn(ds);
    }
  }

  async function startTurn(
    session: CardClickBoundSession,
    args: { senderOpenId: string; memberUnionId?: string; prompt: string; responseToTurnId?: string },
  ): Promise<
    { ok: true; turnId: string }
    | { ok: false; reason: string; delivered?: boolean }
  > {
    const ds = liveSession(session);
    const token = randomUUID();
    const pending = pendingCardTurns.get(ds) ?? new Set<string>();
    pending.add(token);
    pendingCardTurns.set(ds, pending);
    try {
      return await startTurnInner(session, args);
    } finally {
      pending.delete(token);
      if (pending.size === 0) pendingCardTurns.delete(ds);
    }
  }

  const runtimeDeps = (larkAppId: string): CardClickTurnRuntimeDeps => ({
    now: () => Date.now(),
    secret: () => secret(larkAppId),
    nonces: {
      consume: (nonce, exp, now) => nonceStore(larkAppId).consume(nonce, exp, now),
      release: nonce => nonceStore(larkAppId).release(nonce),
    },
    isBotOrApp: (appId, openId, unionId) => cardClickOperatorIsBotOrApp(deps.dataDir(), appId, openId, unionId),
    evaluateTalk: (appId, chatId, openId, chatType, unionId) =>
      evaluateTalk(appId, chatId, openId, undefined, unionId, chatType),
    canOperate: (appId, chatId, openId, unionId) => canOperate(appId, chatId, openId, unionId),
    grantCommandRestriction: (appId, chatId, openId, chatType) => grantCommandRestriction(appId, chatId, openId, chatType),
    findSession,
    createSession,
    discardCreatedSession,
    workingDirReady: directoryReady,
    setWorkingDir: (session, dir) => {
      const ds = liveSession(session);
      ds.workingDir = dir;
      bindSessionWorkingDir(ds.session, dir);
      sessionStore.updateSession(ds.session);
    },
    sessionBlockedShape: (session, operatorOpenId) => {
      if (session && liveSession(session).session.principalLane) return 'principal_lane';
      if (config.crossPrincipalInterruption) return 'cross_principal';
      // A continuation button carries text the clicker may edit, so a visitor's
      // click must not reach a session that runs with the owner's authority.
      if (session && !sessionAdmitsBotReadOnlyTurn(liveSession(session).session,
        clickerRoute(larkAppId, session.chatId, operatorOpenId).botReadOnly)) return 'owner_session';
      return 'ok';
    },
    nextStepCurrent,
    assistantGroupAdmitted: assistantGroupAllowed,
    enforceTalkQuota: deps.enforceTurnQuota,
    startTurn,
  });

  return {
    accept(input: {
      larkAppId: string;
      operatorOpenId?: string;
      operatorUnionId?: string;
      payload?: string;
      sig?: string;
      editedPrompt?: unknown;
      callbackChatId?: string;
    }) {
      return acceptCardClickTurn(input, runtimeDeps(input.larkAppId));
    },
    async post(larkAppId: string, body: unknown): Promise<
      | { ok: true; messageId: string; exp: number }
      | { ok: false; status: number; error: string }
    > {
      const parsed = parseCardClickTurnPost(body);
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      if (parsed.workingDir && !directoryReady(parsed.workingDir)) {
        return { ok: false, status: 400, error: 'working_dir_missing' };
      }
      let issued: ReturnType<typeof issueCardClickTurn>;
      try {
        issued = issueCardClickTurn({
          secret: secret(larkAppId),
          larkAppId,
          prompt: parsed.prompt,
          chatId: parsed.chatId,
          sessionId: parsed.sessionId,
          workingDir: parsed.workingDir,
          chatType: parsed.chatType,
          ttlMs: parsed.ttlMs,
        });
      } catch (err) {
        logger.warn(`[card-click-turn] secret unavailable: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, status: 503, error: 'secret_unavailable' };
      }
      if (!issued.ok) return { ok: false, status: 400, error: issued.error };
      const locale = localeForBot(larkAppId);
      const card = buildCardClickTurnCard({
        title: parsed.title ?? (locale === 'en' ? 'Start a turn' : '发起一轮对话'),
        prompt: issued.claims.prompt,
        buttonLabel: parsed.buttonLabel ?? (locale === 'en' ? 'Start' : '开始'),
        payload: issued.payload,
        sig: issued.sig,
      });
      try {
        const messageId = await sendMessage(larkAppId, parsed.postChatId, JSON.stringify(card), 'interactive');
        return { ok: true, messageId, exp: issued.claims.exp };
      } catch (err) {
        if (extractLarkBusinessCode(err) === BOT_NOT_IN_CHAT) {
          return { ok: false, status: 403, error: 'bot_not_in_chat' };
        }
        logger.warn(`[card-click-turn] post failed: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, status: 502, error: 'send_failed' };
      }
    },
  };
}
