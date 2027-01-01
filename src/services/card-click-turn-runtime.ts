/**
 * Accept a signed card click and start exactly one turn as the clicker.
 * Session lookup and worker delivery are injected so this file does not import
 * the daemon or the worker pool.
 */
import { resolve as resolvePath } from 'node:path';
import {
  admitCardClickSender,
  CARD_CLICK_TURN_MAX_EDITED_PROMPT_CHARS,
  CARD_CLICK_TURN_PURPOSE_NEXT_STEP,
  readCardClickTurnClaims,
  type CardClickNonceConsume,
  type CardClickTurnClaims,
} from './card-click-turn.js';

export interface CardClickBoundSession {
  sessionId: string;
  /** Where replies about this session go (its thread root, or the chat). */
  anchorId?: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  workingDir?: string;
  live: unknown;
}

export type CardClickTurnQuotaResult =
  | { outcome: 'allowed' }
  | { outcome: 'denied' }
  | { outcome: 'handled' };

/** Adapt the shared boolean quota gate without losing a completed hook handoff.
 * Once handled is observed, even a later adapter failure must not make the card
 * retryable: the external recipient may already own the message. */
export async function resolveCardClickTurnQuota(
  admit: (onHandled: () => void) => Promise<boolean>,
): Promise<CardClickTurnQuotaResult> {
  let handled = false;
  try {
    const allowed = await admit(() => { handled = true; });
    return { outcome: allowed ? 'allowed' : handled ? 'handled' : 'denied' };
  } catch {
    return { outcome: handled ? 'handled' : 'denied' };
  }
}

export interface CardClickTurnRuntimeDeps {
  now(): number;
  secret(): string;
  nonces: CardClickNonceConsume;
  isBotOrApp(larkAppId: string, openId: string, unionId?: string): boolean;
  evaluateTalk(
    larkAppId: string,
    chatId: string,
    openId: string,
    chatType: 'group' | 'p2p',
    memberUnionId?: string,
  ): { allowed: boolean; reason?: string };
  canOperate(larkAppId: string, chatId: string, openId: string, unionId?: string): boolean;
  grantCommandRestriction(larkAppId: string, chatId: string, openId: string, chatType?: 'group' | 'p2p'): { blocked: boolean };
  findSession(larkAppId: string, claims: CardClickTurnClaims, operatorOpenId: string): CardClickBoundSession | undefined;
  createSession(
    larkAppId: string,
    claims: CardClickTurnClaims,
    senderOpenId: string,
    chatType: 'group' | 'p2p',
  ): Promise<{ ok: true; session: CardClickBoundSession; created: boolean } | { ok: false; reason: string }>;
  /** 仅回收本次 accept 新建、且仍未被其它入口接管的空会话。 */
  discardCreatedSession(session: CardClickBoundSession): Promise<void>;
  workingDirReady(dir: string): boolean;
  setWorkingDir(session: CardClickBoundSession, dir: string): void;
  /** `principal_lane` wins over `cross_principal` when both apply. */
  sessionBlockedShape?(session: CardClickBoundSession | undefined, operatorOpenId: string): 'ok' | 'principal_lane' | 'cross_principal' | 'owner_session';
  nextStepCurrent?(session: CardClickBoundSession, turnId: string): boolean;
  /** 个人助理模式不允许多人群时：这个群现在能不能干活（恰好只有主人一个真人）。没注入 = 不限。 */
  assistantGroupAdmitted?(larkAppId: string, chatId: string, chatType: 'group' | 'p2p'): Promise<boolean>;
  /**
   * The same prompt.submit gate + message quota charge an ordinary p2p
   * message runs before delivery. Invoked only for a signed, chat-bound p2p
   *「下一步」continuation. The charge is keyed by `messageId` (the nonce).
   *
   * A successful charge commits the in-memory `done` dedupe mark; the mark is
   * intentionally retained after a *definitively undelivered* turn so the
   * same single-use token can be retried without consuming another quota unit
   * (`beginCharge` returns `done`). The persisted grant counter is not refunded,
   * matching the ordinary message path. The mark is process-local like the
   * rest of quota dedupe.
   * A denial releases the nonce for a retry. An explicit handled denial instead
   * keeps the nonce consumed: the external recipient owns the turn now, so a
   * second click must not forward it again.
   */
  enforceTalkQuota?(input: {
    larkAppId: string;
    chatId: string;
    anchor: string;
    senderOpenId: string;
    memberUnionId?: string;
    chatType: 'p2p';
    messageId: string;
    prompt: string;
  }): Promise<CardClickTurnQuotaResult>;
  startTurn(
    session: CardClickBoundSession,
    args: { senderOpenId: string; memberUnionId?: string; prompt: string; responseToTurnId?: string },
  ): Promise<{ ok: true; turnId: string }
    | { ok: false; reason: string; delivered?: boolean }>;
}

