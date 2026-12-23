import type { DaemonToWorker } from '../types.js';
import type { PersistentBackendTarget } from '../adapters/backend/types.js';
import { TmuxBackend } from '../adapters/backend/tmux-backend.js';
import type { RuntimeIdentity } from '../services/session-contract.js';
import type { ExecutionCapacityObservationIntent } from '../services/execution-capacity-observer.js';

type Init = Extract<DaemonToWorker, { type: 'init' }>;

/** An observation attachment cannot turn an interrupted submission into a new
 * launch. Only the daemon's fenced, process-bound receipt enables this path. */
export function assertExecutionCapacityObservationInit(cfg: Init): void {
  const intent = cfg.executionCapacityObservation;
  if (!intent) return;
  if (cfg.backendType !== 'tmux' || cfg.cliId !== 'claude-code' || cfg.adoptMode || cfg.forkSession
    || cfg.prompt !== '' || cfg.promptCodexAppInput || cfg.resume !== true || cfg.deploymentContinuation
    || cfg.queuedActivationToken || cfg.reconcileQueuedActivation
    || !cfg.cliSessionId || intent.identity.backend !== 'tmux'
    || intent.identity.proof !== 'process_start' || !/^\d+:.+/.test(intent.identity.physicalId)
    || intent.identity.nativeSessionId !== cfg.cliSessionId || intent.target.backendType !== 'tmux'
    || intent.target.sessionName !== TmuxBackend.sessionName(cfg.sessionId)
    || !sameObservationTarget(intent.target, cfg.persistentBackendTarget)) {
    throw new Error('Invalid execution capacity observation attachment');
  }
}

function sameObservationTarget(expected: PersistentBackendTarget, actual: PersistentBackendTarget | undefined): boolean {
  return expected.backendType === 'tmux' && actual?.backendType === 'tmux'
    && expected.sessionName === actual.sessionName && expected.socketName === actual.socketName
    && expected.socketRoot === actual.socketRoot;
}

export function assertExecutionCapacityObservationIdentity(intent: ExecutionCapacityObservationIntent,
  actual: RuntimeIdentity | undefined, target: PersistentBackendTarget | undefined): void {
  const expected = intent.identity;
  if (!sameObservationTarget(intent.target, target) || expected.proof !== 'process_start'
    || !actual || actual.proof !== 'process_start' || actual.backend !== expected.backend
    || actual.physicalId !== expected.physicalId || !expected.nativeSessionId
    || actual.nativeSessionId !== expected.nativeSessionId || actual.nativeGeneration !== expected.nativeGeneration) {
    throw new Error('Execution capacity observation lost its original process identity');
  }
}

/** All pane retirement paths use this before their first destructive effect. */
export function assertExecutionCapacityObservationMutationAllowed(intent: ExecutionCapacityObservationIntent | undefined): void {
  if (intent) throw new Error('Execution capacity observation cannot replace or retire its original CLI');
}
