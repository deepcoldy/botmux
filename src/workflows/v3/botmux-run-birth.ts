import { executionCapacityOwnedBotId, freezeOwnedExecutionCreatorBirth, consumeOwnedRunBirthAuthorization } from '../../services/session-store.js';
import { receiverRunBirthEvidence, runBirthScopeDigest, canonicalRunBirthBinding, runBirthDigest, type ReceiverRunBirthAuthorization, type RunBirthScope } from '../../services/run-birth-authorization.js';
import { findOnlineDaemon } from '../../utils/daemon-discovery.js';
import { v3ExecutionCapacityEnabled } from './botmux-execution-capacity.js';
import { postExecutionCapacityBirth, type RunBirthRequestAction } from './execution-capacity-ipc.js';
import type { ExecutionCreatorBirthReference } from './runtime-host-contract.js';
import type { RunChatBinding } from './grill-state.js';
import type { LoadedAuthorizedV3Run } from './run-envelope.js';

export function runBirthScopeFromLoaded(loaded: LoadedAuthorizedV3Run): RunBirthScope {
  const source = loaded.envelope.source;
  return { source: { kind: source.kind, ...('workflowId' in source ? { workflowId: source.workflowId, revisionId: source.revisionId } : {}) },
    dag: loaded.dag, ...(loaded.spec ? { spec: loaded.spec } : {}),
    ...(loaded.resolvedParams ? { resolvedParams: loaded.resolvedParams } : {}) };
}
export function authorizedRunBirthContext(loaded: LoadedAuthorizedV3Run) {
  return { runId: loaded.envelope.runId, binding: loaded.envelope.chatBinding, scopeDigest: runBirthScopeDigest(runBirthScopeFromLoaded(loaded)),
    action: loaded.envelope.source.kind === 'ad_hoc' ? 'approve-dag' : loaded.envelope.source.kind === 'saved_definition' ? 'saved-workflow-run' : 'native-authorize' };
}
/** Missing internal proof is explicit unknown, never reconstructed from arbitrary history. */
export function freezeOwnedRunBirthReference(runId: string, binding?: RunChatBinding, _turnId?: string, authorization?: ReceiverRunBirthAuthorization): ExecutionCreatorBirthReference | undefined {
  if (!binding || !v3ExecutionCapacityEnabled(binding.larkAppId) || executionCapacityOwnedBotId() !== binding.larkAppId) return undefined;
  if (authorization) {
    const evidence = receiverRunBirthEvidence(authorization);
    if (!evidence || evidence.context.runId !== runId
      || runBirthDigest(evidence.context.binding) !== runBirthDigest(canonicalRunBirthBinding(binding))
      || (_turnId !== undefined && evidence.context.turnId !== _turnId)) throw new Error('run birth receiver authorization unavailable');
    return consumeOwnedRunBirthAuthorization(authorization, evidence.context).reference;
  }
  return freezeOwnedExecutionCreatorBirth(binding.larkAppId, `v3_run:${runId}`, undefined, undefined,
    'run_authorization_creator_unattributed').reference;
}
/** Transport carries lookup/action hints, not creator facts or authorization handles. */
export async function resolveV3RunBirthForAuthorization(runId: string, binding: RunChatBinding, turnId?: string, action?: RunBirthRequestAction): Promise<ExecutionCreatorBirthReference> {
  // Even a same-host CLI must use the receiving daemon's live socket/event/action authority.
  const daemon = findOnlineDaemon(binding.larkAppId);
  if (!daemon) throw new Error('receiving run-birth authority is unavailable');
  return postExecutionCapacityBirth({ daemon, runId, binding, turnId, action });
}
