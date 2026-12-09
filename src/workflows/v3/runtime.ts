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
  if (!executionCapacity) {
    // Policy changes govern new admission, not old release/finalize obligations.
    // Discover durable duties even when the current DAG has no bot selectors.
    const runDir = resolve(options.baseDir, dag.runId);
    const events = readJournal(join(runDir, 'journal.ndjson'));
    const open = new Set(openV3WorkerAttempts(events).map(attempt => attempt.attemptId));
    const recoveryReceivers = new Set<string>(unexecutedCapacityPreparations(runDir, dag.runId, events).map(p => p.subject.receiverBot));
    const closedRecovery: Array<{ prepared: import('./runtime-host-contract.js').ExecutionCapacityPreparation }> = [];
    for (const event of events) {
      if (event.type !== 'nodeDispatched' || event.nodeExecutor === 'bot' || open.has(event.attemptId)) continue;
      const attemptDir = resolve(runDir, event.attemptId), rel = relative(runDir, attemptDir);
      if (!rel || isAbsolute(rel) || rel.startsWith('..')) throw new Error('capacity recovery attempt path escapes run');
      const binding = { runId: dag.runId, attemptId: event.attemptId, attemptDir };
      const prepared = readExecutionCapacityPreparation(binding);
      if (prepared && readExecutionCapacitySettlement(binding)?.status !== 'finalized') closedRecovery.push({ prepared });
    }
    if (selectors.size || recoveryReceivers.size || closedRecovery.length) {
      const { botmuxExecutionCapacityPort, createBotmuxExecutionCapacityPort, routeExecutionCapacityPorts, v3ExecutionCapacityEnabled } = await import('./botmux-execution-capacity.js');
      const { executionCapacityOwnedBotId, readExecutionCapacityState } = await import('../../services/session-store.js');
      for (const { prepared } of closedRecovery) {
        const app = prepared.subject.receiverBot;
        if (executionCapacityOwnedBotId() === app && !readExecutionCapacityState(app)?.records[prepared.subject.subjectId]?.token
          && !readExecutionCapacitySettlement({ runId: dag.runId, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! })) continue;
        recoveryReceivers.add(app);
      }
      const current = new Set<string>();
      for (const selector of selectors) {
        const snapshot = options.frozenBotSnapshots
          ? options.frozenBotSnapshots.get(selector ?? '') : deps.resolveBotSnapshot(selector);
        if (!snapshot) throw new Error('authorized capacity executor snapshot is missing');
        current.add(snapshot.larkAppId);
      }
      for (const app of new Set([...current, ...recoveryReceivers])) {
        const locallyEnabled = v3ExecutionCapacityEnabled(app);
        const local = executionCapacityOwnedBotId() === app;
        const port = local && !locallyEnabled
          ? recoveryReceivers.has(app) ? createBotmuxExecutionCapacityPort(app, { leaseProvider: deps.attemptLeaseProvider }) : undefined
          : botmuxExecutionCapacityPort(app);
        if (!port) {
          if (recoveryReceivers.has(app) || (current.has(app) && locallyEnabled)) {
            throw new Error('execution capacity receiving daemon is unavailable');
          }
          continue; // No advertised modern authority: preserve legacy default-off.
        }
        // A remote adapter's local config is only a compatibility hint. The
        // signed receiver response decides admission; transport/auth/schema
        // uncertainty fails closed before the shared runtime can spawn.
        const receiverEnabled = port.resolveReceiver ? await port.resolveReceiver(app) : port.enabled(app);
        // An authenticated receiver saying disabled is authoritative: this route
        // stays legacy. Only unavailable/unknown receiver policy fails closed.
        if (receiverEnabled || recoveryReceivers.has(app)) targets.set(app, port);
      }
      executionCapacity = targets.size ? routeExecutionCapacityPorts(targets) : undefined;
    }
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
