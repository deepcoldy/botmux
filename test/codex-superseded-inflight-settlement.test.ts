import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import { logger } from '../src/utils/logger.js';
import { registerBot } from '../src/bot-registry.js';
import * as selfSpawn from '../src/core/self-spawn.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as persistentBackend from '../src/core/persistent-backend.js';
import * as sessionController from '../src/core/session-controller.js';

import {
  initWorkerPool, setActiveSessionsRegistry, forkWorker, sendWorkerInput,
  __testOnly_resetTurnTerminalReportingClis, resumeExecutionCapacityQueue,
} from '../src/core/worker-pool.js';
import {
  executionCapacityRecoveryReceipt, releaseExecutionCapacityAfterSuspend, admitExecutionCapacity,
} from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import * as sessionStore from '../src/services/session-store.js';
import { CodexBridgeQueue, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { drainCodexRollout } from '../src/services/codex-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const APP = 'codex_superseded_settle_test';
const sessions = new Map<string, DaemonSession>();

let dataDir: string;
let originalDataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-codex-superseded-'));
  originalDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  sessions.clear();
  __testOnly_resetTurnTerminalReportingClis();
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue({
    allowed: true,
    reasons: [],
    pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] },
    policy: {},
  } as never);
  vi.spyOn(persistentBackend, 'probePersistentBackendTarget').mockReturnValue('missing' as const);
  vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(undefined);
  registerBot({
    larkAppId: APP,
    larkAppSecret: '',
    apiOnly: true,
    cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 5, defaultPerInitiator: 5 },
  } as any);
  sessionStore.init(APP);
  setActiveSessionsRegistry(sessions);
  initWorkerPool({
    larkAppId: APP,
    sessionReply: async () => 'om_reply',
    getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size,
    closeSession: async () => ({ ok: true }),
  } as never);
  resumeExecutionCapacityQueue();
});

