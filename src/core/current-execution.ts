import { CURRENT_EXECUTION_SCHEMA, isCurrentExecutionDocument, type CurrentExecutionDocument } from '../cli/current-execution.js';
import { resolveTurnOrigin } from './turn-origin.js';
import { attestCurrentExecutionLoopbackPeer, type CurrentExecutionPeerAttestation, type CurrentTurnPeerAttestationInput } from './current-actor-attestation.js';
import type { CliExecutionInfo } from './cli-execution-mode.js';
import type { DaemonSession } from './types.js';

/** Resolve the document and retain the exact peer proof that authorized it, so
 * an asynchronous consumer can re-check runtime stability without a second
 * entry attestation that might describe a different process episode. */
export function resolveDaemonCurrentExecutionWithProof(
  input: CurrentTurnPeerAttestationInput,
  options: { includeOrigin?: boolean; includeCli?: boolean;
    cliExecution?: (session: DaemonSession) => CliExecutionInfo } = {},
): { document: CurrentExecutionDocument | null; proof: CurrentExecutionPeerAttestation | null } {
  const proof = attestCurrentExecutionLoopbackPeer(input);
  if (!proof || proof.ds.session.sessionId !== input.sessionId || proof.ds.worker?.connected === false) {
    return { document: null, proof };
  }
  const identityTurnId = proof.ds.managedTurnOrigin?.identityTurnId;
  // Origin of the proven turn, from the daemon's own records only.
  const origin = options.includeOrigin ? resolveTurnOrigin(proof.ds, proof.turnId) : undefined;
  const document = {
    schema: CURRENT_EXECUTION_SCHEMA, status: 'verified' as const,
    larkAppId: proof.ds.larkAppId, sessionId: input.sessionId, chatId: proof.ds.chatId,
    turnId: proof.turnId, workerGeneration: proof.generation,
    ...(proof.dispatchAttempt !== undefined ? { dispatchAttempt: proof.dispatchAttempt } : {}),
    ...(identityTurnId ? { identityTurnId } : {}),
    ...(origin ?? {}),
    ...(options.includeCli ? { cliExecution: options.cliExecution?.(proof.ds)
      ?? { mode: 'unknown' as const, nativeAuthorized: false } } : {}),
  };
  return { document: isCurrentExecutionDocument(document) ? document : null, proof };
}

/** Synchronous, read-only snapshot. Caller/permission, business success and
 * durable input acceptance are deliberately not implied by an execution proof. */
export function resolveDaemonCurrentExecution(
  input: CurrentTurnPeerAttestationInput,
  options: { includeOrigin?: boolean; includeCli?: boolean;
    cliExecution?: (session: DaemonSession) => CliExecutionInfo } = {},
): CurrentExecutionDocument | null {
  return resolveDaemonCurrentExecutionWithProof(input, options).document;
}
