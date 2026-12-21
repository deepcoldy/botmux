import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityBridgeSpec } from '../src/adapters/cli/antigravity.js';
import { bridgeSpecFor } from '../src/adapters/cli/registry.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import {
  recoverAntigravitySplitOpenInputs,
  splitCodexEventsByCutoff,
} from '../src/services/codex-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SHARED = {
  transport: 'agy-connect' as const,
  serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
  home: '/tmp/agy-shared',
};
const ATTACH_AT = 5_000;

function user(text: string, step: number, timestampMs: number) {
  return {
    type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  };
}

function planner(text: string, step: number, timestampMs: number) {
  return {
    type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(), content: text,
  };
}

function withTranscript(records: unknown[], run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-shared-attach-wiring-'));
  try {
    const path = join(dir, 'transcript_full.jsonl');
    writeFileSync(path, records.map(record => JSON.stringify(record) + '\n').join(''));
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type DrainContext = Parameters<typeof antigravityBridgeSpec.drain>[2];
type EmittedTurn = {
  turnId: string;
  isLocal?: boolean;
  userText?: string;
  finalText?: string;
  terminalStatus?: string;
  terminalErrorCode?: string;
};

function workerScope(path: string, queue: CodexBridgeQueue, emitted: EmittedTurn[]) {
  const drainContexts: DrainContext[] = [];
  const scope: Record<string, any> = {
    lastInitConfig: { cliId: 'antigravity', sharedServer: SHARED },
    codexBridgeQueue: queue,
    codexAdoptStartMs: ATTACH_AT,
    codexBridgeRolloutPath: undefined,
    codexBridgeOffset: 0,
    codexBridgePendingTail: '',
    codexBridgeBaselineDone: false,
    codexBridgeWatcher: null,
    codexAdoptRecoveryAttempted: false,
    structuredBridgeRecoveryAttempted: false,
    structuredBridgeDriverState: undefined,
    nativeGoalSourcePath: path,
    nativeGoalGeneration: 1,
    cliSpawnGeneration: 1,
    nativeGoalCardEnabled: () => false,
    observeNativeGoal: () => {},
    bridgeSpecFor: (cliId: string | undefined) => {
      const spec = bridgeSpecFor(cliId);
      if (cliId !== 'antigravity' || !spec) return spec;
      return {
        ...spec,
        drain: (p: string, offset: number, ctx: DrainContext) => {
          drainContexts.push(ctx);
          return spec.drain(p, offset, ctx);
        },
      };
    },
    structuredBridgeIs: (cliId: string) => cliId === 'antigravity',
    nativeSessionForkPending: () => false,
    restoreScheduledTaskAnchorsOnce: () => {},
    backend: null,
    OrcaBackend: class {},
    codexSubagentLimitTracker: { clear: vi.fn(), observe: vi.fn(), poll: vi.fn() },
    clearCodexCapacityMonitor: vi.fn(),
    codexServiceTierTracker: { bind: vi.fn(), observe: vi.fn() },
    structuredBridgeJournalPath: () => undefined,
    codexAdoptJournalPath: () => undefined,
    splitCodexEventsByCutoff,
    recoverAntigravitySplitOpenInputs,
    pruneExpiredStructuredHeadsAndEmit: () => {
      for (const turn of queue.drainEmittable()) {
        emitted.push({
          turnId: turn.turnId,
          ...(turn.isLocal !== undefined ? { isLocal: turn.isLocal } : {}),
          ...(turn.userText !== undefined ? { userText: turn.userText } : {}),
          ...(turn.finalText !== undefined ? { finalText: turn.finalText } : {}),
          ...(turn.terminalStatus !== undefined ? { terminalStatus: turn.terminalStatus } : {}),
          ...(turn.terminalErrorCode !== undefined ? { terminalErrorCode: turn.terminalErrorCode } : {}),
        });
      }
    },
    idleDetector: { fireIdle: vi.fn() },
    fsWatch: () => ({ close: vi.fn() }),
    codexBridgeIngest: vi.fn(),
    codexBridgeStartTimer: vi.fn(),
    checkpointStructuredBridgeRecovery: vi.fn(),
    maybeEmitCodexStructuredRateLimit: vi.fn(),
    maybeEmitCodexAdoptPreamble: vi.fn(),
    publishActiveRuntime: vi.fn(),
    existsSync,
    statSync,
    log: vi.fn(),
  };
  scope.structuredBridgeIngestPath = loadWorkerFunction('structuredBridgeIngestPath', scope);
  return { scope, drainContexts };
}

describe('Antigravity shared Server production attach wiring', () => {
  it('passes sharedServerMode to the real Antigravity drainer', () => {
    withTranscript([
      user('shared input', 0, 0),
      planner('shared answer', 1, 1_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => ATTACH_AT);
      const emitted: EmittedTurn[] = [];
      const { scope, drainContexts } = workerScope(path, queue, emitted);
      const result = scope.structuredBridgeIngestPath(path, 0, { flushAntigravityTrailingFinal: true });

      expect(drainContexts).toHaveLength(1);
      expect(drainContexts[0]).toMatchObject({ adoptMode: false, sharedServerMode: true });
      expect(result.events.filter((event: { kind: string }) => event.kind === 'user')).toEqual([
        expect.objectContaining({ text: 'shared input', sourceTurnId: expect.any(String), inputTextAliases: [] }),
      ]);
    });
  });

  it('recovers and delivers a uniquely identifiable open input with no unresolved predecessor once', () => {
    withTranscript([
      user('open external turn', 0, 2_000),
      planner('post-attach answer', 1, 10_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => ATTACH_AT + 6_000);
      queue.setLocalTurns(true, ATTACH_AT);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      attach(path, 'split-live');
      for (let i = 0; i < 2; i++) {
        const result = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
          flushAntigravityTrailingFinal: true,
        });
        scope.structuredBridgeDriverState = result.state;
        scope.codexBridgeOffset = result.newOffset;
        scope.codexBridgePendingTail = result.pendingTail;
        queue.ingest(result.events);
        scope.pruneExpiredStructuredHeadsAndEmit('test quiet flush');
      }
      expect(emitted).toEqual([
        {
          turnId: expect.stringMatching(/^codex-local-/),
          isLocal: true,
          userText: 'open external turn',
          finalText: 'post-attach answer',
        },
      ]);
      expect(queue.peek()).toEqual([]);
    });
  });

  it('surfaces an uncertain pre-attach open input once as ambiguous without replaying any answer', () => {
    withTranscript([
      user('already completed history', 0, 0),
      planner('old answer', 1, 1_000),
      user('open external turn', 2, 2_000),
      planner('post-attach answer', 3, 10_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => ATTACH_AT + 6_000);
      queue.setLocalTurns(true, ATTACH_AT);
      const emitted: EmittedTurn[] = [];
      const { scope, drainContexts } = workerScope(path, queue, emitted);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      attach(path, 'split-live');

      const quietFlush = () => {
        const result = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
          flushAntigravityTrailingFinal: true,
        });
        // codexBridgeIngest owns the production stateCommit:'ingest' assignment;
        // this direct-path harness applies the same commit before the next tick.
        scope.structuredBridgeDriverState = result.state;
        scope.codexBridgeOffset = result.newOffset;
        scope.codexBridgePendingTail = result.pendingTail;
        queue.ingest(result.events);
        scope.pruneExpiredStructuredHeadsAndEmit('test quiet flush');
        return result;
      };
      quietFlush();
      quietFlush();

      expect(drainContexts.length).toBeGreaterThan(0);
      expect(drainContexts.every((ctx: DrainContext) => ctx.sharedServerMode === true)).toBe(true);
      expect(emitted).toEqual([
        {
          turnId: expect.stringMatching(/^codex-local-/),
          isLocal: true,
          userText: 'open external turn',
          finalText: '',
          terminalStatus: 'ambiguous',
          terminalErrorCode: 'antigravity_shared_turn_overlap',
        },
      ]);
      expect(JSON.stringify(emitted)).not.toContain('post-attach answer');
      expect(emitted).not.toContainEqual(expect.objectContaining({ finalText: 'old answer' }));
      expect(queue.peek()).toEqual([]);
    });
  });
});
