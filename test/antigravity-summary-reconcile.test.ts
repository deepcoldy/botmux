import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import {
  isAntigravityIdleComposerScreen,
  isAntigravityInterruptedScreen,
  parseAntigravityFooterBackgroundTasks,
  parseAntigravityFooterCounts,
  parseAntigravityFooterEvidence,
  parseAntigravityFooterSubagents,
} from '../src/adapters/cli/antigravity.js';
import {
  clearAntigravityTranscriptTurnState,
  clearOrphanedAntigravityPendingTasks,
  confirmAntigravityOrphanScan,
  drainAntigravityTranscript,
  hasAntigravityPendingTasks,
  hasAntigravityTranscriptPendingTasks,
  isAntigravityConversationFullyIdleInSummaryDb,
  pendingMarkerComponents,
  pendingMarkerIdentity,
  pendingMarkersCovered,
  resolveAntigravitySummaryDbLocation,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { readBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { checkpointCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const CONV_ID = 'c5a3ee52-23a4-433c-8190-3d859935135e';
const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function createSummaryDb(
  appDataDir: string,
  row?: {
    conversationId?: string;
    stepCount: number;
    status: string;
    notFullyIdle: number | boolean | null;
    lastUserInputStepIndex?: number;
  },
): string {
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  const db = openDatabaseSyncNow(dbPath);
  if (!db) throw new Error('SQLite engine unavailable in test environment');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id text PRIMARY KEY,
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL DEFAULT '2026-12-18 16:14:06+00:00',
        status text NOT NULL DEFAULT '',
        not_fully_idle numeric,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_step_index integer NOT NULL DEFAULT -1
      );
    `);
    if (row) {
      db.prepare(
        `INSERT OR REPLACE INTO conversation_summaries
         (conversation_id, step_count, status, not_fully_idle, last_user_input_step_index)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        row.conversationId ?? CONV_ID,
        row.stepCount,
        row.status,
        row.notFullyIdle,
        row.lastUserInputStepIndex ?? -1,
      );
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function makeFixture(fileName: 'transcript.jsonl' | 'transcript_full.jsonl' = 'transcript.jsonl') {
  const root = mkdtempSync(join(tmpdir(), 'botmux-agy-summary-reconcile-'));
  roots.push(root);
  const transcriptPath = join(root, 'brain', CONV_ID, '.system_generated', 'logs', fileName);
  mkdirSync(dirname(transcriptPath), { recursive: true });
  return { appDataDir: root, transcriptPath };
}

const line = (rec: unknown) => `${JSON.stringify(rec)}\n`;

function writeOrphanedRunningTurn(
  transcriptPath: string,
  opts: { userStep?: number; plannerStep?: number; runningStep?: number; trailingStep?: number } = {},
) {
  // Real Antigravity logs assign one contiguous step_index per record within a
  // turn; keep the default window contiguous so the current-turn coverage gate
  // is satisfied (a hole is itself a fail-closed case tested separately).
  const userStep = opts.userStep ?? 1560;
  const plannerStep = opts.plannerStep ?? userStep + 1;
  const runningStep = opts.runningStep ?? userStep + 2;
  const trailingStep = opts.trailingStep ?? userStep + 3;
  const taskId = `${CONV_ID}/task-${runningStep}`;
  writeFileSync(transcriptPath, [
    line({
      step_index: userStep,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      content: '<USER_REQUEST>\n跑 13 格负向变异测试\n</USER_REQUEST>',
    }),
    line({
      step_index: plannerStep,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"bash run_mutations.sh"' } }],
    }),
    line({
      step_index: runningStep,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Created At: 2026-12-18T16:13:37Z\nTool is running as a background task with task id: ${taskId}\nTask Description: bash run_mutations.sh\n`,
    }),
    line({
      step_index: trailingStep,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '正在全量重跑 13 格负向变异表。',
    }),
  ].join(''));
  return { taskId, userStep, trailingStep };
}

describe('Antigravity summary DB reconciliation for orphaned RUNNING tasks', () => {
  it('resolves canonical compact and full transcript paths to sibling conversation_summaries.db and rejects non-canonical paths', () => {
    const compact = '/tmp/agy/app/brain/c5a3ee52-23a4-433c-8190-3d859935135e/.system_generated/logs/transcript.jsonl';
    const full = '/tmp/agy/app/brain/c5a3ee52-23a4-433c-8190-3d859935135e/.system_generated/logs/transcript_full.jsonl';
    expect(resolveAntigravitySummaryDbLocation(compact)).toEqual({
      dbPath: '/tmp/agy/app/conversation_summaries.db',
      conversationId: CONV_ID,
    });
    expect(resolveAntigravitySummaryDbLocation(full)).toEqual({
      dbPath: '/tmp/agy/app/conversation_summaries.db',
      conversationId: CONV_ID,
    });
    expect(resolveAntigravitySummaryDbLocation('/tmp/random/transcript.jsonl')).toBeNull();
    expect(resolveAntigravitySummaryDbLocation('/tmp/agy/brain/conv/.system_generated/logs/other.jsonl')).toBeNull();
  });

  it.each(['transcript.jsonl', 'transcript_full.jsonl'] as const)(
    'holds while not_fully_idle=1 and releases orphaned RUNNING once summary DB settles to CASCADE_RUN_STATUS_IDLE + not_fully_idle=0 (%s)',
    fileName => {
      const { appDataDir, transcriptPath } = makeFixture(fileName);
      writeOrphanedRunningTurn(transcriptPath);

      // Without summary DB: legacy fail-closed behavior stays pending.
      expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

      // Real background task still running: Antigravity sets status=IDLE, not_fully_idle=1.
      createSummaryDb(appDataDir, {
        stepCount: 1564,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
        lastUserInputStepIndex: 1560,
      });
      expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

      // Task terminated by signal without writing SYSTEM_MESSAGE: Antigravity flips not_fully_idle -> 0.
      createSummaryDb(appDataDir, {
        stepCount: 1564,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
        lastUserInputStepIndex: 1560,
      });
      expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(false);
    },
  );

  it('accepts Antigravity initial-turn last_user_input_step_index=-1 when USER_INPUT is at step 0', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeOrphanedRunningTurn(transcriptPath, { userStep: 0, plannerStep: 1, runningStep: 2, trailingStep: 3 });
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(false);
    // The -1 DB sentinel must not validate a malformed negative transcript step.
    expect(isAntigravityConversationFullyIdleInSummaryDb(transcriptPath, {
      maxStepIndex: 3,
      currentUserInputStep: -1,
    })).toBe(false);
  });

  it('fails closed on every causal/freshness/corruption mismatch', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeOrphanedRunningTurn(transcriptPath);

    // 1. Active cascade run even if not_fully_idle=0
    createSummaryDb(appDataDir, { stepCount: 1564, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 0, lastUserInputStepIndex: 1560 });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // 2. NULL not_fully_idle
    createSummaryDb(appDataDir, { stepCount: 1564, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: null, lastUserInputStepIndex: 1560 });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // 3. Stale summary DB lagging behind transcript (step_count < maxStepIndex + 1)
    createSummaryDb(appDataDir, { stepCount: 1563, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: 1560 });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // 4. Stale transcript lagging behind newer completion steps in summary DB (step_count > maxStepIndex + 1)
    createSummaryDb(appDataDir, { stepCount: 1566, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: 1560 });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // 5. Mismatched follow-up turn index
    createSummaryDb(appDataDir, { stepCount: 1564, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: 1550 });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // 6. Different conversation_id row
    rmSync(join(appDataDir, 'conversation_summaries.db'));
    createSummaryDb(appDataDir, {
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      stepCount: 1564,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: 1560,
    });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // 7. Corrupt SQLite file does not throw and fails closed
    writeFileSync(join(appDataDir, 'conversation_summaries.db'), 'not a sqlite db');
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // 8. Restore valid idle summary DB, then append an incomplete trailing JSONL line (active write)
    rmSync(join(appDataDir, 'conversation_summaries.db'));
    createSummaryDb(appDataDir, { stepCount: 1564, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: 1560 });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(false);
    appendFileSync(transcriptPath, '{"step_index":1575,"type":"SYSTEM_MES');
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);
  });

  it('fails closed when transcript records omit step_index', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeFileSync(transcriptPath, [
      line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }),
      line({ source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CONV_ID}/task-1\n` }),
    ].join(''));
    createSummaryDb(appDataDir, { stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: -1 });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);
    expect(isAntigravityConversationFullyIdleInSummaryDb(transcriptPath, { maxStepIndex: undefined })).toBe(false);
  });

  it('clearOrphanedAntigravityPendingTasks clears turn waits while preserving standing daemons, cursor, and provisionalFinal', () => {
    const state: AntigravityTranscriptState = {
      hasPendingTask: true,
      pendingTaskIds: [`${CONV_ID}/task-1573`],
      pendingSubagentIds: ['subagent-1'],
      hasPendingAnonymousTask: true,
      pendingTaskRunningStep: 1573,
      taskRuns: [{ taskId: `${CONV_ID}/task-1573`, runningStep: 1573 }],
      activeDaemonTaskIds: [`${CONV_ID}/task-10`],
      scheduleDaemonTaskIds: [`${CONV_ID}/task-10`],
      ignoredDaemonTaskIds: [`${CONV_ID}/task-10`],
      currentTurnDaemonTaskIds: [`${CONV_ID}/task-10`],
      transcriptMaxStepIndex: 1574,
      currentUserInputStep: 1560,
      hasOpenTurn: true,
      provisionalFinal: {
        kind: 'assistant_final',
        uuid: 'u-1',
        text: '正在全量重跑 13 格负向变异表。',
        timestampMs: 1,
      },
    };
    const cleared = clearOrphanedAntigravityPendingTasks(state);
    expect(hasAntigravityPendingTasks(cleared)).toBe(false);
    expect(cleared.activeDaemonTaskIds).toEqual([`${CONV_ID}/task-10`]);
    expect(cleared.scheduleDaemonTaskIds).toEqual([`${CONV_ID}/task-10`]);
    expect(cleared.ignoredDaemonTaskIds).toEqual([`${CONV_ID}/task-10`]);
    expect(cleared.currentTurnDaemonTaskIds).toEqual([`${CONV_ID}/task-10`]);
    expect(cleared.transcriptMaxStepIndex).toBe(1574);
    expect(cleared.currentUserInputStep).toBe(1560);
    expect(cleared.hasOpenTurn).toBe(true);
    expect(cleared.provisionalFinal).toEqual(state.provisionalFinal);
  });

  it('reconciles orphaned RUNNING inside worker hasLiveAntigravityPendingTasks in both send and structured-bridge modes while still respecting live footer evidence', () => {
    const { appDataDir, transcriptPath } = makeFixture('transcript_full.jsonl');
    writeOrphanedRunningTurn(transcriptPath);
    const drained = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(drained.state.transcriptMaxStepIndex).toBe(1563);

    const caller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: 'turn-1', caller });
    authority.markStarted({ turnId: 'turn-1', caller });

    let bridgeActive = true;
    const logs: string[] = [];
    const scope: Record<string, any> = {
      structuredBridgeIs: (id: string) => id === 'antigravity',
      cliAdapter: { id: 'antigravity', runnerFramedInput: false },
      activeTurnAuthority: authority,
      codexBridgeFallbackActive: () => bridgeActive,
      awaitingFirstPrompt: false,
      backend: { fake: true },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      isAntigravityInterruptedScreen,
      parseAntigravityFooterEvidence,
      parseAntigravityFooterCounts,
      parseAntigravityFooterBackgroundTasks,
      parseAntigravityFooterSubagents,
      busyProbeRegion,
      antigravityFooterBackgroundTasks: 0,
      antigravityFooterSubagents: 0,
      antigravityHeldForFooterSubagents: false,
      codexBridgeRolloutPath: transcriptPath,
      codexBridgeBaselineDone: true,
      codexBridgePendingTail: '',
      structuredBridgeDriverState: drained.state,
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      codexBridgeIngest: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      resolveLiveAntigravityTranscriptPath: () => transcriptPath,
      antigravityFooterTurnBaseline: undefined,
      cliSpawnGeneration: 1,
      hasAntigravityPendingTasks,
      hasAntigravityTranscriptPendingTasks,
      log: (msg: string) => logs.push(msg),
    };
    scope.reconcileAntigravityBridgePendingWithSummaryDb = loadWorkerFunction<() => boolean>(
      'reconcileAntigravityBridgePendingWithSummaryDb',
      scope,
    );
    const hasLivePending = loadWorkerFunction<(screen?: string) => boolean>(
      'hasLiveAntigravityPendingTasks',
      scope,
    );

    const idleScreenWithActiveFooterTask = '› \n────────\n? for shortcuts · 1 task(s)';
    const cleanIdleScreen = '› \n────────\n? for shortcuts';

    // With not_fully_idle=1, structured bridge keeps holding even on clean idle screen.
    createSummaryDb(appDataDir, { stepCount: 1564, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 1, lastUserInputStepIndex: 1560 });
    expect(hasLivePending(cleanIdleScreen)).toBe(true);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(true);

    // Flip summary DB to fully idle, but live TUI footer still shows 1 task(s) -> footer wins (fail-closed).
    createSummaryDb(appDataDir, { stepCount: 1564, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: 1560 });
    expect(hasLivePending(idleScreenWithActiveFooterTask)).toBe(true);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(true);

    // Once footer is clean AND summary DB is fully idle -> structured bridge reconciles and releases!
    expect(hasLivePending(cleanIdleScreen)).toBe(false);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(false);
    expect(logs.some(l => l.includes('released orphaned transcript pending wait'))).toBe(true);

    // Ordinary send mode (codexBridgeFallbackActive=false) also releases via hasAntigravityTranscriptPendingTasks.
    bridgeActive = false;
    expect(hasLivePending(cleanIdleScreen)).toBe(false);
  }, 30_000);

  it('quiet trailing-final tick flushes only after summary DB confirms the orphan is fully idle', () => {
    const { appDataDir, transcriptPath } = makeFixture('transcript.jsonl');
    writeOrphanedRunningTurn(transcriptPath);
    const drained = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    const provisionalFinal = {
      kind: 'assistant_final' as const,
      uuid: 'u-quiet-1',
      text: '正在全量重跑 13 格负向变异表。',
      timestampMs: 1,
    };
    const cleanIdleScreen = '› \n────────\n? for shortcuts';

    const makeTickScope = (notFullyIdle: number) => {
      createSummaryDb(appDataDir, {
        stepCount: 1564,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle,
        lastUserInputStepIndex: 1560,
      });
      const codexBridgeIngest = vi.fn();
      const scope: Record<string, any> = {
        structuredBridgeIs: (id: string) => id === 'antigravity',
        antigravityPendingRebind: false,
        antigravityBridgeState: () => scope.structuredBridgeDriverState,
        antigravityInterruptedFallbackWatchdog: { observe: () => false },
        structuredBridgeDriverState: { ...drained.state, provisionalFinal },
        hasAntigravityPendingTasks,
        codexBridgeRolloutPath: transcriptPath,
        codexBridgePendingTail: '',
        codexBridgeOffset: 100,
        codexBridgeQueue: { peek: () => [] },
        codexBridgeIngest,
        backend: {},
        backendScreenEvidenceIsAuthoritativeForMutation: () => true,
        cliAdapter: { busyPattern: /esc to cancel/i, readyPattern: /\? for shortcuts/i },
        captureAntigravityFooterScreen: () => cleanIdleScreen,
        captureBackendScreen: () => cleanIdleScreen,
        busyProbeRegion: (s: string) => s,
        stripAnsiScreenText: (s: string) => s,
        isAntigravityInterruptedScreen,
        isAntigravityIdleComposerScreen,
        parseAntigravityFooterEvidence,
        parseAntigravityFooterCounts,
        parseAntigravityFooterBackgroundTasks,
        parseAntigravityFooterSubagents,
        antigravityFooterSubagents: 0,
        antigravityHeldForFooterSubagents: false,
        // Seed the candidate as already stable so a single tick reaches the flush gate.
        antigravityQuietCandidateKey: 'u-quiet-1',
        antigravityQuietCandidateCompleteOffset: 100,
        antigravityQuietCandidateFirstSeenAtMs: Date.now() - 1000,
        idleDetector: undefined,
        shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
        shouldFireIdleAfterAntigravityQuietFlush: () => false,
        STALE_PROGRAM_STATUS_QUIET_MS: 1000,
        lastInitConfig: { cliId: 'antigravity', adoptMode: false },
        emitReadyCodexTurns: vi.fn(),
        log: vi.fn(),
      };
      scope.reconcileAntigravityBridgePendingWithSummaryDb = loadWorkerFunction<() => boolean>(
        'reconcileAntigravityBridgePendingWithSummaryDb',
        scope,
      );
      scope.maybeFlushAntigravityTrailingFinalOnQuietTick = loadWorkerFunction<() => void>(
        'maybeFlushAntigravityTrailingFinalOnQuietTick',
        scope,
      );
      return scope;
    };

    // Background work still flagged by Antigravity: the orphan hold must remain and no flush ingest runs.
    const held = makeTickScope(1);
    held.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(held.codexBridgeIngest).not.toHaveBeenCalled();
    expect(hasAntigravityPendingTasks(held.structuredBridgeDriverState)).toBe(true);

    // DB settles to fully idle at the exact boundary: the tick clears the orphan and flushes the held final.
    const released = makeTickScope(0);
    released.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(released.codexBridgeIngest).toHaveBeenCalledTimes(1);
    expect(released.codexBridgeIngest.mock.calls[0][0]).toMatchObject({
      flushAntigravityTrailingFinal: true,
    });
    expect(hasAntigravityPendingTasks(released.structuredBridgeDriverState)).toBe(false);
  }, 30_000);

  it('fails closed on a hole in the current-turn step coverage and releases only once the late step lands', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    // Steps 0,1,2,4 are present but step 3 is still physically in flight.
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-2` }),
      line({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAITING_INTERIM' }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 5,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    // Max equality alone (4 + 1 === 5) must NOT release while step 3 is missing.
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // The late completion receipt physically arrives (appended out of order).
    appendFileSync(transcriptPath, line({ step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE' }));
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(false);
  });

  it('requires a verifiable current-turn user step: stepless input and a step-0 input against a later DB turn both fail closed', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    const writeTurn = (userRecord: Record<string, unknown>) => writeFileSync(transcriptPath, [
      line(userRecord),
      line({ step_index: 10, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-10` }),
      line({ step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'wait' }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 12,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: 7,
    });

    // Latest USER_INPUT has no step_index -> turn identity cannot align.
    writeTurn({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hi' });
    expect(isAntigravityConversationFullyIdleInSummaryDb(transcriptPath, {
      maxStepIndex: 11,
      currentUserInputStep: undefined,
    })).toBe(false);
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // A step-0 USER_INPUT only matches the first-turn sentinel -1, not a later turn index 7.
    writeTurn({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hi' });
    expect(isAntigravityConversationFullyIdleInSummaryDb(transcriptPath, {
      maxStepIndex: 11,
      currentUserInputStep: 0,
    })).toBe(false);
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);

    // A malformed negative/non-integer user step can never align to a real turn.
    expect(isAntigravityConversationFullyIdleInSummaryDb(transcriptPath, {
      maxStepIndex: 11,
      currentUserInputStep: -1,
    })).toBe(false);
    expect(isAntigravityConversationFullyIdleInSummaryDb(transcriptPath, {
      maxStepIndex: 11,
      currentUserInputStep: 1.5,
    })).toBe(false);
  });

  it('retains the footer task latch across an occluded frame so summary reconciliation cannot flush before a fresh zero footer', () => {
    const { appDataDir, transcriptPath } = makeFixture('transcript_full.jsonl');
    const activeTaskScreen = '› \n────────\n? for shortcuts · 1 task(s)';
    const occludedScreen = 'prose line\n? for shortcuts';
    const cleanIdleScreen = '› \n────────\n? for shortcuts';

    // Phase A: only the footer proves the task (transcript not yet RUNNING).
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'planning' }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    const cleanState = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    const ownerTurn = { turnId: 't1', started: true, finalText: undefined as string | undefined };
    const codexBridgeIngest = vi.fn();
    const scope: Record<string, any> = {
      structuredBridgeIs: (id: string) => id === 'antigravity',
      antigravityPendingRebind: false,
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      antigravityInterruptedFallbackWatchdog: { observe: () => false },
      antigravityQuietFooterTaskHolds: new Map(),
      structuredBridgeDriverState: {
        ...cleanState.state,
        provisionalFinal: { kind: 'assistant_final', uuid: 'u-latch', text: 'waiting text', timestampMs: 1 },
      },
      hasAntigravityPendingTasks,
      antigravityBackgroundReplyPreview: { hasUnacknowledgedText: () => false },
      codexBridgeRolloutPath: transcriptPath,
      codexBridgePendingTail: '',
      codexBridgeOffset: 100,
      codexBridgeQueue: { peek: () => [ownerTurn] },
      codexBridgeIngest,
      backend: {},
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      cliAdapter: { busyPattern: /esc to cancel/i, readyPattern: /\? for shortcuts/i },
      captureAntigravityFooterScreen: () => scope.screen,
      captureBackendScreen: () => scope.screen,
      busyProbeRegion,
      stripAnsiScreenText: (s: string) => s,
      isAntigravityInterruptedScreen,
      parseAntigravityFooterEvidence,
      parseAntigravityFooterCounts,
      parseAntigravityFooterBackgroundTasks,
      parseAntigravityFooterSubagents,
      antigravityFooterSubagents: 0,
      antigravityHeldForFooterSubagents: false,
      antigravityQuietCandidateKey: 'u-latch',
      antigravityQuietCandidateCompleteOffset: 100,
      antigravityQuietCandidateFirstSeenAtMs: Date.now() - 1000,
      idleDetector: undefined,
      shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
      shouldFireIdleAfterAntigravityQuietFlush: () => false,
      publishAntigravityBackgroundReply: vi.fn(),
      STALE_PROGRAM_STATUS_QUIET_MS: 1000,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      emitReadyCodexTurns: vi.fn(),
      log: vi.fn(),
      screen: activeTaskScreen,
    };
    scope.reconcileAntigravityBridgePendingWithSummaryDb = loadWorkerFunction<() => boolean>(
      'reconcileAntigravityBridgePendingWithSummaryDb',
      scope,
    );
    scope.tick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);

    // A: active task footer establishes the latch.
    scope.tick();
    expect(scope.antigravityQuietFooterTaskHolds.size).toBe(1);
    expect(codexBridgeIngest).not.toHaveBeenCalled();

    // B: orphan RUNNING lands; viewport is occluded; DB is idle but the latch survives.
    appendFileSync(transcriptPath, [
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-2` }),
      line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'working' }),
    ].join(''));
    const orphanState = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    scope.structuredBridgeDriverState = {
      ...orphanState.state,
      provisionalFinal: { kind: 'assistant_final', uuid: 'u-latch', text: 'waiting text', timestampMs: 1 },
    };
    scope.screen = occludedScreen;
    scope.tick();
    expect(scope.antigravityQuietFooterTaskHolds.size).toBe(1);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(true);
    expect(codexBridgeIngest).not.toHaveBeenCalled();

    // C: another occluded frame without a fresh zero count still must not flush.
    scope.tick();
    expect(scope.antigravityQuietFooterTaskHolds.size).toBe(1);
    expect(codexBridgeIngest).not.toHaveBeenCalled();

    // D: authoritative clean zero footer clears the latch and reconciles, but the
    // existing one-tick quiet grace still defers the actual flush.
    scope.screen = cleanIdleScreen;
    scope.tick();
    expect(scope.antigravityQuietFooterTaskHolds.size).toBe(0);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(false);
    expect(codexBridgeIngest).not.toHaveBeenCalled();

    // E: a second clean tick performs the flush.
    scope.tick();
    expect(codexBridgeIngest).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('invalidates a DB confirmation when the transcript frontier changed during the read', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeOrphanedRunningTurn(transcriptPath);
    createSummaryDb(appDataDir, {
      stepCount: 1564,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: 1560,
    });
    const scan = {
      bounded: true,
      pending: true,
      maxStepIndex: 1563,
      currentUserInputStep: 1560,
      stepIndices: [1560, 1561, 1562, 1563],
      // Deliberately stale size: the file on disk is larger after a concurrent append.
      size: 1,
    };
    expect(confirmAntigravityOrphanScan(transcriptPath, scan)).toBe(false);
    const freshSize = statSync(transcriptPath).size;
    expect(confirmAntigravityOrphanScan(transcriptPath, { ...scan, size: freshSize })).toBe(true);
  });

  it('does not release a mixed indexed/stepless pending RUNNING (unalignable marker)', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-2` }),
      line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'wait' }),
      // Stepless RUNNING appended after the highest indexed step.
      line({ type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CONV_ID}/task-9` }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    const drained = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);
  });

  it('rejects non-safe-integer step frontiers without iterating (no saturation hang)', () => {
    // Near 2^53 the float `step + 1` saturates; the gate must reject immediately.
    const scan = {
      bounded: true,
      pending: true,
      maxStepIndex: 2 ** 53,
      currentUserInputStep: 2 ** 53 - 2,
      stepIndices: [2 ** 53 - 2, 2 ** 53 - 1, 2 ** 53],
    };
    expect(confirmAntigravityOrphanScan('/nonexistent/antigravity.jsonl', scan)).toBe(false);
    expect(confirmAntigravityOrphanScan('/nonexistent/antigravity.jsonl', {
      ...scan,
      maxStepIndex: Number.MAX_SAFE_INTEGER,
      currentUserInputStep: Number.MAX_SAFE_INTEGER - 1,
      stepIndices: [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER],
    })).toBe(false);
  });

  it('rejects a same-size different-inode replacement via the frontier check', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeOrphanedRunningTurn(transcriptPath);
    createSummaryDb(appDataDir, {
      stepCount: 1564,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: 1560,
    });
    const st = statSync(transcriptPath);
    const base = {
      bounded: true,
      pending: true,
      maxStepIndex: 1563,
      currentUserInputStep: 1560,
      stepIndices: [1560, 1561, 1562, 1563],
      size: st.size,
      dev: st.dev,
      ino: st.ino,
    };
    expect(confirmAntigravityOrphanScan(transcriptPath, base)).toBe(true);
    // Same byte size but a replaced inode must invalidate the confirmation.
    expect(confirmAntigravityOrphanScan(transcriptPath, { ...base, ino: st.ino + 1 })).toBe(false);
  });

  it('fails closed when the frontier stat throws (self-referential symlink ELOOP)', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeFileSync(transcriptPath, 'placeholder');
    rmSync(transcriptPath, { force: true });
    symlinkSync(transcriptPath, transcriptPath);
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    expect(() => statSync(transcriptPath)).toThrow(); // premise: ELOOP
    expect(confirmAntigravityOrphanScan(transcriptPath, {
      bounded: true,
      pending: true,
      maxStepIndex: 3,
      currentUserInputStep: 0,
      stepIndices: [0, 1, 2, 3],
      size: 1,
    })).toBe(false);
  });

  it('establishes the footer latch on the pending-first tick and still blocks occluded frames', () => {
    const { appDataDir, transcriptPath } = makeFixture('transcript_full.jsonl');
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-2` }),
      line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'working' }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    const orphan = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    const ownerTurn = { turnId: 't1', started: true, finalText: undefined as string | undefined };
    const codexBridgeIngest = vi.fn();
    const activeScreen = '› \n────────\n? for shortcuts · 1 task(s)';
    const occludedScreen = 'prose line\n? for shortcuts';
    const cleanScreen = '› \n────────\n? for shortcuts';
    const scope: Record<string, any> = {
      structuredBridgeIs: (id: string) => id === 'antigravity',
      antigravityPendingRebind: false,
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      antigravityInterruptedFallbackWatchdog: { observe: () => false },
      antigravityQuietFooterTaskHolds: new Map(),
      structuredBridgeDriverState: {
        ...orphan.state,
        provisionalFinal: { kind: 'assistant_final', uuid: 'u-pf', text: 'waiting text', timestampMs: 1 },
      },
      hasAntigravityPendingTasks,
      antigravityBackgroundReplyPreview: { hasUnacknowledgedText: () => false },
      codexBridgeRolloutPath: transcriptPath,
      codexBridgePendingTail: '',
      codexBridgeOffset: 100,
      codexBridgeQueue: { peek: () => [ownerTurn] },
      codexBridgeIngest,
      backend: {},
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      cliAdapter: { busyPattern: /esc to cancel/i, readyPattern: /\? for shortcuts/i },
      captureAntigravityFooterScreen: () => scope.screen,
      captureBackendScreen: () => scope.screen,
      busyProbeRegion,
      stripAnsiScreenText: (s: string) => s,
      isAntigravityInterruptedScreen,
      parseAntigravityFooterEvidence,
      parseAntigravityFooterCounts,
      parseAntigravityFooterBackgroundTasks,
      parseAntigravityFooterSubagents,
      antigravityFooterSubagents: 0,
      antigravityHeldForFooterSubagents: false,
      antigravityQuietCandidateKey: 'u-pf',
      antigravityQuietCandidateCompleteOffset: 100,
      antigravityQuietCandidateFirstSeenAtMs: Date.now() - 1000,
      idleDetector: undefined,
      shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
      shouldFireIdleAfterAntigravityQuietFlush: () => false,
      publishAntigravityBackgroundReply: vi.fn(),
      STALE_PROGRAM_STATUS_QUIET_MS: 1000,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      emitReadyCodexTurns: vi.fn(),
      log: vi.fn(),
      screen: activeScreen,
    };
    scope.reconcileAntigravityBridgePendingWithSummaryDb = loadWorkerFunction<() => boolean>(
      'reconcileAntigravityBridgePendingWithSummaryDb',
      scope,
    );
    scope.tick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);

    // First tick: active footer AND transcript pending simultaneously -> latch created.
    scope.tick();
    expect(scope.antigravityQuietFooterTaskHolds.size).toBe(1);
    expect(codexBridgeIngest).not.toHaveBeenCalled();

    // Two occluded frames with no fresh zero must not release or flush.
    scope.screen = occludedScreen;
    scope.tick();
    expect(scope.antigravityQuietFooterTaskHolds.size).toBe(1);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(true);
    scope.tick();
    expect(codexBridgeIngest).not.toHaveBeenCalled();

    // Fresh authoritative zero clears the latch; one quiet grace tick defers flush.
    scope.screen = cleanScreen;
    scope.tick();
    expect(scope.antigravityQuietFooterTaskHolds.size).toBe(0);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(false);
    expect(codexBridgeIngest).not.toHaveBeenCalled();
    scope.tick();
    expect(codexBridgeIngest).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('does not let a stale compact log release newer work present only in transcript_full', () => {
    const { appDataDir, transcriptPath } = makeFixture('transcript.jsonl');
    const fullPath = transcriptPath.replace('transcript.jsonl', 'transcript_full.jsonl');
    const compactLines = [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-2` }),
      line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'wait3' }),
    ];
    writeFileSync(transcriptPath, compactLines.join(''));
    // Full carries one more step with a brand-new task the compact/DB have not seen.
    writeFileSync(fullPath, [
      ...compactLines,
      line({ step_index: 4, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-4` }),
    ].join(''));
    // DB sits at the compact boundary (step_count 4 = compact max 3 + 1).
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    // Evaluating the stale compact must delegate to the authoritative full log and hold.
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);
    expect(hasAntigravityTranscriptPendingTasks(fullPath)).toBe(true);
  });

  it('does not release a pending subagent created by a stepless record', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      line({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created the following subagent: {"conversationId":"sub-indexed-1"}' }),
      line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'wait' }),
      // Stepless creation header still yields a pending subagent id.
      line({ type: 'GENERIC', status: 'DONE', content: 'Created the following subagent: {"conversationId":"sub-stepless-2"}' }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    const drained = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    expect(drained.state.pendingSubagentIds).toContain('sub-stepless-2');
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);
  });

  it('rejects a same-size in-place rewrite via the tail content hash', () => {
    const { appDataDir, transcriptPath } = makeFixture();
    writeOrphanedRunningTurn(transcriptPath);
    createSummaryDb(appDataDir, {
      stepCount: 1564,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: 1560,
    });
    const original = readFileSync(transcriptPath);
    const st = statSync(transcriptPath);
    const tailHash = createHash('sha256').update(original).digest('hex');
    const scan = {
      bounded: true,
      pending: true,
      maxStepIndex: 1563,
      currentUserInputStep: 1560,
      stepIndices: [1560, 1561, 1562, 1563],
      size: st.size,
      dev: st.dev,
      ino: st.ino,
      pendingMarkersStepAligned: true,
      tailHash,
      tailOffset: 0,
      tailLength: original.length,
    };
    expect(confirmAntigravityOrphanScan(transcriptPath, scan)).toBe(true);

    // Same byte length, same inode (truncate+rewrite), but different bytes.
    const rewrittenText = original.toString('utf8').replaceAll('run_mutations.sh', 'run_mutations.xx');
    const rewritten = Buffer.from(rewrittenText, 'utf8');
    expect(rewritten.length).toBe(original.length);
    expect(rewrittenText).not.toBe(original.toString('utf8'));
    writeFileSync(transcriptPath, rewritten);
    expect(statSync(transcriptPath).ino).toBe(st.ino);
    expect(confirmAntigravityOrphanScan(transcriptPath, scan)).toBe(false);
  });

  it('does not clear the bridge wait while antigravityPendingRebind is active', () => {
    const { appDataDir, transcriptPath } = makeFixture('transcript_full.jsonl');
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-1` }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 2,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });
    const drained = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    const scope: Record<string, any> = {
      codexBridgeRolloutPath: transcriptPath,
      codexBridgePendingTail: '',
      antigravityPendingRebind: true,
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      structuredBridgeDriverState: drained.state,
      hasAntigravityPendingTasks,
      log: vi.fn(),
    };
    scope.reconcile = loadWorkerFunction<() => boolean>(
      'reconcileAntigravityBridgePendingWithSummaryDb',
      scope,
    );
    expect(scope.reconcile()).toBe(false);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(true);

    // Once rebind clears, the same confirming DB permits reconciliation.
    scope.antigravityPendingRebind = false;
    expect(scope.reconcile()).toBe(true);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(false);
  }, 30_000);

  it('never confirms a large full transcript through a bounded stale compact fallback', () => {
    // The latest USER_INPUT sits outside the capped tail window (file > the
    // 1MB full scan cap). The capped full scan is unbounded; the old code then
    // positively decided via the small stale compact (step 3 / DB sc=4) even
    // though full already has a newer step-4 task. The exhaustive whole-file
    // full scan must instead find the out-of-window USER_INPUT and hold.
    const { appDataDir, transcriptPath: compactPath } = makeFixture('transcript.jsonl');
    const fullPath = compactPath.replace('transcript.jsonl', 'transcript_full.jsonl');
    const head = [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-2` }),
      line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'wait3' }),
    ].join('');
    writeFileSync(compactPath, head);

    // >1MB of stepless benign DONE padding pushes the USER_INPUT out of the
    // capped tail window without adding integer steps (so contiguity stays).
    const padRecord = line({ type: 'GENERIC', status: 'DONE', content: 'padding-padding-padding-padding' });
    const pad = padRecord.repeat(Math.ceil(1_050_000 / Buffer.byteLength(padRecord)));
    const tail = line({ step_index: 4, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-4` });
    writeFileSync(fullPath, head + pad + tail);

    // DB matches only the stale compact boundary (compact max 3 + 1 = 4).
    createSummaryDb(appDataDir, {
      stepCount: 4,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastUserInputStepIndex: -1,
    });

    expect(hasAntigravityTranscriptPendingTasks(fullPath)).toBe(true);
    expect(hasAntigravityTranscriptPendingTasks(compactPath)).toBe(true);
  }, 60_000);

  it('keeps released IDs across a planner fold before the newer anonymous task', () => {
    // Real launch order: A released -> PLANNER_RESPONSE (tool call) -> anonymous
    // B RUNNING -> late A terminal. The planner projection must not drop the set.
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    const taskA = `${CONV_ID}/task-A`;
    const sysDone = (step: number) => line({
      step_index: step, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${taskA} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskA}" finished with result: code 0`,
    });
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${taskA}\nTask Description: a\n` }),
    ].join(''));
    let offset = 0;
    let drained = drainAntigravityTranscript(transcriptPath, offset, {}, {});
    offset = drained.newOffset;
    let state = clearOrphanedAntigravityPendingTasks(drained.state);

    appendFileSync(transcriptPath, line({
      step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"bash b.sh"' } }], content: 'launch',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    appendFileSync(transcriptPath, line({
      step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task\nTask Description: anon-b\n',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.hasPendingAnonymousTask).toBe(true);

    appendFileSync(transcriptPath, sysDone(6));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
  });

  it('records released task IDs as durable provenance and drops the run journal', () => {
    const state: AntigravityTranscriptState = {
      hasPendingTask: true,
      pendingTaskIds: ['cid/task-A'],
      taskRuns: [{ taskId: 'cid/task-A', runningStep: 2 }],
    };
    const cleared = clearOrphanedAntigravityPendingTasks(state);
    expect(hasAntigravityPendingTasks(cleared)).toBe(false);
    // Routing provenance survives commandState pruning via the turn-scoped set.
    expect(cleared.releasedOrphanTaskIds).toContain('cid/task-A');
    // The run journal is dropped so a recovered run cannot keep the predicate alive.
    expect(cleared.taskRuns).toBeUndefined();

    const recovered: AntigravityTranscriptState = {
      hasPendingTask: true,
      pendingTaskIds: ['cid/task-R'],
      taskRuns: [{ taskId: 'cid/task-R', runningStep: 2, recovered: true }],
    };
    const clearedRecovered = clearOrphanedAntigravityPendingTasks(recovered);
    expect(hasAntigravityPendingTasks(clearedRecovered)).toBe(false);
    expect(clearedRecovered.releasedOrphanTaskIds).toContain('cid/task-R');
  });

  it('isolates late notifications for a released task so a newer anonymous task stays pending', () => {
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    const taskA = `${CONV_ID}/task-A`;
    const sysMsg = (step: number, text: string) => line({
      step_index: step,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=x sender=${taskA} priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>`,
    });
    writeFileSync(transcriptPath, [
      line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'go' }),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${taskA}\nTask Description: a\n` }),
    ].join(''));

    let offset = 0;
    let drained = drainAntigravityTranscript(transcriptPath, offset, {}, {});
    offset = drained.newOffset;
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);

    // Summary-DB reconciliation releases A.
    let state = clearOrphanedAntigravityPendingTasks(drained.state);
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    // A newer anonymous task B starts; the released set must survive folding.
    appendFileSync(transcriptPath, line({
      step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task\nTask Description: anonymous-b\n',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.hasPendingAnonymousTask).toBe(true);
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    // A late terminal notification for A must not settle B.
    appendFileSync(transcriptPath, sysMsg(6, `Task id "${taskA}" finished with result: code 0`));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(hasAntigravityPendingTasks(state)).toBe(true);
    expect(state.hasPendingAnonymousTask).toBe(true);

    // A later still-running reminder for A is likewise isolated.
    appendFileSync(transcriptPath, sysMsg(7, `Background command is still running after 600s: a`));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    state = drained.state;
    expect(hasAntigravityPendingTasks(state)).toBe(true);
    expect(state.hasPendingAnonymousTask).toBe(true);
  });

  it('keeps the bridge wait when a footer-task hold latch is present (hasLive path)', () => {
    const { appDataDir, transcriptPath } = makeFixture('transcript_full.jsonl');
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-1` }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: -1,
    });
    const drained = drainAntigravityTranscript(transcriptPath, 0, {}, {});
    const owner = { turnId: 't1', started: true, finalText: undefined as string | undefined };
    const holds = new Map();
    const scope: Record<string, any> = {
      codexBridgeRolloutPath: transcriptPath,
      codexBridgePendingTail: '',
      antigravityPendingRebind: false,
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      structuredBridgeDriverState: drained.state,
      hasAntigravityPendingTasks,
      codexBridgeQueue: { peek: () => [owner] },
      antigravityQuietFooterTaskHolds: holds,
      log: vi.fn(),
    };
    scope.reconcile = loadWorkerFunction<() => boolean>(
      'reconcileAntigravityBridgePendingWithSummaryDb', scope,
    );
    // No latch -> corroborated release.
    expect(scope.reconcile()).toBe(true);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(false);
    // Re-arm the same pending frontier but with an active footer hold -> veto.
    scope.structuredBridgeDriverState = drained.state;
    holds.set(owner, { settledUuid: undefined });
    expect(scope.reconcile()).toBe(false);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(true);
  }, 30_000);

  it('holds on reverse compact/full skew where compact is ahead of full', () => {
    const { appDataDir, transcriptPath: compactPath } = makeFixture('transcript.jsonl');
    const fullPath = compactPath.replace('transcript.jsonl', 'transcript_full.jsonl');
    const behind = [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-2` }),
      line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'w3' }),
    ].join('');
    writeFileSync(fullPath, behind);
    // Compact is ahead: a newer step-4 task only in compact.
    writeFileSync(compactPath, behind + line({
      step_index: 4, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-4`,
    }));
    createSummaryDb(appDataDir, {
      stepCount: 4, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: -1,
    });
    expect(hasAntigravityTranscriptPendingTasks(compactPath)).toBe(true);

    // The bridge helper must not clear a state whose identity is ahead of the
    // corroborated disk frontier.
    const scope: Record<string, any> = {
      codexBridgeRolloutPath: compactPath,
      codexBridgePendingTail: '',
      antigravityPendingRebind: false,
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      structuredBridgeDriverState: {
        ...drainAntigravityTranscript(compactPath, 0, {}, {}).state,
        transcriptMaxStepIndex: 4,
      },
      hasAntigravityPendingTasks,
      codexBridgeQueue: { peek: () => [] },
      antigravityQuietFooterTaskHolds: new Map(),
      log: vi.fn(),
    };
    scope.reconcile = loadWorkerFunction<() => boolean>(
      'reconcileAntigravityBridgePendingWithSummaryDb', scope,
    );
    expect(scope.reconcile()).toBe(false);
    expect(hasAntigravityPendingTasks(scope.structuredBridgeDriverState)).toBe(true);
  }, 30_000);

  it('holds when compact has a stepless RUNNING absent from the full view (write skew)', () => {
    const { appDataDir, transcriptPath: compactPath } = makeFixture('transcript.jsonl');
    const fullPath = compactPath.replace('transcript.jsonl', 'transcript_full.jsonl');
    // compact: USER_INPUT step 0, planner step 1, then a STEPLESS anonymous
    // RUNNING. maxStep is 1, matching full, so a maxStep-only check would miss
    // the pending-identity skew.
    writeFileSync(compactPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ok' }),
      line({ type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task\nTask Description: anon\n' }),
    ].join(''));
    // full lags the compact write: only the input + a done planner, no RUNNING.
    writeFileSync(fullPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ok' }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: -1,
    });
    // maxStep is equal (1) on both, so a maxStep-only skew check would wrongly
    // release; pending identity differs and consensus must hold.
    expect(hasAntigravityTranscriptPendingTasks(compactPath)).toBe(true);
  });

  it('holds when compact waits on subagent-A but full waits on subagent-B (marker identity divergence)', () => {
    const { appDataDir, transcriptPath: compactPath } = makeFixture('transcript.jsonl');
    const fullPath = compactPath.replace('transcript.jsonl', 'transcript_full.jsonl');
    const subRecord = (id: string) => line({
      step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE',
      content: `Created the following subagent: {"conversationId":"${id}"}`,
    });
    const head = [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
    ].join('');
    writeFileSync(compactPath, head + subRecord('sub-A'));
    writeFileSync(fullPath, head + subRecord('sub-B'));
    createSummaryDb(appDataDir, {
      stepCount: 3, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: -1,
    });
    // Same maxStep/userStep and no command ids, but different pending subagent
    // identity: the COMPACT entry must not release through consensus. (The full
    // log evaluated alone is a coherent single view and may confirm.)
    expect(hasAntigravityTranscriptPendingTasks(compactPath)).toBe(true);
  });

  it('canonical pending identity covers tasks, subagents, anonymous, and recovered ids', () => {
    expect(pendingMarkerIdentity({})).toBe(pendingMarkerIdentity({}));

    const taskA = pendingMarkerIdentity({ pendingTaskIds: ['t-a', 't-b'] });
    const taskAordered = pendingMarkerIdentity({ pendingTaskIds: ['t-b', 't-a'] });
    expect(taskA).toBe(taskAordered); // order-independent

    const subOnly = pendingMarkerIdentity({ pendingSubagentIds: ['s-1'] });
    // The anonymous flag and the keyless hasPendingTask shape are the same marker.
    const anon = pendingMarkerIdentity({ hasPendingTask: true });
    const anonFlag = pendingMarkerIdentity({ hasPendingAnonymousTask: true });
    expect(anon).toBe(anonFlag);

    const recoveredId = `${CONV_ID}/task-r`;
    const recovered = pendingMarkerIdentity({
      taskRuns: [{ taskId: recoveredId, runningStep: 4, recovered: true }],
    });
    const empty = pendingMarkerIdentity({});

    // Each blocking category yields a distinct identity from empty and others.
    expect(taskA).not.toBe(empty);
    expect(subOnly).not.toBe(empty);
    expect(anon).not.toBe(empty);
    expect(recovered).not.toBe(empty);
    expect(new Set([taskA, subOnly, anon, recovered, empty]).size).toBe(5);
  });

  it('passive hasLive footer observation establishes and clears the shared per-turn latch', () => {
    const owner = { turnId: 't1', started: true, finalText: undefined as string | undefined };
    const holds = new Map();
    const scope: Record<string, any> = {
      codexBridgeQueue: { peek: () => [owner] },
      antigravityQuietFooterTaskHolds: holds,
      antigravityBridgeState: () => ({ backgroundWorkSettledUuid: undefined }),
    };
    scope.resolveAntigravityFooterHoldOwner = loadWorkerFunction(
      'resolveAntigravityFooterHoldOwner', scope,
    );
    scope.maintainAntigravityFooterHoldFromEvidence = loadWorkerFunction(
      'maintainAntigravityFooterHoldFromEvidence', scope,
    );
    const base = {
      activeTurnStarted: true,
      footerTotalDefined: true,
      effectiveTasksOnly: 0,
      parsedSubagents: 0,
      prevSubagents: 0,
      inconclusiveSubagents: 0,
      effectiveInconclusiveTasks: 0,
      taskEvidenceForActiveTurn: true,
    };
    // Active task footer -> latch set (this is what hasLive does before return).
    scope.maintainAntigravityFooterHoldFromEvidence({ ...base, effectiveTasksOnly: 1 });
    expect(holds.has(owner)).toBe(true);
    // An occluded frame (no parseable total) must leave the latch intact.
    scope.maintainAntigravityFooterHoldFromEvidence({ ...base, footerTotalDefined: false });
    expect(holds.has(owner)).toBe(true);
    // An authoritative parseable zero clears it.
    scope.maintainAntigravityFooterHoldFromEvidence(base);
    expect(holds.has(owner)).toBe(false);
    // Subagent evidence also sets it.
    scope.maintainAntigravityFooterHoldFromEvidence({ ...base, parsedSubagents: 1 });
    expect(holds.has(owner)).toBe(true);
  });

  it('treats a non-regular full sibling (EISDIR) as inconclusive and holds', () => {
    const { appDataDir, transcriptPath: compactPath } = makeFixture('transcript.jsonl');
    writeFileSync(compactPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: `task id: ${CONV_ID}/task-1` }),
    ].join(''));
    mkdirSync(compactPath.replace('transcript.jsonl', 'transcript_full.jsonl'), { recursive: true });
    createSummaryDb(appDataDir, {
      stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: -1,
    });
    expect(hasAntigravityTranscriptPendingTasks(compactPath)).toBe(true);
    // A direct call on the directory-named full path must also be inconclusive
    // (the scan read failure must not be swallowed as "no pending").
    const fullDir = compactPath.replace('transcript.jsonl', 'transcript_full.jsonl');
    expect(hasAntigravityTranscriptPendingTasks(fullDir)).toBe(true);
  });

  it('carries released IDs across a new USER_INPUT so an old callback cannot clear the new turn', () => {
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    const taskA = `${CONV_ID}/task-A`;
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${taskA}\n` }),
    ].join(''));
    let offset = 0;
    let drained = drainAntigravityTranscript(transcriptPath, offset, {}, {});
    offset = drained.newOffset;
    let state = clearOrphanedAntigravityPendingTasks(drained.state);

    appendFileSync(transcriptPath, line({ step_index: 10, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'next' }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    appendFileSync(transcriptPath, line({
      step_index: 11, type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task\nTask Description: anon-B\n',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.hasPendingAnonymousTask).toBe(true);

    appendFileSync(transcriptPath, line({
      step_index: 12, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${taskA} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskA}" finished code 0`,
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
  });

  it('keeps released IDs across a real final-flush cleanup and bounds them', () => {
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    writeFileSync(transcriptPath, '');
    // State as if A was forcibly released and its provisional final is held.
    const seeded: AntigravityTranscriptState = {
      releasedOrphanTaskIds: [`${CONV_ID}/task-A`],
      provisionalFinal: { kind: 'assistant_final', uuid: 'u1', text: 'done', timestampMs: 1 },
      currentUserInputStep: 0,
      hasOpenTurn: true,
    };
    const flushed = drainAntigravityTranscript(transcriptPath, 0, seeded, { flushTrailingFinal: true });
    expect(flushed.events.map(e => e.kind)).toContain('assistant_final');
    expect(flushed.state.provisionalFinal).toBeUndefined();
    // The flush's clearAntigravityTranscriptTurnState must retain the provenance.
    expect(flushed.state.releasedOrphanTaskIds).toContain(`${CONV_ID}/task-A`);

    // Direct cleanup also keeps them, bounded to the most recent 256.
    const many = Array.from({ length: 300 }, (_, i) => `t${i}`);
    const cleaned = clearAntigravityTranscriptTurnState({ releasedOrphanTaskIds: many } as any);
    expect(cleaned.releasedOrphanTaskIds).toHaveLength(256);
    expect(cleaned.releasedOrphanTaskIds?.[0]).toBe('t44');
    expect(cleaned.releasedOrphanTaskIds?.[255]).toBe('t299');
  });

  it('carries released IDs across an empty/non-text USER_INPUT reset', () => {
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    const taskA = `${CONV_ID}/task-A`;
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `task id: ${taskA}\n` }),
    ].join(''));
    let offset = 0;
    let drained = drainAntigravityTranscript(transcriptPath, offset, {}, {});
    offset = drained.newOffset;
    let state = clearOrphanedAntigravityPendingTasks(drained.state);

    // Empty content explicit input (cancel/scheduled-start marker): the reset
    // branch must still carry bounded released provenance.
    appendFileSync(transcriptPath, line({
      step_index: 10, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    appendFileSync(transcriptPath, line({
      step_index: 11, type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task\nTask Description: anon-B\n',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    appendFileSync(transcriptPath, line({
      step_index: 12, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${taskA} content=Task id "${taskA}" finished code 0`,
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
  });

  it('keeps released IDs across an explicit user-cancel notice and isolates the next anonymous task', () => {
    // Kimi P2 (review 6423058982): release A -> final flush -> explicit
    // "Cancelled by user" SYSTEM_MESSAGE -> new USER_INPUT -> anonymous B
    // RUNNING -> late A still-running notice. The cancel branch rebuilt state
    // without releasedOrphanTaskIds, so A's late notice could settle B.
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    const taskA = `${CONV_ID}/task-A`;
    writeFileSync(transcriptPath, [
      line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'go' }),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${taskA}\nTask Description: a\n` }),
    ].join(''));
    let offset = 0;
    let drained = drainAntigravityTranscript(transcriptPath, offset, {}, {});
    offset = drained.newOffset;
    let state = clearOrphanedAntigravityPendingTasks(drained.state);
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    // Final-flush cleanup between release and cancel must retain provenance.
    state = clearAntigravityTranscriptTurnState(state);
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    // Explicit user cancellation reaches the SYSTEM_CANCEL_RE reset branch.
    appendFileSync(transcriptPath, line({
      step_index: 9, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: 'Cancelled by user',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    // A fresh explicit input opens the next turn and keeps the identity.
    appendFileSync(transcriptPath, line({
      step_index: 10, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'next task',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.releasedOrphanTaskIds).toContain(taskA);

    // New anonymous task B is running.
    appendFileSync(transcriptPath, line({
      step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task\nTask Description: anon-b\n',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    offset = drained.newOffset;
    state = drained.state;
    expect(state.hasPendingAnonymousTask).toBe(true);

    // A's late still-running notice must be isolated and must not clear B.
    appendFileSync(transcriptPath, line({
      step_index: 12, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${taskA} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 600s: a`,
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
  });

  it('uses the authority turn identity for the footer latch when no queue owner exists', () => {
    const authorityHolds = new Map();
    const scope: Record<string, any> = {
      codexBridgeQueue: { peek: () => [] },
      antigravityQuietFooterTaskHolds: new Map(),
      antigravityAuthorityFooterHolds: authorityHolds,
      antigravityBridgeState: () => ({}),
      activeTurnAuthority: { snapshot: () => ({ started: true, turnId: 'turn-9', dispatchAttempt: 2 }) },
      cliSpawnGeneration: 3,
    };
    scope.resolveAntigravityFooterHoldOwner = loadWorkerFunction(
      'resolveAntigravityFooterHoldOwner', scope,
    );
    scope.antigravityAuthorityTurnKey = loadWorkerFunction(
      'antigravityAuthorityTurnKey', scope,
    );
    scope.maintainAntigravityFooterHoldFromEvidence = loadWorkerFunction(
      'maintainAntigravityFooterHoldFromEvidence', scope,
    );
    const base = {
      activeTurnStarted: true, footerTotalDefined: true, effectiveTasksOnly: 0,
      parsedSubagents: 0, prevSubagents: 0, inconclusiveSubagents: 0,
      effectiveInconclusiveTasks: 0, taskEvidenceForActiveTurn: true,
    };
    scope.maintainAntigravityFooterHoldFromEvidence({ ...base, effectiveTasksOnly: 1 });
    expect(authorityHolds.has('3:turn-9:2')).toBe(true);
    scope.maintainAntigravityFooterHoldFromEvidence(base);
    expect(authorityHolds.has('3:turn-9:2')).toBe(false);
  });

  it('includes released subagent ids in provenance and refuses anonymous-only DB release', () => {
    const cleared = clearOrphanedAntigravityPendingTasks({
      hasPendingTask: true,
      pendingSubagentIds: ['sub-A'],
      pendingTaskIds: [],
    } as AntigravityTranscriptState);
    expect(cleared.releasedOrphanTaskIds).toContain('sub-A');

    // An anonymous-only pending marker is not DB-released (no stable identity).
    const { appDataDir, transcriptPath } = makeFixture();
    // A STEP-INDEXED anonymous RUNNING has no stable id. Alignment alone would
    // accept it (runningStep is set); the anonymous gate must refuse release.
    writeFileSync(transcriptPath, [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'go' }),
      line({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task\nTask Description: anon\n' }),
    ].join(''));
    createSummaryDb(appDataDir, {
      stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, lastUserInputStepIndex: -1,
    });
    expect(hasAntigravityTranscriptPendingTasks(transcriptPath)).toBe(true);
  });

  it('covers bridge markers by disk subset, allowing older released markers on disk', () => {
    const C = CONV_ID;
    const disk: AntigravityTranscriptState = { pendingTaskIds: [`${C}/task-A`, `${C}/task-B`] };
    const bridgeSecond: AntigravityTranscriptState = { pendingTaskIds: [`${C}/task-B`] };
    expect(pendingMarkersCovered(
      pendingMarkerComponents(bridgeSecond), pendingMarkerComponents(disk),
    )).toBe(true);
    const bridgeAhead: AntigravityTranscriptState = { pendingTaskIds: [`${C}/task-C`] };
    expect(pendingMarkersCovered(
      pendingMarkerComponents(bridgeAhead), pendingMarkerComponents(disk),
    )).toBe(false);
  });

  it('keeps released IDs across the scheduled-turn-start reset branch', () => {
    // The scheduled wake early-return rebuilds a new turn state; it must carry
    // bounded released provenance just like the explicit-cancel branch.
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    const taskA = `${CONV_ID}/task-A`;
    const cronId = `${CONV_ID}/task-cron`;
    writeFileSync(transcriptPath, [
      line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'go' }),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${taskA}\nTask Description: a\n` }),
    ].join(''));
    let offset = 0;
    let drained = drainAntigravityTranscript(transcriptPath, offset, {}, {});
    offset = drained.newOffset;
    let state = clearOrphanedAntigravityPendingTasks(drained.state);
    // A quiet flush closes the old open turn while keeping provenance.
    state = clearAntigravityTranscriptTurnState(state);
    expect(state.hasOpenTurn).toBeUndefined();

    appendFileSync(transcriptPath, line({
      step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=1800 sender=${cronId} priority=MESSAGE_PRIORITY_HIGH content=定时巡检 fire\n</SYSTEM_MESSAGE>`,
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, state, {
      knownScheduledTaskIds: new Set([cronId]),
    });
    expect(drained.events.some(e => e.kind === 'scheduled_turn_start')).toBe(true);
    expect(drained.state.releasedOrphanTaskIds).toContain(taskA);
  });

  it('persists released IDs through the real worker checkpoint/journal chain and restores isolation after restart', () => {
    // Kimi P2 (review 6423083481): the checkpoint cursor, journal type and read
    // sanitizer omitted releasedOrphanTaskIds, so a worker restart (CLI still
    // alive) lost the identity and a late released-task notice could clear a
    // newer anonymous wait. This drives the real extracted worker checkpoint.
    const { transcriptPath } = makeFixture('transcript_full.jsonl');
    const taskA = `${CONV_ID}/task-A`;
    const journalPath = join(dirname(transcriptPath), 'bridge-turn-journal.json');
    writeFileSync(transcriptPath, [
      line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'go' }),
      line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${taskA}\nTask Description: a\n` }),
    ].join(''));
    let offset = 0;
    let drained = drainAntigravityTranscript(transcriptPath, offset, {}, {});
    offset = drained.newOffset;

    const queue = new CodexBridgeQueue(() => 10_000);
    queue.mark('turn-1', 'go', 10_000);
    const scope: Record<string, any> = {
      structuredBridgeIs: (id: string) => id === 'antigravity',
      structuredBridgeJournalPath: () => journalPath,
      codexBridgeRolloutPath: transcriptPath,
      codexBridgeQueue: queue,
      codexBridgeOffset: 0,
      structuredBridgeRecoveryAttempted: true,
      structuredBridgeDriverState: {
        ...drained.state,
        transcriptPath,
        transcriptFileIdentity: 'dev:1-ino:1-size',
      },
      checkpointCodexAdoptTurns,
      log: () => {},
    };
    const checkpoint = loadWorkerFunction<() => void>('checkpointStructuredBridgeRecovery', scope);

    // First checkpoint predates the DB release: no released identity yet.
    checkpoint();
    let entries = readBridgeTurnJournal(journalPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.antigravityCursor?.releasedOrphanTaskIds).toBeUndefined();

    // Summary-DB reconciliation releases A on a later quiet tick.
    const released = clearOrphanedAntigravityPendingTasks(scope.structuredBridgeDriverState);
    scope.structuredBridgeDriverState = {
      ...released,
      transcriptPath,
      transcriptFileIdentity: 'dev:1-ino:1-size',
    };
    checkpoint();
    entries = readBridgeTurnJournal(journalPath);
    expect(entries[0]?.antigravityCursor?.releasedOrphanTaskIds).toEqual([taskA]);

    // A restart reads the sanitized cursor into a fresh driver state (the same
    // mapping as the worker attach restore) and keeps isolating A's late notice.
    const restoredIds = entries[0]?.antigravityCursor?.releasedOrphanTaskIds;
    expect(restoredIds).toBeDefined();
    const restoredState: AntigravityTranscriptState = { releasedOrphanTaskIds: [...restoredIds!] };

    appendFileSync(transcriptPath, line({
      step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task\nTask Description: anon-b\n',
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, restoredState, {});
    offset = drained.newOffset;
    expect(drained.state.hasPendingAnonymousTask).toBe(true);

    appendFileSync(transcriptPath, line({
      step_index: 6, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
      content: `[Message] sender=${taskA} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskA}" finished with result: code 0`,
    }));
    drained = drainAntigravityTranscript(transcriptPath, offset, drained.state, {});
    expect(hasAntigravityPendingTasks(drained.state)).toBe(true);
    expect(drained.state.hasPendingAnonymousTask).toBe(true);
  });

  it('sanitizes released IDs read from an externally edited journal', () => {
    // Bounded token list only: oversized lists and control-char tokens are
    // dropped by the cursor validator rather than restored into state.
    const dir = mkdtempSync(join(tmpdir(), 'botmux-journal-san-'));
    roots.push(dir);
    const journalPath = join(dir, 'journal.json');
    const good = `${CONV_ID}/task-A`;
    const bad = `${CONV_ID}/task-B\nEVIL`;
    const writeJournal = (released: unknown) => writeFileSync(journalPath, JSON.stringify({
      version: 1,
      pending: [{
        turnId: 't1',
        markTimeMs: 1,
        jsonlPath: '/x/transcript.jsonl',
        offsetAtMark: 0,
        fingerprint: 'fp',
        antigravityCursor: {
          transcriptPath: '/x/transcript.jsonl',
          transcriptFileIdentity: 'ident',
          releasedOrphanTaskIds: released,
        },
      }],
    }));
    writeJournal([good, bad]);
    // The whole cursor fails validation when one token is invalid → cursor absent.
    expect(readBridgeTurnJournal(journalPath)[0]?.antigravityCursor).toBeUndefined();

    writeJournal(Array.from({ length: 257 }, (_, i) => `t${i}`));
    expect(readBridgeTurnJournal(journalPath)[0]?.antigravityCursor).toBeUndefined();

    writeJournal([good]);
    expect(readBridgeTurnJournal(journalPath)[0]?.antigravityCursor?.releasedOrphanTaskIds).toEqual([good]);
  });
});
