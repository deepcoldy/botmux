import type { Session, TrustedCaller } from '../types.js';
import {
  CODEX_CAPACITY_ERROR_CODE,
  CODEX_CONNECTION_ERROR_CODE,
  CODEX_UPSTREAM_ERROR_CODE,
  codexTaskFailureCode,
  isCodexCapacityError,
} from './codex-transcript.js';

export function codexCapacityRecoveryCli(cliId: string | undefined): boolean {
  return cliId === 'codex' || cliId === 'codex-app';
}

/** The two independent per-bot Codex recovery opt-ins. */
export interface CodexRecoverySwitches {
  /** Explicit model-capacity refusal (`server_overloaded`). */
  codexCapacityRecovery?: boolean;
  /** Model-gateway/upstream 5xx (e.g. 503) and dropped connections. */
  codexTransientRecovery?: boolean;
}

const CODEX_CAPACITY_RECOVERY_BACKOFF_MS: readonly number[] = [15_000, 45_000];
/** One continuation per step: up to five retries (~7.75 min) before the card. */
const CODEX_TRANSIENT_RECOVERY_BACKOFF_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 240_000];
const CODEX_TRANSIENT_ERROR_CODES: readonly string[] = [CODEX_UPSTREAM_ERROR_CODE, CODEX_CONNECTION_ERROR_CODE];

export function codexRecoveryEnabled(cfg: CodexRecoverySwitches): boolean {
  return cfg.codexCapacityRecovery === true || cfg.codexTransientRecovery === true;
}

/** Failure codes the enabled switches continue. Auth, invalid request, payload
 *  size and quota/rate limits are never continued. */
export function codexRecoverableErrorCodes(cfg: CodexRecoverySwitches): readonly string[] {
  return [
    ...(cfg.codexCapacityRecovery === true ? [CODEX_CAPACITY_ERROR_CODE] : []),
    ...(cfg.codexTransientRecovery === true ? CODEX_TRANSIENT_ERROR_CODES : []),
  ];
}

export function isCodexTransientErrorCode(code: string | undefined): boolean {
  return CODEX_TRANSIENT_ERROR_CODES.includes(code ?? '');
}

/** Any code some Codex switch can continue; whether this session continues it
 *  is decided by the recovery coordinator from the live configuration. */
export function isCodexRecoverableErrorCode(code: string | undefined): boolean {
  return code === CODEX_CAPACITY_ERROR_CODE || isCodexTransientErrorCode(code);
}

/** The transient ladder is longer; with both switches on, capacity uses it too. */
export function codexRecoveryBackoffMs(cfg: CodexRecoverySwitches): readonly number[] {
  return cfg.codexTransientRecovery === true
    ? CODEX_TRANSIENT_RECOVERY_BACKOFF_MS
    : CODEX_CAPACITY_RECOVERY_BACKOFF_MS;
}

/** Only a proven native terminal may supply recovery authority. Text in an
 * assistant answer, tool output or an unknown transport outcome is not one. */
export function codexAppTurnFailureCode(turn: { status?: unknown; error?: unknown }): string | undefined {
  if (turn.status !== 'failed') return undefined;
  // A failed terminal may omit the error object entirely (protocol variant).
  // Classify before descending into isCodexCapacityError: JSON.stringify(
  // undefined) returns undefined, not a string, and .toLowerCase() there is an
  // uncaught TypeError that kills the runner. Mirrors codex-rpc-engine's
  // `turn.error ? rpcTurnErrorCode(turn.error) : ''` guard.
  if (!turn.error) return 'codex_app_turn_failed';
  // Capacity keeps its own discriminator first: the explicit server_overloaded
  // codex_error_info / capacity message must stay the capacity code even though
  // the shared classifier's generic upstream regex also mentions "overloaded".
  if (isCodexCapacityError(turn.error)) return CODEX_CAPACITY_ERROR_CODE;
  // Preserve the gateway-5xx / dropped-connection codes through the App native
  // classification so codexTransientRecovery can reach the coordinator. Every
  // other native failure (auth, rate limit, invalid request, payload size,
  // unknown) keeps the generic App code and its existing settlement/UI path.
  const classified = codexTaskFailureCode(turn.error);
  return isCodexTransientErrorCode(classified) ? classified : 'codex_app_turn_failed';
}

/** Resolve only the acceptance-time human for this exact logical IM turn.
 * Never borrow the latest reply target, session owner or another app's user. */
export function codexAppRecoveryCaller(
  session: Pick<Session, 'larkAppId' | 'turnReplyContexts' | 'replyTargets'>,
  appId: string,
  logicalTurnId: string,
): TrustedCaller | undefined {
  if (session.larkAppId !== appId || !logicalTurnId.startsWith('om_')) return;
  const context = session.turnReplyContexts?.[logicalTurnId];
  const target = session.replyTargets?.[logicalTurnId];
  const openId = context?.replyTargetSenderOpenId ?? target?.senderOpenId;
  const isBot = context?.replyTargetSenderIsBot
    ?? target?.participants?.find(person => person.openId === openId)?.isBot;
  if (!openId?.startsWith('ou_') || isBot !== false) return;
  return { requestLarkAppId: appId, requestUserOpenId: openId, senderType: 'user' };
}