afterEach(() => {
  // Close the SQLite handle against the temp directory before removing it.
  config.session.dataDir = originalDataDir;
  sessionStore.init(APP);
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeCodexSession(): DaemonSession {
  const session = sessionStore.createSession('oc_group', 'om_turn_1', 'codex steer', 'group', 'thread', {
    freezeCreator: true,
    creatorFacts: {
      receiverBot: APP,
      kind: 'person',
      stableId: 'ou_user_1',
      source: 'im',
      evidenceId: 'om_turn_1',
    },
  });
  session.larkAppId = APP;
  session.cliId = 'codex';
  session.creatorOpenId = 'ou_user_1';
  session.backendType = 'pty';
  sessionStore.updateSession(session);
  const ds = {
    session, worker: null, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle', spawnedAt: Date.now(), lastMessageAt: Date.now(),
  } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds);
  return ds;
}

describe('Codex superseded/HOL-dropped turn settlement', () => {
  it('settles superseded Codex active-turn steer predecessor before successor terminal so suspend stays idle instead of reconciliation_required', async () => {
    const workerChild = Object.assign(new EventEmitter(), {
      killed: false, connected: true, exitCode: null, signalCode: null, send: vi.fn(() => true), kill: vi.fn(() => true), pid: 43210,
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }) as unknown as ChildProcess;
    vi.spyOn(selfSpawn, 'spawnWorker').mockReturnValue(workerChild);

    const ds = makeCodexSession();
    expect(forkWorker(ds, 'first prompt', { resume: false, turnId: 'om_turn_1' })).toBe(true);
    workerChild.emit('message', { type: 'worker_ipc_ready' });
    workerChild.emit('message', { type: 'ready', port: 19001, token: 'tok', cliId: 'codex', cliVersion: 'test' });
    workerChild.emit('message', { type: 'prompt_ready' });
    workerChild.emit('message', { type: 'screen_update', content: 'working', status: 'working', turnId: 'om_turn_1', backgroundTasks: 0 });
    workerChild.emit('message', { type: 'native_input_consumed', turnId: 'om_turn_1' });

    // Mid-turn steer: user sends Turn 2 while Turn 1 is still active in Codex.
    expect(sendWorkerInput(ds, 'second follow-up prompt', 'om_turn_2')).toBe(true);
    workerChild.emit('message', { type: 'native_input_consumed', turnId: 'om_turn_2' });

    const beforeState = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId]!;
    expect(beforeState.inFlight.map(item => item.turnId)).toEqual(['om_turn_1', 'om_turn_2']);

    // Replicate exact Codex 0.134+ rollout: single task_started, two user inputs
    // merged into one native turn, and a single task_complete.
    const queue = new CodexBridgeQueue(() => 5_000);
    const rolloutPath = join(dataDir, 'rollout.jsonl');
    queue.mark('om_turn_1', 'first prompt', 1_000);
    queue.mark('om_turn_2', 'second follow-up prompt', 1_200);
    writeFileSync(rolloutPath, [
      { timestamp: new Date(1_000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'native_exec_1' } },
      { timestamp: new Date(1_010), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first prompt' }] } },
      { timestamp: new Date(1_210), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second follow-up prompt' }] } },
      { timestamp: new Date(2_000), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'native_exec_1', last_agent_message: 'BOTMUX_NOTHING_TO_SEND' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    queue.ingest(drainCodexRollout(rolloutPath, 0).events);

    const orderedIpc: any[] = [];
    const scope: Record<string, any> = {
      sessionId: ds.session.sessionId,
      universalOutputHandoff: false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      codexBridgeQueue: queue,
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      recoverTraexQuotaTurn: () => false,
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false, apiOnly: false, chatId: ds.chatId },
      isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      structuredBridgeIs: () => false,
      structuredFallbackKind: () => 'none',
      replyDeliveryMode: () => 'explicit',
      bridgeTurnOutcome: () => 'completed',
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      emitTurnTerminal: (turnId: string, status: string, errorCode?: string, dispatchAttempt?: number) => {
        orderedIpc.push({
          type: 'turn_terminal',
          sessionId: ds.session.sessionId,
          turnId,
          status,
          ...(errorCode ? { errorCode } : {}),
          ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
        });
      },
      send: (msg: any) => orderedIpc.push(msg),
      log: vi.fn(),
    };

    loadWorkerFunction('emitReadyCodexTurns', scope)();

    const supersededIdx = orderedIpc.findIndex(
      m => m.type === 'turn_input_superseded' && m.turnId === 'om_turn_1',
    );
    const terminalIdx = orderedIpc.findIndex(
      m => m.type === 'turn_terminal' && m.turnId === 'om_turn_2',
    );
    expect(supersededIdx).toBeGreaterThanOrEqual(0);
    expect(terminalIdx).toBeGreaterThan(supersededIdx);
    expect(orderedIpc[supersededIdx]).toEqual({
      type: 'turn_input_superseded',
      turnId: 'om_turn_1',
      reason: 'bridge_head_of_line_dropped',
    });

    // Deliver the exact worker IPC messages to the real daemon worker-pool handler.
    for (const msg of orderedIpc) {
      workerChild.emit('message', msg);
    }
    await Promise.resolve();

    const afterSettle = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId]!;
    expect(afterSettle.inFlight).toEqual([]);

    // If the session is later suspended while idle, it MUST transition cleanly to
    // idle rather than locking up with suspended_input_outcome_unknown.
    if (afterSettle.token) {
      const receipt = executionCapacityRecoveryReceipt(afterSettle, sessionStore.getSession(ds.session.sessionId));
      expect(releaseExecutionCapacityAfterSuspend(
        APP, ds.session.sessionId, afterSettle.workerGeneration, afterSettle.token, receipt,
      )).toBe(true);
    }
    const afterSuspend = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId]!;
    expect(afterSuspend.phase).toBe('idle');
    expect(afterSuspend.reason).toBeUndefined();

    // Follow-up message after suspend must be admitted, not rejected with submission_requires_reconciliation.
    const admission = admitExecutionCapacity({
      botId: APP,
      sessionId: ds.session.sessionId,
      policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 5, defaultPerInitiator: 5 }),
      bootId: 'boot-test',
      request: {
        id: '["om_turn_3",null]',
        kind: 'input',
        turnId: 'om_turn_3',
        payload: { content: 'follow up after suspend' },
        state: 'prepared',
        admittedAt: Date.now(),
      },
    });
    expect(admission.kind).toBe('dispatch');
  });

  it('skips durable attempts and local/scheduled turns in supersededTurns, while settling unattached HOL drops', () => {
    const queue = new CodexBridgeQueue(() => 5_000);
    queue.setLocalTurns(true);
    queue.mark('om_orphan_hol', 'first question', 1_000);
    // Turn 1 starts without a sourceTurnId, then a synthetic local turn triggers an
    // unattached HOL drop (not carried on any managed turn's supersededTurns).
    queue.ingest([
      { uuid: 'u1', kind: 'user', text: 'first question', timestampMs: 1_010 },
      { uuid: 'u2', kind: 'user', text: 'local terminal input', timestampMs: 1_050 },
    ]);

    const sent: any[] = [];
    const extra: CodexPendingTurn = {
      turnId: 'om_turn_2',
      started: true,
      finalText: 'done',
      supersededTurns: [
        { turnId: 'om_turn_1' },
        { turnId: 'om_durable', dispatchAttempt: 1 },
        { turnId: 'local-123' },
        { turnId: 'codex-local-789' },
        { turnId: 'scheduled-456' },
      ],
      markTimeMs: 2_000,
    };
    const scope: Record<string, any> = {
      sessionId: 'sid',
      universalOutputHandoff: false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      codexBridgeQueue: {
        drainEmittable: () => [extra],
        peek: () => [],
        takeDroppedUnattachedTurns: () => (queue as any).takeDroppedUnattachedTurns?.() ?? [],
      },
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      recoverTraexQuotaTurn: () => false,
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false, apiOnly: false },
      isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      structuredBridgeIs: () => false,
      structuredFallbackKind: () => 'none',
      replyDeliveryMode: () => 'explicit',
      bridgeTurnOutcome: () => 'completed',
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      emitTurnTerminal: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };

    loadWorkerFunction('emitReadyCodexTurns', scope)();

    const superseded = sent.filter(m => m.type === 'turn_input_superseded');
    expect(superseded).toEqual([
      { type: 'turn_input_superseded', turnId: 'om_orphan_hol', reason: 'bridge_head_of_line_dropped' },
      { type: 'turn_input_superseded', turnId: 'om_turn_1', reason: 'bridge_head_of_line_dropped' },
    ]);
  });

  it('settles nested superseded members when the missing-final watchdog drops the started owner', () => {
    const queue = new CodexBridgeQueue(() => 5_000);
    queue.mark('om_owner', 'merged owner prompt', 1_000);
    const owner = queue.peek().find(turn => turn.turnId === 'om_owner')!;
    owner.started = true;
    owner.supersededTurns = [
      { turnId: 'om_member_a' },
      { turnId: 'om_member_durable', dispatchAttempt: 1 },
      { turnId: 'local-123' },
      { turnId: 'codex-local-uuid' },
      { turnId: 'scheduled-456' },
    ];

    // The missing-final watchdog retires the started head via allowStarted=true.
    const dropped = queue.dropPendingTurn('om_owner', undefined, true);
    expect(dropped?.turnId).toBe('om_owner');

    const sent: any[] = [];
    const scope: Record<string, any> = {
      sessionId: 'sid',
      universalOutputHandoff: false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      codexBridgeQueue: queue,
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      recoverTraexQuotaTurn: () => false,
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false, apiOnly: false },
      isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      structuredBridgeIs: () => false,
      structuredFallbackKind: () => 'none',
      replyDeliveryMode: () => 'explicit',
      bridgeTurnOutcome: () => 'completed',
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      emitTurnTerminal: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };

    loadWorkerFunction('emitReadyCodexTurns', scope)();

    expect(sent.filter(m => m.type === 'turn_input_superseded')).toEqual([
      { type: 'turn_input_superseded', turnId: 'om_member_a', reason: 'bridge_head_of_line_dropped' },
    ]);
  });
});
