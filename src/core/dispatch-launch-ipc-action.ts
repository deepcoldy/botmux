import {
  dispatchLaunchRequiresSourceProof,
  type DispatchLaunchCancelRequestV1,
  type DispatchLaunchPrepareRequestV1,
  type DispatchLaunchStartRequestV1,
} from './dispatch-launch-contract.js';
import { dispatchLaunchIpcSourceAccepted } from './dispatch-launch-ipc-auth.js';
import type { DispatchLaunchIpcMutation } from './dispatch-launch-ipc-body.js';
import type {
  DispatchLaunchTargetCoordinator,
  DispatchLaunchTargetResult,
} from './dispatch-launch-target.js';

export interface DispatchLaunchIpcActionInput {
  coordinator: Pick<DispatchLaunchTargetCoordinator, 'query' | 'prepare' | 'reserveRoot' | 'start' | 'cancel'>;
  dispatchId: string;
  action?: DispatchLaunchIpcMutation;
  body?: DispatchLaunchPrepareRequestV1 | DispatchLaunchStartRequestV1 | DispatchLaunchCancelRequestV1;
  managedEnabled: boolean;
  verifiedSourceLarkAppId?: string;
  runMutation(callback: () => Promise<DispatchLaunchTargetResult>): Promise<DispatchLaunchTargetResult>;
}

export interface DispatchLaunchIpcActionResult {
  status: number;
  payload: unknown;
}

function mutationResult(result: DispatchLaunchTargetResult): DispatchLaunchIpcActionResult {
  return {
    status: result.ok ? 200 : result.errorCode === 'OPERATION_NOT_FOUND' ? 404 : 409,
    payload: result,
  };
}

/** Post-authentication dispatch. The HTTP route still owns envelope verification,
 * strict body parsing, and response signing; this function owns action authority
 * and durable coordinator semantics so they can be regression-tested directly. */
export async function handleDispatchLaunchIpcAction(
  input: DispatchLaunchIpcActionInput,
): Promise<DispatchLaunchIpcActionResult> {
  const sourceAccepted = (claimedSourceLarkAppId: string, requiresProof: boolean) =>
    dispatchLaunchIpcSourceAccepted({
      authenticatedSourceLarkAppId: input.verifiedSourceLarkAppId,
      claimedSourceLarkAppId,
      topicStart: requiresProof,
    });
  const sourceRefusal = (): DispatchLaunchIpcActionResult => ({
    status: 403,
    payload: {
      ok: false,
      errorCode: 'UNAUTHORIZED_SOURCE',
      message: 'source app proof is missing or does not match the operation',
    },
  });

  if (!input.action) {
    const operation = input.coordinator.query(input.dispatchId);
    if (operation && !sourceAccepted(operation.sourceLarkAppId, dispatchLaunchRequiresSourceProof(operation))) {
      return sourceRefusal();
    }
    return operation
      ? { status: 200, payload: { ok: true, operation } }
      : { status: 404, payload: { ok: false, errorCode: 'OPERATION_NOT_FOUND' } };
  }

  if (input.action === 'prepare') {
    const body = input.body as DispatchLaunchPrepareRequestV1;
    // Policy disable closes only a brand-new dispatch. A lost prepare response
    // may already own prepared/starting/launched checkpoints and must reconcile.
    const existing = input.coordinator.query(input.dispatchId);
    if (existing && !sourceAccepted(existing.sourceLarkAppId, dispatchLaunchRequiresSourceProof(existing))) {
      return sourceRefusal();
    }
    if (!existing && body.requestedOverride !== null && !input.managedEnabled) {
      return { status: 403, payload: { ok: false, errorCode: 'POLICY_DENIED' } };
    }
    if (!sourceAccepted(body.source.larkAppId, dispatchLaunchRequiresSourceProof(body))) return sourceRefusal();
    const result = await input.coordinator.prepare(body, {
      sourceProofVerified: input.verifiedSourceLarkAppId === body.source.larkAppId,
    });
    return mutationResult(result);
  }

  const operation = input.coordinator.query(input.dispatchId);
  if (!operation) return mutationResult({ ok: false, errorCode: 'OPERATION_NOT_FOUND', message: 'operation does not exist' });
  if (!sourceAccepted(operation.sourceLarkAppId, dispatchLaunchRequiresSourceProof(operation))) {
    return sourceRefusal();
  }
  if (input.action === 'reserve-root') {
    if (operation.requestedOverride !== null && !input.managedEnabled) {
      return { status: 403, payload: { ok: false, errorCode: 'POLICY_DENIED' } };
    }
    return mutationResult(await input.runMutation(() => input.coordinator.reserveRoot(input.body as DispatchLaunchStartRequestV1)));
  }
  const result = input.action === 'start'
    ? await input.runMutation(() => input.coordinator.start(input.body as DispatchLaunchStartRequestV1))
    : await input.runMutation(() => input.coordinator.cancel(input.dispatchId));
  return mutationResult(result);
}
