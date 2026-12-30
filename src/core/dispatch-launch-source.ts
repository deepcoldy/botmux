import {
  DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION,
  DISPATCH_LAUNCH_SCHEMA_VERSION,
  dispatchLaunchHasDirectoryOverride,
  dispatchLaunchIdentityDigest,
  dispatchLaunchRequiresSourceProof,
  parseDispatchLaunchOperation,
  type DispatchLaunchFailure,
  type DispatchLaunchOperationV1,
  type DispatchLaunchPrepareRequestV1,
} from './dispatch-launch-contract.js';
import type { DispatchLaunchOperationStore } from './dispatch-launch-operation-store.js';
import { requestDispatchLaunchIpc, type DispatchLaunchIpcResponse } from './dispatch-launch-ipc-client.js';
import type { DispatchLaunchIpcSourceCredential } from './dispatch-launch-ipc-auth.js';
import type { OnlineDaemonInfo } from '../utils/daemon-discovery.js';

export interface DispatchLaunchSourceDependencies {
  sourceLarkAppId: string;
  store: DispatchLaunchOperationStore;
  targetDaemon: Pick<OnlineDaemonInfo, 'larkAppId' | 'ipcPort' | 'bootInstanceId' | 'dispatchLaunchIpcProtocol' | 'dispatchLaunchTopicStartProtocol' | 'dispatchTopicDefaultsProtocol' | 'dispatchDirectOrchestrationProtocol'>;
  now(): Date;
  sourceCredential?: DispatchLaunchIpcSourceCredential;
  request?(input: Parameters<typeof requestDispatchLaunchIpc>[0]): Promise<DispatchLaunchIpcResponse>;
}

function decodeResponse(response: DispatchLaunchIpcResponse):
  | { ok: true; operation: DispatchLaunchOperationV1 }
  | DispatchLaunchFailure {
  const raw = JSON.parse(response.bodyRaw) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid dispatch launch IPC response');
  const value = raw as Record<string, unknown>;
  if (value.ok === true) return { ok: true, operation: parseDispatchLaunchOperation(value.operation) };
  if (value.ok === false && typeof value.errorCode === 'string') {
    // Older target daemons returned only errorCode for malformed or
    // unsupported requests. Preserve that refusal instead of rejecting the
    // response envelope and stranding the source in a recoverable state.
    const message = typeof value.message === 'string' ? value.message : value.errorCode;
    return { ...value, message } as unknown as DispatchLaunchFailure;
  }
  throw new Error('invalid dispatch launch IPC response');
}

/** Durable source-side driver. Transport errors intentionally leave a recoverable state. */
export interface DispatchLaunchSourceCoordinator {
  create(request: DispatchLaunchPrepareRequestV1): DispatchLaunchOperationV1;
  prepare(request: DispatchLaunchPrepareRequestV1): Promise<{ ok: true; operation: DispatchLaunchOperationV1 } | DispatchLaunchFailure>;
  reserveRoot(dispatchId: string): Promise<{ ok: true; operation: DispatchLaunchOperationV1 } | DispatchLaunchFailure>;
  start(dispatchId: string): Promise<{ ok: true; operation: DispatchLaunchOperationV1 } | DispatchLaunchFailure>;
  query(dispatchId: string): Promise<{ ok: true; operation: DispatchLaunchOperationV1 } | DispatchLaunchFailure>;
}

