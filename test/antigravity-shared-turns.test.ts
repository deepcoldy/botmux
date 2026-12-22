import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityBridgeSpec } from '../src/adapters/cli/antigravity.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import {
  recoverAntigravitySplitOpenInputs,
  splitCodexEventsByCutoff,
} from '../src/services/codex-transcript.js';
import {
  ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
  clearAntigravitySharedTurnBlock,
  clearAntigravityTranscriptTurnState,
  hasAntigravityPendingTasks,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import { t as tr } from '../src/i18n/index.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SHARED = { transport: 'agy-connect' as const, serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy-shared' };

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

function bgRunning(taskId: string, step: number, timestampMs: number) {
  return {
    type: 'GENERIC', source: 'MODEL', status: 'RUNNING', step_index: step,
    created_at: new Date(timestampMs).toISOString(),
    content: `Command running as a background task with task id: ${taskId}`,
  };
}

function bgCompleted(taskId: string, step: number, timestampMs: number) {
  return {
    type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(),
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(timestampMs).toISOString()} sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
  };
}

function subagentCreated(subagentId: string, step: number, timestampMs: number) {
  return {
    type: 'GENERIC', source: 'MODEL', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(),
    content: `Created the following subagent: {"conversationId":"${subagentId}"}`,
  };
}

