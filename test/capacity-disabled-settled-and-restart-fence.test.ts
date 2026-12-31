/**
 * Regression tests for two execution-capacity lifecycle bugs observed on
 * workerless sessions:
 *
 * 1. Workerless `requestSessionRestart()` called `destroyLivePaneBeforeRestart()`
 *    BEFORE `forkWorker()` rejected with `submission_requires_reconciliation`,
 *    killing a still-running persistent tmux pane for nothing.
 * 2. When `executionConcurrency.enabled = false`, `capacityAdmissionFor()`
 *    checked only `!ds.session.executionCapacity`, re-enrolling already-settled
 *    (`idle` / `cancelled` / `rejected`, no token, no pending/inFlight) historical
 *    sessions back into the capacity ledger on every new turn.
 */
import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';

let dataDir = '';
const { spawnWorkerMock } = vi.hoisted(() => ({ spawnWorkerMock: vi.fn() }));

vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      session: {
        ...actual.config.session,
        get dataDir() {
          return dataDir;
        },
      },
    },
  };
});
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => spawnWorkerMock(...args),
}));
vi.mock('../src/core/worker-budget.js', async original => ({
  ...await original<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({
    allowed: true,
    reasons: [],
    pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] },
    policy: {},
  }),
}));

import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { activeSessionKey } from '../src/core/types.js';
import * as workerPool from '../src/core/worker-pool.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import * as larkClient from '../src/im/lark/client.js';
import { admitExecutionCapacity, failExecutionCapacityStart } from '../src/services/execution-capacity.js';
import * as sessionStore from '../src/services/session-store.js';

const APP_ID = 'app_cap_disabled_restart_fence';
const ENABLED_POLICY = { enabled: true, defaultPerInitiator: 2, totalPerBot: 4 };
let seq = 0;

function writeGlobalConcurrency(enabled: boolean): void {
  writeFileSync(
    process.env.BOTMUX_GLOBAL_CONFIG_FILE!,
    JSON.stringify({
      executionConcurrency: { enabled, defaultPerInitiator: 2, totalPerBot: 4 },
    }),
  );
  invalidateGlobalConfigCache();
}

function makeWorkerlessSession(opts?: { backendType?: 'tmux' }): DaemonSession {
  const idx = ++seq;
  const session = sessionStore.createSession(
    `oc_chat_cap_fix_${idx}`,
    `om_root_cap_fix_${idx}`,
    `Capacity fix test ${idx}`,
    'group',
    'thread',
  );
  session.cliId = 'antigravity';
  session.creatorOpenId = 'ou_cap_fix_creator';
  session.workingDir = dataDir;
  if (opts?.backendType === 'tmux') {
    session.backendType = 'tmux';
    session.persistentBackendTarget = {
      backendType: 'tmux',
      sessionName: `bmx-${session.sessionId.slice(0, 8)}`,
      socketName: 'botmux',
    };
  }
  sessionStore.updateSession(session);
  const ds = {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    workerReady: false,
    cliReady: false,
    larkAppId: APP_ID,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: dataDir,
    displayMode: 'hidden',
    lastScreenContent: '',
    lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  workerPool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  return ds;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-cap-restart-disabled-'));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global.json');
  writeGlobalConcurrency(true);
  workerPool.__testOnly_resetRestartCoordinator();
  workerPool.restartCounts.clear();
  sessionStore.init(APP_ID);
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret',
    apiOnly: true,
    cliId: 'antigravity',
  });
  vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_notice');
  vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_notice');
  spawnWorkerMock.mockReset();
  spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
    pid: 99999999,
    killed: false,
    connected: true,
    send: vi.fn(() => true),
    kill: vi.fn(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  }));
  workerPool.initWorkerPool({
    larkAppId: APP_ID,
    sessionReply: async () => 'om_reply',
    getSessionWorkingDir: () => dataDir,
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  } as any);
});

