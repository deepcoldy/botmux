import { describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { resolvePtyInputPolicy } from '../src/utils/pty-input-policy.js';
import { shouldFireIdleAfterAntigravityQuietFlush } from '../src/core/program-status-gate.js';
import { drainAntigravityTranscript, hasAntigravityPendingTasks, hasUnresolvedAntigravitySharedPredecessor } from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const SHARED = { transport: 'agy-connect' as const, serverFile: '/tmp/x.json', home: '/tmp/agy-p1' };
const IDLE = '>\n? for shortcuts';
const userInput = (t: string, step: number, ts: number) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: step, created_at: new Date(ts).toISOString(), content: `<USER_REQUEST>\n${t}\n</USER_REQUEST>` });
const finalRec = (t: string, step: number, ts: number) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: step, created_at: new Date(ts).toISOString(), content: t });

async function buildRig() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-r3-p1-'));
  const path = join(dir, 't.jsonl');
  writeFileSync(path, `${JSON.stringify(userInput('A', 0, 0))}\n`);
  const drained0 = drainAntigravityTranscript(path, 0, {}, { sharedServerMode: true, flushTrailingFinal: false });
  const queue = new CodexBridgeQueue();
  const adapter = createCliAdapterSync('antigravity', '/bin/agy');
  const writeInput = vi.fn(async (_p: unknown, _c: string, ctx?: { beforeSubmit?: () => boolean }) =>
    ctx?.beforeSubmit?.() === false ? { submitted: false, submissionDisposition: 'untouched' as const } : { submitted: true });
  const detector = new IdleDetector(adapter, undefined, { programStatusExternalTurnsAfterFirstReady: true });
  const h = workerSubmitHarness();
  const B = { turnId: 'turn-B', dispatchAttempt: 1, content: 'B' };
  const C = { turnId: 'turn-C', dispatchAttempt: 1, content: 'C' };
  h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, B, C);
  const scope: Record<string, any> = h.scope;
  Object.assign(scope, {
    lastInitConfig: { cliId: 'antigravity', cliSessionId: 'conv-1', sharedServer: SHARED },
    cliAdapter: { ...adapter, writeInput, busyPattern: /esc/i, readyPattern: /\? for shortcuts/i },
    idleDetector: detector, isPromptReady: true, promptReadinessRevision: 0,
    effectiveBackendType: 'tmux', isRemoteBackendType: () => false, cliSpawnGeneration: 7, backend: {},
    structuredBridgeDriverState: drained0.state, antigravityBridgeState: () => scope.structuredBridgeDriverState,
    hasAntigravityPendingTasks, hasUnresolvedAntigravitySharedPredecessor, antigravityFooterSubagents: 0,
    codexBridgeQueue: queue, codexBridgeRolloutPath: path, codexBridgeOffset: drained0.newOffset, codexBridgePendingTail: '',
    resolveAntigravityProofTranscriptPath: () => undefined, resolveAntigravityTranscriptPath: () => undefined,
    armAntigravityCotForTurn: vi.fn(), recordStructuredInput: vi.fn(), acknowledgeTurnInputCommitted: vi.fn(),
    structuredTurnsWithSubmitNotice: new Set<string>(), parseScheduledTurnId: () => undefined,
    automaticScheduledInputTask: () => undefined, scheduledAdmissionWasStopped: () => false,
    scheduledAdmissionWasLiteralInvalidated: () => false, cancelScheduledAdmissionRetry: vi.fn(),
    scheduleScheduledAdmissionRetry: vi.fn(), discardUnwrittenScheduledInput: vi.fn(),
    requestScheduledWriteAdmission: vi.fn(async () => 'allow'), restoreSessionRenameReadiness: vi.fn(),
    beginCliWriteCycle: vi.fn(() => { scope.isPromptReady = false; detector.reset({ inputCycle: true }); }),
    resolvePtyInputPolicy, traexAutoModelInputHold: () => false, codexAppRuntimeTypeAheadReady: () => false,
    screen: IDLE, captureAntigravityFooterScreen: () => IDLE, captureBackendScreen: () => IDLE,
    busyProbeRegion: (s: string) => s, stripAnsiScreenText: (s: string) => s,
    isAntigravityInterruptedScreen: () => false, isAntigravityIdleComposerScreen: () => true,
    parseAntigravityFooterEvidence: () => undefined, parseAntigravityFooterCounts: () => ({ subagents: 0, tasks: 0 }),
    parseAntigravityFooterSubagents: () => 0, parseAntigravityFooterBackgroundTasks: () => 0,
    antigravityHeldForFooterSubagents: false, antigravityFooterTaskEvidenceForActiveTurn: () => true,
    antigravityQuietFooterTaskHolds: new Map(), antigravityInterruptedFallbackWatchdog: { observe: () => false },
    shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
    shouldFireIdleAfterAntigravityQuietFlush, STALE_PROGRAM_STATUS_QUIET_MS: 1000,
    emitReadyCodexTurns: vi.fn(), antigravityBackgroundReplyPreview: { hasUnacknowledgedText: () => false },
    codexBridgeIngest: (o: any) => {
      const r = drainAntigravityTranscript(path, scope.codexBridgeOffset, scope.structuredBridgeDriverState, { sharedServerMode: true, flushTrailingFinal: o.flushAntigravityTrailingFinal, expectedTrailingFinal: o.expectedAntigravityTrailingFinal });
      scope.structuredBridgeDriverState = r.state; scope.codexBridgeOffset = r.newOffset; scope.codexBridgePendingTail = r.pendingTail;
      queue.ingest(r.events); o.onDrainedEvents?.(r.events);
    },
  });
  for (const n of ['antigravitySharedPredecessorUnresolved','armAntigravitySharedPredecessorRedrive','antigravitySharedPredecessorRedriveIsCurrent','clearAntigravitySharedPredecessorRedrive','releaseAntigravitySharedPredecessorRedrive','transferAntigravitySharedPredecessorRedrive','refreshAntigravitySharedPredecessorParkAfterHeadChange','antigravitySharedServerBusy','runtimePtyInputPolicy']) {
    scope[n] = loadWorkerFunction(n, scope);
  }
  scope.flushPending = loadWorkerFunction('flushPending', scope);
  const quietTick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);
  // cancel deps
  scope.noteCancelledQueuedTurn = vi.fn();
  scope.pendingRawInputs = [];
  scope.turnInputCommitDeferredForMaterialization = new Set();
  scope.queuedActivationReceipts = { cancel: vi.fn() };
  scope.inflightInputs = { ...scope.inflightInputs, hasLiveTurn: () => false, retireTurn: vi.fn() };
  scope.send = vi.fn();
  scope.discardRestoredUnsentInput = vi.fn();
  scope.handleQueuedTurnCancel = loadWorkerFunction('handleQueuedTurnCancel', scope);
  detector.onIdle(() => { scope.isPromptReady = true; void scope.flushPending(); });
  detector.adoptPromptReady();
  detector.observeProgramStatus({ state: 'working' });
  detector.observeProgramStatus({ state: 'idle' });
  await Promise.resolve();
  return { dir, path, scope, detector, writeInput, quietTick, B, C };
}

