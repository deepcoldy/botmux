import { describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { resolvePtyInputPolicy } from '../src/utils/pty-input-policy.js';
import { shouldFireIdleAfterAntigravityQuietFlush } from '../src/core/program-status-gate.js';
import {
  drainAntigravityTranscript,
  hasAntigravityPendingTasks,
  hasUnresolvedAntigravitySharedPredecessor,
} from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const SHARED = { transport: 'agy-connect' as const, serverFile: '/tmp/agy-shared-guard.json', home: '/tmp/agy-shared-guard' };
const CLEAN_IDLE_SCREEN = '>\n? for shortcuts';

function userInput(text: string, step: number, timestampMs: number) {
  return {
    type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  };
}

function plannerFinal(text: string, step: number, timestampMs: number) {
  return {
    type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(), content: text,
  };
}

describe('hasUnresolvedAntigravitySharedPredecessor', () => {
  it('treats every overlap-predecessor signal as unresolved but not a clean state', () => {
    expect(hasUnresolvedAntigravitySharedPredecessor(undefined)).toBe(false);
    expect(hasUnresolvedAntigravitySharedPredecessor({})).toBe(false);
    expect(hasUnresolvedAntigravitySharedPredecessor({ sourceTurnId: 'u1' })).toBe(true);
    expect(hasUnresolvedAntigravitySharedPredecessor({ hasOpenTurn: true })).toBe(true);
    expect(hasUnresolvedAntigravitySharedPredecessor({ provisionalFinal: {} as never })).toBe(true);
    expect(hasUnresolvedAntigravitySharedPredecessor({ endedWithError: true })).toBe(true);
    expect(hasUnresolvedAntigravitySharedPredecessor({ sharedTurnAttributionBlocked: true })).toBe(true);
  });
});

describe('Antigravity shared-server predecessor park / redrive', () => {
  it('blocks B on an open predecessor and re-drives through the real detector idle + quiet-tick chain once the final settles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-shared-guard-'));
    try {
      const transcriptPath = join(dir, 'transcript.jsonl');
      writeFileSync(transcriptPath, `${JSON.stringify(userInput('A', 0, 0))}\n`);
      let drained = drainAntigravityTranscript(transcriptPath, 0, {}, {
        sharedServerMode: true, flushTrailingFinal: false,
      });
      let offset = drained.newOffset;
      expect(drained.state.hasOpenTurn).toBe(true);

      const queue = new CodexBridgeQueue();
      const adapter = createCliAdapterSync('antigravity', '/bin/agy');
      const writeInput = vi.fn(async (_pty: unknown, _content: string, ctx?: { beforeSubmit?: () => boolean }) => {
        if (ctx?.beforeSubmit?.() === false) {
          return { submitted: false, submissionDisposition: 'untouched' as const };
        }
        return { submitted: true };
      });
      const detector = new IdleDetector(adapter, undefined, {
        programStatusExternalTurnsAfterFirstReady: true,
      });

      const h = workerSubmitHarness();
      const queuedB = { turnId: 'turn-B', dispatchAttempt: 1, content: 'B' };
      h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, queuedB);
      const scope: Record<string, any> = h.scope;
      Object.assign(scope, {
        lastInitConfig: { cliId: 'antigravity', cliSessionId: 'conv-1', sharedServer: SHARED },
        cliAdapter: { ...adapter, writeInput, busyPattern: /esc to cancel/i, readyPattern: /\? for shortcuts/i },
        idleDetector: detector,
        isPromptReady: true,
        promptReadinessRevision: 0,
        effectiveBackendType: 'tmux',
        isRemoteBackendType: () => false,
        cliSpawnGeneration: 7,
        backend: {},
        structuredBridgeDriverState: drained.state,
        antigravityBridgeState: () => scope.structuredBridgeDriverState,
        hasAntigravityPendingTasks,
        hasUnresolvedAntigravitySharedPredecessor,
        antigravityFooterSubagents: 0,
        codexBridgeQueue: queue,
        codexBridgeRolloutPath: transcriptPath,
        codexBridgeOffset: offset,
        codexBridgePendingTail: '',
        resolveAntigravityProofTranscriptPath: () => undefined,
        resolveAntigravityTranscriptPath: () => undefined,
        armAntigravityCotForTurn: vi.fn(),
        recordStructuredInput: vi.fn(),
        acknowledgeTurnInputCommitted: vi.fn(),
        structuredTurnsWithSubmitNotice: new Set<string>(),
        parseScheduledTurnId: () => undefined,
        automaticScheduledInputTask: () => undefined,
        scheduledAdmissionWasStopped: () => false,
        scheduledAdmissionWasLiteralInvalidated: () => false,
        cancelScheduledAdmissionRetry: vi.fn(),
        scheduleScheduledAdmissionRetry: vi.fn(),
        discardUnwrittenScheduledInput: vi.fn(),
        requestScheduledWriteAdmission: vi.fn(async () => 'allow'),
        restoreSessionRenameReadiness: vi.fn(),
        // Mirror production beginCliWriteCycle: the blocked cycle consumes the
        // early idle via detector.reset({ inputCycle: true }).
        beginCliWriteCycle: vi.fn(() => {
          scope.isPromptReady = false;
          detector.reset({ inputCycle: true });
        }),
        resolvePtyInputPolicy,
        traexAutoModelInputHold: () => false,
        codexAppRuntimeTypeAheadReady: () => false,
        // Quiet-tick surface.
        screen: CLEAN_IDLE_SCREEN,
        captureAntigravityFooterScreen: () => CLEAN_IDLE_SCREEN,
        captureBackendScreen: () => CLEAN_IDLE_SCREEN,
        busyProbeRegion: (text: string) => text,
        stripAnsiScreenText: (text: string) => text,
        isAntigravityInterruptedScreen: () => false,
        isAntigravityIdleComposerScreen: () => true,
        parseAntigravityFooterEvidence: () => undefined,
        parseAntigravityFooterCounts: () => ({ subagents: 0, tasks: 0 }),
        parseAntigravityFooterSubagents: () => 0,
        parseAntigravityFooterBackgroundTasks: () => 0,
        antigravityHeldForFooterSubagents: false,
        antigravityFooterTaskEvidenceForActiveTurn: () => true,
        antigravityQuietFooterTaskHolds: new Map(),
        antigravityInterruptedFallbackWatchdog: { observe: () => false },
        shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
        shouldFireIdleAfterAntigravityQuietFlush,
        STALE_PROGRAM_STATUS_QUIET_MS: 1000,
        emitReadyCodexTurns: vi.fn(),
        antigravityBackgroundReplyPreview: { hasUnacknowledgedText: () => false },
        codexBridgeIngest: (options: any) => {
          const result = drainAntigravityTranscript(
            transcriptPath,
            scope.codexBridgeOffset,
            scope.structuredBridgeDriverState,
            {
              sharedServerMode: true,
              flushTrailingFinal: options.flushAntigravityTrailingFinal,
              expectedTrailingFinal: options.expectedAntigravityTrailingFinal,
            },
          );
          scope.structuredBridgeDriverState = result.state;
          scope.codexBridgeOffset = result.newOffset;
          scope.codexBridgePendingTail = result.pendingTail;
          queue.ingest(result.events);
          options.onDrainedEvents?.(result.events);
        },
      });

      // Real worker marker/guard/flush/tick functions share the same scope so
      // arm (flush) and validate/consume (quiet tick) observe one marker.
      scope.antigravitySharedPredecessorUnresolved = loadWorkerFunction(
        'antigravitySharedPredecessorUnresolved', scope,
      );
      scope.armAntigravitySharedPredecessorRedrive = loadWorkerFunction(
        'armAntigravitySharedPredecessorRedrive', scope,
      );
      scope.antigravitySharedPredecessorRedriveIsCurrent = loadWorkerFunction(
        'antigravitySharedPredecessorRedriveIsCurrent', scope,
      );
      scope.clearAntigravitySharedPredecessorRedrive = loadWorkerFunction(
        'clearAntigravitySharedPredecessorRedrive', scope,
      );
      scope.releaseAntigravitySharedPredecessorRedrive = loadWorkerFunction(
        'releaseAntigravitySharedPredecessorRedrive', scope,
      );
      scope.transferAntigravitySharedPredecessorRedrive = loadWorkerFunction(
        'transferAntigravitySharedPredecessorRedrive', scope,
      );
      scope.refreshAntigravitySharedPredecessorParkAfterHeadChange = loadWorkerFunction(
        'refreshAntigravitySharedPredecessorParkAfterHeadChange', scope,
      );
      scope.antigravitySharedServerBusy = loadWorkerFunction('antigravitySharedServerBusy', scope);
      scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', scope);
      scope.flushPending = loadWorkerFunction('flushPending', scope);
      const quietTick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);

      // The production detector.onIdle chain restores readiness and re-drives;
      // the test must not set readiness or call flush itself after settlement.
      detector.onIdle(() => {
        scope.isPromptReady = true;
        void scope.flushPending();
      });

      // Startup ready, then A's early OSC working -> idle before its final lands.
      detector.adoptPromptReady();
      detector.observeProgramStatus({ state: 'working' });
      detector.observeProgramStatus({ state: 'idle' });
      await Promise.resolve();
      expect(writeInput).not.toHaveBeenCalled();
      expect(scope.pendingMessages).toEqual([queuedB]);

      // A's trailing final is appended and held as a provisional final.
      appendFileSync(transcriptPath, `${JSON.stringify(plannerFinal('A final answer', 1, 1000))}\n`);
      drained = drainAntigravityTranscript(transcriptPath, offset, drained.state, {
        sharedServerMode: true, flushTrailingFinal: false,
      });
      offset = drained.newOffset;
      scope.structuredBridgeDriverState = drained.state;
      scope.codexBridgeOffset = offset;
      const candidateUuid = drained.state.provisionalFinal?.uuid;
      expect(candidateUuid).toBeTruthy();

      // Seed the quiet candidate as already stable so one real tick reaches the
      // flush-and-release decision (the candidate age clock is not the subject).
      scope.antigravityQuietCandidateKey = candidateUuid;
      scope.antigravityQuietCandidateCompleteOffset = offset;
      scope.antigravityQuietCandidateFirstSeenAtMs = Date.now() - 5_000;
      scope.antigravityQuietCandidateAgeKey = candidateUuid;
      scope.antigravityQuietCandidateAgeOffset = offset;

      quietTick();
      // Let the detector idle chain and the serialized backup kick settle.
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(writeInput).toHaveBeenCalledTimes(1);
      expect(scope.pendingMessages).toEqual([]);
      expect(scope.antigravitySharedPredecessorRedrive).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
