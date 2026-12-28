/**
 * Accept a signed card click and start exactly one turn as the clicker.
 * Session lookup and worker delivery are injected so this file does not import
 * the daemon or the worker pool.
 */
import { resolve as resolvePath } from 'node:path';
import {
  admitCardClickSender,
  CARD_CLICK_TURN_MAX_EDITED_PROMPT_CHARS,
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
  findSession(larkAppId: string, claims: CardClickTurnClaims): CardClickBoundSession | undefined;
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
  sessionBlockedShape?(session: CardClickBoundSession | undefined): 'ok' | 'principal_lane' | 'cross_principal';
  nextStepCurrent?(session: CardClickBoundSession, turnId: string): boolean;
  /** 个人助理模式不允许多人群时：这个群现在能不能干活（恰好只有主人一个真人）。没注入 = 不限。 */
  assistantGroupAdmitted?(larkAppId: string, chatId: string, chatType: 'group' | 'p2p'): Promise<boolean>;
  startTurn(
    session: CardClickBoundSession,
    args: { senderOpenId: string; memberUnionId?: string; prompt: string; responseToTurnId?: string },
  ): Promise<{ ok: true; turnId: string } | { ok: false; reason: string }>;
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
  | 'principal_lane'
  | 'cross_principal'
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

  let session = deps.findSession(input.larkAppId, claims);
  if (claims.sessionId && !session) return { ok: false, reason: 'session_not_found' };
  if (session && claims.chatType && claims.chatType !== session.chatType) {
    return { ok: false, reason: 'chat_type_mismatch' };
  }
  const chatId = session?.chatId ?? claims.chatId;
  if (!chatId) return { ok: false, reason: 'session_not_found' };
  const chatType = session?.chatType ?? claims.chatType ?? 'group';
  const unionId = memberUnionId(input.operatorUnionId);

  const talk = deps.evaluateTalk(input.larkAppId, chatId, openId, chatType, unionId);
  const grant = deps.grantCommandRestriction(input.larkAppId, chatId, openId, chatType);
  const operate = deps.canOperate(input.larkAppId, chatId, openId, unionId);
  const admitted = admitCardClickSender({
    openId,
    isBotOrApp: false,
    talk,
    canOperate: operate,
    grantBlocked: grant.blocked,
  });
  if (!admitted.ok) return admitted;

  if (claims.workingDir && !deps.workingDirReady(claims.workingDir)) {
    return { ok: false, reason: 'working_dir_missing' };
  }
  if (!session && !claims.workingDir) return { ok: false, reason: 'working_dir_required' };
  if (session && claims.workingDir && session.workingDir && pathsDiffer(claims.workingDir, session.workingDir)) {
    return { ok: false, reason: 'working_dir_mismatch' };
  }
  const blockedShape = deps.sessionBlockedShape?.(session) ?? 'ok';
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
      const started = await deps.startTurn(bound, {
        senderOpenId: admitted.senderOpenId,
        ...(unionId ? { memberUnionId: unionId } : {}),
        prompt,
        ...(responseToTurnId !== undefined ? { responseToTurnId } : {}),
      });
      if (!started.ok) {
        // startTurn reports failure only after rolling back: nothing reached
        // the session, so the same button may be clicked again.
        if (createdSession) await deps.discardCreatedSession(createdSession).catch(() => {});
        try { deps.nonces.release?.(claims.nonce); } catch { /* the button stays used */ }
        const reason = started.reason;
        return { ok: false, reason: reason === 'stale_next_step' || reason === 'expired' ? reason : 'delivery_failed' };
      }
      return started;
    },
  };
}
