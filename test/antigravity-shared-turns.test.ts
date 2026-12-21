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
import { ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE, type AntigravityTranscriptState } from '../src/services/antigravity-transcript.js';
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

  it('surfaces only a stable ambiguous terminal for an open tail with unprovable history', () => {
    withTranscript([
      user('already completed history', 0, 0),
      planner('old answer', 1, 1_000),
      user('open external turn', 2, 2_000),
      planner('post-attach answer', 3, 10_000),
    ], path => {
      const drained = drainShared(path);
      const state = drained.state as AntigravityTranscriptState;
      const split = splitCodexEventsByCutoff(drained.events, 5_000);
      const recovered = recoverAntigravitySplitOpenInputs(
        split.history, split.live, undefined,
        state.sharedTurnAttributionBlocked ? state.sharedBlockedSourceTurnId : undefined,
      );
      expect(recovered.recovered).toEqual([
        expect.objectContaining({ kind: 'user', text: 'open external turn' }),
        expect.objectContaining({ kind: 'turn_aborted', terminalStatus: 'ambiguous', terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE }),
      ]);
      const queue = new CodexBridgeQueue(() => 11_000);
      queue.setLocalTurns(true, Math.min(...recovered.recovered.map(event => event.timestampMs)));
      queue.absorb(recovered.history);
      queue.ingest([...recovered.recovered, ...split.live]);
      const ready = queue.drainEmittable();
      expect(ready).toEqual([
        expect.objectContaining({ isLocal: true, finalText: '', terminalStatus: 'ambiguous', terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE }),
      ]);
      expect(JSON.stringify(ready)).not.toContain('post-attach answer');
      expect(JSON.stringify(ready)).not.toContain('old answer');
    });
  });
});