function subagentCompleted(subagentId: string, step: number, timestampMs: number) {
  return {
    type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', step_index: step,
    created_at: new Date(timestampMs).toISOString(),
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(timestampMs).toISOString()} sender=${subagentId} priority=MESSAGE_PRIORITY_HIGH content=Subagent finished.\n</SYSTEM_MESSAGE>`,
  };
}

function errorMessage(type: 'ERROR_MESSAGE' | 'ERROR', step: number, timestampMs: number) {
  return {
    type, source: 'SYSTEM', status: 'ERROR', step_index: step,
    created_at: new Date(timestampMs).toISOString(),
    content: 'transient model error',
  };
}

function withTranscript(records: unknown[], run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-shared-turns-'));
  try {
    const path = join(dir, 'transcript_full.jsonl');
    writeFileSync(path, records.map(record => JSON.stringify(record) + '\n').join(''));
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function drainShared(path: string) {
  return antigravityBridgeSpec.drain(path, 0, {
    adoptMode: false,
    sharedServerMode: true,
    state: {},
    flushTrailingFinal: true,
  });
}

/** Use the real worker function so the test cannot manually force exact mode
 * while production still passes requireExactInput=false for shared sessions. */
function markShared(queue: CodexBridgeQueue, text: string, markTimeMs: number): void {
  const scope: Record<string, unknown> = {
    lastInitConfig: { cliId: 'antigravity', sharedServer: SHARED },
    codexBridgeQueue: queue,
    codexBridgeFallbackActive: () => true,
    structuredBridgeIs: (id: string) => id === 'antigravity',
    structuredTurnsWithSubmitNotice: new Set(),
    structuredBridgeRecoveryCursorAtMark: () => undefined,
    checkpointCodexAdoptRecovery: () => {},
    checkpointStructuredBridgeRecovery: () => {},
  };
  const mark = loadWorkerFunction<(messageText: string, turnId: string, dispatchAttempt?: number, markTimeMs?: number) => void>(
    'codexBridgeMarkPendingTurn', scope,
  );
  mark(text, 'om_botmux', undefined, markTimeMs);
}

describe('Antigravity shared Server turn attribution', () => {
  it('uses exact worker marks so a WebUI prefix variant cannot steal the BotMux answer', () => {
    withTranscript([
      user('List the notes in the WebUI local folder', 0, 0),
      planner('ANSWER_TO_WEBUI_PREFIX_VARIANT', 1, 1_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => 4_000);
      queue.setLocalTurns(true, 0);
      markShared(queue, 'List the notes', 0);
      let result = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false, sharedServerMode: true, state: {}, flushTrailingFinal: true,
      });
      queue.ingest(result.events);

      // The predecessor is now quiet-flush settled. A later turn is ordinary
      // sequential traffic, not an unresolved overlap boundary.
      appendFileSync(path, [
        user('List the notes', 2, 2_000),
        planner('ANSWER_TO_ACTUAL_BOTMUX_INPUT', 3, 3_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      result = antigravityBridgeSpec.drain(path, result.newOffset, {
        adoptMode: false, sharedServerMode: true, state: result.state, flushTrailingFinal: true,
      });
      queue.ingest(result.events);
      const ready = queue.drainEmittable();
      expect(ready).toEqual([
        expect.objectContaining({ isLocal: true, finalText: 'ANSWER_TO_WEBUI_PREFIX_VARIANT' }),
        expect.objectContaining({ turnId: 'om_botmux', finalText: 'ANSWER_TO_ACTUAL_BOTMUX_INPUT', exactUserInputMatch: true }),
      ]);
    });
  });

  it('fails both overlapping turns closed and reconstructs that boundary on replay', () => {
    const records = [
      user('external A', 0, 0),
      planner('A still running', 1, 1_000, true),
      user('BotMux B', 2, 2_000),
      planner('ANSWER_FOR_A_NOT_B', 3, 3_000),
      planner('ANSWER_FOR_B', 4, 4_000),
    ];
    withTranscript(records, path => {
      for (const replay of [false, true]) {
        const queue = new CodexBridgeQueue(() => 5_000);
        queue.setLocalTurns(true, 0);
        markShared(queue, 'BotMux B', 2_000);
        const result = drainShared(path);
        queue.ingest(result.events);
        const ready = queue.drainEmittable();
        expect(ready, replay ? 'full replay' : 'live drain').toEqual([
          expect.objectContaining({ isLocal: true, finalText: '', terminalStatus: 'ambiguous', terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE }),
          expect.objectContaining({ turnId: 'om_botmux', finalText: '', terminalStatus: 'ambiguous', terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE }),
        ]);
        expect(JSON.stringify(ready)).not.toContain('ANSWER_FOR');
        expect(JSON.stringify(result.events)).not.toContain('ANSWER_FOR');
        expect(result.state).toMatchObject({ sharedTurnAttributionBlocked: true });
      }
    });
  });

  it('does not treat a provisional predecessor final as proof when a higher-step late final follows', () => {
    withTranscript([
      user('external A', 0, 0),
      planner('A_FIRST_CANDIDATE', 1, 1_000),
    ], path => {
      const queue = new CodexBridgeQueue(() => 5_000);
      queue.setLocalTurns(true, 0);
      let result = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false, sharedServerMode: true, state: {}, flushTrailingFinal: false,
      });
      queue.ingest(result.events);
      expect(queue.peek()[0]).toMatchObject({ isLocal: true });
      expect(queue.peek()[0]?.finalText).toBeUndefined();

      appendFileSync(path, JSON.stringify(user('BotMux B', 2, 2_000)) + '\n');
      markShared(queue, 'BotMux B', 2_000);
      result = antigravityBridgeSpec.drain(path, result.newOffset, {
        adoptMode: false, sharedServerMode: true, state: result.state, flushTrailingFinal: false,
      });
      queue.ingest(result.events);
      const ready = queue.drainEmittable();
      expect(ready).toEqual([
        expect.objectContaining({ isLocal: true, finalText: '', terminalStatus: 'ambiguous' }),
        expect.objectContaining({ turnId: 'om_botmux', finalText: '', terminalStatus: 'ambiguous' }),
      ]);
      expect(JSON.stringify(result.events)).not.toContain('A_FIRST_CANDIDATE');

      appendFileSync(path, JSON.stringify(planner('A_LATE_HIGH_STEP', 3, 3_000)) + '\n');
      result = antigravityBridgeSpec.drain(path, result.newOffset, {
        adoptMode: false, sharedServerMode: true, state: result.state, flushTrailingFinal: true,
      });
      queue.ingest(result.events);
      expect(queue.drainEmittable()).toEqual([]);
      expect(JSON.stringify(result.events)).not.toContain('A_LATE_HIGH_STEP');

      // A fresh full-log replay reaches the same fail-closed terminal state.
      const replayQueue = new CodexBridgeQueue(() => 5_000);
      replayQueue.setLocalTurns(true, 0);
      markShared(replayQueue, 'BotMux B', 2_000);
      replayQueue.ingest(drainShared(path).events);
      expect(JSON.stringify(replayQueue.drainEmittable())).not.toContain('A_LATE_HIGH_STEP');
    });
  });

  it('recovers a unique open input with no unresolved predecessor and delivers its live terminal once', () => {
    withTranscript([
      user('open external turn', 0, 2_000),
      planner('post-attach answer', 1, 10_000),
    ], path => {
      const drained = drainShared(path);
      const state = drained.state as AntigravityTranscriptState;
      const split = splitCodexEventsByCutoff(drained.events, 5_000);
      const recovered = recoverAntigravitySplitOpenInputs(
        split.history, split.live, state.hasOpenTurn ? state.sourceTurnId : undefined,
      );
      expect(recovered.recovered).toEqual([
        expect.objectContaining({ kind: 'user', text: 'open external turn' }),
      ]);
      const queue = new CodexBridgeQueue(() => 11_000);
      queue.setLocalTurns(true, Math.min(...recovered.recovered.map(event => event.timestampMs)));
      queue.absorb(recovered.history);
      queue.ingest([...recovered.recovered, ...split.live]);
      expect(queue.drainEmittable()).toEqual([
        expect.objectContaining({ isLocal: true, userText: 'open external turn', finalText: 'post-attach answer' }),
      ]);
    });
  });

  it('clears a fully converged multi-turn migrated/restarted history at cutoff and delivers post-restart turns cleanly', () => {
    const cutoff = 10_000;
    withTranscript([
      user('turn 1', 0, 1_000),
      planner('answer 1', 1, 2_000),
      user('turn 2', 2, 3_000),
      planner('answer 2', 3, 4_000),
    ], path => {
      const drained = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false,
        sharedServerMode: true,
        sharedTurnOverlapSinceMs: cutoff,
        state: {},
        flushTrailingFinal: false,
      });
      let state = drained.state as AntigravityTranscriptState;
      const events = [...drained.events];
      // Historical replay tracks overlap honestly AND records pre-cutoff
      // text-only settlement (`4_000 < 10_000`) with zero pending tasks.
      expect(state.sharedTurnAttributionBlocked).toBe(true);
      expect(state.sharedBlockedSettledAtMs).toBe(4_000);
      expect(state.sharedBlockedLastActivityMs).toBe(4_000);
      expect(hasAntigravityPendingTasks(state)).toBe(false);

      const split = splitCodexEventsByCutoff(events, cutoff);
      expect(split.live).toEqual([]);
      // Because the entire historical episode converged strictly before cutoff,
      // split-live safely clears the historical block without emitting stale errors.
      if (state.sharedTurnAttributionBlocked && split.live.length === 0
        && !hasAntigravityPendingTasks(state)
        && state.sharedBlockedSettledAtMs !== undefined
        && state.sharedBlockedSettledAtMs < cutoff
        && (state.sharedBlockedLastActivityMs === undefined || state.sharedBlockedLastActivityMs < cutoff)) {
        state = clearAntigravitySharedTurnBlock(state)!;
      }
      expect(state.sharedTurnAttributionBlocked).toBeUndefined();
      const recovered = recoverAntigravitySplitOpenInputs(
        split.history, split.live, state.hasOpenTurn ? state.sourceTurnId : undefined,
        state.sharedTurnAttributionBlocked ? state.sharedBlockedSourceTurnId : undefined,
      );
      expect(recovered.recovered).toEqual([]);

      const queue = new CodexBridgeQueue(() => 15_000);
      queue.setLocalTurns(true, cutoff);
      queue.absorb(recovered.history);

      // Next live turn after restart delivers cleanly with full final text.
      appendFileSync(path, [
        user('完事了？', 4, 12_000),
        planner('迁移成功并正常回复', 5, 13_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      markShared(queue, '完事了？', 12_000);
      const next = antigravityBridgeSpec.drain(path, drained.newOffset, {
        adoptMode: false,
        sharedServerMode: true,
        state,
        flushTrailingFinal: true,
      });
      queue.ingest(next.events);
      expect(queue.drainEmittable()).toEqual([
        expect.objectContaining({
          turnId: 'om_botmux',
          finalText: '迁移成功并正常回复',
          exactUserInputMatch: true,
        }),
      ]);
    });
  });

  it('prevents a converged pre-cutoff historical overlap from poisoning post-cutoff turns even when post-cutoff input is already present', () => {
    const cutoff = 10_000;
    withTranscript([
      user('ancient A', 0, 1_000),
      planner('ancient tool in flight', 1, 1_500, true),
      user('ancient B', 2, 2_000),
      planner('ancient B done', 3, 3_000),
      user('post-cutoff turn', 4, 12_000),
      planner('post-cutoff answer', 5, 13_000),
    ], path => {
      const drained = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false,
        sharedServerMode: true,
        sharedTurnOverlapSinceMs: cutoff,
        state: {},
        flushTrailingFinal: true,
      });
      const state = drained.state as AntigravityTranscriptState;
      expect(state.sharedTurnAttributionBlocked).toBeUndefined();
      const split = splitCodexEventsByCutoff(drained.events, cutoff);

      const queue = new CodexBridgeQueue(() => 15_000);
      queue.setLocalTurns(true, cutoff);
      queue.absorb(split.history);
      markShared(queue, 'post-cutoff turn', 12_000);
      queue.ingest(split.live);
      expect(queue.drainEmittable()).toEqual([
        expect.objectContaining({ turnId: 'om_botmux', finalText: 'post-cutoff answer' }),
      ]);
    });
  });

  it('never exempts a pre-cutoff overlap tail crossing cutoff (both full-drain and incremental late reply)', () => {
    const cutoff = 10_000;
    // Case 1: 11s late high-step reply is already present at initial full drain.
    withTranscript([
      user('A', 0, 7_000),
      planner('A running tool', 1, 8_000, true),
      user('B', 2, 9_000),
      planner('A_LATE_HIGH_STEP', 3, 11_000),
    ], path => {
      const drained = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false,
        sharedServerMode: true,
        sharedTurnOverlapSinceMs: cutoff,
        state: {},
        flushTrailingFinal: true,
      });
      const state = drained.state as AntigravityTranscriptState;
      expect(state.sharedTurnAttributionBlocked).toBe(true);
      expect(state.hasOpenTurn).toBeUndefined();
      expect(state.sharedBlockedLastActivityMs).toBe(11_000);
      expect(JSON.stringify(drained.events)).not.toContain('A_LATE_HIGH_STEP');

      const split = splitCodexEventsByCutoff(drained.events, cutoff);
      const recovered = recoverAntigravitySplitOpenInputs(
        split.history,
        split.live,
        state.hasOpenTurn ? state.sourceTurnId : undefined,
        state.sharedTurnAttributionBlocked ? state.sharedBlockedSourceTurnId : undefined,
      );
      const queue = new CodexBridgeQueue(() => 15_000);
      queue.setLocalTurns(true, cutoff);
      queue.absorb(recovered.history);
      queue.ingest([...recovered.recovered, ...split.live]);
      const ready = queue.drainEmittable();
      expect(ready).toEqual([
        expect.objectContaining({
          isLocal: true,
          userText: 'B',
          finalText: '',
          terminalStatus: 'ambiguous',
          terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
        }),
      ]);
      expect(JSON.stringify(ready)).not.toContain('A_LATE_HIGH_STEP');
    });

    // Case 2: attach completes at cutoff=10s (EOF at 9s), then 11s late reply arrives incrementally.
    withTranscript([
      user('A', 0, 7_000),
      planner('A running tool', 1, 8_000, true),
      user('B', 2, 9_000),
    ], path => {
      const initial = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false,
        sharedServerMode: true,
        sharedTurnOverlapSinceMs: cutoff,
        state: {},
        flushTrailingFinal: false,
      });
      const state = initial.state as AntigravityTranscriptState;
      expect(state.sharedTurnAttributionBlocked).toBe(true);
      expect(state.hasOpenTurn).toBeUndefined();
      expect(state.sharedBlockedSettledAtMs).toBeUndefined();

      appendFileSync(path, JSON.stringify(planner('A_LATE_HIGH_STEP', 3, 11_000)) + '\n');
      const incremental = antigravityBridgeSpec.drain(path, initial.newOffset, {
        adoptMode: false,
        sharedServerMode: true,
        state,
        flushTrailingFinal: true,
      });
      expect(incremental.events).toEqual([]);
      expect(JSON.stringify(incremental.events)).not.toContain('A_LATE_HIGH_STEP');
      expect((incremental.state as AntigravityTranscriptState).sharedTurnAttributionBlocked).toBe(true);
    });

    // Case 3: out-of-order historical USER_INPUT (text or empty) and older
    // text-only PLANNER_RESPONSE physically appended after a post-cutoff
    // blocked tool activity must NEVER regress sharedBlockedLastActivityMs
    // below cutoff or allow a later post-cutoff input C to clear the block.
    withTranscript([
      user('A', 0, 7_000),
      planner('A running tool', 1, 8_000, true),
      user('B', 2, 9_000),
      planner('post-cutoff tool activity', 3, 11_000, true),
      user('delayed historical text input', 4, 8_000),
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: 5, created_at: new Date(8_500).toISOString(), content: '' },
      planner('delayed historical text reply', 6, 9_000),
      user('post-cutoff C', 7, 12_000),
      planner('C_OR_OVERLAP_REPLY', 8, 13_000),
    ], path => {
      const drained = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false,
        sharedServerMode: true,
        sharedTurnOverlapSinceMs: cutoff,
        state: {},
        flushTrailingFinal: true,
      });
      const state = drained.state as AntigravityTranscriptState;
      expect(state.sharedTurnAttributionBlocked).toBe(true);
      expect(state.sharedBlockedLastActivityMs).toBe(13_000);
      expect(JSON.stringify(drained.events)).not.toContain('C_OR_OVERLAP_REPLY');
      // Also verify state right before C (after the out-of-order 8s/8.5s/9s
      // records) preserved sharedBlockedLastActivityMs >= 11_000 and did not
      // mark the 9s reply as pre-cutoff settlement.
      withTranscript([
        user('A', 0, 7_000),
        planner('A running tool', 1, 8_000, true),
        user('B', 2, 9_000),
        planner('post-cutoff tool activity', 3, 11_000, true),
        user('delayed historical text input', 4, 8_000),
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: 5, created_at: new Date(8_500).toISOString(), content: '' },
        planner('delayed historical text reply', 6, 9_000),
      ], preCPath => {
        const preC = antigravityBridgeSpec.drain(preCPath, 0, {
          adoptMode: false,
          sharedServerMode: true,
          sharedTurnOverlapSinceMs: cutoff,
          state: {},
          flushTrailingFinal: false,
        });
        const preCState = preC.state as AntigravityTranscriptState;
        expect(preCState.sharedTurnAttributionBlocked).toBe(true);
        expect(preCState.sharedBlockedLastActivityMs).toBe(11_000);
        expect(preCState.sharedBlockedSettledAtMs).toBeUndefined();
      });
    });

    // Case 4: non-blocked turn has 11s post-cutoff foreground tool activity
    // followed physically by a delayed 9s low-step text-only candidate before
    // 12s input B and 13s A's late final. The 9s candidate must NEVER trigger
    // pre-cutoff clean reset and allow 13s to be attributed to B.
    withTranscript([
      user('A', 0, 7_000),
      planner('A post-cutoff foreground tool', 2, 11_000, true),
      planner('A_DELAYED_PRE_CUTOFF_CANDIDATE', 1, 9_000),
      user('B', 3, 12_000),
      planner('A_LATE_FINAL_FOR_A', 4, 13_000),
    ], path => {
      const drained = antigravityBridgeSpec.drain(path, 0, {
        adoptMode: false,
        sharedServerMode: true,
        sharedTurnOverlapSinceMs: cutoff,
        state: {},
        flushTrailingFinal: true,
      });
      const state = drained.state as AntigravityTranscriptState;
      expect(state.sharedTurnAttributionBlocked).toBe(true);
      expect(state.sharedBlockedLastActivityMs).toBe(13_000);
      expect(JSON.stringify(drained.events)).not.toContain('A_LATE_FINAL_FOR_A');

      const split = splitCodexEventsByCutoff(drained.events, cutoff);
      const queue = new CodexBridgeQueue(() => 15_000);
      queue.setLocalTurns(true, cutoff);
      queue.absorb(split.history);
      markShared(queue, 'B', 12_000);
      queue.ingest(split.live);
      const ready = queue.drainEmittable();
      expect(ready).toContainEqual(expect.objectContaining({
        turnId: 'om_botmux',
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
      }));
      expect(JSON.stringify(ready)).not.toContain('A_LATE_FINAL_FOR_A');
    });
  });

  it('retains pending background tasks across overlap, refuses premature idle unlock until completion, and unlocks cleanly after', () => {
    const taskId = 'conv-1/task-42';
    withTranscript([
      user('overlap A with bg task', 0, 6_000),
      bgRunning(taskId, 1, 6_200),
      planner('A waiting narration', 2, 6_500),
      user('overlap B', 3, 7_000),
      planner('ambiguous late answer', 4, 8_000),
    ], path => {
      const drained = drainShared(path);
      let driverState = drained.state as AntigravityTranscriptState | undefined;
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);
      expect(hasAntigravityPendingTasks(driverState)).toBe(true);
      expect(JSON.stringify(drained.events)).not.toContain('ambiguous late answer');
      expect(JSON.stringify(drained.events)).not.toContain('A waiting narration');

      const queue = new CodexBridgeQueue(() => 20_000);
      queue.setLocalTurns(true, 0);
      let offset = drained.newOffset;
      let pendingTail = drained.pendingTail;
      let lastReadKind: 'read' | 'idle' | 'skip' | undefined = drained.readKind;
      let ingestReturn = true;

      const scope: Record<string, unknown> = {
        structuredBridgeIs: (id: string) => id === 'antigravity',
        lastInitConfig: { cliId: 'antigravity', sharedServer: SHARED },
        get structuredBridgeDriverState() { return driverState; },
        set structuredBridgeDriverState(v: AntigravityTranscriptState | undefined) { driverState = v; },
        get codexBridgePendingTail() { return pendingTail; },
        get lastStructuredDrainReadKind() { return lastReadKind; },
        antigravityFooterSubagents: 0,
        codexBridgeQueue: queue,
        codexBridgeIngest: () => {
          if (!ingestReturn) {
            lastReadKind = undefined;
            return false;
          }
          const r = antigravityBridgeSpec.drain(path, offset, {
            adoptMode: false,
            sharedServerMode: true,
            state: driverState ?? {},
            flushTrailingFinal: false,
          });
          offset = r.newOffset;
          pendingTail = r.pendingTail;
          lastReadKind = r.readKind;
          driverState = r.state as AntigravityTranscriptState;
          queue.ingest(r.events);
          return true;
        },
        hasAntigravityPendingTasks,
        clearAntigravitySharedTurnBlock,
        log: () => {},
      };
      const maybeClear = loadWorkerFunction<() => boolean>(
        'maybeClearAntigravitySharedTurnBlockOnProgramStatusIdle',
        scope,
      );

      // 1st authoritative idle while background task is still running: MUST refuse unlock!
      expect(maybeClear()).toBe(false);
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);

      // Task finishes + late overlapped planner writes; still no text leaked!
      appendFileSync(path, [
        bgCompleted(taskId, 5, 9_000),
        planner('late overlap answer after bg done', 6, 9_500),
      ].map(record => JSON.stringify(record) + '\n').join(''));

      // 2nd authoritative idle after completion: drains EOF (discarding late
      // answer) and clears the block cleanly.
      expect(maybeClear()).toBe(true);
      expect(driverState?.sharedTurnAttributionBlocked).toBeUndefined();
      expect(queue.drainEmittable()).toEqual([]);

      // Subsequent fresh turn delivers normally.
      appendFileSync(path, [
        user('fresh turn after bg completion', 7, 11_000),
        planner('fresh answer after idle', 8, 12_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      markShared(queue, 'fresh turn after bg completion', 11_000);
      const recovered = antigravityBridgeSpec.drain(path, offset, {
        adoptMode: false,
        sharedServerMode: true,
        state: driverState ?? {},
        flushTrailingFinal: true,
      });
      queue.ingest(recovered.events);
      expect(queue.drainEmittable()).toEqual([
        expect.objectContaining({
          turnId: 'om_botmux',
          finalText: 'fresh answer after idle',
          exactUserInputMatch: true,
        }),
      ]);
    });
  });

  it('refuses to unlock on program-status idle when ingest is paused/rebind, read is skipped/hold, or tail is incomplete', () => {
    withTranscript([
      user('overlap A', 0, 6_000),
      planner('A running tool', 1, 6_500, true),
      user('overlap B', 2, 7_000),
    ], path => {
      const drained = drainShared(path);
      let driverState = drained.state as AntigravityTranscriptState | undefined;
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);

      const queue = new CodexBridgeQueue(() => 15_000);
      let offset = drained.newOffset;
      let pendingTail = '';
      let lastReadKind: 'read' | 'idle' | 'skip' | undefined = 'read';
      let mode: 'rebind-false' | 'skip-hold' | 'real' = 'rebind-false';

      const scope: Record<string, unknown> = {
        structuredBridgeIs: (id: string) => id === 'antigravity',
        lastInitConfig: { cliId: 'antigravity', sharedServer: SHARED },
        get structuredBridgeDriverState() { return driverState; },
        set structuredBridgeDriverState(v: AntigravityTranscriptState | undefined) { driverState = v; },
        get codexBridgePendingTail() { return pendingTail; },
        get lastStructuredDrainReadKind() { return lastReadKind; },
        antigravityFooterSubagents: 0,
        codexBridgeQueue: queue,
        codexBridgeIngest: () => {
          if (mode === 'rebind-false') {
            lastReadKind = undefined;
            return false;
          }
          if (mode === 'skip-hold') {
            lastReadKind = 'skip';
            return true;
          }
          const r = antigravityBridgeSpec.drain(path, offset, {
            adoptMode: false,
            sharedServerMode: true,
            state: driverState ?? {},
            flushTrailingFinal: false,
          });
          offset = r.newOffset;
          pendingTail = r.pendingTail;
          lastReadKind = r.readKind;
          driverState = r.state as AntigravityTranscriptState;
          return true;
        },
        hasAntigravityPendingTasks,
        clearAntigravitySharedTurnBlock,
        log: () => {},
      };
      const maybeClear = loadWorkerFunction<() => boolean>(
        'maybeClearAntigravitySharedTurnBlockOnProgramStatusIdle',
        scope,
      );

      // 1) codexBridgeIngest() returns false (e.g., pending rebind / baseline not done)
      mode = 'rebind-false';
      expect(maybeClear()).toBe(false);
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);

      // 2) drain returned readKind='skip' (hold / unreadable transcript)
      mode = 'skip-hold';
      expect(maybeClear()).toBe(false);
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);

      // 3) real drain encounters a torn incomplete JSONL tail at EOF
      mode = 'real';
      appendFileSync(path, '{"type":"PLANNER_RESPONSE","content":"half-written');
      expect(maybeClear()).toBe(false);
      expect(pendingTail.length).toBeGreaterThan(0);
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);

      // Completing the line allows clean EOF drain (discarding the late answer) and unlock.
      appendFileSync(path, '"}\n');
      expect(maybeClear()).toBe(true);
      expect(driverState?.sharedTurnAttributionBlocked).toBeUndefined();
    });
  });

  it('retains pending background tasks across standalone ERROR_MESSAGE and ERROR while blocked until completion', () => {
    for (const errorType of ['ERROR_MESSAGE', 'ERROR'] as const) {
      const taskId = `conv-err/task-${errorType}`;
      withTranscript([
        user('overlap A with bg task', 0, 6_000),
        bgRunning(taskId, 1, 6_200),
        user('overlap B', 2, 7_000),
        errorMessage(errorType, 3, 7_500),
      ], path => {
        const drained = drainShared(path);
        let driverState = drained.state as AntigravityTranscriptState | undefined;
        expect(driverState?.sharedTurnAttributionBlocked).toBe(true);
        expect(hasAntigravityPendingTasks(driverState)).toBe(true);
        expect(driverState?.pendingTaskIds).toContain(taskId);
        expect(driverState?.taskRuns?.some(run => run.taskId === taskId)).toBe(true);

        const queue = new CodexBridgeQueue(() => 20_000);
        queue.setLocalTurns(true, 0);
        let offset = drained.newOffset;
        let pendingTail = drained.pendingTail;
        let lastReadKind: 'read' | 'idle' | 'skip' | undefined = drained.readKind;

        const scope: Record<string, unknown> = {
          structuredBridgeIs: (id: string) => id === 'antigravity',
          lastInitConfig: { cliId: 'antigravity', sharedServer: SHARED },
          get structuredBridgeDriverState() { return driverState; },
          set structuredBridgeDriverState(v: AntigravityTranscriptState | undefined) { driverState = v; },
          get codexBridgePendingTail() { return pendingTail; },
          get lastStructuredDrainReadKind() { return lastReadKind; },
          antigravityFooterSubagents: 0,
          codexBridgeQueue: queue,
          codexBridgeIngest: () => {
            const r = antigravityBridgeSpec.drain(path, offset, {
              adoptMode: false,
              sharedServerMode: true,
              state: driverState ?? {},
              flushTrailingFinal: false,
            });
            offset = r.newOffset;
            pendingTail = r.pendingTail;
            lastReadKind = r.readKind;
            driverState = r.state as AntigravityTranscriptState;
            queue.ingest(r.events);
            return true;
          },
          hasAntigravityPendingTasks,
          clearAntigravitySharedTurnBlock,
          log: () => {},
        };
        const maybeClear = loadWorkerFunction<() => boolean>(
          'maybeClearAntigravitySharedTurnBlockOnProgramStatusIdle',
          scope,
        );

        // Standalone ERROR_MESSAGE / ERROR must NOT clear pendingTaskIds; idle unlock MUST refuse.
        expect(maybeClear()).toBe(false);
        expect(driverState?.sharedTurnAttributionBlocked).toBe(true);

        // Once the task completes, authoritative idle unlocks cleanly.
        appendFileSync(path, JSON.stringify(bgCompleted(taskId, 4, 9_000)) + '\n');
        expect(maybeClear()).toBe(true);
        expect(driverState?.sharedTurnAttributionBlocked).toBeUndefined();

        // Next fresh turn delivers cleanly.
        appendFileSync(path, [
          user(`fresh after ${errorType}`, 5, 11_000),
          planner(`answer after ${errorType}`, 6, 12_000),
        ].map(record => JSON.stringify(record) + '\n').join(''));
        markShared(queue, `fresh after ${errorType}`, 11_000);
        const recovered = antigravityBridgeSpec.drain(path, offset, {
          adoptMode: false,
          sharedServerMode: true,
          state: driverState ?? {},
          flushTrailingFinal: true,
        });
        queue.ingest(recovered.events);
        expect(queue.drainEmittable()).toEqual([
          expect.objectContaining({
            turnId: 'om_botmux',
            finalText: `answer after ${errorType}`,
            exactUserInputMatch: true,
          }),
        ]);
      });
    }
  });

  it('retains pending subagents across overlap and standalone ERROR_MESSAGE until subagent completion', () => {
    const subId = 'subagent-conv-99';
    withTranscript([
      user('overlap A launches subagent', 0, 6_000),
      subagentCreated(subId, 1, 6_200),
      user('overlap B', 2, 7_000),
      errorMessage('ERROR_MESSAGE', 3, 7_500),
    ], path => {
      const drained = drainShared(path);
      let driverState = drained.state as AntigravityTranscriptState | undefined;
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);
      expect(driverState?.pendingSubagentIds).toEqual([subId]);

      const queue = new CodexBridgeQueue(() => 20_000);
      queue.setLocalTurns(true, 0);
      let offset = drained.newOffset;
      let pendingTail = drained.pendingTail;
      let lastReadKind: 'read' | 'idle' | 'skip' | undefined = drained.readKind;

      const scope: Record<string, unknown> = {
        structuredBridgeIs: (id: string) => id === 'antigravity',
        lastInitConfig: { cliId: 'antigravity', sharedServer: SHARED },
        get structuredBridgeDriverState() { return driverState; },
        set structuredBridgeDriverState(v: AntigravityTranscriptState | undefined) { driverState = v; },
        get codexBridgePendingTail() { return pendingTail; },
        get lastStructuredDrainReadKind() { return lastReadKind; },
        antigravityFooterSubagents: 0,
        codexBridgeQueue: queue,
        codexBridgeIngest: () => {
          const r = antigravityBridgeSpec.drain(path, offset, {
            adoptMode: false,
            sharedServerMode: true,
            state: driverState ?? {},
            flushTrailingFinal: false,
          });
          offset = r.newOffset;
          pendingTail = r.pendingTail;
          lastReadKind = r.readKind;
          driverState = r.state as AntigravityTranscriptState;
          queue.ingest(r.events);
          return true;
        },
        hasAntigravityPendingTasks,
        clearAntigravitySharedTurnBlock,
        log: () => {},
      };
      const maybeClear = loadWorkerFunction<() => boolean>(
        'maybeClearAntigravitySharedTurnBlockOnProgramStatusIdle',
        scope,
      );

      // Subagent still running: refuse idle unlock.
      expect(maybeClear()).toBe(false);
      expect(driverState?.sharedTurnAttributionBlocked).toBe(true);

      // Subagent completes: idle unlocks cleanly.
      appendFileSync(path, JSON.stringify(subagentCompleted(subId, 4, 9_000)) + '\n');
      expect(maybeClear()).toBe(true);
      expect(driverState?.sharedTurnAttributionBlocked).toBeUndefined();

      // Next fresh turn delivers cleanly.
      appendFileSync(path, [
        user('fresh after subagent', 5, 11_000),
        planner('answer after subagent', 6, 12_000),
      ].map(record => JSON.stringify(record) + '\n').join(''));
      markShared(queue, 'fresh after subagent', 11_000);
      const recovered = antigravityBridgeSpec.drain(path, offset, {
        adoptMode: false,
        sharedServerMode: true,
        state: driverState ?? {},
        flushTrailingFinal: true,
      });
      queue.ingest(recovered.events);
      expect(queue.drainEmittable()).toEqual([
        expect.objectContaining({
          turnId: 'om_botmux',
          finalText: 'answer after subagent',
          exactUserInputMatch: true,
        }),
      ]);
    });
  });

  it('interpolates the actual CLI display name in unrecovered terminal failure warnings (zh/en)', () => {
    const zh = tr('worker.claude_terminal_failure_unrecovered', {
      cliName: 'Antigravity',
      errorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
    }, 'zh');
    const en = tr('worker.claude_terminal_failure_unrecovered', {
      cliName: 'Antigravity',
      errorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
    }, 'en');
    expect(zh).toContain('Antigravity');
    expect(zh).not.toContain('Claude');
    expect(en).toContain('Antigravity');
    expect(en).not.toContain('Claude');
  });
});
