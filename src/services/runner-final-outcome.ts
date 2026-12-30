import { isCodexRecoverableErrorCode } from './codex-app-failure.js';
import { isBridgeNothingToSendFinal } from './bridge-fallback-gate.js';
import { supportsTranscriptReplyDelivery } from './structured-bridge-clis.js';

/** Interpret only the runner-specific structured error field, never prose. */
export function runnerFinalOutcome(cliId: string | undefined, errorCode: unknown): {
  status: 'completed' | 'failed' | 'cancelled';
  errorCode?: string;
} {
  if (cliId === 'codex-app' && errorCode === 'cancelled') return { status: 'cancelled', errorCode };
  if (cliId === 'codex-app' && errorCode !== undefined) {
    // The Codex recovery codes (capacity + gateway/connection transient) must
    // survive final/settlement convergence so the recovery coordinator can
    // claim them; every other App failure collapses to the generic code.
    return { status: 'failed', errorCode: typeof errorCode === 'string' && isCodexRecoverableErrorCode(errorCode)
      ? errorCode : 'codex_app_turn_failed' };
  }
  if (!['minimax', 'antigravity', 'atomcode', 'qodercli', 'onlyloops', 'linbo', 'arkloop', 'doubao', 'dsh-web'].includes(cliId ?? '') || errorCode === undefined) return { status: 'completed' };
  if (errorCode === 'cancelled') return { status: 'cancelled', errorCode };
  return {
    status: 'failed',
    // Unknown/malformed MiniMax error fields must not become success or leak
    // arbitrary provider text into a machine-readable failure code.
    errorCode: errorCode === 'turn_budget_exhausted' ? errorCode : 'execution_failed',
  };
}

/** The durable receipt and later worker terminal must agree. */
export function codexAppSettlementOutcome(message: {
  turnFailed?: boolean; turnFailureCode?: string; codexAppCancelled?: true;
}): ReturnType<typeof runnerFinalOutcome> {
  if (message.codexAppCancelled) return { status: 'cancelled', errorCode: 'cancelled' };
  if (!message.turnFailed) return { status: 'completed' };
  return runnerFinalOutcome('codex-app', message.turnFailureCode ?? 'codex_app_turn_failed');
}

/**
 * Positive silence evidence for an app-runner final: the model ended the turn
 * with only the BOTMUX_NOTHING_TO_SEND sentinel.
 *
 * Emitted in two cases:
 *  - any app runner inside a native IM gateway's core (where async HTTP turns
 *    would otherwise poll `running` forever);
 *  - any app runner that supports `replyDelivery: 'transcript'` (e.g. AtomCode),
 *    whose transcript routing prompt explicitly teaches `BOTMUX_NOTHING_TO_SEND`
 *    so Feishu silence receipts, card idle status, required-reply checks, and
 *    async HTTP triggers settle cleanly — matching Claude/structured bridges.
 *
 * Legacy non-transcript app runners outside native gateway core keep their
 * terminal byte for byte. A failed or cancelled turn is never silence; a
 * superseded steer member never reaches here with content (the handler rejects
 * one that carries any), so it can never be a sentinel either.
 */
export function appRunnerSilenceDisposition(input: {
  finalContent: string;
  status: 'completed' | 'failed' | 'cancelled';
  nativeGatewayCore: boolean;
  cliId?: string;
}): 'nothing_to_send' | undefined {
  return (input.nativeGatewayCore || supportsTranscriptReplyDelivery(input.cliId))
    && input.status === 'completed'
    && isBridgeNothingToSendFinal(input.finalContent)
    ? 'nothing_to_send'
    : undefined;
}