afterEach(() => {
  workerPool.__testOnly_resetOrdinaryImDeliveries();
  vi.restoreAllMocks();
  workerPool.setActiveSessionsRegistry(new Map());
  workerPool.__testOnly_resetRestartCoordinator();
  workerPool.restartCounts.clear();
  __testOnly_resetBotRegistry();
  delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  invalidateGlobalConfigCache();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('workerless restart while fenced in reconciliation_required', () => {
  it('does not destroy the live tmux pane when execution capacity will reject the restart fork', () => {
    const ds = makeWorkerlessSession({ backendType: 'tmux' });
    const policy = resolveExecutionConcurrencyPolicy(ENABLED_POLICY);
    const admitted = admitExecutionCapacity({
      botId: APP_ID,
      sessionId: ds.session.sessionId,
      policy,
      bootId: workerPool.getDaemonBootId(),
      request: {
        id: '["om_turn_restart",null]',
        kind: 'fork',
        turnId: 'om_turn_restart',
        payload: { content: 'running turn' },
        state: 'prepared',
        admittedAt: Date.now(),
      },
    });
    expect(admitted.kind).toBe('dispatch');

    sessionStore.mutateExecutionCapacity(APP_ID, (state, rows) => {
      const record = state.records[ds.session.sessionId];
      record.phase = 'reconciliation_required';
      record.reason = 'submission_outcome_unknown';
      record.inFlight[0].state = 'submitted';
      const row = rows.get(ds.session.sessionId);
      if (row) {
        row.executionCapacity = {
          phase: 'reconciliation_required',
          initiator: record.initiator,
          reason: 'submission_outcome_unknown',
          pendingInputs: 0,
        };
      }
    });
    ds.session.executionCapacity = sessionStore.getOwnedSession(ds.session.sessionId)?.executionCapacity;

    const killSpy = vi.spyOn(TmuxBackend, 'killSession').mockImplementation(() => undefined);
    const req = workerPool.requestSessionRestart(ds, {
      source: 'dashboard',
      notify: () => undefined,
    });

    expect(req?.startFailure).toBeDefined();
    expect(workerPool.isSessionRestartInFlight(ds)).toBe(false);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('does not read the capacity ledger for a disabled restart when the session has no projection', () => {
    const ds = makeWorkerlessSession();
    writeGlobalConcurrency(false);
    const readSpy = vi.spyOn(sessionStore, 'readExecutionCapacityRecord');

    const req = workerPool.requestSessionRestart(ds, {
      source: 'dashboard',
      notify: () => undefined,
    });

    expect(req?.startFailure).toBeUndefined();
    expect(readSpy).not.toHaveBeenCalled();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
  });
});

describe('disabled executionConcurrency with historical session.executionCapacity', () => {
  it.each(['idle', 'cancelled', 'rejected'] as const)(
    'does not re-enroll an already-settled %s session into the capacity ledger when disabled',
    settledPhase => {
      const ds = makeWorkerlessSession();
      const policy = resolveExecutionConcurrencyPolicy(ENABLED_POLICY);
      const admitted = admitExecutionCapacity({
        botId: APP_ID,
        sessionId: ds.session.sessionId,
        policy,
        bootId: workerPool.getDaemonBootId(),
        request: {
          id: `["om_old_${settledPhase}",null]`,
          kind: 'input',
          turnId: `om_old_${settledPhase}`,
          payload: { content: 'old work' },
          state: 'prepared',
          admittedAt: Date.now(),
        },
      });
      expect(admitted.kind).toBe('dispatch');

      sessionStore.mutateExecutionCapacity(APP_ID, (state, rows) => {
        const record = state.records[ds.session.sessionId];
        record.token = undefined;
        record.phase = settledPhase;
        record.reason = settledPhase === 'idle' ? 'foreground_delivered' : 'execution_teardown_confirmed';
        record.inFlight = [];
        record.pending = [];
        const row = rows.get(ds.session.sessionId);
        if (row) {
          row.executionCapacity = {
            phase: settledPhase,
            initiator: record.initiator,
            reason: record.reason,
            pendingInputs: 0,
          };
        }
      });
      ds.session.executionCapacity = sessionStore.getOwnedSession(ds.session.sessionId)?.executionCapacity;

      writeGlobalConcurrency(false);

      const forked = workerPool.forkWorker(ds, 'new message while disabled', `om_new_${settledPhase}`);
      expect(forked).toBe(true);
      expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

      const recordAfter = sessionStore.readExecutionCapacityRecord(APP_ID, ds.session.sessionId);
      expect(recordAfter?.token).toBeUndefined();
      expect(recordAfter?.phase).toBe(settledPhase);
      expect(recordAfter?.inFlight).toEqual([]);
    },
  );

  it('still enforces an active reconciliation_required fence after executionConcurrency is disabled', () => {
    const ds = makeWorkerlessSession();
    const policy = resolveExecutionConcurrencyPolicy(ENABLED_POLICY);
    const admitted = admitExecutionCapacity({
      botId: APP_ID,
      sessionId: ds.session.sessionId,
      policy,
      bootId: workerPool.getDaemonBootId(),
      request: {
        id: '["om_fenced_turn",null]',
        kind: 'input',
        turnId: 'om_fenced_turn',
        payload: { content: 'uncertain' },
        state: 'prepared',
        admittedAt: Date.now(),
      },
    });
    expect(admitted.kind).toBe('dispatch');

    sessionStore.mutateExecutionCapacity(APP_ID, (state, rows) => {
      const record = state.records[ds.session.sessionId];
      record.token = undefined;
      record.phase = 'reconciliation_required';
      record.reason = 'submission_outcome_unknown';
      record.inFlight[0].state = 'submitted';
      const row = rows.get(ds.session.sessionId);
      if (row) {
        row.executionCapacity = {
          phase: 'reconciliation_required',
          initiator: record.initiator,
          reason: 'submission_outcome_unknown',
          pendingInputs: 0,
        };
      }
    });
    ds.session.executionCapacity = sessionStore.getOwnedSession(ds.session.sessionId)?.executionCapacity;

    writeGlobalConcurrency(false);

    const forked = workerPool.forkWorker(ds, 'follow-up while fenced', 'om_followup_fenced');
    expect(forked).toBe(false);
    expect(spawnWorkerMock).not.toHaveBeenCalled();
  });

  it('still routes through the capacity ledger when a session holds a live token or waiting queue after disable', () => {
    const ds = makeWorkerlessSession();
    const policy = resolveExecutionConcurrencyPolicy(ENABLED_POLICY);
    const admitted = admitExecutionCapacity({
      botId: APP_ID,
      sessionId: ds.session.sessionId,
      policy,
      bootId: workerPool.getDaemonBootId(),
      request: {
        id: '["om_waiting_turn",null]',
        kind: 'fork',
        turnId: 'om_waiting_turn',
        payload: { content: 'queued before disable' },
        state: 'prepared',
        admittedAt: Date.now(),
      },
    });
    expect(admitted.kind).toBe('dispatch');

    // Keep an active waiting_for_capacity record with pending input.
    sessionStore.mutateExecutionCapacity(APP_ID, (state, rows) => {
      const record = state.records[ds.session.sessionId];
      record.token = undefined;
      record.phase = 'waiting_for_capacity';
      record.pending = [...record.inFlight];
      record.inFlight = [];
      const row = rows.get(ds.session.sessionId);
      if (row) {
        row.executionCapacity = {
          phase: 'waiting_for_capacity',
          initiator: record.initiator,
          pendingInputs: record.pending.length,
        };
      }
    });
    ds.session.executionCapacity = sessionStore.getOwnedSession(ds.session.sessionId)?.executionCapacity;

    writeGlobalConcurrency(false);

    // Follow-up input must join the existing pending queue instead of bypassing it.
    const forked = workerPool.forkWorker(ds, 'followup while waiting', 'om_followup_waiting');
    expect(forked).toBe(true);
    expect(spawnWorkerMock).not.toHaveBeenCalled();
    const recordAfter = sessionStore.readExecutionCapacityRecord(APP_ID, ds.session.sessionId);
    expect(recordAfter?.pending.map(p => p.turnId)).toEqual(['om_waiting_turn', 'om_followup_waiting']);
  });

  it('cold-forks through sendWorkerInput when a settled projection bypasses admission', () => {
    const ds = makeWorkerlessSession();
    const policy = resolveExecutionConcurrencyPolicy(ENABLED_POLICY);
    const admitted = admitExecutionCapacity({
      botId: APP_ID,
      sessionId: ds.session.sessionId,
      policy,
      bootId: workerPool.getDaemonBootId(),
      request: {
        id: '["send-old",null]',
        kind: 'input',
        turnId: 'send-old',
        payload: { content: 'old work' },
        state: 'prepared',
        admittedAt: Date.now(),
      },
    });
    expect(admitted.kind).toBe('dispatch');

    sessionStore.mutateExecutionCapacity(APP_ID, (state, rows) => {
      const record = state.records[ds.session.sessionId];
      record.token = undefined;
      record.phase = 'idle';
      record.reason = 'foreground_delivered';
      record.inFlight = [];
      record.pending = [];
      const row = rows.get(ds.session.sessionId);
      if (row) {
        row.executionCapacity = {
          phase: 'idle',
          initiator: record.initiator,
          reason: record.reason,
          pendingInputs: 0,
        };
      }
    });
    ds.session.executionCapacity = sessionStore.getOwnedSession(ds.session.sessionId)?.executionCapacity;
    writeGlobalConcurrency(false);

    const accepted = workerPool.sendWorkerInput(ds, 'new message while disabled', 'send-new');

    expect(accepted).toBe(true);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    const recordAfter = sessionStore.readExecutionCapacityRecord(APP_ID, ds.session.sessionId);
    expect(recordAfter?.token).toBeUndefined();
    expect(recordAfter?.phase).toBe('idle');
  });

  it('keeps a retryable not_started history in the ledger and deduplicates the exact input', () => {
    const ds = makeWorkerlessSession();
    const policy = resolveExecutionConcurrencyPolicy(ENABLED_POLICY);
    const turnId = 'om_not_started_retry';
    const requestId = JSON.stringify([turnId, null]);
    const payload = { content: 'retryable pre-IPC input' };
    const admitted = admitExecutionCapacity({
      botId: APP_ID,
      sessionId: ds.session.sessionId,
      policy,
      bootId: workerPool.getDaemonBootId(),
      request: {
        id: requestId,
        kind: 'input',
        turnId,
        payload,
        state: 'prepared',
        admittedAt: Date.now(),
      },
    });
    expect(admitted.kind).toBe('dispatch');
    if (admitted.kind !== 'dispatch') throw new Error('setup admission did not dispatch');

    failExecutionCapacityStart(APP_ID, ds.session.sessionId, admitted.token, 'worker_spawn_failed');
    ds.session.executionCapacity = sessionStore.getOwnedSession(ds.session.sessionId)?.executionCapacity;
    const failedRecord = sessionStore.readExecutionCapacityRecord(APP_ID, ds.session.sessionId);
    expect(failedRecord?.history.map(entry => entry.outcome)).toEqual(['not_started']);

    writeGlobalConcurrency(false);
    const accepted = workerPool.sendWorkerInput(ds, payload, turnId);
    expect(accepted).toBe(true);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    const retriedRecord = sessionStore.readExecutionCapacityRecord(APP_ID, ds.session.sessionId);
    expect(retriedRecord?.history.some(entry => entry.outcome === 'not_started')).toBe(false);
    expect(retriedRecord?.token).toBeTruthy();

    const duplicate = admitExecutionCapacity({
      botId: APP_ID,
      sessionId: ds.session.sessionId,
      policy,
      bootId: workerPool.getDaemonBootId(),
      request: {
        id: requestId,
        kind: 'input',
        turnId,
        payload,
        state: 'prepared',
        admittedAt: Date.now(),
      },
    });
    expect(duplicate.kind).toBe('duplicate');
  });
});
