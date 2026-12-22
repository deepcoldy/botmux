import { describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { resolvePtyInputPolicy } from '../src/utils/pty-input-policy.js';
import {
  drainAntigravityTranscript,
  hasUnresolvedAntigravitySharedPredecessor,
} from '../src/services/antigravity-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const SHARED = { transport: 'agy-connect' as const, serverFile: '/tmp/agy-shared-guard.json', home: '/tmp/agy-shared-guard' };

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

describe('Antigravity shared-server write guard vs early OSC idle', () => {
  it('blocks a queued write while the predecessor transcript turn is open and flushes once after the final settles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-shared-guard-'));
    try {
      const transcriptPath = join(dir, 'transcript.jsonl');
      writeFileSync(transcriptPath, `${JSON.stringify(userInput('A', 0, 0))}\n`);
      let drained = drainAntigravityTranscript(transcriptPath, 0, {}, {
        sharedServerMode: true, flushTrailingFinal: false,
      });
      // The OSC idle can arrive before the trailing final is drained: the
      // transcript still owns an open predecessor.
      expect(drained.state.hasOpenTurn).toBe(true);
      expect(drained.state.sourceTurnId).toBeTruthy();
      expect(hasUnresolvedAntigravitySharedPredecessor(drained.state)).toBe(true);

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
      detector.adoptPromptReady();

      const h = workerSubmitHarness();
      const queuedB = { turnId: 'turn-B', dispatchAttempt: 1, content: 'B' };
      h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, queuedB);
      Object.assign(h.scope, {
        lastInitConfig: { cliId: 'antigravity', cliSessionId: 'conv-1', sharedServer: SHARED },
        cliAdapter: { ...adapter, writeInput },
        idleDetector: detector,
        isPromptReady: true,
        promptReadinessRevision: 0,
        effectiveBackendType: 'tmux',
        isRemoteBackendType: () => false,
        structuredBridgeDriverState: drained.state,
        hasAntigravityPendingTasks: () => false,
        hasUnresolvedAntigravitySharedPredecessor,
        antigravityFooterSubagents: 0,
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
        beginCliWriteCycle: vi.fn(() => { h.scope.isPromptReady = false; }),
        resolvePtyInputPolicy,
        traexAutoModelInputHold: () => false,
        codexAppRuntimeTypeAheadReady: () => false,
      });
      h.scope.antigravitySharedServerBusy = loadWorkerFunction('antigravitySharedServerBusy', h.scope);
      h.scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', h.scope);
      h.scope.flushPending = loadWorkerFunction('flushPending', h.scope);

      // Early idle already marked the composer ready; the transcript predecessor
      // is still open, so the write must be retained with zero PTY bytes.
      await h.scope.flushPending();
      expect(writeInput).not.toHaveBeenCalled();
      expect(h.scope.pendingMessages).toEqual([queuedB]);

      // The trailing final lands and the quiet drain emits it and clears the turn.
      appendFileSync(transcriptPath, `${JSON.stringify(plannerFinal('A final answer', 1, 1_000))}\n`);
      drained = drainAntigravityTranscript(transcriptPath, drained.newOffset, drained.state, {
        sharedServerMode: true, flushTrailingFinal: true,
      });
      expect(drained.events.some(event => event.kind === 'assistant_final')).toBe(true);
      expect(hasUnresolvedAntigravitySharedPredecessor(drained.state)).toBe(false);

      // The terminal emission restores readiness and re-drives the queue.
      h.scope.structuredBridgeDriverState = drained.state;
      h.scope.isPromptReady = true;
      await h.scope.flushPending();
      expect(writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.pendingMessages).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