export type CardClickTurnFailure =
  | 'invalid_prompt'
  | 'stale_next_step'
  | 'bad_signature'
  | 'expired'
  | 'replayed'
  | 'no_identity'
  | 'bot_or_app'
  | 'blocked'
  | 'not_allowed'
  | 'cannot_operate'
  | 'grant_blocked'
  | 'session_not_found'
  | 'working_dir_mismatch'
  | 'working_dir_required'
  | 'working_dir_missing'
  | 'chat_type_mismatch'
  | 'delivery_failed'
  | 'app_mismatch'
  | 'chat_mismatch'
  | 'quota_denied'
  | 'handled'
  | 'delivery_unknown'
  | 'principal_lane'
  | 'cross_principal'
  | 'owner_session'
  | 'assistant_group';

function memberUnionId(unionId: string | undefined): string | undefined {
  return unionId?.startsWith('on_') ? unionId : undefined;
}

function pathsDiffer(left: string, right: string): boolean {
  return resolvePath(left) !== resolvePath(right);
}

export async function acceptCardClickTurn(
  input: {
    larkAppId: string;
    operatorOpenId?: string;
    operatorUnionId?: string;
    payload?: string;
    sig?: string;
    editedPrompt?: unknown;
    /** Feishu-stamped `context.open_chat_id` of the callback envelope. */
    callbackChatId?: string;
  },
  deps: CardClickTurnRuntimeDeps,
): Promise<{ ok: true; chatId: string; sessionId: string; anchorId?: string; prompt: string; run: () => Promise<{ ok: true; turnId: string } | { ok: false; reason: string }> }
  | { ok: false; reason: CardClickTurnFailure }> {
  const now = deps.now();
  let secret: string;
  try { secret = deps.secret(); } catch { return { ok: false, reason: 'bad_signature' }; }
  const verified = readCardClickTurnClaims(input.payload ?? '', input.sig ?? '', secret, now);
  if (!verified.ok) return verified;
  const claims = verified.claims;
  if (claims.larkAppId !== input.larkAppId) return { ok: false, reason: 'app_mismatch' };

  const openId = input.operatorOpenId;
  if (!openId) return { ok: false, reason: 'no_identity' };
  if (deps.isBotOrApp(input.larkAppId, openId, input.operatorUnionId)) return { ok: false, reason: 'bot_or_app' };

  let session = deps.findSession(input.larkAppId, claims, openId);
  if (claims.sessionId && !session) return { ok: false, reason: 'session_not_found' };
  if (session && claims.chatType && claims.chatType !== session.chatType) {
    return { ok: false, reason: 'chat_type_mismatch' };
  }
  const chatId = session?.chatId ?? claims.chatId;
  if (!chatId) return { ok: false, reason: 'session_not_found' };
  const chatType = session?.chatType ?? claims.chatType ?? 'group';
  const unionId = memberUnionId(input.operatorUnionId);

  // Only a token the issuer signed as a「下一步」continuation (or a legacy
  // editable token carrying the signed responseToTurnId slot) may use the
  // talk-only p2p path. The unsigned card `notice` field is never consulted.
  const signedNextStep = claims.purpose === CARD_CLICK_TURN_PURPOSE_NEXT_STEP
    || (claims.purpose === undefined && claims.responseToTurnId !== undefined);
  if (signedNextStep) {
    // The button must be clicked in the exact chat its session belongs to.
    // Feishu stamps context.open_chat_id on the callback; a forwarded card
    // clicked in another DM/group fails here regardless of the clicker's
    // talk/operate standing.
    const callbackChatId = typeof input.callbackChatId === 'string' ? input.callbackChatId : '';
    if (!session || !callbackChatId || callbackChatId !== session.chatId
      || (claims.chatId !== undefined && claims.chatId !== session.chatId)) {
      return { ok: false, reason: 'chat_mismatch' };
    }
    // Continuation tokens never create sessions or assign working directories.
    if (claims.workingDir) return { ok: false, reason: 'working_dir_mismatch' };
  }
  // The relaxation is p2p-only. Group「下一步」buttons keep canOperate, and
  // generic click-turn tokens never reach this branch at all.
  const p2pNextStep = signedNextStep && session?.chatType === 'p2p';

  const talk = deps.evaluateTalk(input.larkAppId, chatId, openId, chatType, unionId);
  const grant = deps.grantCommandRestriction(input.larkAppId, chatId, openId, chatType);
  const operate = deps.canOperate(input.larkAppId, chatId, openId, unionId);
  const admitted = admitCardClickSender({
    openId,
    isBotOrApp: false,
    talk,
    canOperate: operate,
    grantBlocked: grant.blocked,
    requireOperate: !p2pNextStep,
  });
  if (!admitted.ok) return admitted;

  if (claims.workingDir && !deps.workingDirReady(claims.workingDir)) {
    return { ok: false, reason: 'working_dir_missing' };
  }
  if (!session && !claims.workingDir) return { ok: false, reason: 'working_dir_required' };
  if (session && claims.workingDir && session.workingDir && pathsDiffer(claims.workingDir, session.workingDir)) {
    return { ok: false, reason: 'working_dir_mismatch' };
  }
  const blockedShape = deps.sessionBlockedShape?.(session, openId) ?? 'ok';
  if (blockedShape !== 'ok') return { ok: false, reason: blockedShape };
  // 已有会话和新建会话都要过：群变成多人、或主人已不在群里时，不能再借卡片进主人的会话。
  if (chatType === 'group' && deps.assistantGroupAdmitted) {
    let admittedGroup = false;
    try { admittedGroup = await deps.assistantGroupAdmitted(input.larkAppId, chatId, chatType); } catch { /* 查不到 → 拒 */ }
    if (!admittedGroup) return { ok: false, reason: 'assistant_group' };
  }

  const responseToTurnId = claims.responseToTurnId;
  let prompt = claims.prompt;
  if (responseToTurnId !== undefined) {
    if (!session || deps.nextStepCurrent?.(session, responseToTurnId) !== true) return { ok: false, reason: 'stale_next_step' };
    const edited = typeof input.editedPrompt === 'string' ? input.editedPrompt.trim() : '';
    if (!edited || edited.length > CARD_CLICK_TURN_MAX_EDITED_PROMPT_CHARS || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(edited)) {
      return { ok: false, reason: 'invalid_prompt' };
    }
    prompt = edited;
  } else if (input.editedPrompt !== undefined) {
    return { ok: false, reason: 'bad_signature' };
  }

  let consumed: 'ok' | 'replayed' | 'expired';
  try {
    // 准入查询可能跨越卡片过期时刻；nonce 核销必须使用 await 之后的当前时间。
    consumed = deps.nonces.consume(claims.nonce, claims.exp, deps.now());
  } catch {
    return { ok: false, reason: 'delivery_failed' };
  }
  if (consumed === 'expired') return { ok: false, reason: 'expired' };
  if (consumed === 'replayed') return { ok: false, reason: 'replayed' };

  // A talk-only p2p continuation must pass the same prompt.submit content gate
  // and per-user quota charge as an ordinary DM message. The nonce is consumed
  // first so concurrent clicks cannot both charge; a gate denial releases it
  // so the same button can be used after the limit is lifted. A successful
  // charge leaves the `done` dedupe mark in place across a later *definitive*
  // delivery failure, making the same token's retry idempotent (no extra unit).
  if (p2pNextStep) {
    let quota: CardClickTurnQuotaResult = { outcome: 'denied' };
    if (deps.enforceTalkQuota) {
      try {
        quota = await deps.enforceTalkQuota({
          larkAppId: input.larkAppId,
          chatId,
          anchor: session?.anchorId ?? chatId,
          senderOpenId: admitted.senderOpenId,
          ...(unionId ? { memberUnionId: unionId } : {}),
          chatType: 'p2p',
          messageId: `cardclick:${claims.nonce}`,
          prompt,
        });
      } catch {
        quota = { outcome: 'denied' };
      }
    }
    // A completed external handoff owns the message now. Keep the nonce spent
    // so a second click is a replay, and do not misreport it as a quota denial.
    if (quota.outcome === 'handled') return { ok: false, reason: 'handled' };
    if (quota.outcome === 'denied') {
      try { deps.nonces.release?.(claims.nonce); } catch { /* the button stays used */ }
      return { ok: false, reason: 'quota_denied' };
    }
  }

  let assignDir: string | undefined;
  let createdSession: CardClickBoundSession | undefined;
  if (!session) {
    const created = await deps.createSession(input.larkAppId, claims, admitted.senderOpenId, chatType);
    if (!created.ok) {
      return {
        ok: false,
        reason: created.reason === 'working_dir_mismatch' ? 'working_dir_mismatch' : 'delivery_failed',
      };
    }
    session = created.session;
    if (created.created) createdSession = created.session;
    if (claims.workingDir && session.workingDir && pathsDiffer(claims.workingDir, session.workingDir)) {
      if (createdSession) await deps.discardCreatedSession(createdSession).catch(() => {});
      return { ok: false, reason: 'working_dir_mismatch' };
    }
    if (claims.workingDir && !session.workingDir) assignDir = claims.workingDir;
  } else if (claims.workingDir && !session.workingDir) {
    assignDir = claims.workingDir;
  }

  const bound = session;
  return {
    ok: true,
    chatId,
    sessionId: bound.sessionId,
    ...(bound.anchorId ? { anchorId: bound.anchorId } : {}),
    prompt,
    run: async () => {
      if (assignDir) {
        deps.setWorkingDir(bound, assignDir);
        bound.workingDir = assignDir;
      }
      let started: { ok: true; turnId: string } | { ok: false; reason: string; delivered?: boolean };
      try {
        started = await deps.startTurn(bound, {
          senderOpenId: admitted.senderOpenId,
          ...(unionId ? { memberUnionId: unionId } : {}),
          prompt,
          ...(responseToTurnId !== undefined ? { responseToTurnId } : {}),
        });
      } catch {
        // An escaped throw may happen after the worker already accepted the
        // payload (post-handoff bookkeeping/transport uncertainty). Keep the
        // single-use nonce consumed and the quota `done` mark so a manual
        // retry cannot replay the same prompt or charge a second unit.
        return { ok: false, reason: 'delivery_unknown' };
      }
      if (!started.ok) {
        const handoffUncertain = started.delivered === true || started.reason === 'delivery_unknown';
        if (handoffUncertain) {
          // The input may already have reached the worker: do not release the
          // nonce, discard the session, or clear the charge idempotency mark.
          return { ok: false, reason: 'delivery_unknown' };
        }
        // Definitive pre-IPC rejection: nothing reached the session, so the
        // same button may be clicked again. The quota `done` mark is kept so
        // the retry is idempotent (no extra quota unit).
        if (createdSession) await deps.discardCreatedSession(createdSession).catch(() => {});
        try { deps.nonces.release?.(claims.nonce); } catch { /* the button stays used */ }
        const reason = started.reason;
        if (reason === 'stale_next_step' || reason === 'expired'
          || reason === 'blocked' || reason === 'not_allowed' || reason === 'grant_blocked') {
          return { ok: false, reason };
        }
        return { ok: false, reason: 'delivery_failed' };
      }
      return started;
    },
  };
}
