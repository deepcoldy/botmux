/**
 * Regression tests for stuck `409 restart_in_progress` after `/restart` hits
 * `submission_requires_reconciliation` on a workerless session.
 *
 * Root cause on origin/master:
 *   `requestSessionRestart()` in `src/core/worker-pool.ts` called
 *   `forkWorker(ds, '', { resume, restartAttemptId })` on the workerless
 *   branch without checking its boolean return value or `onAdmission`. When
 *   execution-capacity rejected the fork (`submission_requires_reconciliation`),
 *   `forkWorker()` logged a warning and returned `false` instead of throwing.
 *   The `RestartCoordinator` therefore kept the attempt open until its 40s
 *   timer fired (`timed_out`), which persisted `uncertain = true` and left
 *   `isSessionRestartInFlight(ds) === true` indefinitely — causing every later
 *   `POST /api/sessions/:id/restart` to fail with `409 restart_in_progress`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as larkClient from '../src/im/lark/client.js';
import { admitExecutionCapacity } from '../src/services/execution-capacity.js';
import * as sessionStore from '../src/services/session-store.js';

const APP_ID = 'app_restart_reconcile_reg';
const CONCURRENCY = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };

let handle: IpcServerHandle | null = null;
let seq = 0;
const sessionReplyMock = vi.fn(async () => 'om_reply');

function makeWorkerlessSession(): DaemonSession {
  const idx = ++seq;
  const session = sessionStore.createSession(
    'oc_chat_reconcile',
    `om_root_reconcile_${idx}`,
    'Reconciliation restart regression',
    'group',
    'thread',
  );
  session.cliId = 'codex';
  session.creatorOpenId = 'ou_reconcile_creator';
  sessionStore.updateSession(session);
  const ds = {
    session,
    worker: null,
    workerPort: 0,
    workerToken: '',
    workerReady: false,
    cliReady: false,
    larkAppId: APP_ID,
    chatId: 'oc_chat_reconcile',
    chatType: 'group',
    spawnedAt: Date.now(),
    cliVersion: '1.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    displayMode: 'hidden',
    lastScreenContent: '',
    lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  workerPool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  return ds;
}

function fenceSessionForReconciliation(ds: DaemonSession): void {
  const policy = resolveExecutionConcurrencyPolicy(CONCURRENCY);
  const admission = admitExecutionCapacity({
    botId: APP_ID,
    sessionId: ds.session.sessionId,
    policy,
    bootId: workerPool.getDaemonBootId(),
    request: {
      id: `req-fence-${ds.session.sessionId}`,
      kind: 'fork',
      turnId: `turn-fence-${ds.session.sessionId}`,
      payload: { content: 'pending user turn' },
      state: 'prepared',
      admittedAt: Date.now(),
    },
  });
  expect(admission.kind).toBe('dispatch');
  sessionStore.mutateExecutionCapacity(APP_ID, state => {
    const record = state.records[ds.session.sessionId];
    record.phase = 'reconciliation_required';
    record.reason = 'worker_exited_outcome_unknown';
    record.sawWorking = false;
    record.spawnAttempted = false;
  });
}

function clearReconciliationFence(ds: DaemonSession): void {
  sessionStore.mutateExecutionCapacity(APP_ID, state => {
    delete state.records[ds.session.sessionId];
  });
}

beforeEach(() => {
  sessionReplyMock.mockClear();
  workerPool.__testOnly_resetRestartCoordinator();
  workerPool.restartCounts.clear();
  sessionStore.init(APP_ID);
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret',
    cliId: 'codex',
    executionConcurrency: CONCURRENCY,
  });
  vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_notice');
  vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_notice');
  workerPool.initWorkerPool({
    sessionReply: sessionReplyMock,
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  } as any);
});

afterEach(async () => {
  vi.useRealTimers();
  if (handle) await handle.close();
  handle = null;
  vi.restoreAllMocks();
  sessionStore.mutateExecutionCapacity(APP_ID, state => {
    state.records = {};
  });
  workerPool.setActiveSessionsRegistry(new Map());
  workerPool.__testOnly_resetRestartCoordinator();
  workerPool.restartCounts.clear();
  __testOnly_resetBotRegistry();
});

describe('workerless restart when execution-capacity rejects with submission_requires_reconciliation', () => {
  it('fails the restart attempt immediately instead of timing out and leaving isSessionRestartInFlight stuck', async () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);

    const statuses: string[] = [];
    const req = workerPool.requestSessionRestart(ds, {
      source: 'dashboard',
      notify: status => { statuses.push(status); },
    });

    expect(req).toBeDefined();
    expect(req?.startFailure).toBeDefined();
    expect(workerPool.isSessionRestartInFlight(ds)).toBe(false);

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(statuses).toContain('failed');
    expect(statuses).not.toContain('timed_out');
  });

  it('POST /api/sessions/:id/restart returns failure immediately and does not get stuck on 409 restart_in_progress', async () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);

    handle = await startIpcServer(0, { getBotConfig: () => undefined } as any);
    const url = `http://127.0.0.1:${handle.port}/api/sessions/${ds.session.sessionId}/restart`;

    const first = await fetch(url, { method: 'POST' });
    const firstBody = await first.json() as { ok: boolean; error?: string };
    expect(first.status).toBe(502);
    expect(firstBody.ok).toBe(false);
    expect(workerPool.isSessionRestartInFlight(ds)).toBe(false);

    // A second /restart call while still fenced must NOT report 409 restart_in_progress.
    const second = await fetch(url, { method: 'POST' });
    const secondBody = await second.json() as { ok: boolean; error?: string };
    expect(second.status).not.toBe(409);
    expect(secondBody.error).not.toBe('restart_in_progress');

    // After clearing the fence, the session is clean and not wedged in restart_in_progress.
    clearReconciliationFence(ds);
    expect(workerPool.isSessionRestartInFlight(ds)).toBe(false);
  });

  it('rolls back a pending managed resume-import when the restart fork is rejected', () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);

    // Simulate a deferred managed resume-import that had already swapped the
    // active identity to the imported target (command-handler adopt flow).
    ds.session.pendingSharedResumeImport = 'imported-target';
    ds.session.cliSessionId = 'imported-target';
    ds.hasHistory = true;
    ds.session.pendingSharedResumeImportPrevious = {
      cliSessionId: 'previous-cli',
      hasHistory: false,
      workingDir: '/tmp/previous-project',
      title: 'previous conversation',
      projectRouteRevision: 1,
      pendingSharedResumeImport: undefined,
      pendingSharedResumeImportGeneration: undefined,
      pendingForkSession: undefined,
      projectImportPending: undefined,
      adoptedFrom: undefined,
      projectImportSource: undefined,
    } as unknown as DaemonSession['session'];
    // Persist the swapped import identity, matching the production adopt flow:
    // the capacity admission freezes legacy creator birth via an atomic store
    // mutation that re-hydrates the row, so unpersisted in-memory fields would
    // be lost before the rejection settlement runs.
    sessionStore.updateSession(ds.session);

    const req = workerPool.requestSessionRestart(ds, { source: 'dashboard', notify: () => undefined });

    expect(req?.startFailure).toBeDefined();
    expect(workerPool.isSessionRestartInFlight(ds)).toBe(false);
    // The rejected fork must settle the resume-import transaction: identity and
    // history restored to the pre-import snapshot, pending markers cleared.
    expect(ds.session.cliSessionId).toBe('previous-cli');
    expect(ds.hasHistory).toBe(false);
    expect(ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
    // The rollback notifies the operator that the import start failed.
    expect(sessionReplyMock).toHaveBeenCalled();
  });
});