async function settleFinal(rig: any) {
  const { path, scope, quietTick } = rig;
  appendFileSync(path, `${JSON.stringify(finalRec('A final', 1, 1000))}\n`);
  const d = drainAntigravityTranscript(path, scope.codexBridgeOffset, scope.structuredBridgeDriverState, { sharedServerMode: true, flushTrailingFinal: false });
  scope.structuredBridgeDriverState = d.state; scope.codexBridgeOffset = d.newOffset;
  const key = d.state.provisionalFinal!.uuid;
  scope.antigravityQuietCandidateKey = key; scope.antigravityQuietCandidateCompleteOffset = d.newOffset;
  scope.antigravityQuietCandidateFirstSeenAtMs = Date.now() - 5000;
  scope.antigravityQuietCandidateAgeKey = key; scope.antigravityQuietCandidateAgeOffset = d.newOffset;
  quietTick();
  await new Promise(r => setTimeout(r, 20));
}

describe('shared-predecessor redrive across queue cancellation', () => {
  it('B cancelled -> C is redriven once after final clears', async () => {
    const rig = await buildRig();
    try {
      expect(rig.writeInput).not.toHaveBeenCalled();
      expect(rig.scope.pendingMessages.map((m:any)=>m.turnId)).toEqual(['turn-B','turn-C']);
      rig.scope.handleQueuedTurnCancel('req-1', 'turn-B');
      expect(rig.scope.pendingMessages.map((m:any)=>m.turnId)).toEqual(['turn-C']);
      expect(rig.scope.antigravitySharedPredecessorRedrive?.turnId).toBe('turn-C');
      await settleFinal(rig);
      expect(rig.writeInput).toHaveBeenCalledTimes(1);
      expect(rig.scope.pendingMessages).toEqual([]);
    } finally { rmSync(rig.dir, { recursive: true, force: true }); }
  });

  it('B cancelled to empty -> readiness restored, later D writes', async () => {
    const rig = await buildRig();
    try {
      rig.scope.handleQueuedTurnCancel('req-1', 'turn-B');
      rig.scope.handleQueuedTurnCancel('req-2', 'turn-C');
      expect(rig.scope.pendingMessages).toEqual([]);
      await settleFinal(rig);
      // readiness restored by the redrive idle chain
      expect(rig.scope.isPromptReady).toBe(true);
      const D = { turnId: 'turn-D', dispatchAttempt: 1, content: 'D' };
      rig.scope.pendingMessages.push(D);
      await rig.scope.flushPending();
      expect(rig.writeInput).toHaveBeenCalledTimes(1);
      expect(rig.scope.pendingMessages).toEqual([]);
    } finally { rmSync(rig.dir, { recursive: true, force: true }); }
  });
});
