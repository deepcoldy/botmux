import { describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityBridgeSpec } from '../src/adapters/cli/antigravity.js';
import { bridgeSpecFor } from '../src/adapters/cli/registry.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import {
  clearAntigravitySharedTurnBlock,
  clearAntigravityTranscriptTurnState,
  hasAntigravityPendingTasks,
} from '../src/services/antigravity-transcript.js';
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

function planner(text: string, step: number, timestampMs: number, withTool = false) {
  return {
    type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(), content: text,
    ...(withTool ? { tool_calls: [{ id: `tool-${step}`, name: 'run_command', args: {} }] } : {}),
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

function workerScope(path: string, queue: CodexBridgeQueue, emitted: EmittedTurn[], attachAt = ATTACH_AT) {
  const drainContexts: DrainContext[] = [];
  const scope: Record<string, any> = {
    lastInitConfig: { cliId: 'antigravity', sharedServer: SHARED },
    codexBridgeQueue: queue,
    codexAdoptStartMs: attachAt,
    codexBridgeRolloutPath: undefined,
    codexBridgeOffset: 0,
    codexBridgePendingTail: '',
    lastStructuredDrainReadKind: undefined,
    antigravityFooterSubagents: 0,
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
    hasAntigravityPendingTasks,
    clearAntigravityTranscriptTurnState,
    clearAntigravitySharedTurnBlock,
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

  it('absorbs completed multi-turn pre-attach history cleanly and delivers subsequent post-attach turns without false overlap', () => {
    const cutoff = 10_000;
    withTranscript([
      user('turn 1', 0, 1_000),
      planner('answer 1', 1, 2_000),
      user('turn 2', 2, 3_000),
      planner('answer 2', 3, 4_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => 15_000);
      queue.setLocalTurns(true, cutoff);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted, cutoff);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      attach(path, 'split-live');
      expect(emitted).toEqual([]);
      expect(scope.structuredBridgeDriverState?.sharedTurnAttributionBlocked).toBeUndefined();

      appendFileSync(path, [
        user('post-attach turn', 4, 12_000),
        planner('post-attach answer', 5, 13_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      const result = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
        flushAntigravityTrailingFinal: true,
      });
      scope.structuredBridgeDriverState = result.state;
      scope.codexBridgeOffset = result.newOffset;
      scope.codexBridgePendingTail = result.pendingTail;
      queue.ingest(result.events);
      scope.pruneExpiredStructuredHeadsAndEmit('post-attach turn');

      expect(emitted).toEqual([
        expect.objectContaining({
          isLocal: true,
          userText: 'post-attach turn',
          finalText: 'post-attach answer',
        }),
      ]);
      expect(JSON.stringify(emitted)).not.toContain('answer 1');
      expect(JSON.stringify(emitted)).not.toContain('answer 2');
    });
  });

  it('blocks a pre-cutoff overlap tail crossing cutoff when the late high-step reply is already present at attach', () => {
    const cutoff = 10_000;
    withTranscript([
      user('turn A', 0, 7_000),
      planner('A running tool', 1, 8_000, true),
      user('turn B', 2, 9_000),
      planner('A_LATE_HIGH_STEP', 3, 11_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => 15_000);
      queue.setLocalTurns(true, cutoff);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted, cutoff);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      attach(path, 'split-live');

      const flush = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
        flushAntigravityTrailingFinal: true,
      });
      scope.structuredBridgeDriverState = flush.state;
      queue.ingest(flush.events);
      scope.pruneExpiredStructuredHeadsAndEmit('quiet flush');

      expect(emitted).toEqual([
        expect.objectContaining({
          isLocal: true,
          userText: 'turn B',
          finalText: '',
          terminalStatus: 'ambiguous',
          terminalErrorCode: 'antigravity_shared_turn_overlap',
        }),
      ]);
      expect(JSON.stringify(emitted)).not.toContain('A_LATE_HIGH_STEP');
      expect(scope.structuredBridgeDriverState?.sharedTurnAttributionBlocked).toBe(true);
    });
  });

  it('keeps an unsettled pre-cutoff overlap blocked across attach for an incremental late reply until program-status idle unlocks', () => {
    const cutoff = 10_000;
    withTranscript([
      user('turn A', 0, 7_000),
      planner('A running tool', 1, 8_000, true),
      user('turn B', 2, 9_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => 20_000);
      queue.setLocalTurns(true, cutoff);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted, cutoff);
      scope.codexBridgeIngest = () => {
        const r = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {});
        scope.codexBridgeOffset = r.newOffset;
        scope.codexBridgePendingTail = r.pendingTail;
        scope.lastStructuredDrainReadKind = r.readKind;
        scope.structuredBridgeDriverState = r.state;
        queue.ingest(r.events);
        scope.pruneExpiredStructuredHeadsAndEmit('incremental ingest');
        return true;
      };
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      const maybeClear = loadWorkerFunction<() => boolean>(
        'maybeClearAntigravitySharedTurnBlockOnProgramStatusIdle', scope,
      );

      // Attach at cutoff=10s while A (7s→8s tool) and B (9s) overlap with no reply yet.
      attach(path, 'split-live');
      expect(scope.structuredBridgeDriverState?.sharedTurnAttributionBlocked).toBe(true);
      expect(emitted).toEqual([
        expect.objectContaining({
          isLocal: true,
          userText: 'turn B',
          finalText: '',
          terminalStatus: 'ambiguous',
          terminalErrorCode: 'antigravity_shared_turn_overlap',
        }),
      ]);

      // 11s: A's late high-step reply arrives via incremental drain — MUST NOT be attributed to B.
      appendFileSync(path, JSON.stringify(planner('A_LATE_HIGH_STEP', 3, 11_000)) + '\n');
      expect(scope.codexBridgeIngest()).toBe(true);
      const flush = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
        flushAntigravityTrailingFinal: true,
      });
      scope.structuredBridgeDriverState = flush.state;
      queue.ingest(flush.events);
      scope.pruneExpiredStructuredHeadsAndEmit('quiet flush after late reply');
      expect(JSON.stringify(emitted)).not.toContain('A_LATE_HIGH_STEP');
      expect(scope.structuredBridgeDriverState?.sharedTurnAttributionBlocked).toBe(true);

      // Authoritative program-status idle drains EOF and unlocks cleanly.
      expect(maybeClear()).toBe(true);
      expect(scope.structuredBridgeDriverState?.sharedTurnAttributionBlocked).toBeUndefined();

      // Next fresh turn delivers normally.
      appendFileSync(path, [
        user('fresh turn C', 4, 15_000),
        planner('answer for C', 5, 16_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      const fresh = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
        flushAntigravityTrailingFinal: true,
      });
      scope.structuredBridgeDriverState = fresh.state;
      scope.codexBridgeOffset = fresh.newOffset;
      queue.ingest(fresh.events);
      scope.pruneExpiredStructuredHeadsAndEmit('fresh turn C');
      expect(emitted).toContainEqual(expect.objectContaining({
        isLocal: true,
        userText: 'fresh turn C',
        finalText: 'answer for C',
      }));
    });
  });

  it('surfaces a genuinely overlapping post-cutoff turn as ambiguous without replaying any answer', () => {
    withTranscript([
      user('in-flight A', 0, ATTACH_AT + 1_000),
      planner('running tool', 1, ATTACH_AT + 1_500, true),
      user('overlapping B', 2, ATTACH_AT + 2_000),
      planner('ambiguous answer', 3, ATTACH_AT + 3_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => ATTACH_AT + 6_000);
      queue.setLocalTurns(true, ATTACH_AT);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      attach(path, 'split-live');

      expect(emitted).toEqual([
        expect.objectContaining({
          isLocal: true,
          userText: 'in-flight A',
          finalText: '',
          terminalStatus: 'ambiguous',
          terminalErrorCode: 'antigravity_shared_turn_overlap',
        }),
        expect.objectContaining({
          isLocal: true,
          userText: 'overlapping B',
          finalText: '',
          terminalStatus: 'ambiguous',
          terminalErrorCode: 'antigravity_shared_turn_overlap',
        }),
      ]);
      expect(JSON.stringify(emitted)).not.toContain('ambiguous answer');
      expect(queue.peek()).toEqual([]);
    });
  });

  it('refuses to clear historical overlap block at split-live attach when EOF has a torn un-newlined tail', () => {
    const cutoff = 10_000;
    const tornPostCutoffToolLine = JSON.stringify(planner('post-cutoff tool in flight', 4, 11_000, true));
    const tornPrefix = tornPostCutoffToolLine.slice(0, 32);
    const tornSuffix = tornPostCutoffToolLine.slice(32) + '\n';
    withTranscript([
      user('turn 1', 0, 1_000),
      planner('answer 1', 1, 2_000),
      user('turn 2', 2, 3_000),
      planner('answer 2', 3, 4_000),
    ], path => {
      // Append an incomplete (un-newlined) 11s post-cutoff tool record before attach.
      appendFileSync(path, tornPrefix);
      const queue = new CodexBridgeQueue(() => 20_000);
      queue.setLocalTurns(true, cutoff);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted, cutoff);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );

      attach(path, 'split-live');
      // Torn tail at EOF MUST prevent clearing the historical overlap block.
      expect(scope.codexBridgePendingTail).toBe(tornPrefix);
      expect(scope.structuredBridgeDriverState?.sharedTurnAttributionBlocked).toBe(true);

      // Complete the 11s tool line, then append new input C (12s) and a late
      // reply from the overlapped episode (13s). C must stay blocked and NEVER
      // receive the late reply.
      appendFileSync(path, tornSuffix + [
        user('turn C', 5, 12_000),
        planner('OLD_LATE_REPLY_MUST_NOT_LEAK', 6, 13_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));

      const next = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
        flushAntigravityTrailingFinal: true,
      });
      scope.structuredBridgeDriverState = next.state;
      scope.codexBridgeOffset = next.newOffset;
      scope.codexBridgePendingTail = next.pendingTail;
      queue.ingest(next.events);
      scope.pruneExpiredStructuredHeadsAndEmit('post-torn-tail ingest');

      expect(scope.structuredBridgeDriverState?.sharedTurnAttributionBlocked).toBe(true);
      expect(emitted).toContainEqual(expect.objectContaining({
        isLocal: true,
        userText: 'turn C',
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'antigravity_shared_turn_overlap',
      }));
      expect(JSON.stringify(emitted)).not.toContain('OLD_LATE_REPLY_MUST_NOT_LEAK');
    });
  });

  it('keeps a post-cutoff activity watermark when releasing a pre-cutoff candidate at attach and blocks a later B', () => {
    const cutoff = 10_000;
    withTranscript([
      user('A', 0, 6_000),
      planner('A foreground tool at 11s', 2, 11_000, true),
      // Physically appended after the 11s activity but stamped 9s: an
      // out-of-order old candidate that must not be released as settled.
      planner('A_DELAYED_9S_CANDIDATE', 1, 9_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => 20_000);
      queue.setLocalTurns(true, cutoff);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted, cutoff);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      attach(path, 'split-live');
      // The first shortcut must NOT absorb the 9s candidate while the monotonic
      // activity high-water is already at 11s (>= cutoff).
      expect(scope.structuredBridgeDriverState?.lastSubstantiveActivityMs).toBe(11_000);
      expect(scope.structuredBridgeDriverState?.provisionalFinal?.text).toBe('A_DELAYED_9S_CANDIDATE');

      // B arrives only after attach; drive the incremental handoff exactly as
      // the worker does (the attach-committed state is the drain input).
      appendFileSync(path, [
        user('post-attach B', 3, 12_000),
        planner('A_LATE_FINAL_LEAK_AS_B', 4, 13_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      const next = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
        flushAntigravityTrailingFinal: true,
      });
      scope.structuredBridgeDriverState = next.state;
      scope.codexBridgeOffset = next.newOffset;
      scope.codexBridgePendingTail = next.pendingTail;
      queue.ingest(next.events);
      scope.pruneExpiredStructuredHeadsAndEmit('post-attach B ingest');

      expect(emitted).toContainEqual(expect.objectContaining({
        isLocal: true,
        userText: 'post-attach B',
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'antigravity_shared_turn_overlap',
      }));
      expect(JSON.stringify(emitted)).not.toContain('A_LATE_FINAL_LEAK_AS_B');
    });
  });

  it('advances the activity watermark for an empty-content post-cutoff planner so a later B stays ambiguous', () => {
    const cutoff = 10_000;
    withTranscript([
      user('A', 0, 6_000),
      // Empty content-only planner at 11s: a real post-cutoff model record
      // (error precursor) that folds to the same state object.
      planner('', 2, 11_000),
      // Physically appended after it but stamped 9s.
      planner('A_DELAYED_9S_CANDIDATE', 1, 9_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => 20_000);
      queue.setLocalTurns(true, cutoff);
      const emitted: EmittedTurn[] = [];
      const { scope } = workerScope(path, queue, emitted, cutoff);
      const attach = loadWorkerFunction<(rolloutPath: string, mode: 'split-live') => void>(
        'codexBridgeAttach', scope,
      );
      attach(path, 'split-live');
      expect(scope.structuredBridgeDriverState?.lastSubstantiveActivityMs).toBe(11_000);

      appendFileSync(path, [
        user('post-attach B', 3, 12_000),
        planner('A_LATE_FINAL_LEAK_AS_B', 4, 13_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      const next = scope.structuredBridgeIngestPath(path, scope.codexBridgeOffset, {
        flushAntigravityTrailingFinal: true,
      });
      scope.structuredBridgeDriverState = next.state;
      scope.codexBridgeOffset = next.newOffset;
      scope.codexBridgePendingTail = next.pendingTail;
      queue.ingest(next.events);
      scope.pruneExpiredStructuredHeadsAndEmit('post-attach B ingest');

      expect(emitted).toContainEqual(expect.objectContaining({
        isLocal: true,
        userText: 'post-attach B',
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'antigravity_shared_turn_overlap',
      }));
      expect(JSON.stringify(emitted)).not.toContain('A_LATE_FINAL_LEAK_AS_B');
    });
  });
});
