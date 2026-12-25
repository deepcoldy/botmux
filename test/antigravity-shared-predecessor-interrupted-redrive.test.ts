import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { resolvePtyInputPolicy } from '../src/utils/pty-input-policy.js';
import { shouldReleaseHeldWorkingAfterAntigravityInterrupted } from '../src/core/program-status-gate.js';
import { drainAntigravityTranscript, hasAntigravityPendingTasks, hasUnresolvedAntigravitySharedPredecessor, clearAntigravityTranscriptTurnState } from '../src/services/antigravity-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const SHARED = { transport: 'agy-connect' as const, serverFile: '/tmp/x.json', home: '/tmp/agy-p2' };
const INTERRUPTED = ['⎿  Interrupted · What should Antigravity CLI do instead?', '────────', '>', '────────', '? for shortcuts'].join('\n');
const userInput = (t: string, step: number, ts: number) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: step, created_at: new Date(ts).toISOString(), content: `<USER_REQUEST>\n${t}\n</USER_REQUEST>` });

describe('shared-predecessor redrive on interrupted settle', () => {
  it('interrupted settle clears predecessor and redrives parked B once without heldWorking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-r3-p2-'));
    try {
      const path = join(dir, 't.jsonl');
      writeFileSync(path, `${JSON.stringify(userInput('A', 0, 0))}\n`);
      const drained0 = drainAntigravityTranscript(path, 0, {}, { sharedServerMode: true, flushTrailingFinal: false });
      const adapter = createCliAdapterSync('antigravity', '/bin/agy');
      const writeInput = vi.fn(async (_p: unknown, _c: string, ctx?: { beforeSubmit?: () => boolean }) =>
        ctx?.beforeSubmit?.() === false ? { submitted: false, submissionDisposition: 'untouched' as const } : { submitted: true });
      const detector = new IdleDetector(adapter, undefined, { programStatusExternalTurnsAfterFirstReady: true });
      const h = workerSubmitHarness();
      const B = { turnId: 'turn-B', dispatchAttempt: 1, content: 'B' };
      h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, B);

      // Mutable owner: the abort ingest settles it (mirrors the real queue mutation).
      const owner: any = { turnId: 'om_A', dispatchAttempt: 0, started: true, finalText: undefined, sourceTurnId: drained0.state.sourceTurnId, restoredFromJournal: false };
      const queueTarget: any = {
        peek: () => [owner],
        ingest: vi.fn((events: any[]) => { if (events.some(e => e.kind === 'turn_aborted')) owner.finalText = 'aborted'; }),
      };
      const queue = new Proxy(queueTarget, {
        get(t, prop) { if (prop in t) return (t as any)[prop]; return vi.fn(); },
      });

      const scope: Record<string, any> = h.scope;
      Object.assign(scope, {
        lastInitConfig: { cliId: 'antigravity', cliSessionId: 'conv-1', sharedServer: SHARED },
        cliAdapter: { ...adapter, writeInput, busyPattern: /esc to cancel/i, readyPattern: /\? for shortcuts/i },
        idleDetector: detector, isPromptReady: true, promptReadinessRevision: 0,
        effectiveBackendType: 'tmux', isRemoteBackendType: () => false, cliSpawnGeneration: 7, backend: {},
        structuredBridgeDriverState: drained0.state, antigravityBridgeState: () => scope.structuredBridgeDriverState,
        hasAntigravityPendingTasks, hasUnresolvedAntigravitySharedPredecessor, clearAntigravityTranscriptTurnState,
        antigravityFooterSubagents: 0, codexBridgeQueue: queue, codexBridgeRolloutPath: path, codexBridgeOffset: drained0.newOffset, codexBridgePendingTail: '',
        resolveAntigravityProofTranscriptPath: () => undefined, resolveAntigravityTranscriptPath: () => undefined,
        armAntigravityCotForTurn: vi.fn(), recordStructuredInput: vi.fn(), acknowledgeTurnInputCommitted: vi.fn(),
        structuredTurnsWithSubmitNotice: new Set<string>(), parseScheduledTurnId: () => undefined,
        automaticScheduledInputTask: () => undefined, scheduledAdmissionWasStopped: () => false,
        scheduledAdmissionWasLiteralInvalidated: () => false, cancelScheduledAdmissionRetry: vi.fn(),
        scheduleScheduledAdmissionRetry: vi.fn(), discardUnwrittenScheduledInput: vi.fn(),
        requestScheduledWriteAdmission: vi.fn(async () => 'allow'), restoreSessionRenameReadiness: vi.fn(),
        beginCliWriteCycle: vi.fn(() => { scope.isPromptReady = false; detector.reset({ inputCycle: true }); }),
        resolvePtyInputPolicy, traexAutoModelInputHold: () => false, codexAppRuntimeTypeAheadReady: () => false,
        screen: INTERRUPTED, captureAntigravityFooterScreen: () => INTERRUPTED, captureBackendScreen: () => INTERRUPTED,
        busyProbeRegion: (s: string) => s, stripAnsiScreenText: (s: string) => s,
        isAntigravityInterruptedScreen: () => true, isAntigravityIdleComposerScreen: () => false,
        parseAntigravityFooterEvidence: () => undefined, parseAntigravityFooterCounts: () => ({ subagents: 0, tasks: 0 }),
        parseAntigravityFooterSubagents: () => 0, parseAntigravityFooterBackgroundTasks: () => 0,
        antigravityHeldForFooterSubagents: false, antigravityFooterTaskEvidenceForActiveTurn: () => true,
        antigravityQuietFooterTaskHolds: new Map(), antigravityInterruptedFallbackWatchdog: { observe: () => true },
        replyDeliveryMode: () => 'send', zeroPromptTerminalSync: () => false,
        shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
        shouldReleaseHeldWorkingAfterAntigravityInterrupted, STALE_PROGRAM_STATUS_QUIET_MS: 1000,
        emitReadyCodexTurns: vi.fn(), antigravityBackgroundReplyPreview: { hasUnacknowledgedText: () => false }, codexBridgeIngest: vi.fn(),
      });
      for (const n of ['antigravitySharedPredecessorUnresolved','armAntigravitySharedPredecessorRedrive','antigravitySharedPredecessorRedriveIsCurrent','clearAntigravitySharedPredecessorRedrive','releaseAntigravitySharedPredecessorRedrive','antigravitySharedServerBusy','runtimePtyInputPolicy']) {
        scope[n] = loadWorkerFunction(n, scope);
      }
      scope.flushPending = loadWorkerFunction('flushPending', scope);
      const tick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);
      detector.onIdle(() => { scope.isPromptReady = true; void scope.flushPending(); });
      detector.adoptPromptReady();
      detector.observeProgramStatus({ state: 'working' });
      detector.observeProgramStatus({ state: 'idle' });
      await Promise.resolve();
      expect(writeInput).not.toHaveBeenCalled();

      // Match viewport/owner so the single tick settles without watchdog timing.
      scope.antigravityObservedWorkingOwner = owner;
      scope.antigravityInterruptedViewport = { owner };
      tick();
      await new Promise(r => setTimeout(r, 20));

      expect(writeInput).toHaveBeenCalledTimes(1);
      expect(scope.pendingMessages).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
