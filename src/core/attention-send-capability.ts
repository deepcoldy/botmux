import type { BackendType } from '../adapters/backend/types.js';
import type { Session } from '../types.js';

export interface AttentionSendCapabilityContext {
  /** apiOnly / HTTP virtual chat: no Feishu conversation can receive the hand. */
  noTransport?: boolean;
  /** Durable primary currently accepts only its single-text outbox shape. */
  coordinationMode?: string;
  cliId?: string;
  sessionBackendType?: BackendType;
  /** Latest persisted session row, when the caller has one. */
  session?: Pick<Session,
    'chatId' | 'backendType' | 'vcMeetingReceiver' | 'vcMeetingImTurnOrigins' | 'docCommentTargets'>;
  /** Exact opening/launch turn used to index per-turn origin maps. */
  turnId?: string;
  /** Current launch's explicit VC origin, if already resolved by the caller. */
  vcMeetingImTurnOrigin?: unknown;
  /** Current conversation id; `doc:` is a durable document-comment sink marker. */
  chatId?: string;
}

/**
 * Whether the current session may be taught `botmux send --attention`.
 *
 * This is a prompt-capability predicate, not a new send-side authorization gate:
 * the CLI remains the authority and already rejects attention in each excluded
 * context. Keeping the two in sync prevents always-on routing hints from
 * teaching a command that fails before any provider effect.
 *
 * VC receivers are gated at SESSION level rather than only for one VC turn.
 * Ordinary IM and managed VC turns can share a receiver session, while system
 * prompts and opening Shell hints are process/session-lived and cannot be
 * retracted when a later VC turn arrives. Conservatively omitting the optional
 * hand for every stamped receiver keeps those later turns safe; ordinary final
 * replies and their existing `--no-mention` managed output remain unchanged.
 * Document-comment targets are treated the same way: an explicitly bound
 * ordinary group session can host a later document turn, so any outstanding
 * target suppresses the launch-lived positive guidance. The follow-up envelope
 * adds the exact per-turn negative instruction for targets/origins stamped
 * after the opening prompt.
 */
export function attentionSendSupported(ctx: AttentionSendCapabilityContext): boolean {
  if (ctx.noTransport === true) return false;
  if (ctx.coordinationMode?.trim() === 'primary') return false;

  const backendType = ctx.sessionBackendType ?? ctx.session?.backendType;
  if (backendType === 'remote-runner' || ctx.cliId === 'remote-runner') return false;

  const vcOriginForTurn = ctx.turnId
    ? ctx.session?.vcMeetingImTurnOrigins?.[ctx.turnId] !== undefined
    : false;
  if (ctx.session?.vcMeetingReceiver !== undefined
    || ctx.vcMeetingImTurnOrigin !== undefined
    || vcOriginForTurn) return false;

  const chatId = ctx.chatId ?? ctx.session?.chatId;
  const hasOutstandingDocTargets = Object.keys(ctx.session?.docCommentTargets ?? {}).length > 0;
  if (chatId?.startsWith('doc:') || hasOutstandingDocTargets) return false;

  return true;
}

/**
 * Exact per-turn counterpart of the conservative launch predicate above.
 *
 * A launch must account for future turns, but a follow-up prohibition must be
 * true only for the current delivery. VC therefore uses the real managed-send
 * decision supplied by the caller (listener_thread) rather than the receiver
 * marker alone, and document targets apply only to their exact turn. This
 * avoids forbidding an ordinary IM turn in a shared session or an inactive
 * receiver whose CLI policy has already returned to `ordinary`.
 */
export function attentionSendSupportedForTurn(
  ctx: AttentionSendCapabilityContext & { managedVcTurn?: boolean },
): boolean {
  if (ctx.noTransport === true) return false;
  if (ctx.coordinationMode?.trim() === 'primary') return false;
  const backendType = ctx.sessionBackendType ?? ctx.session?.backendType;
  if (backendType === 'remote-runner' || ctx.cliId === 'remote-runner') return false;
  if (ctx.managedVcTurn === true) return false;

  const chatId = ctx.chatId ?? ctx.session?.chatId;
  const docTargetForTurn = ctx.turnId
    ? ctx.session?.docCommentTargets?.[ctx.turnId] !== undefined
    : false;
  return !chatId?.startsWith('doc:') && !docTargetForTurn;
}