export function createDispatchLaunchSourceCoordinator(deps: DispatchLaunchSourceDependencies): DispatchLaunchSourceCoordinator {
  const invoke = deps.request ?? requestDispatchLaunchIpc;
  const validateTargetAuthority = (
    targetLarkAppId: string,
    topicStart: boolean,
    targetDefaults: boolean,
    hasDirectoryOverride: boolean,
    directProtocol?: 'v1',
  ): void => {
    if (targetLarkAppId !== deps.targetDaemon.larkAppId) {
      throw new Error('dispatch launch target descriptor mismatch');
    }
    if (directProtocol) {
      if (deps.targetDaemon.dispatchDirectOrchestrationProtocol !== 'v1' || !deps.targetDaemon.bootInstanceId) {
        throw new Error('target daemon needs an upgrade for direct orchestration');
      }
      return;
    }
    if (targetDefaults) {
      if (!hasDirectoryOverride || !deps.targetDaemon.bootInstanceId || deps.targetDaemon.dispatchTopicDefaultsProtocol !== 'v1') {
        throw new Error('target daemon needs an upgrade for topic dispatch with its own defaults');
      }
      return;
    }
    if (deps.targetDaemon.dispatchLaunchIpcProtocol !== 'v1' || !deps.targetDaemon.bootInstanceId) {
      throw new Error('dispatch launch target does not advertise IPC v1');
    }
    if (topicStart && deps.targetDaemon.dispatchLaunchTopicStartProtocol !== 'v1') {
      throw new Error('dispatch launch target does not advertise topic-start IPC v1');
    }
  };
  const validateSourceCredential = (sourceLarkAppId: string, requiresSourceProof: boolean): void => {
    if (deps.sourceCredential && deps.sourceCredential.larkAppId !== sourceLarkAppId) {
      throw new Error('dispatch launch source credential identity mismatch');
    }
    if (requiresSourceProof && (!deps.sourceCredential || deps.sourceCredential.larkAppId !== sourceLarkAppId || !deps.sourceCredential.secret)) {
      throw new Error('topic-start launch requires the source app credential');
    }
  };
  const validateStoredAuthority = (operation: DispatchLaunchOperationV1): void => {
    const topicStart = !!operation.kickoff.payload.topicStart;
    const hasDir = dispatchLaunchHasDirectoryOverride(operation.kickoff.payload);
    validateTargetAuthority(operation.targetLarkAppId, topicStart, operation.requestedOverride === null, hasDir, operation.directProtocol);
    validateSourceCredential(operation.sourceLarkAppId, dispatchLaunchRequiresSourceProof(operation));
  };
  const validateRequestAuthority = (request: DispatchLaunchPrepareRequestV1): void => {
    if (request.source.larkAppId !== deps.sourceLarkAppId) {
      throw new Error('dispatch launch source app id mismatch');
    }
    const topicStart = !!request.kickoff.payload.topicStart;
    const hasDir = dispatchLaunchHasDirectoryOverride(request.kickoff.payload);
    validateTargetAuthority(request.targetLarkAppId, topicStart, request.requestedOverride === null, hasDir, request.directProtocol);
    validateSourceCredential(request.source.larkAppId, dispatchLaunchRequiresSourceProof(request));
  };
  const toSource = (target: DispatchLaunchOperationV1, current: DispatchLaunchOperationV1): DispatchLaunchOperationV1 => {
    // Proof is target-owned authorization evidence. The source needs its own
    // credential for later calls, but must not write the new field into the
    // legacy operation directory that an older source daemon may scan.
    const { sourceProofVerified: _targetProof, ...targetOperation } = target;
    return {
      ...targetOperation, owner: 'source', createdAt: current.createdAt, updatedAt: deps.now().toISOString(),
    };
  };
  const validatePeer = (target: DispatchLaunchOperationV1, source: DispatchLaunchOperationV1): void => {
    if (target.owner !== 'target' || target.dispatchId !== source.dispatchId
        || target.directProtocol !== source.directProtocol
        || ('rootMessageId' in source && source.rootMessageId
          && (!('rootMessageId' in target) || target.rootMessageId !== source.rootMessageId))
        || target.sourceLarkAppId !== source.sourceLarkAppId
        || target.sourceSessionId !== source.sourceSessionId
        || target.sourceTurnId !== source.sourceTurnId
        || target.targetLarkAppId !== source.targetLarkAppId
        || target.chatId !== source.chatId || target.kickoff.digest !== source.kickoff.digest) {
      throw new Error('target operation identity mismatch');
    }
  };
  const create = (request: DispatchLaunchPrepareRequestV1): DispatchLaunchOperationV1 => {
    validateRequestAuthority(request);
    return deps.store.create({
      schemaVersion: DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION, dispatchId: request.dispatchId, owner: 'source',
      ...(request.directProtocol ? { directProtocol: request.directProtocol } : {}),
      sourceLarkAppId: request.source.larkAppId, sourceSessionId: request.source.sessionId,
      sourceTurnId: request.source.turnId, ...(request.source.callerUnionId ? { callerUnionId: request.source.callerUnionId } : {}),
      targetLarkAppId: request.targetLarkAppId, chatId: request.chatId, kickoff: request.kickoff,
      requestedOverride: request.requestedOverride, createdAt: deps.now().toISOString(),
      updatedAt: deps.now().toISOString(), expiresAt: request.expiresAt, state: 'created',
    }).operation;
  };

  const query = async (dispatchId: string) => {
    const source = deps.store.get(dispatchId);
    if (!source) return { ok: false as const, errorCode: 'OPERATION_NOT_FOUND' as const, message: 'operation does not exist' };
    validateStoredAuthority(source);
    const result = decodeResponse(await invoke({
      daemon: deps.targetDaemon, dispatchId, directProtocol: source.directProtocol,
      ...(deps.sourceCredential ? { sourceCredential: deps.sourceCredential } : {}),
    }));
    if (result.ok) validatePeer(result.operation, source);
    return result;
  };

  const prepare = async (request: DispatchLaunchPrepareRequestV1) => {
    let operation = create(request);
    if (operation.state === 'created') operation = deps.store.transition({
      dispatchId: operation.dispatchId, expectedState: 'created',
      next: { ...operation, state: 'preparing', updatedAt: deps.now().toISOString() },
    });
    if (operation.directProtocol && operation.state === 'awaiting_proof') {
      // Cancellation and loss of the target session can supersede a launch receipt.
      const current = await query(operation.dispatchId);
      if (!current.ok) return current;
      if (current.operation.state !== 'awaiting_proof') {
        if (!['cancelled', 'failed', 'delivery_unknown'].includes(current.operation.state)) {
          throw new Error('target launch state regressed');
        }
        operation = deps.store.transition({
          dispatchId: operation.dispatchId, expectedState: 'awaiting_proof', next: toSource(current.operation, operation),
        });
      }
    }
    if (operation.state !== 'preparing') return { ok: true as const, operation };
    const result = decodeResponse(await invoke({
      daemon: deps.targetDaemon, dispatchId: request.dispatchId, action: 'prepare', body: request, directProtocol: request.directProtocol,
      ...(deps.sourceCredential ? { sourceCredential: deps.sourceCredential } : {}),
    }));
    if (!result.ok) {
      // A target-side 500 is an uncertain observation: the target may have
      // committed some or all launch effects. Keep the source recoverable so
      // a later prepare/query can reconcile instead of freezing a false failure.
      if (result.errorCode !== 'INTERNAL_ERROR') {
        deps.store.transition({
          dispatchId: operation.dispatchId, expectedState: 'preparing',
          next: { ...operation, state: 'failed', errorCode: result.errorCode, updatedAt: deps.now().toISOString() },
        });
      }
      return result;
    }
    validatePeer(result.operation, operation);
    if (result.operation.state === 'created' || result.operation.state === 'preparing') {
      throw new Error(`target prepare returned ${result.operation.state}`);
    }
    // A lost prepare response can be reconciled after the target has already
    // advanced or finished. Preserve that durable history instead of requiring
    // the target to rewind to prepared or turning it into a source-only failure.
    return { ok: true as const, operation: deps.store.transition({
      dispatchId: operation.dispatchId, expectedState: 'preparing', next: toSource(result.operation, operation),
      allowPostPreparedReconcile: true,
    }) };
  };

  const advance = async (dispatchId: string, action: 'reserve-root' | 'start') => {
    let operation = deps.store.get(dispatchId);
    if (!operation) return { ok: false as const, errorCode: 'OPERATION_NOT_FOUND' as const, message: 'operation does not exist' };
    if (operation.state === 'awaiting_proof' || ['failed', 'cancelled', 'delivery_unknown'].includes(operation.state)) {
      return { ok: true as const, operation };
    }
    if (action === 'reserve-root' && !operation.directProtocol) {
      return { ok: false as const, errorCode: 'OPERATION_CONFLICT' as const, message: 'reserve-root requires direct orchestration' };
    }
    if (action === 'reserve-root' && (operation.state === 'root_reserved' || operation.state === 'starting')) {
      return { ok: true as const, operation };
    }
    if ((operation.state !== 'prepared' && operation.state !== 'root_reserved' && operation.state !== 'starting')
        || (action === 'start' && operation.directProtocol && operation.state === 'prepared')) {
      return { ok: false as const, errorCode: 'OPERATION_CONFLICT' as const, message: `operation is ${operation.state}` };
    }
    validateStoredAuthority(operation);
    const body = {
      schemaVersion: DISPATCH_LAUNCH_SCHEMA_VERSION, protocol: 'v1', dispatchId,
      kickoffDigest: operation.kickoff.digest, policyDigest: operation.launchIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(operation.launchIdentity),
    };
    if (action === 'start' && operation.state !== 'starting') operation = deps.store.transition({
      dispatchId, expectedState: operation.state, next: { ...operation, state: 'starting', updatedAt: deps.now().toISOString() },
    });
    const result = decodeResponse(await invoke({
      daemon: deps.targetDaemon, dispatchId, action, body, directProtocol: operation.directProtocol,
      ...(deps.sourceCredential ? { sourceCredential: deps.sourceCredential } : {}),
    }));
    if (!result.ok) {
      // The target may have forked before its response failed. Do not turn an
      // uncertain 500 into a permanent source failure; a retry observes the
      // target's durable checkpoints and converges both sides.
      if (result.errorCode !== 'INTERNAL_ERROR') {
        deps.store.transition({
          dispatchId, expectedState: operation.state,
          next: { ...operation, state: 'failed', errorCode: result.errorCode, updatedAt: deps.now().toISOString() },
        });
      }
      return result;
    }
    validatePeer(result.operation, operation);
    const expected = action === 'reserve-root' ? 'root_reserved' : 'awaiting_proof';
    if (result.operation.state !== expected && !['failed', 'cancelled', 'delivery_unknown'].includes(result.operation.state)) {
      throw new Error(`target ${action} returned ${result.operation.state}`);
    }
    return { ok: true as const, operation: deps.store.transition({
      dispatchId, expectedState: operation.state, next: toSource(result.operation, operation),
    }) };
  };

  return {
    create, prepare, query,
    reserveRoot: dispatchId => advance(dispatchId, 'reserve-root'),
    start: dispatchId => advance(dispatchId, 'start'),
  };
}
