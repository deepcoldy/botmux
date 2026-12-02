/**
 * Botmux-compatible facade for the shared Node runtime.
 *
 * Existing daemon/CLI callers keep the historical dependency shape while the
 * shared runtime receives an explicit attempt lease provider.
 */

import { isLoopNode, type V3Dag } from './dag.js';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { readJournal } from './journal.js';
import { openV3WorkerAttempts } from './attempt-ledger.js';
import { readExecutionCapacityPreparation } from './execution-capacity-preparation.js';
import { unexecutedCapacityPreparations } from './execution-capacity-rollback.js';
import { readExecutionCapacitySettlement } from './execution-capacity-settlement.js';
import { createBotmuxAttemptLeaseProvider } from './botmux-attempt-lease.js';
import { authorizeChatBoundHostExecution } from './botmux-host-policy.js';
import {
  runWorkflow as runSharedWorkflow,
  type V3RuntimeDeps as SharedRuntimeDeps,
  type V3RuntimeOptions,
  type V3RunOutcome,
} from './shared-node-runtime.js';
import type { AttemptLeaseProvider } from './runtime-host-contract.js';

export {
  classifyTerminal,
  latestAttemptIdFor,
  matchLoopExitWhen,
  mergeNodeCapability,
  nextAttemptIdFor,
  readGoalAsk,
  readRevisitRequest,
  renderGoalFile,
  revisitBudgetStatus,
  v3AcceptanceProbeUnknownSince,
  validateResult,
} from './shared-node-runtime.js';
export type {
  ResultValidation,
  V3PendingGate,
  V3RunOutcome,
  V3RuntimeOptions,
} from './shared-node-runtime.js';

export interface V3RuntimeDeps
  extends Omit<SharedRuntimeDeps, 'attemptLeaseProvider'> {
  attemptLeaseProvider?: AttemptLeaseProvider;
}

export async function runWorkflow(
  dag: V3Dag,
  deps: V3RuntimeDeps,
  options: V3RuntimeOptions,
): Promise<V3RunOutcome> {
  const targets = new Map<string, import('./runtime-host-contract.js').ExecutionCapacityPort>();
  let executionCapacity = deps.executionCapacity;
  // Host-only workflows must not initialize worker/session capacity machinery.
  // Resolve the same effective selector as the shared runtime before any lease
  // is acquired: loop bodies inherit their enclosing loop's executor.
  const selectors = new Set<string | undefined>();
  for (const node of dag.nodes) {
    if (node.type === 'goal') selectors.add(node.bot);
    if (isLoopNode(node)) for (const body of node.body.nodes) selectors.add(body.bot ?? node.bot);
  }
  if (!executionCapacity && selectors.size) {
    const { botmuxExecutionCapacityPort, createBotmuxExecutionCapacityPort, routeExecutionCapacityPorts, v3ExecutionCapacityEnabled } = await import('./botmux-execution-capacity.js');
    const { executionCapacityOwnedBotId, readExecutionCapacityState } = await import('../../services/session-store.js');
    // Policy changes govern new admission, not old release/finalize obligations.
    // Inspect actual enrolled, durably closed worker attempts in this run only.
    const runDir = resolve(options.baseDir, dag.runId);
    const events = readJournal(join(runDir, 'journal.ndjson'));
    const open = new Set(openV3WorkerAttempts(events).map(attempt => attempt.attemptId));
    const recoveryReceivers = new Set<string>(unexecutedCapacityPreparations(runDir, dag.runId, events).map(p => p.subject.receiverBot));
    for (const event of events) {
      if (event.type !== 'nodeDispatched' || event.nodeExecutor === 'bot' || open.has(event.attemptId)) continue;
      const attemptDir = resolve(runDir, event.attemptId), rel = relative(runDir, attemptDir);
      if (!rel || isAbsolute(rel) || rel.startsWith('..')) throw new Error('capacity recovery attempt path escapes run');
      const binding = { runId: dag.runId, attemptId: event.attemptId, attemptDir };
      const prepared = readExecutionCapacityPreparation(binding);
      if (!prepared || readExecutionCapacitySettlement(binding)?.status === 'finalized') continue;
      const app = prepared.subject.receiverBot;
      if (executionCapacityOwnedBotId() === app && !readExecutionCapacityState(app)?.records[prepared.subject.subjectId]?.token
        && !readExecutionCapacitySettlement(binding)) continue;
      recoveryReceivers.add(app);
    }
    for (const selector of selectors) {
      const snapshot = options.frozenBotSnapshots
        ? options.frozenBotSnapshots.get(selector ?? '') : deps.resolveBotSnapshot(selector);
      if (!snapshot) throw new Error('authorized capacity executor snapshot is missing');
      const app = snapshot.larkAppId;
      if (v3ExecutionCapacityEnabled(app)) targets.set(app, botmuxExecutionCapacityPort(app)!);
      else if (recoveryReceivers.has(app)) {
        if (executionCapacityOwnedBotId() === app) targets.set(app, createBotmuxExecutionCapacityPort(app, { leaseProvider: deps.attemptLeaseProvider }));
        else {
          const { config } = await import('../../config.js');
          const { findOnlineDaemon } = await import('../../utils/daemon-discovery.js');
          const { createRemoteExecutionCapacityPort } = await import('./execution-capacity-ipc.js');
          const daemon = findOnlineDaemon(app, config.session.dataDir);
          if (!daemon) throw new Error('capacity recovery receiving daemon is unavailable');
          targets.set(app, createRemoteExecutionCapacityPort({ daemon, rediscover: () => findOnlineDaemon(app, config.session.dataDir) }));
        }
      }
    }
    executionCapacity = targets.size ? routeExecutionCapacityPorts(targets) : undefined;
  }
  if (executionCapacity?.validateReceiver) for (const app of targets.keys()) {
    // Disabled adapters are settlement-only; signed recovery still authenticates
    // the receiver. The admission-readiness endpoint correctly refuses new work.
    const { v3ExecutionCapacityEnabled } = await import('./botmux-execution-capacity.js');
    if (v3ExecutionCapacityEnabled(app)) await executionCapacity.validateReceiver(app);
  }
  return runSharedWorkflow(dag, {
    ...deps,
    ...(executionCapacity ? { executionCapacity } : {}),
    attemptLeaseProvider:
      deps.attemptLeaseProvider ?? createBotmuxAttemptLeaseProvider(),
    hostExecutorPolicy:
      deps.hostExecutorPolicy ?? authorizeChatBoundHostExecution,
  }, options);
}
