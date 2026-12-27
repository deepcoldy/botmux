/**
 * Tests for the adopt-bridge attribution state machine.
 *
 * These cover the cases Codex flagged in v3 review:
 *   - back-to-back Lark messages (no idle between) must not lose msg1's
 *     output by being overwritten when msg2 arrives
 *   - assistant uuids produced by a local in-flight turn must NOT bleed
 *     into a freshly-queued Lark turn
 *   - assistant text appearing before any pending turn (history) must NOT
 *     be replayed
 *   - re-ingestion (fs.watch + poll race) must be idempotent
 *   - drainEmittable holds back started turns that have no assistant text
 *     yet (e.g. Claude is still in tool-use mid-turn)
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  BridgeTurnQueue,
  CLI_QUEUE_HOLD_MAX_MS,
  MAX_CLI_QUEUE_MIRROR,
  MAX_PENDING_CRON_CREATES,
  MAX_SCHEDULED_TASK_ANCHORS,
  MAX_SEEN_EVENT_KEYS,
  PROVISIONAL_EXIT_WATCH_MS,
  WRITE_IN_FLIGHT_HOLD_MAX_MS,
  evaluatePendingTurnExpiry,
  isHeldInCliQueue,
  isHeldPendingMark,
  makeFingerprint,
  isTruncatedMatch,
  normaliseForFingerprint,
  takeAbsorbedReplyCandidates,
  type BridgePendingTurn,
} from '../src/services/bridge-turn-queue.js';
import { shouldSuppressBridgeEmit, type BridgeSendMarker } from '../src/services/bridge-fallback-gate.js';
import type { AbsorbedReplyCollector, TranscriptEvent } from '../src/services/claude-transcript.js';
import { normaliseTranscriptFingerprintCandidateSet } from '../src/services/claude-transcript.js';
import { sanitizeClaudeInput } from '../src/adapters/cli/claude-code.js';

function user(uuid: string, content: string = `<input ${uuid}>`, timestamp?: string): TranscriptEvent {
  return { type: 'user', uuid, timestamp, message: { role: 'user', content } };
}
function assistant(uuid: string, text: string, sidechain = false): TranscriptEvent {
  const ev: TranscriptEvent = {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
  if (sidechain) (ev as any).isSidechain = true;
  return ev;
}
function assistantToolUse(uuid: string): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read' }] as any },
  };
}
/** Model the extra soft-newline backslash Ink leaves before every line break
 * when its paste-burst heuristic fires. Existing backslashes are preserved. */
function withSoftNewlineResidue(content: string): string {
  return content.replace(/\r?\n/g, lineBreak => `\\${lineBreak}`);
}
function toolResult(uuid: string): TranscriptEvent {
  return {
    type: 'user',
    uuid,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] as any },
  };
}

describe('BridgeTurnQueue peer reports', () => {
  const prompt = 'Inspect the current request';
  const peer = (uuid: string): TranscriptEvent => ({
    type: 'attachment',
    uuid,
    attachment: {
      type: 'queued_command',
      commandMode: 'prompt',
      prompt: '<agent-message from="worker">Partial result</agent-message>',
      ...{ isMeta: true, origin: { kind: 'peer', from: 'worker', senderTaskId: 'agent-1' } },
    },
  });
  const start = () => {
    const queue = new BridgeTurnQueue();
    queue.mark('om_original', makeFingerprint(prompt), Date.now(), prompt);
    queue.ingest([user('request-user', prompt), assistantToolUse('request-tool')]);
    return queue;
  };

  it('keeps the original request open while its tool awaits a result', () => {
    const queue = start();
    const original = queue.peek()[0];
    queue.ingest([peer('peer-1')]);
    expect(queue.openLiveNonLocalTurn()).toBe(original);
    expect(original.terminalObserved).not.toBe(true);
    expect(queue.peek()).toEqual([original]);
    expect(queue.getOpenTurnEvidence(original).unmatchedToolUseCount).toBe(1);
    expect(queue.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
  });

  it('keeps the original request open while it awaits the post-tool assistant', () => {
    const queue = start();
    const original = queue.peek()[0];
    queue.ingest([toolResult('result'), peer('peer-after-result')]);
    expect(queue.openLiveNonLocalTurn()).toBe(original);
    expect(original.terminalObserved).not.toBe(true);
    expect(queue.getOpenTurnEvidence(original).awaitingPostToolAssistant).toBe(true);
    expect(queue.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
  });

  it('attributes the eventual answer to the original request after repeated peer reports', () => {
    const queue = start();
    const report = peer('peer-1');
    queue.ingest([report, peer('peer-2'), report, toolResult('result')]);
    expect(queue.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    const final = assistant('request-final', 'The request is complete');
    final.message!.stop_reason = 'end_turn';
    queue.ingest([final, { type: 'system', subtype: 'turn_duration', uuid: 'request-duration' }]);
    const emitted = queue.drainEmittable({ explicitTerminalOnly: true });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].turnId).toBe('om_original');
    expect(emitted[0].assistantUuids).toEqual(['request-final']);
    expect(emitted[0].isLocal).not.toBe(true);
  });

  it('still starts a separately submitted human follow-up after a peer report', () => {
    const queue = start();
    const original = queue.peek()[0];
    queue.ingest([peer('peer-1')]);
    const followUp = 'Also inspect the next request';
    queue.mark('om_follow_up', makeFingerprint(followUp), Date.now(), followUp);
    queue.ingest([{
      type: 'attachment', uuid: 'human-follow-up',
      attachment: {
        type: 'queued_command', commandMode: 'prompt', prompt: followUp,
        ...{ origin: { kind: 'human' }, isMeta: true },
      },
    }]);
    expect(original.terminalObserved).toBe(true);
    expect(queue.peek().find(turn => turn.turnId === 'om_follow_up')).toMatchObject({ started: true });
  });

  it('continues to honor an explicit user interruption after an internal report', () => {
    const queue = start();
    const original = queue.peek()[0];
    queue.ingest([peer('peer-1'), user('interruption', '[Request interrupted by user]')]);
    expect(original.terminalOutcome).toMatchObject({ status: 'cancelled', errorCode: 'user_interrupted' });
  });
});
/** Claude Code built-in CronCreate fire record: isMeta user event with
 *  turnOrigin:"scheduled", exactly as written to the transcript. */
function scheduledFire(uuid: string, opts: { fireId?: string; content?: string; taskId?: string } = {}): TranscriptEvent {
  const ev: TranscriptEvent = {
    type: 'user',
    uuid,
    isMeta: true,
    turnOrigin: 'scheduled',
    scheduledTaskId: opts.taskId ?? 'task-1',
    scheduledFireId: opts.fireId ?? `fire-${uuid}`,
    message: { role: 'user', content: opts.content ?? `<scheduled fire ${uuid}>` },
  };
  return ev;
}
/** Assistant tool_use block calling the built-in CronCreate. */
function cronCreateCall(blockId: string): TranscriptEvent {
  return {
    type: 'assistant',
    uuid: `caller-${blockId}`,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: blockId, name: 'CronCreate', input: { cron: '7,37 * * * *' } }] as any,
    },
  };
}
/** User tool_result ack carrying the scheduled task id, as Claude writes it.
 *  Note the REAL noun differs by kind: recurring prints "… recurring job",
 *  one-shot prints "… one-shot TASK" (verified on Claude Code 2.1.276/2.1.284). */
function cronCreateAck(blockId: string, taskId: string, kind: 'recurring' | 'oneshot' = 'recurring'): TranscriptEvent {
  const phrase = kind === 'recurring' ? 'recurring job' : 'one-shot task';
  return {
    type: 'user',
    uuid: `ack-${taskId}`,
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: blockId,
        content: `Scheduled ${phrase} ${taskId} (7,37 * * * *). Use CronDelete to cancel sooner.`,
      }] as any,
    },
  };
}

describe('BridgeTurnQueue', () => {
  it('drops historical assistant events absorbed at attach', () => {
    const q = new BridgeTurnQueue();
    q.absorb([assistant('hist-a', 'old reply')]);
    q.mark('t1');
    // ingest must not re-attribute historical uuids
    q.ingest([assistant('hist-a', 'old reply')]);
    expect(q.peek()[0].started).toBe(false);
    expect(q.peek()[0].assistantUuids).toEqual([]);
  });

  it('attaches one user + assistant to the pending Lark turn', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([user('u1'), assistant('a1', 'reply')]);
    const ready = q.drainEmittable();
    expect(ready.length).toBe(1);
    expect(ready[0].turnId).toBe('t1');
    expect(ready[0].assistantUuids).toEqual(['a1']);
    expect(q.size()).toBe(0);
  });

  it('does not attribute a rate_limit API-error record as the turn reply', () => {
    // The rate_limit record is type:"assistant" with a human text block, but
    // the worker surfaces it as a `limited` state; it must NOT become the
    // turn's assistantUuids (that would forward the raw error line to Lark).
    const q = new BridgeTurnQueue();
    q.mark('t1');
    const rateErr: TranscriptEvent = {
      type: 'assistant',
      uuid: 'rl1',
      isApiErrorMessage: true,
      error: 'rate_limit',
      apiErrorStatus: 429,
      message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 10:40pm" }], stop_reason: 'stop_sequence' },
    };
    q.ingest([user('u1'), rateErr]);
    // Turn started (user matched) but collected no real reply → held back,
    // not emitted with the error text.
    expect(q.peek()[0]?.assistantUuids ?? []).toEqual([]);
    expect(q.drainEmittable()).toEqual([]);
  });

  it('keeps 429 on the limited path when turn_duration follows it', () => {
    const q = new BridgeTurnQueue();
    q.mark('om_limited');
    q.ingest([
      user('u-limit'),
      {
        type: 'assistant',
        uuid: 'rl-duration',
        isApiErrorMessage: true,
        error: 'rate_limit',
        apiErrorStatus: 429,
        message: { role: 'assistant', content: [], stop_reason: 'stop_sequence' },
      },
      { type: 'system', subtype: 'turn_duration', uuid: 'duration-limit' },
    ]);

    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([
      expect.objectContaining({
        turnId: 'om_limited',
        rateLimited: true,
      }),
    ]);
    expect(q.peek()).toEqual([]);
  });

  it('records a structured retryable failure without treating its error text as an answer', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    const srvErr: TranscriptEvent = {
      type: 'assistant',
      uuid: 'se1',
      isApiErrorMessage: true,
      error: 'server_error',
      message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 500 internal server error' }], stop_reason: 'stop_sequence' },
    };
    q.ingest([user('u1'), srvErr]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready.length).toBe(1);
    expect(ready[0].assistantUuids).toEqual([]);
    expect(ready[0].terminalOutcome).toEqual({
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
  });

  it('stamps a failure with the last request the provider answered before it, even from an earlier turn', () => {
    const q = new BridgeTurnQueue();
    const reply = (uuid: string, timestamp: string, extra: Partial<TranscriptEvent> = {}): TranscriptEvent => ({
      type: 'assistant', uuid, timestamp,
      message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: `reply ${uuid}` }], stop_reason: 'end_turn' },
      ...extra,
    });
    const apiError = (uuid: string, timestamp: string, text: string): TranscriptEvent => ({
      type: 'assistant', uuid, timestamp, isApiErrorMessage: true, error: 'server_error', apiErrorStatus: 503,
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }], stop_reason: 'stop_sequence' },
    });
    q.mark('t1');
    q.ingest([user('u1', 'first'), reply('a1', '2026-11-13T11:07:58.000Z'),
      { type: 'system', subtype: 'turn_duration', uuid: 'd1' }]);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toHaveLength(1);
    q.mark('t2');
    q.ingest([
      user('u2', 'second'),
      // Neither a sub-agent's reply nor a no-model placeholder is an answer
      // from the main conversation's provider.
      reply('side', '2026-11-13T11:08:05.000Z', { isSidechain: true } as Partial<TranscriptEvent>),
      apiError('e2', '2026-11-13T11:08:18.238Z',
        'API Error: 503 no eligible upstream account; the earliest account is expected to be available at 2026-11-13T11:10:16Z.'),
    ]);
    const [failed] = q.drainEmittable({ explicitTerminalOnly: true });
    expect(failed.turnId).toBe('t2');
    expect(failed.terminalOutcome).toEqual({
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
      retryAtMs: Date.parse('2026-11-13T11:10:16Z'),
    });
    expect(failed.terminalProviderLastSuccessAtMs).toBe(Date.parse('2026-11-13T11:07:58.000Z'));
  });

  it('keeps the newest answer when older history is read again, and does not count a no-model placeholder', () => {
    const q = new BridgeTurnQueue();
    const record = (uuid: string, timestamp: string, model: string, text: string): TranscriptEvent => ({
      type: 'assistant', uuid, timestamp,
      message: { role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'stop_sequence' },
    });
    q.mark('t1');
    q.ingest([user('u1', 'first'),
      record('a-new', '2026-11-13T11:07:58.000Z', 'claude-x', 'answer'),
      { type: 'system', subtype: 'turn_duration', uuid: 'd1' }]);
    q.drainEmittable({ explicitTerminalOnly: true });
    q.mark('t2');
    q.ingest([
      user('u2', 'second'),
      // A replayed record from before (journal restore / rotation) is older.
      record('a-old', '2026-11-13T10:00:00.000Z', 'claude-x', 'old answer'),
      // Claude Code's placeholder written without calling the model.
      record('a-syn', '2026-11-13T11:08:10.000Z', '<synthetic>', 'No response requested.'),
      {
        type: 'assistant', uuid: 'e2', timestamp: '2026-11-13T11:08:18.238Z', isApiErrorMessage: true, error: 'server_error',
        message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 503' }], stop_reason: 'stop_sequence' },
      },
      { type: 'system', subtype: 'turn_duration', uuid: 'd2' },
    ]);
    const [failed] = q.drainEmittable({ explicitTerminalOnly: true });
    expect(failed.terminalOutcome?.status).toBe('failed');
    expect(failed.terminalProviderLastSuccessAtMs).toBe(Date.parse('2026-11-13T11:07:58.000Z'));
  });

  it('leaves the last success unknown when no reply was read since the queue started', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([user('u1'), {
      type: 'assistant', uuid: 'e1', timestamp: '2026-11-13T11:08:18.238Z', isApiErrorMessage: true, error: 'server_error',
      message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 500' }], stop_reason: 'stop_sequence' },
    }]);
    const [failed] = q.drainEmittable({ explicitTerminalOnly: true });
    expect(failed.terminalOutcome?.status).toBe('failed');
    expect(failed.terminalProviderLastSuccessAtMs).toBeUndefined();
  });

  it('preserves an unexpected EOF failure when turn_duration closes the boundary', () => {
    const q = new BridgeTurnQueue();
    q.mark('om_original');
    const eof: TranscriptEvent = {
      type: 'assistant',
      uuid: 'fixture-error',
      isApiErrorMessage: true,
      error: 'unknown',
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'API Error: provider disconnected: unexpected EOF' }],
      },
    };
    const duration: TranscriptEvent = {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'fixture-duration',
    };

    q.ingest([user('u1'), eof, duration]);

    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([
      expect.objectContaining({
        turnId: 'om_original',
        assistantUuids: [],
        terminalOutcome: {
          status: 'failed',
          errorCode: 'provider_unexpected_eof',
          retryable: true,
        },
      }),
    ]);
  });

  it('treats a bare turn_duration boundary as completed like next-turn-start', () => {
    const q = new BridgeTurnQueue();
    q.mark('om_boundary_only');
    q.ingest([
      user('u-boundary'),
      { type: 'system', subtype: 'turn_duration', uuid: 'duration-only' },
    ]);

    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([
      expect.objectContaining({
        turnId: 'om_boundary_only',
        terminalOutcome: { status: 'completed' },
      }),
    ]);
  });

  it('keeps visible text when stop_reason is null and turn_duration closes the turn', () => {
    const q = new BridgeTurnQueue();
    q.mark('om_null_reason');
    q.ingest([
      user('u-null-reason'),
      {
        type: 'assistant',
        uuid: 'a-null-reason',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Visible successful answer' }],
          stop_reason: null,
        },
      },
      {
        type: 'system',
        subtype: 'stop_hook_summary',
        uuid: 'stop-hook-null-reason',
        preventedContinuation: false,
      } as TranscriptEvent,
      { type: 'system', subtype: 'turn_duration', uuid: 'duration-null-reason' },
    ]);

    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([
      expect.objectContaining({
        turnId: 'om_null_reason',
        assistantUuids: ['a-null-reason'],
        terminalOutcome: { status: 'completed' },
      }),
    ]);
  });

  it('back-to-back Lark messages without idle: each turn keeps its own uuids', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    // Claude wrote user1 + assistant1 already, but no idle yet
    q.ingest([user('u1'), assistant('a1', 'first reply')]);
    // Second Lark message arrives BEFORE drain
    q.mark('t2');
    // Claude continues: writes user2 then assistant2
    q.ingest([user('u2'), assistant('a2', 'second reply')]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t1', 't2']);
    expect(ready[0].assistantUuids).toEqual(['a1']);
    expect(ready[1].assistantUuids).toEqual(['a2']);
  });

  it('local-terminal turn before any Lark message: emitted as isLocal turn (not dropped)', () => {
    const q = new BridgeTurnQueue();
    // Local user types in the original pane — no pending turn yet
    q.ingest([user('local-u1'), assistant('local-a1', 'local reply')]);
    // Then a Lark message arrives
    q.mark('t1');
    q.ingest([user('u1'), assistant('a1', 'lark reply')]);
    const ready = q.drainEmittable();
    // Both turns emit, in chronological order — local first, Lark second.
    expect(ready.length).toBe(2);
    expect(ready[0].isLocal).toBe(true);
    expect(ready[0].userUuid).toBe('local-u1');
    expect(ready[0].assistantUuids).toEqual(['local-a1']);
    expect(ready[1].turnId).toBe('t1');
    expect(ready[1].isLocal).toBeFalsy();
    expect(ready[1].assistantUuids).toEqual(['a1']);
  });

  it('local turn between two Lark turns: local emits separately, neither Lark turn is polluted', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([user('u1'), assistant('a1', 'lark1')]);
    // After t1 is started+collected but not yet emitted, local user types
    q.ingest([user('local-u'), assistant('local-a', 'local reply')]);
    // Now Lark sends another
    q.mark('t2');
    q.ingest([user('u2'), assistant('a2', 'lark2')]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t1', `local-local-u`, 't2']);
    // Lark turn 1 keeps only its own uuid
    expect(ready[0].assistantUuids).toEqual(['a1']);
    expect(ready[0].isLocal).toBeFalsy();
    // Local turn carries its own user/assistant uuids
    expect(ready[1].isLocal).toBe(true);
    expect(ready[1].userUuid).toBe('local-u');
    expect(ready[1].assistantUuids).toEqual(['local-a']);
    // Lark turn 2 keeps only its own uuid — local-a does NOT bleed in
    expect(ready[2].assistantUuids).toEqual(['a2']);
    expect(ready[2].isLocal).toBeFalsy();
  });

  it('direct-submit live evidence is stamped only by an explicitly live ingest batch', () => {
    const observed: BridgePendingTurn[] = [];
    const q = new BridgeTurnQueue(turn => observed.push(turn));
    q.ingest([user('history-local')]);
    q.ingest([user('live-local')], undefined, undefined, undefined, undefined, undefined, { directSubmitLive: true });
    expect(observed.map(turn => turn.directSubmitLive)).toEqual([undefined, true]);
  });

  it('idempotent ingest: replaying same events does not double-attribute', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    const events = [user('u1'), assistant('a1', 'reply')];
    q.ingest(events);
    q.ingest(events);  // fs.watch + poll race
    q.ingest(events);
    const ready = q.drainEmittable();
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });

  it('drainEmittable holds back a started turn with no assistant text yet', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    // Claude saw the user message but is still in tool-use phase, no
    // assistant text uuid yet.
    q.ingest([user('u1')]);
    expect(q.drainEmittable()).toEqual([]);
    // text arrives later
    q.ingest([assistant('a1', 'finally')]);
    const ready = q.drainEmittable();
    expect(ready.length).toBe(1);
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });

  it('releases an empty turn only when the caller supplies a reliable terminal boundary', () => {
    const q = new BridgeTurnQueue();
    q.mark('delivery-key', undefined, 100, undefined, 3);
    q.ingest([user('u-empty')]);

    expect(q.drainEmittable()).toEqual([]);
    expect(q.drainEmittable({ terminalBoundary: true })).toMatchObject([
      { turnId: 'delivery-key', dispatchAttempt: 3, assistantUuids: [] },
    ]);
  });

  it('does not let a stale submit-failure attempt delete a retry with the same turnId', () => {
    const q = new BridgeTurnQueue();
    q.mark('delivery-key', makeFingerprint('durable prompt'), 100, 'durable prompt', 1);
    q.mark('delivery-key', makeFingerprint('durable prompt'), 200, 'durable prompt', 2);

    expect(q.dropPendingTurn('delivery-key', 1)).toEqual(
      expect.objectContaining({ turnId: 'delivery-key', dispatchAttempt: 1 }),
    );
    expect(q.peek()).toEqual([
      expect.objectContaining({ turnId: 'delivery-key', dispatchAttempt: 2 }),
    ]);

    // A second callback from attempt 1 is stale. It must not fall back to
    // turnId-only matching and retire the live retry mark.
    expect(q.dropPendingTurn('delivery-key', 1)).toBeNull();
    expect(q.peek()).toEqual([
      expect.objectContaining({ turnId: 'delivery-key', dispatchAttempt: 2 }),
    ]);

    q.ingest([
      user('u-retry', 'durable prompt'),
      assistant('a-retry', 'retry answer'),
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 'delivery-key',
        dispatchAttempt: 2,
        assistantUuids: ['a-retry'],
      }),
    ]);
  });

  it('tool-result user events do not break collection for the current turn', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([
      user('u1', 'please inspect the repo'),
      assistantToolUse('a-tool'),
      toolResult('u-tool-result'),
    ]);
    expect(q.drainEmittable()).toEqual([]);

    q.ingest([assistant('a-final', 'done')]);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].assistantUuids).toEqual(['a-final']);
  });

  it('synthesises a headless local turn when assistant text arrives without any preceding user event (daemon restart mid-stream)', () => {
    // Reproduces: daemon restart cut off an in-flight model stream. Baseline
    // absorbs the original user event and any assistant text written before
    // the restart cutoff; subsequent assistant events arrive with no
    // `collecting`. Without headless synthesis they're dropped silently and
    // the user never sees the rest of the reply in Lark.
    const q = new BridgeTurnQueue();
    // Baseline absorbs pre-restart events as history. Note: bridgeAbsorbBaseline
    // calls absorb(), which only adds uuids to the seen set — collecting stays null.
    q.absorb([user('absorbed-u', 'pre-restart input'), assistant('absorbed-a', 'partial reply')]);
    // Post-restart: model continues streaming new assistant text.
    q.ingest([assistant('continued', 'rest of the reply')]);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].isLocal).toBe(true);
    expect(ready[0].userUuid).toBeUndefined();
    expect(ready[0].assistantUuids).toEqual(['continued']);
  });

  it('subsequent assistant events keep collecting on the headless turn until the next user event', () => {
    const q = new BridgeTurnQueue();
    q.ingest([
      assistant('a1', 'chunk one'),
      assistant('a2', 'chunk two'),
      assistant('a3', 'chunk three'),
    ]);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].isLocal).toBe(true);
    expect(ready[0].userUuid).toBeUndefined();
    expect(ready[0].assistantUuids).toEqual(['a1', 'a2', 'a3']);
  });

  it('a turn read in the same batch after another turn\'s duration marker stays its own turn', () => {
    // A rotation switch replays every turn the bridge did not read at once:
    // two background-task wake-ups, then one after a Lark turn.
    const notification = (uuid: string) => user(uuid, `<task-notification>\n<task-id>${uuid}</task-id>\n</task-notification>`);
    const done = (uuid: string): TranscriptEvent => ({ type: 'system', subtype: 'turn_duration', uuid } as TranscriptEvent);
    const q = new BridgeTurnQueue();
    q.mark('t1', makeFingerprint('lark question'));
    q.ingest([
      notification('n1'), assistant('a1', 'first wake-up reply'), done('d1'),
      notification('n2'), assistant('a2', 'second wake-up reply'), done('d2'),
      user('u1', 'lark question'), assistant('a3', 'lark answer'), done('d3'),
      notification('n3'), assistant('a4', 'third wake-up reply'), done('d4'),
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready.map(turn => [turn.isLocal === true, turn.assistantUuids])).toEqual([
      [true, ['a1']], [true, ['a2']], [false, ['a3']], [true, ['a4']],
    ]);
  });

  it('headless local turn does not block a Lark turn that arrives next', () => {
    const q = new BridgeTurnQueue();
    // In-flight assistant text after a daemon restart — synthesises a headless turn.
    q.ingest([assistant('headless-a', 'continuation')]);
    // User then sends a new Lark message normally.
    q.mark('t1');
    q.ingest([user('u1', 'new question'), assistant('a1', 'fresh answer')]);
    const ready = q.drainEmittable();
    // Both emit, headless first (chronologically older).
    expect(ready).toHaveLength(2);
    expect(ready[0].isLocal).toBe(true);
    expect(ready[0].userUuid).toBeUndefined();
    expect(ready[0].assistantUuids).toEqual(['headless-a']);
    expect(ready[1].turnId).toBe('t1');
    expect(ready[1].assistantUuids).toEqual(['a1']);
  });

  it('drops a started Lark turn that produced no assistant text when a new Lark turn arrives', () => {
    // Reproduces the post-/clear silence pattern: user sends "good", model
    // emits ZERO assistant events (no tool_use, no thinking, no text), then
    // the user sends "what ???". Without dropping the silent turn, its empty
    // assistantUuids head-of-line blocks every later turn's emit.
    //
    // Safe because Claude can only read a NEW user input from the PTY after
    // it finishes the previous turn — so a meaningful user event arriving in
    // the transcript means the model has moved on, regardless of whether
    // the previous turn was Lark or local.
    const q = new BridgeTurnQueue();
    q.mark('t1', makeFingerprint('good'));
    q.ingest([user('u1', 'good')]);  // matched, started, but model went silent
    expect(q.peek()[0].turnId).toBe('t1');
    expect(q.peek()[0].started).toBe(true);
    expect(q.peek()[0].assistantUuids).toEqual([]);

    // Second Lark message arrives; model responds normally.
    q.mark('t2', makeFingerprint('what ???'));
    q.ingest([user('u2', 'what ???'), assistant('a2', 'clarify?')]);

    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t2']);
    expect(ready[0].assistantUuids).toEqual(['a2']);
    expect(q.size()).toBe(0);
  });

  it('drainEmittable holds back an unstarted turn (Claude has not consumed it)', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    expect(q.drainEmittable()).toEqual([]);
    expect(q.size()).toBe(1);
  });

  it('multiple text blocks in one turn: collects all assistant uuids in order', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([
      user('u1'),
      assistant('a1-text', 'thinking...'),
      assistant('a1-tool-result', '(tool result)'),
      assistant('a1-final', 'final answer'),
    ]);
    const ready = q.drainEmittable();
    expect(ready[0].assistantUuids).toEqual(['a1-text', 'a1-tool-result', 'a1-final']);
  });

  it('drops sidechain (sub-agent) assistant events', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([
      user('u1'),
      assistant('sub-1', 'sub-agent chatter', /* sidechain */ true),
      assistant('a1', 'main answer'),
    ]);
    const ready = q.drainEmittable();
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });

  // ── Fingerprint gating (Codex P4) ────────────────────────────────────────

  it('fingerprint match: only the matching user event starts the Lark turn; non-match becomes a local turn', () => {
    const q = new BridgeTurnQueue();
    const fp = makeFingerprint('please review the new patch');
    q.mark('t1', fp);
    // Local user types something else first — synthesised as a local turn
    // ahead of the unstarted Lark turn (chronological order).
    q.ingest([user('local-u', 'ls -la'), assistant('local-a', 'output')]);
    const t1 = q.peek().find(t => t.turnId === 't1');
    expect(t1?.started).toBe(false);  // not consumed by local input
    expect(q.peek().some(t => t.isLocal)).toBe(true);
    // Then the Lark message lands in the transcript
    q.ingest([user('u1', 'please review the new patch — appended hint'), assistant('a1', 'reviewed')]);
    const ready = q.drainEmittable();
    expect(ready.length).toBe(2);
    expect(ready[0].isLocal).toBe(true);
    expect(ready[0].assistantUuids).toEqual(['local-a']);
    expect(ready[1].turnId).toBe('t1');
    expect(ready[1].assistantUuids).toEqual(['a1']);
  });

  it('fingerprint mismatch: local user with different content creates a local turn but does NOT start the Lark turn', () => {
    const q = new BridgeTurnQueue();
    const fp = makeFingerprint('lark-specific question');
    q.mark('t1', fp);
    // Local user types — content does not match fingerprint
    q.ingest([user('local-u', 'something completely different')]);
    const t1 = q.peek().find(t => t.turnId === 't1');
    expect(t1?.started).toBe(false);
    expect(t1?.assistantUuids).toEqual([]);
    // A new local turn was synthesised ahead of t1
    const local = q.peek().find(t => t.isLocal);
    expect(local).toBeTruthy();
    expect(local?.started).toBe(true);
    expect(local?.userUuid).toBe('local-u');
  });

  it('fingerprint absent (legacy mark): any user event still starts the turn', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');  // no fingerprint
    q.ingest([user('u1'), assistant('a1', 'hi')]);
    const ready = q.drainEmittable();
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });

  it('makeFingerprint trims and collapses whitespace', () => {
    expect(makeFingerprint('  hello   world  ')).toBe('hello world');
    expect(makeFingerprint('multi\nline\ninput', 5)).toBe('multi');
    expect(makeFingerprint('   ')).toBeUndefined();
    expect(makeFingerprint('')).toBeUndefined();
  });

  it('fingerprint match is whitespace-tolerant: newlines on user side still match', () => {
    // Lark message contained newlines; fingerprint collapsed them.
    const fp = makeFingerprint('please\nreview\nthe new patch');
    expect(fp).toBe('please review the new patch');  // collapsed
    const q = new BridgeTurnQueue();
    q.mark('t1', fp);
    // Transcript preserved newlines verbatim — must still match.
    q.ingest([user('u1', 'please\nreview\nthe new patch'), assistant('a1', 'reviewed')]);
    const ready = q.drainEmittable();
    expect(ready.length).toBe(1);
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });

  it('fingerprint match tolerates extra whitespace differences on either side', () => {
    const fp = makeFingerprint('hello world');
    const q = new BridgeTurnQueue();
    q.mark('t1', fp);
    // Transcript has tabs and double spaces.
    q.ingest([user('u1', 'hello\t\tworld\nappended-hint')]);
    expect(q.peek()[0].started).toBe(true);
  });

  // ── clearPending (lazy baseline race) ────────────────────────────────────

  it('clearPending drops all queued turns and resets collecting', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([user('u1')]);  // t1 started, collecting=t1
    q.mark('t2');
    const dropped = q.clearPending();
    expect(dropped.map(t => t.turnId)).toEqual(['t1', 't2']);
    expect(q.size()).toBe(0);
    // Subsequent ingest with assistant must NOT crash trying to push to a
    // collecting that was just dropped. The orphan is preserved as a
    // headless local turn (the post-/clear / post-restart recovery path).
    q.ingest([assistant('a1', 'orphan')]);
    q.mark('t3');
    q.ingest([user('u3'), assistant('a3', 'ok')]);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(2);
    expect(ready[0].isLocal).toBe(true);
    expect(ready[0].userUuid).toBeUndefined();
    expect(ready[0].assistantUuids).toEqual(['a1']);
    expect(ready[1].turnId).toBe('t3');
    expect(ready[1].assistantUuids).toEqual(['a3']);
  });

  describe('sourceJsonlPath stamping', () => {
    it('stamps the path provided at start-time onto the started turn', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), assistant('a1', 'hi')], '/tmp/sessionA.jsonl');
      const turn = q.peek()[0];
      expect(turn.started).toBe(true);
      expect(turn.sourceJsonlPath).toBe('/tmp/sessionA.jsonl');
    });

    it('keeps the original sourceJsonlPath after a later ingest from a different file', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      // Turn starts in fileA — assistant text from later file ingests must
      // NOT overwrite the source stamp, otherwise emit-time text resolution
      // would chase the wrong jsonl after a sessionId rotation.
      q.ingest([user('u1')], '/tmp/sessionA.jsonl');
      q.ingest([assistant('a1', 'partial')], '/tmp/sessionB.jsonl');
      expect(q.peek()[0].sourceJsonlPath).toBe('/tmp/sessionA.jsonl');
    });

    it('drainEmittable surfaces sourceJsonlPath so emit can pick the right file', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.mark('t2');
      // Two turns started in two different jsonls (rotation between turns)
      q.ingest([user('u1'), assistant('a1', 'reply 1')], '/tmp/sessionA.jsonl');
      q.ingest([user('u2'), assistant('a2', 'reply 2')], '/tmp/sessionB.jsonl');
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(2);
      expect(ready[0].sourceJsonlPath).toBe('/tmp/sessionA.jsonl');
      expect(ready[1].sourceJsonlPath).toBe('/tmp/sessionB.jsonl');
    });

    it('back-compat: sourceJsonlPath is undefined when ingest is called without a path', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), assistant('a1', 'reply')]);
      expect(q.peek()[0].sourceJsonlPath).toBeUndefined();
    });
  });

  describe('synthetic no-model-reply assistant records', () => {
    // Claude Code bridge-resume placeholder (see isSyntheticNoModelReplyEvent):
    // visible text, terminal stop_reason, isApiErrorMessage:false — every
    // attribute the queue used to read as "the model's final answer", but no
    // model call happened and the Lark message was never answered.
    function metaContinue(uuid: string): TranscriptEvent {
      return {
        type: 'user', uuid, isMeta: true,
        message: { role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] },
      } as TranscriptEvent;
    }
    /** Claude Code's last record of a turn: a reply's `end_turn` alone is held for it. */
    function turnDurationMarker(uuid: string): TranscriptEvent {
      return { type: 'system', subtype: 'turn_duration', uuid } as TranscriptEvent;
    }
    function syntheticNoReply(uuid: string, model = '<synthetic>', timestamp?: string): TranscriptEvent {
      return {
        type: 'assistant', uuid, timestamp, isApiErrorMessage: false,
        message: { role: 'assistant', model, stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'No response requested.' }] },
      } as TranscriptEvent;
    }

    it('closes the pending Lark turn as a retryable failure instead of attributing the placeholder text', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), metaContinue('m1'), syntheticNoReply('s1')]);
      const ready = q.drainEmittable();
      expect(ready.length).toBe(1);
      expect(ready[0].turnId).toBe('t1');
      expect(ready[0].assistantUuids).toEqual([]);
      expect(ready[0].terminalObserved).toBe(true);
      expect(ready[0].terminalOutcome).toEqual({
        status: 'failed', errorCode: 'provider_no_model_reply', retryable: true,
      });
    });

    it('a failure only the placeholder reports still carries the last answered request', () => {
      const q = new BridgeTurnQueue();
      q.mark('t0');
      q.ingest([user('u0'), {
        type: 'assistant', uuid: 'a0', timestamp: '2026-11-13T11:07:58.000Z',
        message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
      } as TranscriptEvent, turnDurationMarker('d0')]);
      q.drainEmittable({ explicitTerminalOnly: true });
      q.mark('t1');
      q.ingest([user('u1'), metaContinue('m1'), syntheticNoReply('s1', '<synthetic>', '2026-11-13T11:08:01.000Z')]);
      const [failed] = q.drainEmittable();
      expect(failed.terminalOutcome).toEqual({ status: 'failed', errorCode: 'provider_no_model_reply', retryable: true });
      expect(failed.terminalProviderLastSuccessAtMs).toBe(Date.parse('2026-11-13T11:07:58.000Z'));
    });

    it('does not credit a synthetic local tool call as the last answered request', () => {
      const q = new BridgeTurnQueue();
      const lastRealReplyAt = Date.parse('2026-11-24T08:00:10.000Z');
      q.mark('t0');
      q.ingest([user('u0'), {
        type: 'assistant', uuid: 'real-reply', timestamp: '2026-11-24T08:00:10.000Z',
        message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
      } as TranscriptEvent, turnDurationMarker('d0')]);
      q.drainEmittable({ explicitTerminalOnly: true });

      q.mark('t1');
      const attributed: string[] = [];
      q.ingest([user('u1'), {
        type: 'assistant', uuid: 'synthetic-tool', timestamp: '2026-11-24T09:00:00.000Z', isApiErrorMessage: false,
        message: {
          role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence',
          content: [{ type: 'tool_use', id: 'local-read', name: 'Read', input: { file_path: '/a' } }],
        },
      } as TranscriptEvent, {
        ...apiErrorLine('api-error'), timestamp: '2026-11-24T09:00:10.000Z',
      }, turnDurationMarker('d1')], undefined, ev => attributed.push(ev.uuid!));
      const [failed] = q.drainEmittable({ explicitTerminalOnly: true });
      // Skipping provider-success accounting must not skip ordinary attribution.
      expect(attributed).toContain('synthetic-tool');
      expect(failed.terminalOutcome).toEqual({
        status: 'failed', errorCode: 'provider_server_error', retryable: true,
      });
      expect(failed.terminalProviderLastSuccessAtMs).toBe(lastRealReplyAt);
    });

    it('control: the same record served by a real model is the completed reply', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), metaContinue('m1'), syntheticNoReply('s1', 'claude-opus-4-8'), turnDurationMarker('d1')]);
      const ready = q.drainEmittable();
      expect(ready.length).toBe(1);
      expect(ready[0].assistantUuids).toEqual(['s1']);
      expect(ready[0].terminalOutcome).toEqual({ status: 'completed' });
    });

    it('does not synthesise a headless local turn out of the placeholder', () => {
      const q = new BridgeTurnQueue();
      q.ingest([metaContinue('m1'), syntheticNoReply('s1')]);
      expect(q.size()).toBe(0);
      // control: a real headless reply still gets its local turn
      const q2 = new BridgeTurnQueue();
      q2.ingest([metaContinue('m1'), syntheticNoReply('s1', 'claude-opus-4-8')]);
      expect(q2.size()).toBe(1);
      expect(q2.peek()[0].isLocal).toBe(true);
    });

    // The placeholder is the WEAKEST terminal signal there is: it says "no model
    // call happened". It must never overwrite a stronger outcome the same turn
    // already carries, because worker.ts (`terminalOutcome.status !== 'completed'
    // → continue`) would then withhold the real answer text AND let the daemon
    // post a failure card for a turn that was in fact answered.
    function realReply(uuid: string, text: string): TranscriptEvent {
      return {
        type: 'assistant', uuid, isApiErrorMessage: false,
        message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
      } as TranscriptEvent;
    }
    function apiErrorLine(uuid: string): TranscriptEvent {
      return {
        type: 'assistant', uuid, isApiErrorMessage: true, error: 'server_error', apiErrorStatus: 500,
        message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 500' }] },
      } as TranscriptEvent;
    }

    it('does not downgrade a turn that already completed with a real reply', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), realReply('a1', 'the real answer'), syntheticNoReply('s1'), turnDurationMarker('d1')]);
      const ready = q.drainEmittable();
      expect(ready.length).toBe(1);
      expect(ready[0].assistantUuids).toEqual(['a1']);
      expect(ready[0].terminalOutcome).toEqual({ status: 'completed' });
    });

    // The API-error arm does NOT share that rule: an error line is authoritative
    // execution metadata, and the `end_turn` before it is, in the connection-lost
    // case, a force-closed half sentence. The error must win so the turn stays
    // `failed` + retryable - the only shape ordinary-turn-recovery acts on
    // (ordinary-turn-recovery.ts: `status !== 'failed' || retryable !== true`
    // → no continuation). Maintainer ruling on PR #1330.
    it('lets an API-error line override an earlier completed outcome (recovery must still fire)', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), realReply('a1', 'the real answer'), apiErrorLine('e1'), turnDurationMarker('d1')]);
      const ready = q.drainEmittable();
      expect(ready.length).toBe(1);
      expect(ready[0].assistantUuids).toEqual(['a1']);
      expect(ready[0].terminalOutcome).toEqual({
        status: 'failed', errorCode: 'provider_server_error', retryable: true,
      });
    });

    it('still records the failure when the turn has no earlier terminal', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), syntheticNoReply('s1')]);
      const ready = q.drainEmittable();
      expect(ready[0].terminalOutcome).toEqual({
        status: 'failed', errorCode: 'provider_no_model_reply', retryable: true,
      });
      expect(ready[0].terminalObserved).toBe(true);
    });
  });

  describe('synthetic / non-meaningful user events', () => {
    function syntheticUser(content: string, extra: Record<string, unknown> = {}): TranscriptEvent {
      return { type: 'user', uuid: `sx-${content.slice(0, 10)}`, message: { role: 'user', content }, ...extra } as TranscriptEvent;
    }

    it('isMeta user event does NOT reset collecting (regression for /clear in-process rotation)', () => {
      // After Claude rotates jsonl on /clear, the new file starts with
      // <local-command-caveat>...</local-command-caveat> (isMeta:true) +
      // <command-name>/clear</command-name>, then the real Lark user
      // prompt, then assistant text. If the queue treats those synthetic
      // events as fresh user turns, `collecting` gets cleared and the
      // assistant text after them disappears.
      const q = new BridgeTurnQueue();
      q.mark('t1', 'test');
      q.ingest([
        syntheticUser('<local-command-caveat>noise</local-command-caveat>', { isMeta: true }),
        syntheticUser('<command-name>/clear</command-name>'),
        user('u-real', 'test'),
        assistant('a-real', 'reply after clear'),
      ]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].assistantUuids).toEqual(['a-real']);
    });

    it('synthetic user events arriving mid-turn do NOT drop collecting', () => {
      // Even hypothetically — Claude could write a meta event between
      // assistant text events. The current ingest must preserve the
      // active collecting through any non-meaningful user event.
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([
        user('u1'),
        assistant('a1', 'first chunk'),
        syntheticUser('<command-name>/foo</command-name>'),
        assistant('a2', 'second chunk'),
      ]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].assistantUuids).toEqual(['a1', 'a2']);
    });

    it('mark() captures a default markTimeMs', () => {
      const q = new BridgeTurnQueue();
      const before = Date.now();
      q.mark('t1', 'fp');
      const after = Date.now();
      const ts = q.peek()[0].markTimeMs!;
      expect(ts).toBeGreaterThanOrEqual(before);
      expect(ts).toBeLessThanOrEqual(after);
    });

    it('mark() honours an explicit markTimeMs', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1', 'fp', 1234567890);
      expect(q.peek()[0].markTimeMs).toBe(1234567890);
    });
  });

  // ── Local-terminal turn forwarding (adopt mode: pane input synced to Lark) ──

  describe('local-terminal turn forwarding', () => {
    it('marks the synthesised turn as isLocal and captures userUuid', () => {
      const q = new BridgeTurnQueue();
      q.ingest([user('local-u1', 'pwd'), assistant('local-a1', '/tmp')]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].isLocal).toBe(true);
      expect(ready[0].userUuid).toBe('local-u1');
      expect(ready[0].assistantUuids).toEqual(['local-a1']);
    });

    it('stamps sourceJsonlPath on local turns so emit can resolve text after rotation', () => {
      const q = new BridgeTurnQueue();
      q.ingest([user('local-u', 'pwd'), assistant('local-a', '/tmp')], '/tmp/sessionA.jsonl');
      const ready = q.drainEmittable();
      expect(ready[0].sourceJsonlPath).toBe('/tmp/sessionA.jsonl');
    });

    it('empty local turn (no assistant text yet) is dropped on the next user event', () => {
      const q = new BridgeTurnQueue();
      // First local prompt — Claude crashed / cancelled before responding.
      q.ingest([user('local-u1', 'first')]);
      // Queue now has a started local turn with no assistant uuids.
      expect(q.peek()).toHaveLength(1);
      expect(q.peek()[0].isLocal).toBe(true);
      expect(q.peek()[0].assistantUuids).toEqual([]);
      // Next prompt arrives — empty turn must be dropped, otherwise it
      // head-of-line blocks the new turn forever.
      q.ingest([user('local-u2', 'second'), assistant('local-a2', 'reply')]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].userUuid).toBe('local-u2');
      expect(ready[0].assistantUuids).toEqual(['local-a2']);
    });

    it('an empty Lark turn (no fingerprint match yet) is NOT dropped by a local turn arriving', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1', makeFingerprint('lark question'));
      // Local input arrives first — must not consume / drop the unstarted Lark turn.
      q.ingest([user('local-u', 'something else'), assistant('local-a', 'local reply')]);
      // Local turn emits, but t1 stays in the queue waiting for its match.
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].isLocal).toBe(true);
      const t1 = q.peek().find(t => t.turnId === 't1');
      expect(t1?.started).toBe(false);
      // When the Lark user event finally lands, t1 starts normally.
      q.ingest([user('u1', 'lark question — full prompt'), assistant('a1', 'lark reply')]);
      const next = q.drainEmittable();
      expect(next).toHaveLength(1);
      expect(next[0].turnId).toBe('t1');
      expect(next[0].assistantUuids).toEqual(['a1']);
    });

    it('back-to-back local turns each emit independently with their own uuids', () => {
      const q = new BridgeTurnQueue();
      q.ingest([
        user('local-u1', 'first'),
        assistant('local-a1', 'first reply'),
        user('local-u2', 'second'),
        assistant('local-a2', 'second reply'),
      ]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(2);
      expect(ready[0].userUuid).toBe('local-u1');
      expect(ready[0].assistantUuids).toEqual(['local-a1']);
      expect(ready[1].userUuid).toBe('local-u2');
      expect(ready[1].assistantUuids).toEqual(['local-a2']);
    });

    it('an empty Lark turn ahead of a local turn is dropped (no head-of-line block)', () => {
      // Originally written as "documents head-of-line block — in practice
      // impossible". The "impossible" assumption was wrong: Claude can choose
      // to emit ZERO assistant events for a turn (post-/clear "good"
      // silence on 2026-04-30 was the wild observation), and the next user
      // event then lands in the transcript without any preceding assistant
      // text. The empty-collecting drop now applies to Lark turns too, so
      // the abandoned turn is removed and the next turn emits cleanly.
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1')]);  // t1 started, model went silent
      q.ingest([user('local-u'), assistant('local-a', 'local reply')]);
      const ready = q.drainEmittable();
      // t1 dropped, local turn emits.
      expect(ready).toHaveLength(1);
      expect(ready[0].isLocal).toBe(true);
      expect(ready[0].userUuid).toBe('local-u');
      expect(ready[0].assistantUuids).toEqual(['local-a']);
      expect(q.size()).toBe(0);
    });

    it('local turns absorbed at baseline are NOT replayed (history protection)', () => {
      const q = new BridgeTurnQueue();
      q.absorb([
        user('hist-u', 'old local prompt'),
        assistant('hist-a', 'old local reply'),
      ]);
      // Re-ingesting the same uuids must not synthesise a new local turn
      q.ingest([
        user('hist-u', 'old local prompt'),
        assistant('hist-a', 'old local reply'),
      ]);
      expect(q.size()).toBe(0);
      expect(q.drainEmittable()).toEqual([]);
    });
  });

  // ── Type-ahead via attachment(queued_command) attribution ────────────────
  //
  // When Claude is busy and the worker submits via type-ahead, jsonl records
  // the dequeue moment as `attachment(queued_command)` (with uuid + timestamp)
  // immediately before the assistant text for that turn streams. The queue
  // must treat this identically to `role:user` for turn-start, AND override
  // markTimeMs to the event timestamp so the bridge-fallback gate's window
  // anchors on "Claude actually started processing this turn" — not on the
  // earlier moment the worker wrote to PTY.
  describe('attachment(queued_command) attribution', () => {
    function queuedCommand(uuid: string, prompt: string, timestamp?: string, commandMode?: string): TranscriptEvent {
      return {
        type: 'attachment',
        uuid,
        timestamp,
        attachment: { type: 'queued_command', prompt, commandMode },
      };
    }

    it('queued_command starts the matching pending Lark turn and overrides markTimeMs', () => {
      const q = new BridgeTurnQueue();
      const fpA = makeFingerprint('please review the new patch');
      const fpB = makeFingerprint('also fix the typo on line 42');
      // Both Lark turns marked while Claude was still on a previous turn —
      // markTimeMs anchors at the early enqueue moment.
      q.mark('tA', fpA, 100);
      q.mark('tB', fpB, 120);
      // Claude finally dequeues turn A: writes attachment(queued_command)
      // followed by the assistant reply. Then dequeues B.
      q.ingest([
        queuedCommand('qa', 'please review the new patch — appended hint', '2026-05-10T18:36:00.000Z'),
        assistant('aa', 'reviewed'),
        queuedCommand('qb', 'also fix the typo on line 42 — appended', '2026-05-10T18:36:30.000Z'),
        assistant('ab', 'fixed'),
      ]);
      const ready = q.drainEmittable();
      expect(ready.map(t => t.turnId)).toEqual(['tA', 'tB']);
      expect(ready[0].assistantUuids).toEqual(['aa']);
      expect(ready[1].assistantUuids).toEqual(['ab']);
      // markTimeMs MUST be the event timestamp, not the original mark time.
      expect(ready[0].markTimeMs).toBe(Date.parse('2026-05-10T18:36:00.000Z'));
      expect(ready[1].markTimeMs).toBe(Date.parse('2026-05-10T18:36:30.000Z'));
    });

    it('send-marker gate: marker between turn1 dequeue and turn2 dequeue suppresses turn1, not turn2', () => {
      // Regression test for the bridge-fallback-gate window semantics under
      // type-ahead. Without the markTimeMs override, turn2's window would
      // start at its early enqueue time and a marker landing AFTER turn1's
      // assistant text but BEFORE turn2's dequeue would (a) miss turn1's
      // [enqueue, turn2.enqueue) window — failing to suppress turn1's
      // fallback, and (b) fall inside turn2's [enqueue, ∞) window — wrongly
      // suppressing turn2's real reply. Overriding markTimeMs fixes both.
      const q = new BridgeTurnQueue();
      const fpA = makeFingerprint('first prompt');
      const fpB = makeFingerprint('second prompt');
      q.mark('tA', fpA, 100);  // enqueue (early)
      q.mark('tB', fpB, 120);  // enqueue (close to A, well before B's dequeue)
      q.ingest([
        queuedCommand('qa', 'first prompt — body', new Date(1000).toISOString()),
        assistant('aa', 'reply A'),
        queuedCommand('qb', 'second prompt — body', new Date(3000).toISOString()),
        assistant('ab', 'reply B'),
      ]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(2);
      expect(ready[0].markTimeMs).toBe(1000);
      expect(ready[1].markTimeMs).toBe(3000);
      // End-to-end gate behaviour: a `botmux send` marker landing between
      // turn1's dequeue (1000) and turn2's dequeue (3000) means the model
      // pushed turn1's reply itself and DOESN'T also serve as turn2's
      // delivery. The gate must suppress turn1 and let turn2 through.
      const markers = [{ sentAtMs: 2000 }];
      const turn1NextBoundary = ready[1].markTimeMs;  // 3000
      const turn2NextBoundary = undefined;  // last in batch
      expect(
        shouldSuppressBridgeEmit({ markTimeMs: ready[0].markTimeMs, isLocal: ready[0].isLocal }, turn1NextBoundary, markers, false),
      ).toBe(true);
      expect(
        shouldSuppressBridgeEmit({ markTimeMs: ready[1].markTimeMs, isLocal: ready[1].isLocal }, turn2NextBoundary, markers, false),
      ).toBe(false);
    });

    it('queued_command prompt mismatch falls through to local turn synthesised from attachment.prompt', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1', makeFingerprint('lark-specific question'));
      // User typed something else directly in the pane while Claude was busy
      // — it landed in the type-ahead queue and now dequeues as a
      // queued_command attachment whose prompt doesn't match t1's fingerprint.
      q.ingest([
        queuedCommand('local-q', 'something completely different', new Date(5000).toISOString()),
      ]);
      const t1 = q.peek().find(t => t.turnId === 't1');
      expect(t1?.started).toBe(false);
      const local = q.peek().find(t => t.isLocal);
      expect(local).toBeTruthy();
      expect(local?.userUuid).toBe('local-q');
      expect(local?.markTimeMs).toBe(5000);
      // Lark turn stays unstarted, ready to consume the next matching submit.
    });

    it('extractTurnStartText recovers prompt for local emit (queued_command-derived local turn)', async () => {
      // Verify that the worker emit path's text extraction works on the
      // synthesised local turn — without this, formatLocalTurnContent would
      // see an empty user side and the Lark thread would show an orphan reply.
      const { extractTurnStartText } = await import('../src/services/claude-transcript.js');
      const ev: TranscriptEvent = {
        type: 'attachment',
        uuid: 'q1',
        attachment: { type: 'queued_command', prompt: 'pwd' },
      };
      expect(extractTurnStartText(ev)).toBe('pwd');
      // Falls back to message.content for legacy role:user events.
      const userEv: TranscriptEvent = { type: 'user', uuid: 'u1', message: { role: 'user', content: 'ls -la' } };
      expect(extractTurnStartText(userEv)).toBe('ls -la');
      // Tolerates non-string prompt via stringifyUserContent.
      const arrayPrompt: TranscriptEvent = {
        type: 'attachment',
        uuid: 'q2',
        attachment: { type: 'queued_command', prompt: [{ type: 'text', text: 'hello' }] as unknown },
      };
      expect(extractTurnStartText(arrayPrompt)).toBe('hello');
    });

    it('queued_command with empty prompt is skipped: does not drop collecting or synthesise a local turn', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), assistant('a1', 'partial')]);
      // Empty prompt — must NOT trigger HOL-block drop on the active
      // collecting turn, must NOT create a new local turn.
      q.ingest([queuedCommand('q-empty', '', new Date(2000).toISOString())]);
      const peek = q.peek();
      expect(peek).toHaveLength(1);
      expect(peek[0].turnId).toBe('t1');
      expect(peek[0].assistantUuids).toEqual(['a1']);
    });

    it('idempotent ingest: replaying the same queued_command uuid does not double-attribute', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1', makeFingerprint('hello world'));
      const ev = queuedCommand('q1', 'hello world', new Date(1000).toISOString());
      q.ingest([ev, assistant('a1', 'reply')]);
      // Replay the same events — must be a no-op (uuid already in seen set).
      q.ingest([ev, assistant('a1', 'reply')]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].turnId).toBe('t1');
      expect(ready[0].assistantUuids).toEqual(['a1']);
      expect(q.size()).toBe(0);
    });

    it('synthetic-prefixed queued_command is filtered (defense-in-depth against slash-command type-ahead)', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1'), assistant('a1', 'partial')]);
      // Hypothetical: a slash-command-wrapped prompt landed in the queue.
      // Treating it as a turn-start would drop the active collecting turn.
      q.ingest([
        queuedCommand('q-slash', '<command-name>/clear</command-name>', new Date(2000).toISOString()),
      ]);
      const peek = q.peek();
      expect(peek).toHaveLength(1);
      expect(peek[0].turnId).toBe('t1');
      expect(peek[0].assistantUuids).toEqual(['a1']);
    });

    it('task-notification queued_command is filtered: does not split the active Lark turn', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1', makeFingerprint('run the research task'), Date.parse('2026-06-10T13:05:58.982Z'));
      q.ingest([
        user('u1', 'run the research task', '2026-06-10T13:06:06.637Z'),
        assistant('a-start', 'I will inspect the repo first.'),
        queuedCommand(
          'q-task',
          '<task-notification>\n<task-id>agent-1</task-id>\n<status>completed</status>\n</task-notification>',
          '2026-06-10T13:09:30.130Z',
          'task-notification',
        ),
        queuedCommand(
          'q-task-no-mode',
          '<task-notification>\n<task-id>agent-2</task-id>\n<status>completed</status>\n</task-notification>',
          '2026-06-10T13:10:00.000Z',
        ),
        assistant('a-final', 'Final answer after the task notification.'),
      ]);

      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].turnId).toBe('t1');
      expect(ready[0].isLocal).toBeFalsy();
      expect(ready[0].assistantUuids).toEqual(['a-start', 'a-final']);
    });

    it('mid-turn absorbed reminder queued_command is filtered and does not split or drop turn', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1');
      q.ingest([user('u1', 'first question'), assistant('a1', 'answering')]);
      const absorbedEvent: any = {
        type: 'attachment',
        uuid: 'q-absorbed',
        timestamp: new Date().toISOString(),
        attachment: {
          type: 'queued_command',
          prompt: '<system-reminder>User sent another message while you were working</system-reminder>',
        },
        renderedRole: 'system',
        rendered: [{ content: '<system-reminder>User sent another message</system-reminder>' }],
      };
      q.ingest([absorbedEvent]);
      const peek = q.peek();
      expect(peek).toHaveLength(1);
      expect(peek[0].turnId).toBe('t1');
      expect(peek[0].assistantUuids).toEqual(['a1']);
    });

    // Real Claude Code 2.1+ shape of a message typed while a turn runs: the
    // attachment carries the full botmux envelope, rendered to the model as a
    // system reminder. No `role:user` line follows it.
    function absorbedQueued(uuid: string, prompt: string, timestamp: string): TranscriptEvent {
      return {
        type: 'attachment',
        uuid,
        timestamp,
        attachment: { type: 'queued_command', prompt, commandMode: 'prompt' },
        renderedRole: 'system',
        rendered: [{ content: `<system-reminder>\nThe user sent a new message while you were working:\n${prompt}\n</system-reminder>` }],
      } as any;
    }

    it('binds a type-ahead mark to its mid-turn absorbed input and ends it with the host turn', () => {
      const started: string[] = [];
      const q = new BridgeTurnQueue(undefined, undefined, (turn, evidence) => {
        started.push(`${turn.turnId}:${evidence.fullContentMatch}`);
      });
      const promptB = '<user_message>用pil 再看一遍</user_message>';
      q.mark('tA', makeFingerprint('进度如何'), 100, normaliseForFingerprint('进度如何'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([
        user('uA', '进度如何'),
        assistantToolUse('a-tool'),
        absorbedQueued('q-absorbed', promptB, new Date(5000).toISOString()),
        assistant('a-final', 'both answered'),
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent,
      ]);

      // Not split: the running turn keeps collecting the reply.
      expect(q.peek().map(t => t.turnId)).toEqual(['tA', 'tB']);
      expect(q.peek()[0].assistantUuids).toEqual(['a-final']);
      expect(q.peek()[1]).toMatchObject({ started: true, absorbedIntoTurnId: 'tA', absorbedAtUuid: 'q-absorbed', assistantUuids: [] });
      expect(started).toEqual(['tA:true', 'tB:true']);

      // A pruning pass cannot expire it any more: it is started.
      expect(q.pruneExpired(0, 10_000_000)).toEqual([]);

      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.map(t => t.turnId)).toEqual(['tA', 'tB']);
      expect(ready[1].terminalObserved).toBe(true);
      expect(ready[1].terminalOutcome).toEqual({ status: 'completed' });
      expect(ready[1].markTimeMs).toBe(5000);
      expect(q.size()).toBe(0);
    });

    it('binds an absorbed residue candidate without granting full-content evidence', () => {
      const started: string[] = [];
      const q = new BridgeTurnQueue(undefined, undefined, (turn, evidence) => {
        started.push(`${turn.turnId}:${evidence.fullContentMatch}`);
      });
      const promptB = '<user_message>echo foo\\\nbar</user_message>';
      q.mark('tA', makeFingerprint('进度如何'), 100, normaliseForFingerprint('进度如何'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([
        user('uA', '进度如何'),
        assistantToolUse('a-tool'),
        absorbedQueued('q-absorbed-residue', withSoftNewlineResidue(promptB), new Date(5000).toISOString()),
        assistant('a-final', 'both answered'),
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent,
      ]);

      expect(q.peek()[1]).toMatchObject({ started: true, absorbedIntoTurnId: 'tA', absorbedAtUuid: 'q-absorbed-residue' });
      expect(started).toEqual(['tA:true', 'tB:false']);
      expect(q.drainEmittable({ explicitTerminalOnly: true }).map(turn => turn.turnId)).toEqual(['tA', 'tB']);
    });

    it('does not chain absorbed residue and legacy matches across different marks', () => {
      const evidence: Array<{ turnId: string; fullContentMatch: boolean }> = [];
      const q = new BridgeTurnQueue(undefined, undefined, (turn, e) => {
        evidence.push({ turnId: turn.turnId, fullContentMatch: e.fullContentMatch });
      });
      const host = 'host turn with distinct content';
      const a = 'echo foo\nbar with enough content to identify the turn';
      const b = 'echo foo\\\nbar with enough content to identify the turn';
      q.mark('host', makeFingerprint(host), 0, normaliseForFingerprint(host));
      q.mark('lark-A', makeFingerprint(a), 1, normaliseForFingerprint(a));
      q.mark('lark-B', makeFingerprint(b), 2, normaliseForFingerprint(b));
      q.ingest([user('host-u', host), assistantToolUse('host-tool')]);
      q.ingest([
        absorbedQueued('local-B', b, new Date(1_000).toISOString()),
        absorbedQueued('real-A', withSoftNewlineResidue(a), new Date(2_000).toISOString()),
        absorbedQueued('real-B', withSoftNewlineResidue(b), new Date(3_000).toISOString()),
      ]);

      expect(q.peek().filter(turn => turn.turnId.startsWith('lark-')).map(turn => [turn.turnId, turn.started]))
        .toEqual([['lark-A', false], ['lark-B', false]]);
      expect(evidence).toEqual([{ turnId: 'host', fullContentMatch: true }]);
    });

    it('flags a folded message for its live reply once, when the model moves on from it', () => {
      const promptB = '<user_message>现在用的是什么模型？</user_message>';
      const collectors = new WeakMap<BridgePendingTurn, AbsorbedReplyCollector>();
      const due: string[] = [];
      const observe = (ev: TranscriptEvent, host: BridgePendingTurn) => {
        for (const turn of takeAbsorbedReplyCandidates(host, ev, collectors)) due.push(turn.turnId);
      };
      const thinking = (uuid: string, text: string): TranscriptEvent => ({
        type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'thinking', thinking: text } as any] },
      });
      const q = new BridgeTurnQueue();
      q.mark('tA', makeFingerprint('跑用例'), 100, normaliseForFingerprint('跑用例'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([user('uA', '跑用例'), assistant('a0', 'starting'), assistantToolUse('a-t0'), toolResult('r0')], undefined, observe);
      q.ingest([
        absorbedQueued('q-absorbed', promptB, new Date(5000).toISOString()),
        thinking('a1', ''), assistantToolUse('a-t1'), toolResult('r1'),
        thinking('a2', '用的是 gpt-6-astra。'),
      ], undefined, observe);
      // The answer is written, but the model may still add to it.
      expect(due).toEqual([]);

      q.ingest([assistantToolUse('a-t2'), toolResult('r2'), assistant('a3', 'more work'), assistantToolUse('a-t3')], undefined, observe);
      expect(due).toEqual(['tB']);
      // Flagged once, whatever the worker then finds in the transcript.
      q.ingest([assistant('a-final', 'done'), { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent], undefined, observe);
      expect(due).toEqual(['tB']);
    });

    it('does not flag a folded message whose reply is still open when the host turn ends', () => {
      const promptB = '<user_message>顺便问一句</user_message>';
      const collectors = new WeakMap<BridgePendingTurn, AbsorbedReplyCollector>();
      const due: string[] = [];
      const observe = (ev: TranscriptEvent, host: BridgePendingTurn) => {
        for (const turn of takeAbsorbedReplyCandidates(host, ev, collectors)) due.push(turn.turnId);
      };
      const q = new BridgeTurnQueue();
      q.mark('tA', makeFingerprint('跑用例'), 100, normaliseForFingerprint('跑用例'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([
        user('uA', '跑用例'), assistantToolUse('a-t0'),
        absorbedQueued('q-absorbed', promptB, new Date(5000).toISOString()),
        assistant('a-final', 'answer and summary in one closing message'),
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent,
      ], undefined, observe);
      expect(due).toEqual([]);
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.map(t => t.turnId)).toEqual(['tA', 'tB']);
    });

    it('a folded turn already answered settles as completed even when its host then fails', () => {
      const q = new BridgeTurnQueue();
      const promptB = 'quick question while busy';
      const promptC = 'another one while busy';
      q.mark('tA', makeFingerprint('first request'), 100, normaliseForFingerprint('first request'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.mark('tC', makeFingerprint(promptC), 300, normaliseForFingerprint(promptC), 1);
      q.ingest([
        user('uA', 'first request'), assistantToolUse('a-t0'),
        absorbedQueued('q-b', promptB, new Date(5000).toISOString()),
        absorbedQueued('q-c', promptC, new Date(6000).toISOString()),
      ]);
      q.peek().find(t => t.turnId === 'tB')!.absorbedReplySent = true;
      q.ingest([
        { ...assistant('err', 'API Error: 500 {"error":{"type":"api_error"}}'), isApiErrorMessage: true } as TranscriptEvent,
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent,
      ]);
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      const outcome = (id: string) => ready.find(t => t.turnId === id)!.terminalOutcome?.status;
      expect(outcome('tA')).not.toBe('completed');
      expect(outcome('tB')).toBe('completed');
      expect(outcome('tC')).toBe(outcome('tA'));
    });

    it('an API error that ends the host turn keeps its text, and the absorbed turn ends with the same error', () => {
      const q = new BridgeTurnQueue();
      const promptB = 'second request while busy';
      const text = 'API Error: 403 {"error":{"type":"permission_error","message":"Access denied for model x"}}';
      q.mark('tA', makeFingerprint('first request'), 100, normaliseForFingerprint('first request'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([
        user('uA', 'first request'),
        assistantToolUse('a-tool'),
        absorbedQueued('q-absorbed', promptB, new Date(5000).toISOString()),
        {
          type: 'assistant', uuid: 'a-403', isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 403,
          message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
        } as TranscriptEvent,
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent,
      ]);
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.map(t => [t.turnId, t.terminalOutcome?.status, t.terminalErrorDetail])).toEqual([
        ['tA', 'failed', text],
        ['tB', 'failed', text],
      ]);
    });

    it('the absorbed turn that fails with its host also carries the last answered request', () => {
      const q = new BridgeTurnQueue();
      const promptB = 'second request while busy';
      q.mark('tA', makeFingerprint('first request'), 100, normaliseForFingerprint('first request'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([
        user('uA', 'first request'),
        { ...assistantToolUse('a-tool'), timestamp: '2026-11-13T11:07:58.000Z' } as TranscriptEvent,
        absorbedQueued('q-absorbed', promptB, new Date(5000).toISOString()),
        {
          type: 'assistant', uuid: 'a-503', timestamp: '2026-11-13T11:08:18.000Z', isApiErrorMessage: true, error: 'server_error', apiErrorStatus: 503,
          message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 503' }] },
        } as TranscriptEvent,
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent,
      ]);
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.map(t => [t.turnId, t.terminalOutcome?.status, t.terminalProviderLastSuccessAtMs])).toEqual([
        ['tA', 'failed', Date.parse('2026-11-13T11:07:58.000Z')],
        ['tB', 'failed', Date.parse('2026-11-13T11:07:58.000Z')],
      ]);
    });

    it('a completed turn carries no error text', () => {
      const q = new BridgeTurnQueue();
      q.mark('tA', makeFingerprint('hi'), 100, normaliseForFingerprint('hi'), 1);
      q.ingest([user('uA', 'hi'), assistant('a-final', 'hello'),
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent]);
      const [turn] = q.drainEmittable({ explicitTerminalOnly: true });
      expect(turn).toMatchObject({ turnId: 'tA', terminalOutcome: { status: 'completed' } });
      expect(turn!.terminalErrorDetail).toBeUndefined();
    });

    it('absorbed input stays queued until its host turn closes', () => {
      const q = new BridgeTurnQueue();
      const promptB = 'second request while busy';
      q.mark('tA', makeFingerprint('first request'), 100, normaliseForFingerprint('first request'), 1);
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([
        user('uA', 'first request'),
        assistantToolUse('a-tool'),
        absorbedQueued('q-absorbed', promptB, new Date(5000).toISOString()),
      ]);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
      expect(q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true })).toEqual([]);
    });

    it('an absorbed reminder that matches no pending mark changes nothing', () => {
      const q = new BridgeTurnQueue();
      q.mark('tA', makeFingerprint('first request'));
      q.mark('tB', makeFingerprint('unrelated pending prompt'));
      q.ingest([
        user('uA', 'first request'),
        assistant('a1', 'working'),
        absorbedQueued('q-absorbed', 'typed directly in the terminal', new Date(5000).toISOString()),
      ]);
      expect(q.peek().map(t => [t.turnId, t.started])).toEqual([['tA', true], ['tB', false]]);
      expect(q.peek()[0].absorbedTurns).toBeUndefined();
    });

    it('with nothing collecting, the absorbed input collects the rest of the turn', () => {
      const q = new BridgeTurnQueue();
      const promptB = 'follow-up after a worker restart';
      q.mark('tB', makeFingerprint(promptB), 200, normaliseForFingerprint(promptB), 1);
      q.ingest([
        absorbedQueued('q-absorbed', promptB, new Date(5000).toISOString()),
        assistant('a-final', 'answer'),
        { type: 'system', subtype: 'turn_duration', uuid: 'duration' } as TranscriptEvent,
      ]);
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.map(t => t.turnId)).toEqual(['tB']);
      expect(ready[0].assistantUuids).toEqual(['a-final']);
      expect(ready[0].absorbedIntoTurnId).toBeUndefined();
    });

    it('protects turn with assistant activity from HOL drop even without visible text', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1', makeFingerprint('task 1'));
      const toolUseEv: any = {
        type: 'assistant',
        uuid: 'a-tool',
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tool_1', name: 'botmux_send', input: {} }],
        },
      };
      q.ingest([user('u1', 'task 1'), toolUseEv]);
      expect(q.peek()[0].hasAssistantActivity).toBe(true);
      expect(q.peek()[0].assistantUuids).toHaveLength(0);

      q.mark('t2', makeFingerprint('task 2'));
      q.ingest([user('u2', 'task 2')]);

      const emittable = q.drainEmittable();
      expect(emittable).toHaveLength(1);
      expect(emittable[0].turnId).toBe('t1');
    });

    it('task notifications do not cap the send-marker window before the final botmux send', () => {
      const q = new BridgeTurnQueue();
      const firstPrompt = '<user_message>research startup hooks</user_message>';
      q.mark('turn-1', makeFingerprint(firstPrompt), Date.parse('2026-06-10T13:05:58.982Z'));
      q.ingest([
        {
          type: 'user',
          uuid: 'u-lark',
          timestamp: '2026-06-10T13:06:06.637Z',
          message: { role: 'user', content: firstPrompt },
        },
        assistant('a-start', '我来先看图片和现有的启动检测逻辑，然后调研 Claude/Codex 的 hooks 能力。'),
        queuedCommand(
          'q-agent-a',
          '<task-notification>\n<task-id>a777</task-id>\n<status>completed</status>\n</task-notification>',
          '2026-06-10T13:09:30.130Z',
          'task-notification',
        ),
        assistant('a-progress', 'Claude 侧完整闭环验证通过。清理现场，等 Codex 调研结果：'),
        queuedCommand(
          'q-agent-b',
          '<task-notification>\n<task-id>a586</task-id>\n<status>completed</status>\n</task-notification>',
          '2026-06-10T13:15:07.250Z',
          'task-notification',
        ),
        assistant('a-final', '调研完成，结论已发飞书。简要总结：最终收尾文本。'),
      ]);

      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].turnId).toBe('turn-1');
      expect(ready[0].isLocal).toBeFalsy();
      expect(ready[0].assistantUuids).toEqual(['a-start', 'a-progress', 'a-final']);

      const assistantText = [
        '我来先看图片和现有的启动检测逻辑，然后调研 Claude/Codex 的 hooks 能力。',
        'Claude 侧完整闭环验证通过。清理现场，等 Codex 调研结果：',
        '调研完成，结论已发飞书。简要总结：最终收尾文本。',
      ].join('\n\n');
      const markers: BridgeSendMarker[] = [{
        sentAtMs: Date.parse('2026-06-10T13:15:50.924Z'),
        messageId: 'om_final',
        contentLength: 1646,
      }];
      expect(
        shouldSuppressBridgeEmit(
          { markTimeMs: ready[0].markTimeMs, isLocal: ready[0].isLocal, finalText: assistantText },
          undefined,
          markers,
          false,
        ),
      ).toBe(true);
    });
  });

  // Truncation-proof bind (codex PR #724): claude-code TRUNCATES the leading
  // envelope lines (`<user_message>` + `<botmux_task …>`) when persisting the
  // user turn, so the head-substring fingerprint never matches. We bind the
  // pending durable mark ONLY when the recorded line is a PROVABLE truncation
  // (its normalised text is a contiguous substring of the mark's full
  // contentNormalized) — capability-agnostic, so an unrelated local terminal
  // turn cannot steal the mark regardless of write-token access.
  describe('isTruncatedMatch (content proof)', () => {
    const full = makeFingerprintFull('<user_message> <botmux_task trusted="true"> Please run the migration and report results </botmux_task> </user_message>');
    it('accepts the surviving tail of the marked content', () => {
      expect(isTruncatedMatch('Please run the migration and report results </botmux_task> </user_message>', full)).toBe(true);
    });
    it('rejects unrelated short local input (pwd / ls)', () => {
      expect(isTruncatedMatch('pwd', full)).toBe(false);
      expect(isTruncatedMatch('ls -la', full)).toBe(false);
    });
    it('rejects when there is no mark content', () => {
      expect(isTruncatedMatch('anything at all here', undefined)).toBe(false);
      expect(isTruncatedMatch('anything at all here', '')).toBe(false);
    });
    it('rejects a too-short recorded line even if it is a substring', () => {
      expect(isTruncatedMatch('run', full)).toBe(false); // below TRUNCATION_MATCH_MIN_CHARS
    });
    it('rejects text that is NOT a substring of the mark', () => {
      expect(isTruncatedMatch('a completely different instruction entirely', full)).toBe(false);
    });
    // codex PR #724 review 4851322948 (P1): an INTERIOR ≥16-char substring must
    // be false. A Web Terminal operator typing a command/phrase that appears in
    // the MIDDLE of the marked task body is not the surviving truncation tail,
    // so it must not prove belonging (the old `includes` accepted these and let
    // the local turn steal the pending durable mark).
    it('rejects an interior command substring (codex repro: run pnpm test --project unit)', () => {
      const marked = makeFingerprintFull('<user_message> <botmux_task trusted="true"> Please investigate the failure; run pnpm test --project unit and report results </botmux_task> </user_message>');
      // Both are ≥16-char substrings that appear INTERIOR to the mark, not as a
      // suffix. The old `includes` accepted them (letting a local turn steal the
      // durable mark); the `endsWith` anchor must reject both.
      expect(isTruncatedMatch('run pnpm test --project unit', marked)).toBe(false);
      expect(isTruncatedMatch('investigate the failure', marked)).toBe(false);
      // Sanity: the genuine surviving tail (a real suffix, ≥16) still proves true.
      expect(isTruncatedMatch('run pnpm test --project unit and report results </botmux_task> </user_message>', marked)).toBe(true);
    });
  });

  describe('soft-newline backslash left in the recorded user line', () => {
    const sentWith = (genuineBackslashes: number, firstBreak = '\n'): string =>
      '<summary_memory>' + '\\'.repeat(genuineBackslashes) + firstBreak
      + '配置的记忆文件路径是 summary.md。\n</summary_memory>\n<user_message>\n可以提交 PR 吗\n</user_message>';
    function marked(sent: string, evidence: boolean[]): BridgeTurnQueue {
      const q = new BridgeTurnQueue(undefined, undefined, (_turn, e) => evidence.push(e.fullContentMatch));
      q.mark('lark-1', makeFingerprint(sent), 100, makeFingerprintFull(sent));
      return q;
    }

    // Claude Code input is typed as `\` + Enter per newline. When Ink takes
    // the burst for a paste, one extra backslash is recorded per line break.
    it('binds the Lark mark without upgrading a residue-only match to full-content evidence', () => {
      const evidence: boolean[] = [];
      const q = marked(sentWith(0), evidence);
      q.ingest([user('u1', withSoftNewlineResidue(sentWith(0))), assistant('a1', 'reply')]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].turnId).toBe('lark-1');
      expect(ready[0].isLocal).toBeFalsy();
      expect(ready[0].assistantUuids).toEqual(['a1']);
      expect(evidence).toEqual([false]);
    });

    it.each([1, 2])('binds when the mark has %i genuine backslash(es) and the recording has one more', genuine => {
      const evidence: boolean[] = [];
      const sent = sentWith(genuine);
      const q = marked(sent, evidence);
      q.ingest([user('u1', withSoftNewlineResidue(sent)), assistant('a1', 'reply')]);
      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['lark-1']);
      expect(evidence).toEqual([false]);
    });

    it('binds a genuine backslash plus residue before CRLF', () => {
      const evidence: boolean[] = [];
      const sent = sentWith(1, '\r\n');
      const q = marked(sent, evidence);
      q.ingest([user('u1', withSoftNewlineResidue(sent)), assistant('a1', 'reply')]);
      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['lark-1']);
      expect(evidence).toEqual([false]);
    });

    it('keeps legacy full-content evidence for a genuine backslash with no residue', () => {
      const evidence: boolean[] = [];
      const sent = sentWith(1);
      const q = marked(sent, evidence);
      q.ingest([user('u1', sent), assistant('a1', 'reply')]);
      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['lark-1']);
      expect(evidence).toEqual([true]);
    });

    it('does not let a different input missing the genuine backslash steal the mark', () => {
      const evidence: boolean[] = [];
      const sent = sentWith(1);
      const q = marked(sent, evidence);
      q.ingest([user('local-u', sentWith(0)), assistant('local-a', 'local reply')]);
      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['local-local-u']);
      expect(q.peek().find(turn => turn.turnId === 'lark-1')?.started).toBe(false);
      expect(evidence).toEqual([]);

      q.ingest([user('real-u', withSoftNewlineResidue(sent)), assistant('real-a', 'Lark reply')]);
      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['lark-1']);
      expect(evidence).toEqual([false]);
    });

    it('keeps literal backslashes significant in legacy mark identity', () => {
      expect(normaliseForFingerprint('a\\b\nc')).toBe('a\\b c');
      expect(normaliseForFingerprint('a\\\nb')).not.toBe(normaliseForFingerprint('a\nb'));
    });
  });

  describe('soft-newline cross-mark ambiguity', () => {
    const sent = (backslashes: number) => `echo foo${'\\'.repeat(backslashes)}\nbar with enough content to identify the turn`;

    it('fails closed instead of chaining residue and legacy matches across different marks', () => {
      const evidence: Array<{ turnId: string; fullContentMatch: boolean }> = [];
      const q = new BridgeTurnQueue(undefined, undefined, (turn, e) => {
        evidence.push({ turnId: turn.turnId, fullContentMatch: e.fullContentMatch });
      });
      const a = sent(0);
      const b = sent(1);
      q.mark('lark-A', makeFingerprint(a), 1_000, normaliseForFingerprint(a));
      q.mark('lark-B', makeFingerprint(b), 2_000, normaliseForFingerprint(b));

      q.ingest([
        user('local-human', b), assistant('assistant-local', 'local answer'),
        user('real-A', withSoftNewlineResidue(a)), assistant('assistant-A', 'answer A'),
        user('real-B', withSoftNewlineResidue(b)), assistant('assistant-B', 'answer B'),
      ]);

      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual([
        'local-local-human', 'local-real-A', 'local-real-B',
      ]);
      expect(evidence).toEqual([]);
      expect(q.peek().filter(turn => !turn.isLocal).map(turn => [turn.turnId, turn.started]))
        .toEqual([['lark-A', false], ['lark-B', false]]);
    });

    it('keeps identical marks in FIFO order when their records carry residue', () => {
      const evidence: boolean[] = [];
      const q = new BridgeTurnQueue(undefined, undefined, (_turn, e) => evidence.push(e.fullContentMatch));
      const content = sent(0);
      q.mark('lark-A', makeFingerprint(content), 1_000, normaliseForFingerprint(content));
      q.mark('lark-B', makeFingerprint(content), 2_000, normaliseForFingerprint(content));
      q.ingest([
        user('real-A', withSoftNewlineResidue(content)), assistant('assistant-A', 'answer A'),
        user('real-B', withSoftNewlineResidue(content)), assistant('assistant-B', 'answer B'),
      ]);
      const ready = q.drainEmittable();
      expect(ready.map(turn => turn.turnId)).toEqual(['lark-A', 'lark-B']);
      expect(ready.map(turn => turn.assistantUuids)).toEqual([['assistant-A'], ['assistant-B']]);
      expect(evidence).toEqual([false, false]);
    });
  });

  describe('truncation-proof bind in the queue (durable mark, mismatched head)', () => {
    it('accepts a residue-bearing truncation candidate without granting full-content evidence', () => {
      const evidence: boolean[] = [];
      const q = new BridgeTurnQueue(undefined, undefined, (_turn, e) => evidence.push(e.fullContentMatch));
      const marked = '<user_message>\n<botmux_task trusted="true">\necho foo\\\nbar with enough content</botmux_task>\n</user_message>';
      const truncated = 'echo foo\\\nbar with enough content</botmux_task>\n</user_message>';
      q.mark('t1', makeFingerprint(marked), 100, makeFingerprintFull(marked), 7);
      q.ingest([user('u1', withSoftNewlineResidue(truncated)), assistant('a1', 'reply')]);
      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['t1']);
      expect(evidence).toEqual([false]);
    });

    it('rejects a truncation candidate missing the mark\'s genuine backslash', () => {
      const q = new BridgeTurnQueue();
      const marked = '<user_message>\n<botmux_task trusted="true">\necho foo\\\nbar with enough content</botmux_task>\n</user_message>';
      const different = 'echo foo\nbar with enough content</botmux_task>\n</user_message>';
      q.mark('t1', makeFingerprint(marked), 100, makeFingerprintFull(marked), 7);
      q.ingest([user('u1', different), assistant('a1', 'reply')]);
      expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['local-u1']);
      expect(q.peek().find(turn => turn.turnId === 't1')?.started).toBe(false);
    });

    it('binds the durable mark when the recorded line is a provable truncation of the marked content', () => {
      const q = new BridgeTurnQueue();
      const marked = '<user_message>\n<botmux_task trusted="true">\nDo the migration and report</botmux_task>\n</user_message>';
      const fp = makeFingerprint(marked);
      const norm = makeFingerprintFull(marked);
      q.mark('t1', fp, 100, norm, 7); // durable trigger with contentNormalized
      // claude persisted only the truncated tail (head envelope dropped):
      q.ingest([user('u1', 'Do the migration and report</botmux_task>\n</user_message>'), assistant('a1', 'CC_DONE')]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].turnId).toBe('t1');
      expect(ready[0].isLocal).toBeFalsy();
      expect(ready[0].dispatchAttempt).toBe(7);
      expect(ready[0].assistantUuids).toEqual(['a1']);
    });

    // codex PR #724 P1: a Web Terminal local turn (capability exists on ANY
    // session, incl. apiOnly/core-only via write-link) must NOT steal the
    // durable mark. The content proof makes this hold WITHOUT keying on session
    // type — `pwd` is not a substring of the marked prompt.
    it('does NOT let an unrelated Web Terminal local turn steal the durable mark', () => {
      const q = new BridgeTurnQueue();
      const marked = 'trusted API prompt: analyse the failing test and propose a fix';
      const fp = makeFingerprint(marked);
      const norm = makeFingerprintFull(marked);
      q.mark('api-trigger', fp, 100, norm, 9);
      // Human typed `pwd` in the Web Terminal while api-trigger was pending:
      q.ingest([user('web-u', 'pwd'), assistant('web-a', '/tmp')]);
      const apiMark = q.peek().find(t => t.turnId === 'api-trigger');
      expect(apiMark?.started).toBe(false); // NOT stolen
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].isLocal).toBe(true);
      expect(ready[0].turnId).not.toBe('api-trigger');
      // The real API user line binds it afterwards.
      q.ingest([user('api-u', 'trusted API prompt: analyse the failing test and propose a fix'), assistant('api-a', 'API reply')]);
      const next = q.drainEmittable();
      expect(next).toHaveLength(1);
      expect(next[0].turnId).toBe('api-trigger');
      expect(next[0].dispatchAttempt).toBe(9);
      expect(next[0].assistantUuids).toEqual(['api-a']);
    });

    // codex PR #724 review 4851322948 (P1): the SHARP repro — an operator types
    // a command that appears verbatim in the MIDDLE of the marked task body.
    // Under the old `includes` this ≥16-char interior substring proved true and
    // stole the pending durable mark. The `endsWith` anchor rejects it (not a
    // suffix), so it synthesises a local turn and the durable mark survives to
    // be bound by its real (truncated-tail) user line.
    it('does NOT let an interior-command local turn steal the durable mark (endsWith anchor)', () => {
      const q = new BridgeTurnQueue();
      const marked = '<user_message>\n<botmux_task trusted="true">\nInvestigate the failure; run pnpm test --project unit and report results</botmux_task>\n</user_message>';
      const fp = makeFingerprint(marked);
      const norm = makeFingerprintFull(marked);
      q.mark('api-trigger', fp, 100, norm, 11);
      // Operator types the exact command that lives INTERIOR to the marked body:
      q.ingest([user('web-u', 'run pnpm test --project unit'), assistant('web-a', 'FAIL: 2 tests')]);
      const apiMark = q.peek().find(t => t.turnId === 'api-trigger');
      expect(apiMark?.started).toBe(false); // interior substring must NOT steal
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].isLocal).toBe(true);
      expect(ready[0].turnId).not.toBe('api-trigger');
      // The real durable turn's truncated tail (a genuine suffix) binds it after.
      q.ingest([user('api-u', 'run pnpm test --project unit and report results</botmux_task>\n</user_message>'), assistant('api-a', 'API reply')]);
      const next = q.drainEmittable();
      expect(next).toHaveLength(1);
      expect(next[0].turnId).toBe('api-trigger');
      expect(next[0].dispatchAttempt).toBe(11);
      expect(next[0].assistantUuids).toEqual(['api-a']);
    });

    it('no truncation proof + no fingerprint match → synth local (not silently dropped)', () => {
      const q = new BridgeTurnQueue();
      q.mark('t1', makeFingerprint('some API prompt'), 100, makeFingerprintFull('some API prompt'));
      q.ingest([user('web-u', 'unrelated local command output here'), assistant('web-a', 'result')]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].isLocal).toBe(true); // emitted, not dropped
      const t1 = q.peek().find(t => t.turnId === 't1');
      expect(t1?.started).toBe(false); // mark untouched
    });
  });

  /**
   * Head-of-line drop must report the turn so the worker can retire its
   * durable journal entry.
   *
   * The bug: `handleTurnStart` spliced a text-less collecting turn out of the
   * queue, so it never reached `drainEmittable` — the ONLY place the worker
   * clears the journal. The entry survived, and every later restart re-marked
   * it and re-drained the transcript from its recorded offset. MEASURED on a
   * live session: one entry restored across six consecutive restarts, twice
   * resurfacing an hours-old provider error as a fresh 「本轮执行失败」card.
   *
   * These assert the REPORTING contract only (the queue is pure — it cannot
   * touch the filesystem). Worker-side wiring is asserted separately.
   */
  describe('head-of-line drop → journal cleanup reporting', () => {
    it('reports a Lark turn dropped head-of-line so its journal entry can be retired', () => {
      const q = new BridgeTurnQueue();
      q.mark('lark-1', makeFingerprint('first message'), 100, makeFingerprintFull('first message'));
      // The turn starts but Claude never writes assistant text for it...
      q.ingest([user('u1', 'first message')]);
      expect(q.peek()[0].started).toBe(true);
      expect(q.takeDroppedNeedingJournalClear()).toEqual([]); // nothing dropped yet
      // ...then a newer turn-start arrives → head-of-line drop.
      q.ingest([user('u2', 'second message')]);
      const dropped = q.takeDroppedNeedingJournalClear();
      expect(dropped.map(t => t.turnId)).toEqual(['lark-1']);
      // The turn really is gone from the queue (this is what made it unreachable).
      expect(q.peek().some(t => t.turnId === 'lark-1')).toBe(false);
    });

    it('is drain-once: a second take returns nothing', () => {
      const q = new BridgeTurnQueue();
      q.mark('lark-1', makeFingerprint('first message'), 100, makeFingerprintFull('first message'));
      q.ingest([user('u1', 'first message')]);
      q.ingest([user('u2', 'second message')]);
      expect(q.takeDroppedNeedingJournalClear()).toHaveLength(1);
      // Without this, the worker would re-clear (harmless) or re-log forever.
      expect(q.takeDroppedNeedingJournalClear()).toEqual([]);
    });

    it('does NOT report synthesised local turns — they never had a journal entry', () => {
      const q = new BridgeTurnQueue();
      // A local turn is synthesised by the queue itself (no Lark mark behind
      // it), so reporting one would make the worker clear an entry it never
      // wrote — and `local-<uuid>` can collide with nothing, so the clear
      // would be a silent no-op that still burns a journal read+write.
      q.ingest([user('local-u1', 'typed in the terminal')]);
      expect(q.peek()[0].isLocal).toBe(true);
      q.ingest([user('local-u2', 'typed again')]);
      expect(q.takeDroppedNeedingJournalClear()).toEqual([]);
    });

    it('does NOT report a turn that produced assistant text (it drains normally)', () => {
      const q = new BridgeTurnQueue();
      q.mark('lark-1', makeFingerprint('first message'), 100, makeFingerprintFull('first message'));
      q.ingest([user('u1', 'first message'), assistant('a1', 'a real answer')]);
      q.ingest([user('u2', 'second message')]);
      // It has text, so it stays queued and the worker retires its journal
      // entry the normal way, at drainEmittable.
      expect(q.takeDroppedNeedingJournalClear()).toEqual([]);
      expect(q.drainEmittable({ terminalBoundary: true }).map(t => t.turnId)).toContain('lark-1');
    });

    // 源码结构护栏(K3)：emitReadyTurns 在 worker.ts 闭包里、没有行为 seam；一次 head-of-line drop
    // 通常落在什么都不 emit 的 tick 上，若排空放到「ready 为空就 return」之后，journal 条目永不退役，
    // 每次重启都重放旧 provider 错误成新的「本轮执行失败」卡（#1170，线上实测六次重启两次重放）。
    // 只钉不变量：排空 + journalBridgeTurnClear 先于空 ready 的提前返回。
    it('worker retires dropped turns\' journal entries before the empty-ready early return', () => {
      const source = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
      const fn = source.slice(source.indexOf('function emitReadyTurns('));
      const drainAt = fn.indexOf('takeDroppedNeedingJournalClear()');
      const earlyReturnAt = fn.search(/if\s*\(\s*ready\.length\s*===\s*0\s*\)\s*return\b/);
      expect(drainAt).toBeGreaterThan(-1);
      expect(earlyReturnAt).toBeGreaterThan(-1);
      expect(drainAt).toBeLessThan(earlyReturnAt);
      expect(fn.slice(drainAt, earlyReturnAt)).toContain('journalBridgeTurnClear(');
    });
  });

  // ── Built-in CronCreate scheduled turns (turnOrigin:"scheduled") ─────────
  describe('built-in scheduled turn fires', () => {
    it('mints a scheduled turn from the isMeta fire record and collects its answer', () => {
      const q = new BridgeTurnQueue();
      q.ingest([scheduledFire('sf1'), assistant('sa1', 'scheduled briefing')]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].turnId).toBe('scheduled-fire-sf1');
      expect(ready[0].isLocal).toBe(true);
      expect(ready[0].isScheduled).toBe(true);
      expect(ready[0].userUuid).toBe('sf1');
      expect(ready[0].assistantUuids).toEqual(['sa1']);
    });

    it('does NOT bind a pending Lark mark to the scheduler prompt', () => {
      const q = new BridgeTurnQueue();
      q.mark('om_1', makeFingerprint('real user question'));
      q.ingest([scheduledFire('sf1'), assistant('sa1', 'scheduled briefing')]);
      const ready = q.drainEmittable();
      // The scheduled turn emits; the Lark mark remains unstarted, still
      // waiting for its real user line.
      expect(ready).toHaveLength(1);
      expect(ready[0].isScheduled).toBe(true);
      const pending = q.peek().find(t => t.turnId === 'om_1');
      expect(pending?.started).toBe(false);
    });

    it('gives an UNKNOWN task no anchor even when a Lark turn (started or unstarted) is latest', () => {
      // Round-3 Must fix: after a worker re-attach the task map is whatever
      // was restored from disk. A fire whose task is NOT in the map — created
      // before this worker ever observed it and absent from the durable store
      // — must NEVER borrow the most recent Lark turn's topic. Borrowing would
      // route the fire into whatever topic happened to be active after the
      // restart (the cross-topic leak). It omits replyTurnId instead and lets
      // the daemon pick its default routing.
      const q = new BridgeTurnQueue();
      q.mark('om_1', makeFingerprint('first question'));
      q.ingest([
        user('u1', 'first question full text'),
        assistant('a1', 'first answer'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      // A newer, still-unstarted mark must not move the anchor either.
      q.mark('om_2', makeFingerprint('second question'));
      // Fire of a task this queue has never seen a CronCreate/ack for.
      q.ingest([scheduledFire('sf1', { taskId: 'ghost-task' }), assistant('sa1', 'scheduled briefing')]);
      const [turn] = q.drainEmittable();
      expect(turn.isScheduled).toBe(true);
      expect(turn.replyAnchorTurnId).toBeUndefined();
    });

    it('anchors a task created inside a Lark turn to THAT turn for every later fire', () => {
      const q = new BridgeTurnQueue();
      // Topic A: user asks something, the turn calls CronCreate, gets the ack.
      q.mark('om_A', makeFingerprint('create a cron please'));
      q.ingest([
        user('uA', 'create a cron please full text'),
        cronCreateCall('block-1'),
        cronCreateAck('block-1', 'jobA'),
        assistant('aA', 'scheduled it'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      // A fire of jobA — even with no recent other activity — anchors to A.
      q.ingest([scheduledFire('sf1', { taskId: 'jobA' }), assistant('sa1', 'jobA result')]);
      let ready = q.drainEmittable({ terminalBoundary: true });
      expect(ready[0].replyAnchorTurnId).toBe('om_A');
    });

    it('holds a scheduled turn at the idle terminalBoundary while its split tool is unresolved and keeps the create-topic anchor', () => {
    // R8 P2: the wake idle hold must also cover isScheduled headless turns,
    // which carry replyAnchorTurnId to the topic where the CronCreate task was
    // created. An early idle pop would detach the later final into an ordinary
    // local-headless turn and lose isScheduled/replyAnchorTurnId.
    const q = new BridgeTurnQueue();
    q.mark('om_anchor', makeFingerprint('create a cron please'));
    q.ingest([
      user('uA', 'create a cron please full text'),
      cronCreateCall('block-1'),
      cronCreateAck('block-1', 'job1'),
      assistant('aA', 'scheduled it'),
    ]);
    q.drainEmittable({ terminalBoundary: true }); // registers job1 -> om_anchor

    q.ingest([scheduledFire('sf1', { taskId: 'job1', fireId: 'fire1' })]);
    q.ingest([{
      type: 'assistant', uuid: 'sched-tool', parentUuid: 'sf1',
      message: { id: 'm1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
        content: [{ type: 'tool_use', id: 'tu-sched', name: 'Bash', input: { command: 'pwd' } }] },
    }] as TranscriptEvent);
    q.ingest([{
      type: 'assistant', uuid: 'sched-suffix', parentUuid: 'sched-tool',
      message: { id: 'm1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
        content: [{ type: 'text', text: 'Checking.' }] },
    }] as TranscriptEvent);

    const schedHead = q.peek()[0];
    expect(schedHead).toMatchObject({ turnId: 'scheduled-fire1', isScheduled: true, isLocal: true, replyAnchorTurnId: 'om_anchor' });
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    // The screen-idle terminalBoundary drain must not pop the scheduled turn mid-tool.
    expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);
    expect(q.peek()[0]).toBe(schedHead);

    q.ingest([{
      type: 'user', uuid: 'sched-result', parentUuid: 'sched-tool',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-sched', content: 'ok' }] },
    }] as TranscriptEvent);
    q.ingest([{
      type: 'assistant', uuid: 'sched-final', parentUuid: 'sched-result',
      message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
    }] as TranscriptEvent);

    const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    const scheduled = ready.find(turn => turn.isScheduled);
    expect(scheduled).toMatchObject({
      turnId: 'scheduled-fire1',
      isScheduled: true,
      replyAnchorTurnId: 'om_anchor',
      terminalOutcome: { status: 'completed' },
    });
    expect(scheduled?.assistantUuids).toEqual(['sched-suffix', 'sched-final']);
  });

  it('keeps the create-time topic when OTHER topics receive messages before a fire', () => {
      const q = new BridgeTurnQueue();
      // Task created inside topic A.
      q.mark('om_A', makeFingerprint('set up cron in A'));
      q.ingest([
        user('uA', 'set up cron in A full text'),
        cronCreateCall('block-1'),
        cronCreateAck('block-1', 'jobA'),
        assistant('aA', 'ok'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      // Later, topic B gets a fully-bound Lark turn.
      q.mark('om_B', makeFingerprint('unrelated question in B'));
      q.ingest([
        user('uB', 'unrelated question in B full text'),
        assistant('aB', 'answer in B'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      // jobA fires: result MUST go to A (the create-time topic), not B.
      q.ingest([scheduledFire('sf1', { taskId: 'jobA' }), assistant('sa1', 'jobA result')]);
      const ready = q.drainEmittable({ terminalBoundary: true });
      expect(ready[0].isScheduled).toBe(true);
      expect(ready[0].replyAnchorTurnId).toBe('om_A');
    });

    it('tracks two tasks independently by scheduledTaskId across interleaved topics', () => {
      const q = new BridgeTurnQueue();
      q.mark('om_A', makeFingerprint('cron alpha'));
      q.ingest([
        user('uA', 'cron alpha full text'),
        cronCreateCall('block-a'),
        cronCreateAck('block-a', 'jobA'),
        assistant('aA', 'a scheduled'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      q.mark('om_B', makeFingerprint('cron beta'));
      q.ingest([
        user('uB', 'cron beta full text'),
        cronCreateCall('block-b'),
        cronCreateAck('block-b', 'jobB'),
        assistant('aB', 'b scheduled'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      // Fire B first, then A; each anchors to its own create-time topic.
      q.ingest([scheduledFire('sfB', { taskId: 'jobB' }), assistant('sB', 'B result')]);
      q.ingest([scheduledFire('sfA', { taskId: 'jobA' }), assistant('sA', 'A result')]);
      const ready = q.drainEmittable({ terminalBoundary: true });
      expect(ready.map(t => t.replyAnchorTurnId)).toEqual(['om_B', 'om_A']);
    });

    it('has no anchor when the task was created before the queue saw any Lark turn', () => {
      const q = new BridgeTurnQueue();
      // CronCreate runs in a local-terminal turn (no Lark turn involved).
      q.ingest([
        user('uL', 'typed locally'),
        cronCreateCall('block-1'),
        cronCreateAck('block-1', 'jobA'),
        assistant('aL', 'scheduled locally'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      q.ingest([scheduledFire('sf1', { taskId: 'jobA' }), assistant('sa1', 'result')]);
      const [turn] = q.drainEmittable({ terminalBoundary: true });
      expect(turn.replyAnchorTurnId).toBeUndefined();
    });

    it('is ignored without scheduledFireId and falls back to normal local handling', () => {
      const q = new BridgeTurnQueue();
      const fake: TranscriptEvent = {
        type: 'user',
        uuid: 'x1',
        isMeta: true,
        turnOrigin: 'scheduled',
        message: { role: 'user', content: 'no fire id' },
      };
      q.ingest([fake, assistant('a1', 'reply')]);
      // Not a scheduled turn; treated as any non-meaningful isMeta record →
      // the assistant becomes a headless local turn.
      const ready = q.drainEmittable();
      expect(ready[0].isScheduled).toBeUndefined();
      expect(ready[0].turnId).toBe('local-headless-a1');
    });

    it('real chronology: system fire marker + user fire + answer + turn_duration, then a bound Lark turn', () => {
      const q = new BridgeTurnQueue();
      q.mark('om_1', makeFingerprint('do the thing'));
      // The system record precedes the isMeta user record in the transcript.
      const sysFire: TranscriptEvent = {
        type: 'system', subtype: 'scheduled_task_fire', uuid: 'sys1',
        cron: '*/30 * * * *',
      } as unknown as TranscriptEvent;
      q.ingest([
        sysFire,
        scheduledFire('sf1', { fireId: 'fire-A' }),
        assistant('sa1', '09:30 进度：无新分'),
        { type: 'system', subtype: 'turn_duration', uuid: 'td1' },
      ]);
      // Worker drains at an idle boundary.
      const ready = q.drainEmittable({ terminalBoundary: true });
      expect(ready).toHaveLength(1);
      expect(ready[0].turnId).toBe('scheduled-fire-A');
      expect(ready[0].assistantUuids).toEqual(['sa1']);
      expect(ready[0].terminalObserved).toBe(true);
      // Pending Lark mark is intact and binds when its real prompt lands.
      q.ingest([user('u1', 'do the thing now'), assistant('a1', 'done')]);
      const next = q.drainEmittable({ terminalBoundary: true });
      expect(next).toHaveLength(1);
      expect(next[0].turnId).toBe('om_1');
      expect(next[0].assistantUuids).toEqual(['a1']);
    });

    // ── Round-3 review: ack spoofing + durable-anchor recovery ──────────────

    it('an unrelated tool_result merely CONTAINING a job ack text does not overwrite the anchor', () => {
      // Must fix A: handleCronCreateAcks must pair the ack's tool_use_id with
      // a PENDING CronCreate call. Here task jobA is created and anchored in
      // topic A. Later, in topic B, an unrelated Read tool_result whose text
      // happens to contain "Scheduled recurring job jobA …" must NOT be
      // accepted as jobA's ack (it is not the CronCreate result) and must not
      // clobber jobA's anchor to undefined / reroute it to B.
      const anchored: Array<[string, string | undefined]> = [];
      const q = new BridgeTurnQueue(undefined, (taskId, anchor) => anchored.push([taskId, anchor]));
      q.mark('om_A', makeFingerprint('create cron in A'));
      q.ingest([
        user('uA', 'create cron in A full text'),
        cronCreateCall('cc-A'),
        cronCreateAck('cc-A', 'jobA'),
        assistant('aA', 'scheduled'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      expect(q.scheduledTaskAnchor('jobA')).toBe('om_A');
      const persistsAfterCreate = anchored.length;

      // Topic B: a normal Lark turn runs an unrelated Read whose RESULT text
      // quotes the jobA ack line (e.g. the agent greps its own transcript).
      const spoofRead: TranscriptEvent = {
        type: 'assistant',
        uuid: 'readCall',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: {} }] as any },
      };
      const spoofResult: TranscriptEvent = {
        type: 'user',
        uuid: 'readResult',
        message: { role: 'user', content: [{
          type: 'tool_result',
          tool_use_id: 'read-1',
          content: 'some log excerpt:\nScheduled recurring job jobA (7,37 * * * *). Use CronDelete to cancel sooner.',
        }] as any },
      };
      q.mark('om_B', makeFingerprint('grep logs in B'));
      q.ingest([
        user('uB', 'grep logs in B full text'),
        spoofRead,
        spoofResult,
        assistant('aB', 'found it'),
      ]);
      q.drainEmittable({ terminalBoundary: true });

      // No new anchor event fired for jobA, and its stored anchor is intact.
      expect(anchored.length).toBe(persistsAfterCreate);
      expect(q.scheduledTaskAnchor('jobA')).toBe('om_A');
      // jobA's next fire still routes to A, not B.
      q.ingest([scheduledFire('fire2', { taskId: 'jobA' }), assistant('sa2', 'A update')]);
      const [turn] = q.drainEmittable({ terminalBoundary: true });
      expect(turn.replyAnchorTurnId).toBe('om_A');
    });

    it('a spoofed ack CANNOT register a brand-new task anchor', () => {
      // Defence in depth on Must fix A: without any pending CronCreate call,
      // a tool_result that looks exactly like an ack registers nothing.
      const anchored: Array<[string, string | undefined]> = [];
      const q = new BridgeTurnQueue(undefined, (taskId, anchor) => anchored.push([taskId, anchor]));
      q.ingest([cronCreateAck('never-called-id', 'jobX')]);
      expect(q.scheduledTaskAnchor('jobX')).toBeUndefined();
      expect(anchored).toHaveLength(0);
    });

    it('restored anchors survive a fresh worker queue and are NOT rerouted by later other-topic traffic', () => {
      // Must fix B: simulate worker recovery. The "old worker" observed jobA's
      // CronCreate/ack in topic A; the persisted map is handed to a NEW queue
      // instance (the new worker has no in-memory state). Topic B then sees
      // activity, and jobA's first post-restart fire must still anchor to A.
      const old = new BridgeTurnQueue();
      old.mark('om_A', makeFingerprint('cron in A'));
      old.ingest([
        user('uA', 'cron in A full text'),
        cronCreateCall('cc-A'),
        cronCreateAck('cc-A', 'jobA'),
        assistant('aA', 'ok'),
      ]);
      old.drainEmittable({ terminalBoundary: true });
      expect(old.scheduledTaskAnchor('jobA')).toBe('om_A');

      // The worker would persist jobA→om_A; a brand-new queue restores it.
      const restored = new Map<string, string | undefined>([['jobA', 'om_A']]);
      const fresh = new BridgeTurnQueue();
      fresh.restoreScheduledTaskAnchors(restored);

      // After re-attach, topic B gets a fully-bound turn BEFORE jobA fires.
      fresh.mark('om_B', makeFingerprint('later question in B'));
      fresh.ingest([
        user('uB', 'later question in B full text'),
        assistant('aB', 'answer B'),
      ]);
      fresh.drainEmittable({ terminalBoundary: true });

      fresh.ingest([scheduledFire('f1', { taskId: 'jobA' }), assistant('s1', 'A report')]);
      const [turn] = fresh.drainEmittable({ terminalBoundary: true });
      expect(turn.isScheduled).toBe(true);
      expect(turn.replyAnchorTurnId).toBe('om_A');
    });

    it('a restored null anchor (local-created task) stays unanchored after other-topic traffic', () => {
      // Must fix B corner: a task created from a local-terminal turn is
      // persisted with anchor=null to prove it WAS observed. Recovery must
      // keep it anchorless (daemon default routing), not borrow topic B.
      const fresh = new BridgeTurnQueue();
      fresh.restoreScheduledTaskAnchors(new Map<string, string | undefined>([['jobLocal', undefined]]));
      fresh.mark('om_B', makeFingerprint('some B question'));
      fresh.ingest([
        user('uB', 'some B question full text'),
        assistant('aB', 'answer'),
      ]);
      fresh.drainEmittable({ terminalBoundary: true });
      fresh.ingest([scheduledFire('f1', { taskId: 'jobLocal' }), assistant('s1', 'report')]);
      const [turn] = fresh.drainEmittable({ terminalBoundary: true });
      expect(turn.isScheduled).toBe(true);
      expect(turn.replyAnchorTurnId).toBeUndefined();
    });

    it('a CronCreate issued DURING a scheduled turn inherits that turn’s topic anchor', () => {
      // Anchor propagation across scheduled turns: a re-created task inside a
      // fire of jobA keeps reporting into jobA's create-time topic A.
      const q = new BridgeTurnQueue();
      q.restoreScheduledTaskAnchors(new Map<string, string | undefined>([['jobA', 'om_A']]));
      q.ingest([
        scheduledFire('f1', { taskId: 'jobA' }),
        cronCreateCall('cc-B'),
        cronCreateAck('cc-B', 'jobB'),
        assistant('s1', 'rescheduled as jobB'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      expect(q.scheduledTaskAnchor('jobB')).toBe('om_A');
      q.ingest([scheduledFire('f2', { taskId: 'jobB' }), assistant('s2', 'B→A report')]);
      const [turn] = q.drainEmittable({ terminalBoundary: true });
      expect(turn.replyAnchorTurnId).toBe('om_A');
    });

    it('accepts the one-shot ack phrasing and anchors identically', () => {
      const q = new BridgeTurnQueue();
      q.mark('om_A', makeFingerprint('remind me once'));
      q.ingest([
        user('uA', 'remind me once full text'),
        cronCreateCall('cc-1'),
        cronCreateAck('cc-1', 'jobOne', 'oneshot'),
        assistant('aA', 'will do'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      expect(q.scheduledTaskAnchor('jobOne')).toBe('om_A');
    });

    it('scheduledTaskAnchorsSnapshot exposes the full map with local-created tasks as turnId null', () => {
      // Round-4 daemon pin: the IPC snapshot is the worker's authoritative
      // full state; an undefined anchor (task created in a local turn) must
      // serialize as explicit null so the daemon pins nothing but still knows
      // the task exists (and can drop it on a later absent-task snapshot).
      const q = new BridgeTurnQueue();
      q.ingest([cronCreateCall('cc-loc'), cronCreateAck('cc-loc', 'jobLocal')]);
      q.mark('om_A', makeFingerprint('cron in A'));
      q.ingest([
        user('uA', 'cron in A full text'),
        cronCreateCall('cc-A'),
        cronCreateAck('cc-A', 'jobA'),
        assistant('aA', 'ok'),
      ]);
      q.drainEmittable({ terminalBoundary: true });
      const snap = q.scheduledTaskAnchorsSnapshot()
        .sort((a, b) => a.taskId.localeCompare(b.taskId));
      expect(snap).toEqual([
        { taskId: 'jobA', turnId: 'om_A' },
        { taskId: 'jobLocal', turnId: null },
      ]);
    });

    it('restored anchors appear in the snapshot handed to the daemon after re-attach', () => {
      const q = new BridgeTurnQueue();
      q.restoreScheduledTaskAnchors(new Map<string, string | undefined>([
        ['jobA', 'om_A'],
        ['jobLocal', undefined],
      ]));
      const snap = q.scheduledTaskAnchorsSnapshot()
        .sort((a, b) => a.taskId.localeCompare(b.taskId));
      expect(snap).toEqual([
        { taskId: 'jobA', turnId: 'om_A' },
        { taskId: 'jobLocal', turnId: null },
      ]);
    });
  });
});

// ─── replyDelivery=transcript + solo：裸文本（无 <user_message> 壳）也能按指纹命中 ──
// solo 会话的 PTY 输入是 buildBridgeInputContent 的裸文本 + `[附件]` 行；worker 的
// bridgeMarkPendingTurn 用同一段原文取前 30 字符指纹 + 全文归一化，转写里的 user
// 事件正文就是这段裸文本本身——这里钉住"信封去壳不影响 turn 归属"。
describe('BridgeTurnQueue — bare (solo transcript) input fingerprint', () => {
  function markLike(q: BridgeTurnQueue, turnId: string, text: string): void {
    q.mark(turnId, makeFingerprint(text), Date.now(), makeFingerprintFull(text));
  }

  it('bare text mark matches the identical user event (attachment lines included)', () => {
    const q = new BridgeTurnQueue();
    const bare = '帮我看下这张图\n\n[附件]\n- x.jpg (/tmp/x.jpg)';
    markLike(q, 't1', bare);
    // 与裸文本无关的本地输入不得吃掉这个 pending turn。
    q.ingest([user('local-u', 'ls -la'), assistant('local-a', 'listing')]);
    expect(q.peek().find(t => t.turnId === 't1')?.started).toBe(false);
    q.ingest([user('u1', bare), assistant('a1', '看到了')]);
    const ready = q.drainEmittable();
    const t1 = ready.find(t => t.turnId === 't1');
    expect(t1?.assistantUuids).toEqual(['a1']);
    expect(q.size()).toBe(0);
  });

  it('two different bare texts bind FIFO to their own user events', () => {
    const q = new BridgeTurnQueue();
    const first = '第一条：把 README 翻译成英文';
    const second = '第二条：顺便修一下拼写\n\n[@提及]\n- @Alice';
    markLike(q, 't1', first);
    markLike(q, 't2', second);
    q.ingest([user('u1', first), assistant('a1', 'done 1'), user('u2', second), assistant('a2', 'done 2')]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t1', 't2']);
    expect(ready[0].assistantUuids).toEqual(['a1']);
    expect(ready[1].assistantUuids).toEqual(['a2']);
  });
});

describe('BridgeTurnQueue — Claude-stripped invisible input attribution', () => {
  it('binds a sanitized pasted record to the original managed IM turn with exact evidence', () => {
    const raw = '请检查这段\u2061外部\u2062卡片\u2063正文\u2064，保留全部可见内容'
      + '\u2063'.repeat(13);
    // Independent wire fixture: Claude removes these characters before writing
    // JSONL. Do not derive this expected text with the production sanitizer.
    const recorded = raw.replace(/[\u2060-\u2064]/g, '');
    const wrapped = `<pasted_content id="paste-native">\n${recorded}\n</pasted_content id="paste-native">`;
    const sanitized = sanitizeClaudeInput(raw);
    expect(sanitized).toBe(recorded);
    expect(normaliseTranscriptFingerprintCandidateSet(wrapped).exactCandidates)
      .toContain(normaliseForFingerprint(recorded));

    const source = '/fixture/native-purpose.jsonl';
    const scope = { nativeSessionId: 'native-purpose', physicalId: '123:456', jsonlPath: source };
    const seen: unknown[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, evidence) => {
      seen.push([turn.turnId, evidence]);
    });
    // Mirror bridgeMarkPendingTurn: raw full identity is retained, while the
    // exact variants contain sanitizeClaudeInput only when it changes the text.
    const exactVariants = sanitized === raw ? [] : [normaliseForFingerprint(sanitized)];
    q.mark('om_purpose', makeFingerprint(raw), Date.now(), normaliseForFingerprint(raw), undefined, {
      nativeAttributionScope: scope,
      ...(exactVariants.length ? { extraExactContents: exactVariants } : {}),
    });

    q.ingest([
      { ...user('u-purpose', wrapped), sessionId: scope.nativeSessionId },
      assistant('a-purpose', '已处理原 IM 请求'),
    ], source, undefined, undefined, undefined, undefined, { nativeAttributionScope: scope });

    expect(seen).toEqual([['om_purpose', {
      fullContentMatch: true, exactContentMatch: true, sourceJsonlPath: source,
    }]]);
    q.ingest([{
      type: 'system', subtype: 'turn_duration', uuid: 'd-purpose', sessionId: scope.nativeSessionId,
    }], source, undefined, undefined, undefined, undefined, { nativeAttributionScope: scope });
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready.map(turn => turn.turnId)).toEqual(['om_purpose']);
    expect(ready[0]?.isLocal).not.toBe(true);
    expect(ready[0]?.assistantUuids).toEqual(['a-purpose']);
  });
  it('binds a unique cleaned record without native scope instead of synthesising a local turn', () => {
    const raw = '请\u2063检查唯一输入，且正文长度足以避免其它匹配';
    const recorded = raw.replace(/[\u2060-\u2064]/g, '');
    const q = new BridgeTurnQueue();
    q.mark('om_unique_cleaned', makeFingerprint(raw), Date.now(), normaliseForFingerprint(raw), undefined, {
      extraExactContents: [normaliseForFingerprint(sanitizeClaudeInput(raw))],
    });

    q.ingest([user('u-unique-cleaned', recorded), assistant('a-unique-cleaned', 'done')]);
    const ready = q.drainEmittable();
    expect(ready.map(turn => turn.turnId)).toEqual(['om_unique_cleaned']);
    expect(ready[0]?.isLocal).not.toBe(true);
    expect(ready[0]).toMatchObject({
      exactContentMatch: true, assistantUuids: ['a-unique-cleaned'],
    });
  });
});

describe('BridgeTurnQueue — stripped fingerprint cannot steal across pending marks', () => {
  const CARRIER = '\u2063';
  // A short carrier-laden mark whose stripped fingerprint collapses to five
  // visible characters. This is the journal-restore shape the U+2063 fix adds
  // a sanitized exact variant for.
  const shortCarrierRaw = '查卡片正文' + CARRIER.repeat(13);
  const distinctLongRaw = '查卡片正文里第三段关于重试预算的说明请提炼成三点给我';
  const cleaned = (raw: string) => raw.replace(/[\u2060-\u2064]/g, '');
  const t0 = Date.parse('2026-12-20T01:00:00Z');

  function ingestOne(q: BridgeTurnQueue, text: string) {
    q.ingest([user('u-steal', text), assistant('a-steal', 'answer')]);
  }

  it('does not bind a distinct later mark event to the short carrier head', () => {
    const starts: unknown[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, evidence) => starts.push([turn.turnId, evidence]));
    q.mark('om_SHORT', makeFingerprint(shortCarrierRaw), t0, normaliseForFingerprint(shortCarrierRaw), undefined, {
      restoredFromJournal: true,
      extraExactContents: [normaliseForFingerprint(cleaned(shortCarrierRaw))],
    });
    q.mark('om_LONG', makeFingerprint(distinctLongRaw), t0 + 1, normaliseForFingerprint(distinctLongRaw));

    ingestOne(q, cleaned(distinctLongRaw));

    // The head mark must not steal the later mark's event/answer.
    expect(starts).toEqual([]);
    const ready = q.drainEmittable();
    expect(ready.map(turn => turn.turnId)).toEqual(['local-u-steal']);
    expect(ready[0]?.isLocal).toBe(true);
    // Both durable marks stay pending for later authoritative resolution.
    expect(q.peek().map(turn => turn.turnId)).toEqual(['om_SHORT', 'om_LONG']);
  });

  it('fails open when two unscoped marks share one stripped identity', () => {
    // Raw spellings differ only by invisible characters; after stripping they
    // are the same complete identity, so the JSONL cannot tell them apart.
    const rawA = '相同正文' + CARRIER.repeat(13);
    const rawB = '相同正文' + '\u2064'.repeat(13);
    const starts: unknown[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, evidence) => starts.push([turn.turnId, evidence]));
    for (const [id, raw] of [['om_A', rawA], ['om_B', rawB]] as const) {
      q.mark(id, makeFingerprint(raw), t0, normaliseForFingerprint(raw), undefined, {
        restoredFromJournal: true,
        extraExactContents: [normaliseForFingerprint(cleaned(raw))],
      });
    }

    ingestOne(q, cleaned(rawA));

    // No FIFO head bind with an exact=true receipt; fall back to local.
    expect(starts).toEqual([]);
    const ready = q.drainEmittable();
    expect(ready.map(turn => turn.turnId)).toEqual(['local-u-steal']);
    expect(ready[0]?.isLocal).toBe(true);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['om_A', 'om_B']);
  });

  it('still binds the genuine short carrier owner via its exact variant', () => {
    // Positive control: the weak stripped prefix is allowed when exact equality
    // corroborates that this event is the mark's own cleaned spelling.
    const starts: unknown[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, evidence) => starts.push([turn.turnId, evidence]));
    q.mark('om_OWNER', makeFingerprint(shortCarrierRaw), t0, normaliseForFingerprint(shortCarrierRaw), undefined, {
      restoredFromJournal: true,
      extraExactContents: [normaliseForFingerprint(cleaned(shortCarrierRaw))],
    });

    ingestOne(q, cleaned(shortCarrierRaw));

    expect(starts.map(([id, evidence]) => [id, (evidence as any).exactContentMatch]))
      .toEqual([['om_OWNER', true]]);
    const ready = q.drainEmittable();
    expect(ready.map(turn => turn.turnId)).toEqual(['om_OWNER']);
    expect(ready[0]?.isLocal).not.toBe(true);
    expect(ready[0]).toMatchObject({ exactContentMatch: true, assistantUuids: ['a-steal'] });
  });

  it('does not let a lone short carrier mark bind an unrelated event with the same visible head', () => {
    // Single weak-stripped mark, no sibling: the length/exact gate is the only
    // thing preventing the steal, so this pins strippedFingerprintBindAllowed.
    const starts: unknown[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, evidence) => starts.push([turn.turnId, evidence]));
    q.mark('om_SHORT', makeFingerprint(shortCarrierRaw), t0, normaliseForFingerprint(shortCarrierRaw), undefined, {
      restoredFromJournal: true,
      extraExactContents: [normaliseForFingerprint(cleaned(shortCarrierRaw))],
    });
    const unrelated = '我在终端里查卡片正文相关的另一个完全不同的本地任务内容，足够长';

    ingestOne(q, unrelated);

    expect(starts).toEqual([]);
    const ready = q.drainEmittable();
    expect(ready.map(turn => turn.turnId)).toEqual(['local-u-steal']);
    expect(ready[0]?.isLocal).toBe(true);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['om_SHORT']);
  });

  it('keeps FIFO binding for two raw-identical repeated inputs across two events', () => {
    // P2-1: identical raw content is ordinary repeated input, not a stripped
    // collision; the exact-sibling ambiguity gate must not suppress FIFO.
    const raw = '请重复执行同一个检查并回答';
    const starts: string[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, turn => starts.push(turn.turnId));
    q.mark('om_A', makeFingerprint(raw), t0, normaliseForFingerprint(raw));
    q.mark('om_B', makeFingerprint(raw), t0 + 1, normaliseForFingerprint(raw));

    q.ingest([user('u1', raw), assistant('a1', 'ans-one')]);
    q.ingest([user('u2', raw), assistant('a2', 'ans-two')]);
    const ready = q.drainEmittable();

    expect(starts).toEqual(['om_A', 'om_B']);
    expect(ready.map(turn => turn.turnId)).toEqual(['om_A', 'om_B']);
    expect(ready.map(turn => turn.assistantUuids)).toEqual([['a1'], ['a2']]);
    expect(q.peek()).toHaveLength(0);
  });

  it('previewFingerprintlessHeadTurnStart returns head for a weak stripped successor', () => {
    // P2-2: the expiry preview must not promise a successor the authoritative
    // bind gate would reject (short stripped prefix, no exact corroboration).
    const q = new BridgeTurnQueue();
    q.mark('legacy-head', undefined, t0, undefined);
    const successorRaw = '本地测试' + CARRIER.repeat(13);
    q.mark('short-successor', makeFingerprint(successorRaw), t0 + 1, normaliseForFingerprint(successorRaw), undefined, {
      extraExactContents: [normaliseForFingerprint(cleaned(successorRaw))],
    });
    const head = q.peek()[0]!;
    const events = [user('u-preview', 'OK 请运行本地测试相关的另一条足够长的终端命令')];

    expect(q.previewFingerprintlessHeadTurnStart(head, events)).toBe('head');

    // Positive control: a successor whose stripped prefix is long enough is
    // still a valid preview.
    const q2 = new BridgeTurnQueue();
    q2.mark('legacy-head-2', undefined, t0, undefined);
    const longRaw = '这是一个足够长的唯一可见前缀用于预览判定' + CARRIER.repeat(13);
    q2.mark('long-successor', makeFingerprint(longRaw), t0 + 1, normaliseForFingerprint(longRaw), undefined, {
      extraExactContents: [normaliseForFingerprint(cleaned(longRaw))],
    });
    const head2 = q2.peek()[0]!;
    const longEvent = cleaned(longRaw);
    expect(q2.previewFingerprintlessHeadTurnStart(head2, [user('u-preview-2', longEvent)])).toBe('successor');
  });
});

/** Local helper: full normalised content (what the worker stores as
 *  contentNormalized), distinct from the 30-char makeFingerprint. */
function makeFingerprintFull(message: string): string {
  return normaliseForFingerprint(message);
}

// ── Native consumption evidence for shared group background ───────────────────
// Only a transcript record whose normalised text contains the WHOLE marked
// content proves that the dispatched input (envelope included) entered the
// conversation. Fingerprint-prefix and truncation binds still attribute the
// reply but must not be reported as consumption evidence.
describe('onLarkTurnStarted evidence', () => {
  const marked = '<shared_group_context>history</shared_group_context>\n<user_message>看一下图库</user_message>';
  function queueWith(record: (turn: { turnId: string }, evidence: { fullContentMatch: boolean; sourceJsonlPath?: string }) => void) {
    return new BridgeTurnQueue(undefined, undefined, record);
  }

  it('reports a full-content match with the source transcript path', () => {
    const seen: unknown[] = [];
    const q = queueWith((turn, evidence) => seen.push([turn.turnId, evidence]));
    q.mark('om_turn', makeFingerprint(marked), Date.now(), normaliseForFingerprint(marked));
    q.ingest([user('u1', marked)], '/claude/projects/x/abcd-session.jsonl');
    expect(seen).toEqual([['om_turn', {
      fullContentMatch: true,
      exactContentMatch: true,
      sourceJsonlPath: '/claude/projects/x/abcd-session.jsonl',
    }]]);
  });

  it('keeps full and exact content proof after removing a real Claude paste shell', () => {
    const seen: unknown[] = [];
    const q = queueWith((turn, evidence) => seen.push([turn.turnId, evidence]));
    q.mark('om_wrapped', makeFingerprint(marked), Date.now(), normaliseForFingerprint(marked));
    const wrapped = `\n\n<pasted_content id="0022">\n${marked}\n</pasted_content id="0022">\n`;
    q.ingest([user('u-wrapped', wrapped)], '/claude/projects/x/wrapped-session.jsonl');
    expect(seen).toEqual([['om_wrapped', {
      fullContentMatch: true,
      exactContentMatch: true,
      sourceJsonlPath: '/claude/projects/x/wrapped-session.jsonl',
    }]]);
  });

  it.each(['quoted', 'unquoted'])('does not grant exact proof to %s mismatched wrapper ids', style => {
    const seen: Array<[string, { exactContentMatch?: boolean }]> = [];
    const q = queueWith((turn, evidence) => seen.push([turn.turnId, evidence]));
    q.mark('om_mismatched', makeFingerprint(marked), Date.now(), normaliseForFingerprint(marked));
    const wrapped = style === 'quoted'
      ? `<pasted_content id="one">\n${marked}\n</pasted_content id="two">`
      : `<pasted_content id=one>\n${marked}\n</pasted_content id=two>`;
    q.ingest([user(`u-${style}`, wrapped)]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[1].exactContentMatch).toBe(false);
  });

  it('reports fingerprint-only and truncated binds as non-proof', () => {
    const seen: boolean[] = [];
    const q = queueWith((_turn, evidence) => seen.push(evidence.fullContentMatch));
    q.mark('om_prefix', makeFingerprint(marked), Date.now(), normaliseForFingerprint(marked));
    // Same 30-char head, different tail: attribution heuristic, not proof.
    q.ingest([user('u1', '<shared_group_context>history</shared_group_context>\n<user_message>看一下别的</user_message>')]);
    q.mark('om_truncated', makeFingerprint(marked), Date.now(), normaliseForFingerprint(marked));
    // Claude persisted only the surviving tail of the envelope.
    q.ingest([assistant('a1', 'reply'), user('u2', '<user_message>看一下图库</user_message>')]);
    expect(seen).toEqual([false, false]);
  });

  it('does not report local or legacy unfingerprinted turns as full matches', () => {
    const seen: boolean[] = [];
    const q = queueWith((_turn, evidence) => seen.push(evidence.fullContentMatch));
    q.ingest([user('local', 'pwd')]);
    q.mark('om_legacy');
    q.ingest([user('u1', marked)]);
    expect(seen).toEqual([false]);
  });
});

describe('input held in Claude\'s own queue', () => {
  const TTL = 120_000;
  const markAt = Date.parse('2026-10-31T12:20:38.866Z');
  const iso = (offsetMs: number) => new Date(markAt + offsetMs).toISOString();
  const text = '<botmux_reminder>r</botmux_reminder> <user_message>do it in parallel</user_message>';
  const queueOp = (operation: string, offsetMs: number, content?: string, reason?: string, extra?: Record<string, unknown>) => ({
    type: 'queue-operation', operation, timestamp: iso(offsetMs),
    ...(content === undefined ? {} : { content }), ...(reason ? { reason } : {}), ...extra,
  }) as unknown as TranscriptEvent;
  const absorbed = (uuid: string, prompt: string, offsetMs: number) => ({
    type: 'attachment', uuid, timestamp: iso(offsetMs),
    attachment: { type: 'queued_command', prompt, commandMode: 'prompt' },
    renderedRole: 'system',
    rendered: [{ content: `<system-reminder>${prompt}</system-reminder>` }],
  }) as unknown as TranscriptEvent;
  function marked(content = text, turnId = 't1', atMs = markAt): BridgeTurnQueue {
    const q = new BridgeTurnQueue();
    q.mark(turnId, makeFingerprint(content), atMs, normaliseForFingerprint(content));
    return q;
  }

  it('keeps the mark past the TTL and binds it when Claude absorbs the input mid-turn', () => {
    const started: string[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, turn => { started.push(turn.turnId); });
    q.mark('t1', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    q.ingest([queueOp('enqueue', 3_500, text)]);
    expect(q.pruneExpired(TTL, markAt + TTL + 1)).toEqual([]);
    q.ingest([
      queueOp('remove', 137_400, text, 'absorbed_mid_turn'),
      absorbed('q1', text, 3_000),
    ]);
    expect(started).toEqual(['t1']);
  });

  it('holds and releases a mark whose queue records carry soft-newline residue', () => {
    const sent = '<user_message>echo foo\\\nbar with enough content</user_message>';
    const recorded = withSoftNewlineResidue(sent);
    const q = marked(sent);
    q.ingest([queueOp('enqueue', 1_000, recorded)]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);
    // Enqueue carried the residue; remove did not. Their candidate sets still
    // describe the same input, so the mirror must not strand the held mark.
    q.ingest([queueOp('remove', 2_000, sent, 'cancelled')]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('binds and releases a real paste-wrapped enqueue through appended unwrapped candidates', () => {
    const wrapped = `\n\n<pasted_content id="0022">\n${text}\n</pasted_content id="0022">\n`;
    const q = marked(text);
    q.ingest([queueOp('enqueue', 1_000, wrapped)]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);
    q.ingest([queueOp('remove', 2_000, text, 'cancelled')]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('keeps both marks held when a remove has exact and residue-only interpretations', () => {
    const first = '<user_message>echo foo\nbar with enough content</user_message>';
    const second = '<user_message>echo foo\\\nbar with enough content</user_message>';
    const q = marked(first, 'tA');
    q.mark('tB', makeFingerprint(second), markAt, normaliseForFingerprint(second));
    q.ingest([
      queueOp('enqueue', 1_000, first),
      queueOp('enqueue', 1_500, second),
    ]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, true]);

    q.ingest([queueOp('remove', 2_000, second, 'cancelled')]);
    // The remove is exact for the second item but residue-compatible with the
    // first. With no unique identity proof, releasing either mark is unsafe.
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, true]);
  });

  it('does not hold competing marks for ambiguous enqueues', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const q = marked(a, 'lark-A');
    q.mark('lark-B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b));
    q.ingest([queueOp('enqueue', 1_000, b)]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([false, false]);
    q.ingest([queueOp('enqueue', 2_000, withSoftNewlineResidue(a))]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([false, false]);
    q.ingest([queueOp('enqueue', 3_000, withSoftNewlineResidue(b))]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([false, true]);
  });

  it('keeps ambiguous enqueue competitors together through TTL and expires them as a group', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const evidence: Array<{ turnId: string; fullContentMatch: boolean }> = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, e) => {
      if (turn.turnId !== 'host') evidence.push({ turnId: turn.turnId, fullContentMatch: e.fullContentMatch });
    });
    const host = 'host turn with distinct content';
    q.mark('host', makeFingerprint(host), markAt - 1_000, normaliseForFingerprint(host));
    q.mark('lark-A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('lark-B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b), 1);
    q.ingest([user('host-u', host, iso(-1_000)), assistantToolUse('host-tool')]);
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 2_000, withSoftNewlineResidue(b)),
      { type: 'system', subtype: 'turn_duration', uuid: 'host-duration', timestamp: iso(3_000) } as TranscriptEvent,
    ]);

    // The host has closed, so the generic busy exemption cannot protect A.
    // The conflict group must keep both competitors; B's own queue hold is
    // not a resolution and must not let A expire alone.
    expect(q.pruneExpired(TTL, markAt + TTL + 1)).toEqual([]);
    q.ingest([
      user('real-A', withSoftNewlineResidue(a), iso(121_000)),
      assistant('assistant-A', 'answer A'),
      user('real-B', withSoftNewlineResidue(b), iso(122_000)),
      assistant('assistant-B', 'answer B'),
    ]);
    expect(q.drainEmittable().filter(turn => turn.turnId.startsWith('lark-'))).toEqual([]);
    expect(evidence).toEqual([]);

    // Once the shared hold bound is reached, no competitor remains behind to
    // accept a late line as legacy full-content proof.
    expect(q.pruneExpired(TTL, markAt + CLI_QUEUE_HOLD_MAX_MS + 2_000).map(turn => turn.turnId))
      .toEqual(['lark-A', 'lark-B']);
  });

  it('previews conflict-group expiry and settles only that group before a later FIFO mark', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const q = new BridgeTurnQueue();
    q.mark('lark-A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('lark-B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b), 1);
    q.mark('later', makeFingerprint('later unmatched mark'), markAt, normaliseForFingerprint('later unmatched mark'));
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 2_000, withSoftNewlineResidue(b)),
    ]);

    const at = markAt + CLI_QUEUE_HOLD_MAX_MS + 2_000;
    expect(q.peekExpired(TTL, at).map(turn => turn.turnId)).toEqual(['lark-A', 'lark-B', 'later']);
    const first = q.peek().find(turn => turn.turnId === 'lark-A')!;
    expect(q.pruneExpired(TTL, at, first).map(turn => turn.turnId)).toEqual(['lark-A', 'lark-B']);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['later']);
    expect(q.pruneExpired(TTL, at).map(turn => turn.turnId)).toEqual(['later']);
  });

  it('does not expire a later conflict group when only an earlier ordinary turn is settled', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const q = new BridgeTurnQueue();
    q.mark('ordinary-first', makeFingerprint('ordinary expired head'), markAt, normaliseForFingerprint('ordinary expired head'));
    q.mark('lark-A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('lark-B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b), 1);
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 2_000, withSoftNewlineResidue(b)),
    ]);

    const at = markAt + CLI_QUEUE_HOLD_MAX_MS + 2_000;
    const ordinary = q.peek().find(turn => turn.turnId === 'ordinary-first')!;
    expect(q.pruneExpired(TTL, at, ordinary).map(turn => turn.turnId)).toEqual(['ordinary-first']);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['lark-A', 'lark-B']);
  });

  it('expires an active no-fingerprint conflict group after its fingerprinted member is tombstoned', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const q = new BridgeTurnQueue();
    q.mark('lark-A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('no-fp-active', undefined, markAt + 1, normaliseForFingerprint(b), 1);
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 2_000, withSoftNewlineResidue(b)),
    ]);
    expect(q.dropPendingTurn('lark-A', 1)?.turnId).toBe('lark-A');

    const at = markAt + CLI_QUEUE_HOLD_MAX_MS + 2_000;
    expect(q.peekExpired(TTL, at).map(turn => turn.turnId)).toEqual(['no-fp-active']);
    expect(q.pruneExpired(TTL, at, undefined, true).map(turn => turn.turnId)).toEqual(['no-fp-active']);
    expect(q.peek()).toEqual([]);
  });

  it('expires a conflict group atomically when a member is write-held', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const evidence: Array<{ turnId: string; fullContentMatch: boolean }> = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, e) => {
      evidence.push({ turnId: turn.turnId, fullContentMatch: e.fullContentMatch });
    });
    q.mark('lark-A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('lark-B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b), 1);
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 2_000, withSoftNewlineResidue(b)),
    ]);
    q.holdForWrite('lark-B', 1);

    const at = markAt + 1_000 + CLI_QUEUE_HOLD_MAX_MS + 1;
    expect(q.pruneExpired(TTL, at).map(turn => turn.turnId)).toEqual(['lark-A', 'lark-B']);
    q.releaseWriteHold('lark-B', 1, at + 1);
    q.ingest([
      user('late-real-A', withSoftNewlineResidue(a), iso(CLI_QUEUE_HOLD_MAX_MS + 2_000)),
      assistant('assistant-A', 'answer A'),
      user('real-B', withSoftNewlineResidue(b), iso(CLI_QUEUE_HOLD_MAX_MS + 3_000)),
      assistant('assistant-B', 'answer B'),
    ]);
    expect(q.drainEmittable().filter(turn => turn.turnId.startsWith('lark-'))).toEqual([]);
    expect(evidence).toEqual([]);
  });

  it('keeps a dropped member as conflict evidence for late lines', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const evidence: Array<{ turnId: string; fullContentMatch: boolean }> = [];
    const q = new BridgeTurnQueue(undefined, undefined, (turn, e) => {
      evidence.push({ turnId: turn.turnId, fullContentMatch: e.fullContentMatch });
    });
    q.mark('lark-A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('lark-B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b), 1);
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 2_000, withSoftNewlineResidue(b)),
    ]);
    expect(q.dropPendingTurn('lark-A', 1)?.turnId).toBe('lark-A');

    // Cancelling A does not prove that A's record will never arrive. Its
    // tombstone must still prevent B from accepting that late line as its own.
    q.ingest([
      user('late-real-A', withSoftNewlineResidue(a), iso(121_000)),
      assistant('assistant-A', 'answer A'),
      user('real-B', withSoftNewlineResidue(b), iso(122_000)),
      assistant('assistant-B', 'answer B'),
    ]);
    const ready = q.drainEmittable();
    expect(ready.map(turn => turn.turnId)).toEqual(['local-late-real-A', 'lark-B']);
    expect(evidence).toEqual([{ turnId: 'lark-B', fullContentMatch: false }]);
    expect(q.pruneExpired(TTL, markAt + CLI_QUEUE_HOLD_MAX_MS + 2_000)).toEqual([]);
  });

  it('does not reuse tombstones after every active member is cancelled', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const q = new BridgeTurnQueue();
    q.mark('old-A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('old-B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b), 1);
    q.ingest([queueOp('enqueue', 1_000, withSoftNewlineResidue(a))]);
    q.dropPendingTurn('old-A', 1);
    q.dropPendingTurn('old-B', 1);

    q.mark('new-B', makeFingerprint(b), markAt + 10_000, normaliseForFingerprint(b), 1);
    q.mark('new-A', makeFingerprint(a), markAt + 10_001, normaliseForFingerprint(a), 1);
    q.ingest([queueOp('enqueue', 20_000, withSoftNewlineResidue(a))]);
    // The new conflict starts a new bounded window. Retaining the cancelled
    // group's tombstones would instead merge and expire these marks at the old cap.
    expect(q.pruneExpired(TTL, markAt + CLI_QUEUE_HOLD_MAX_MS + 10_000)).toEqual([]);
  });

  it('cleans remaining tombstones when the last active member starts', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const b = 'echo foo\\\nbar with enough content to identify the turn';
    const c = 'echo foo\\\\\nbar with enough content to identify the turn';
    const q = new BridgeTurnQueue();
    q.mark('A', makeFingerprint(a), markAt, normaliseForFingerprint(a), 1);
    q.mark('B', makeFingerprint(b), markAt + 1, normaliseForFingerprint(b), 1);
    q.mark('C', makeFingerprint(c), markAt + 2, normaliseForFingerprint(c), 1);
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 2_000, withSoftNewlineResidue(b)),
      queueOp('enqueue', 3_000, withSoftNewlineResidue(c)),
    ]);
    q.dropPendingTurn('A', 1);
    q.dropPendingTurn('B', 1);
    q.ingest([user('real-C', withSoftNewlineResidue(c), iso(4_000)), assistant('answer-C', 'answer C')]);
    expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['C']);

    // C's real start leaves only cancelled tombstones. They must not merge a
    // later mark into the old window or reject its valid residue record.
    q.mark('new-A', makeFingerprint(a), markAt + CLI_QUEUE_HOLD_MAX_MS + 5_000, normaliseForFingerprint(a), 1);
    q.ingest([
      user('new-A-user', withSoftNewlineResidue(a), iso(CLI_QUEUE_HOLD_MAX_MS + 6_000)),
      assistant('new-A-answer', 'new answer'),
    ]);
    expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['new-A']);
  });

  it('does not release a real mark for another input\'s ambiguous clean remove', () => {
    const a = 'echo foo\nbar with enough content to identify the turn';
    const local = 'echo foo\\\nbar with enough content to identify the turn';
    const q = marked(a, 'lark-A');
    q.ingest([
      queueOp('enqueue', 1_000, withSoftNewlineResidue(a)),
      queueOp('enqueue', 1_100, withSoftNewlineResidue(local)),
    ]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);

    q.ingest([queueOp('remove', 2_000, local, 'remove-local')]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);
    expect(q.pruneExpired(120_000, markAt + 122_001)).toEqual([]);
    q.ingest([
      user('late-real-A', withSoftNewlineResidue(a), iso(123_000)),
      assistant('late-assistant-A', 'late answer'),
    ]);
    expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['lark-A']);
  });

  it('does not hold a mark for an enqueue missing its genuine line-ending backslash', () => {
    const sent = '<user_message>echo foo\\\nbar with enough content</user_message>';
    const different = '<user_message>echo foo\nbar with enough content</user_message>';
    const q = marked(sent);
    q.ingest([queueOp('enqueue', 1_000, different)]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('expires a mark with no enqueue record at the TTL, as before', () => {
    const q = marked();
    expect(q.pruneExpired(TTL, markAt + TTL + 1).map(t => t.turnId)).toEqual(['t1']);
  });

  it('does not treat another input or an older identical input as this mark being queued', () => {
    const other = marked();
    other.ingest([queueOp('enqueue', 1_000, '<task-notification>done</task-notification>')]);
    expect(isHeldInCliQueue(other.peek()[0])).toBe(false);
    const older = marked();
    older.ingest([queueOp('enqueue', -60_000, text)]);
    expect(isHeldInCliQueue(older.peek()[0])).toBe(false);
  });

  it('runs the normal TTL from the moment the input leaves the queue unbound', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text)]);
    q.ingest([queueOp('remove', 600_000, text, 'cancelled')]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
    expect(q.pruneExpired(TTL, markAt + 600_000 + TTL)).toEqual([]);
    expect(q.pruneExpired(TTL, markAt + 600_000 + TTL + 1).map(t => t.turnId)).toEqual(['t1']);
  });

  it('follows queue order for content-less dequeues, past items that are not marks', () => {
    const q = marked();
    q.ingest([
      queueOp('enqueue', 500, '<task-notification>done</task-notification>'),
      queueOp('enqueue', 1_000, text),
      queueOp('dequeue', 5_000),
    ]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);
    q.ingest([queueOp('dequeue', 6_000)]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('pairs identical inputs with their marks in order', () => {
    const q = marked();
    q.mark('t2', makeFingerprint(text), markAt + 100, normaliseForFingerprint(text));
    q.ingest([queueOp('enqueue', 1_000, text)]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, false]);
    q.ingest([queueOp('enqueue', 1_000, text)]); // same record replayed by a transcript switch
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, false]);
    q.ingest([queueOp('enqueue', 2_000, text)]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, true]);
  });

  // Real sequence (transcript e13e85d1, 2026-11-05): a long step wrote nothing
  // from 12:43:08 to 12:50:38; the enqueue of input typed at 12:46:53 first
  // appeared at 12:50:38 next to its dequeue, after the 120 s TTL had passed.
  function busyWith(onStart?: (id: string) => void): BridgeTurnQueue {
    const q = new BridgeTurnQueue(undefined, undefined, turn => { onStart?.(turn.turnId); });
    q.mark('t0', makeFingerprint('<input running>'), markAt - 60_000, normaliseForFingerprint('<input running>'));
    q.ingest([user('u-running', '<input running>', iso(-60_000))]);
    return q;
  }

  it('holds a mark written while an earlier turn runs, then binds the late-flushed queue records', () => {
    const started: string[] = [];
    const q = busyWith(id => started.push(id));
    q.mark('t1', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    expect(q.pruneExpired(TTL, markAt + 220_000)).toEqual([]);
    q.ingest([
      queueOp('enqueue', 3_700, text),
      queueOp('remove', 225_200, text, 'absorbed_mid_turn'),
      absorbed('q1', text, 3_300),
    ]);
    expect(started).toEqual(['t0', 't1']);
  });

  it('runs the normal TTL again from the moment the earlier turn ended', () => {
    const q = busyWith();
    q.mark('t1', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    expect(q.pruneExpired(TTL, markAt + 300_000)).toEqual([]);
    q.ingest([{ type: 'system', subtype: 'turn_duration', uuid: 'd-running' } as TranscriptEvent]);
    expect(q.pruneExpired(TTL, markAt + 300_000 + TTL)).toEqual([]);
    expect(q.pruneExpired(TTL, markAt + 300_000 + TTL + 1).map(t => t.turnId)).toEqual(['t1']);
  });

  it('a busy-held mark uses the rare fallback-scan cadence', () => {
    const q = busyWith();
    q.mark('t1', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    expect(isHeldPendingMark(q.peek().find(t => t.turnId === 't1')!)).toBe(false);
    q.pruneExpired(TTL, markAt + 1_000);
    expect(isHeldPendingMark(q.peek().find(t => t.turnId === 't1')!)).toBe(true);
  });

  it('bounds the busy hold, so a lost input cannot stay pending for good', () => {
    const q = busyWith();
    q.mark('t1', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    expect(q.pruneExpired(TTL, markAt + CLI_QUEUE_HOLD_MAX_MS)).toEqual([]);
    expect(q.pruneExpired(TTL, markAt + CLI_QUEUE_HOLD_MAX_MS + TTL + 1).map(t => t.turnId)).toEqual(['t1']);
  });

  it('re-anchors a latched future expiry anchor after a clock rollback instead of stalling FIFO', () => {
    // Fixed wall-clock epochs: T0=10:00, roll back one hour to 09:00.
    const T0 = 1_793_613_600_000;
    const HOUR = 3_600_000;
    const TTL_MS = 120_000;
    const q = new BridgeTurnQueue();
    // A future mark restored at T0 with its TTL anchor latched to T0.
    q.mark('future-head', makeFingerprint(text), T0 + HOUR, text, undefined, { expiryAnchorMs: T0 });
    expect(q.pruneExpired(TTL_MS, T0)).toEqual([]);

    // Clock rolls back to T0 - 1h; the regular sweep must correct the anchor.
    const rolledBack = T0 - HOUR;
    expect(q.pruneExpired(TTL_MS, rolledBack)).toEqual([]);

    // One normal TTL after the rollback sweep: both the read-only preview and
    // the mutating sweep must now expire the head rather than wait for 10:00.
    const afterTtl = rolledBack + TTL_MS + 1;
    expect(q.peekExpired(TTL_MS, afterTtl).map(t => t.turnId)).toEqual(['future-head']);
    expect(q.pruneExpired(TTL_MS, afterTtl).map(t => t.turnId)).toEqual(['future-head']);
  });

  it('retains unique whole-exact native acceptance across a three-hour wait and deferred write failure', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text)]);
    const later = markAt + 3 * 60 * 60_000;
    expect(q.peekExpired(TTL, later)).toEqual([]);
    expect(q.pruneExpired(TTL, later)).toEqual([]);
    expect(q.dropPendingTurn('t1')).toBeNull();
    q.ingest([queueOp('dequeue', later - markAt),
      { type: 'user', uuid: 'late-user', message: { role: 'user', content: text } },
      { type: 'assistant', uuid: 'late-answer', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'turn_duration', uuid: 'late-duration' },
    ] as TranscriptEvent[]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['t1']);
  });

  it('bounds a truncated native enqueue without whole-exact acceptance', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text.slice(-35))]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);
    expect(q.pruneExpired(TTL, markAt + 1_000 + CLI_QUEUE_HOLD_MAX_MS)).toEqual([]);
    expect(q.peekExpired(TTL, markAt + 1_001 + CLI_QUEUE_HOLD_MAX_MS).map(t => t.turnId)).toEqual(['t1']);
    expect(q.pruneExpired(TTL, markAt + 1_001 + CLI_QUEUE_HOLD_MAX_MS).map(t => t.turnId)).toEqual(['t1']);
  });

  it('does not give duplicate pending marks durable ownership of one enqueue', () => {
    const q = marked();
    q.mark('t2', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    q.ingest([queueOp('enqueue', 1_000, text), queueOp('enqueue', 2_000, text)]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, true]);
    expect(q.pruneExpired(TTL, markAt + 3 * 60 * 60_000).map(t => t.turnId)).toEqual(['t1', 't2']);
  });

  it('retains exact paste-wrapped acceptance but bounds residue-only acceptance', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, `<pasted_content id="abc">${text}</pasted_content id="abc">`)]);
    expect(q.peekExpired(TTL, markAt + 3 * 60 * 60_000)).toEqual([]);
    const sent = '<user_message>echo foo\\\nbar with enough content</user_message>';
    const weak = marked(sent);
    weak.ingest([queueOp('enqueue', 1_000, withSoftNewlineResidue(sent))]);
    expect(weak.pruneExpired(TTL, markAt + 3 * 60 * 60_000).map(t => t.turnId)).toEqual(['t1']);
  });

  it('stops holding when Claude returns to its prompt, then runs the normal TTL from there', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text)]);
    q.cliQueueDrained(markAt + 600_000);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
    expect(q.pruneExpired(TTL, markAt + 600_000 + TTL)).toEqual([]);
    expect(q.pruneExpired(TTL, markAt + 600_000 + TTL + 1).map(t => t.turnId)).toEqual(['t1']);
  });

  it('stops holding when a remove carries no content to match', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text), queueOp('remove', 50_000, undefined, 'dropped_by_hook')]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('does not hold a mark too short to identify its own enqueue', () => {
    const q = marked('test');
    q.ingest([queueOp('enqueue', 1_000, 'please run tests for the bridge module')]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('counts dequeues that share a millisecond', () => {
    const q = marked();
    q.ingest([
      queueOp('enqueue', 500, '<task-notification>done</task-notification>'),
      queueOp('enqueue', 1_000, text),
      queueOp('dequeue', 5_000),
      queueOp('dequeue', 5_000),
    ]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('matches a remove to its input by content, not by queue position', () => {
    const q = marked();
    q.ingest([
      queueOp('enqueue', 1_000, text),
      queueOp('enqueue', 1_500, '<task-notification>second in line</task-notification>'),
      queueOp('remove', 5_000, '<task-notification>second in line</task-notification>', 'absorbed_mid_turn'),
    ]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);
  });

  it('a new mark is not held by an enqueue that a cleared queue left behind', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text)]);
    q.clearPending();
    q.mark('t2', makeFingerprint(text), markAt + 2_000, normaliseForFingerprint(text));
    q.ingest([queueOp('enqueue', 4_000, text)]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(true);
    q.ingest([queueOp('dequeue', 5_000)]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
  });

  it('holds the next unstarted mark, not one that already started with the same text', () => {
    const q = marked();
    q.ingest([{ type: 'user', uuid: 'u1', timestamp: iso(500), message: { role: 'user', content: text } } as unknown as TranscriptEvent]);
    q.mark('t2', makeFingerprint(text), markAt + 1_000, normaliseForFingerprint(text));
    q.ingest([queueOp('enqueue', 2_000, text)]);
    expect(q.peek().filter(t => !t.isLocal).map(t => [t.turnId, t.started, isHeldInCliQueue(t)]))
      .toEqual([['t1', true, false], ['t2', false, true]]);
  });

  it('stops holding once the queue is no longer observable', () => {
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text)]);
    q.forgetCliQueue(markAt + 10_000);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
    expect(q.pruneExpired(TTL, markAt + 10_000 + TTL + 1).map(t => t.turnId)).toEqual(['t1']);
  });

  it('does not fold same-millisecond equal-length records with different content or command ids', () => {
    // Fleet transcripts contain 14 groups of same-ms records whose texts are
    // equal length but different (each remove carries its own commandUuid).
    // A length-based dedup key discarded the second record and drifted the
    // queue mirror: the second mark never held, or its release never applied.
    const A = 'please alpha the bridge module now';
    const B = 'please bravo the bridge module now';
    expect(A).not.toBe(B);
    expect(A.length).toBe(B.length);
    const q = new BridgeTurnQueue();
    q.mark('t1', makeFingerprint(A), markAt, normaliseForFingerprint(A));
    q.mark('t2', makeFingerprint(B), markAt, normaliseForFingerprint(B));
    q.ingest([
      queueOp('enqueue', 1_000, A, undefined, { commandUuid: 'u-A' }),
      queueOp('enqueue', 1_000, B, undefined, { commandUuid: 'u-B' }),
    ]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, true]);
    q.ingest([
      queueOp('remove', 2_000, A, 'cancelled', { commandUuid: 'u-A', deliveryId: 'd-A' }),
      queueOp('remove', 2_000, B, 'cancelled', { commandUuid: 'u-B', deliveryId: 'd-B' }),
    ]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([false, false]);
  });

  it('distinguishes same-ms same-content removes of distinct commands by commandUuid', () => {
    // Fleet transcripts also contain 5 groups of same-ms removes with IDENTICAL
    // text but different commandUuid (separate commands), vs 1 group sharing a
    // commandUuid (a genuine replay). A text-only key would fold the former.
    const q = marked();
    q.mark('t2', makeFingerprint(text), markAt + 100, normaliseForFingerprint(text));
    q.ingest([queueOp('enqueue', 1_000, text), queueOp('enqueue', 2_000, text)]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([true, true]);
    q.ingest([
      queueOp('remove', 3_000, text, 'absorbed_mid_turn', { commandUuid: 'u-1', deliveryId: 'd-1' }),
      queueOp('remove', 3_000, text, 'absorbed_mid_turn', { commandUuid: 'u-2', deliveryId: 'd-2' }),
    ]);
    expect(q.peek().map(isHeldInCliQueue)).toEqual([false, false]);
  });

  it('treats a same-ms same-content enqueue with no command id as a replay, leaving no ghost slot', () => {
    // enqueues carry no commandUuid: the same ms+text record replayed across a
    // transcript switch must fold to ONE mirror slot, or a later dequeue order
    // shifts and the next mark's release lands on the wrong item.
    const q = marked();
    q.ingest([queueOp('enqueue', 1_000, text), queueOp('enqueue', 1_000, text)]);
    q.ingest([queueOp('dequeue', 2_000)]);
    expect(isHeldInCliQueue(q.peek()[0])).toBe(false);
    q.mark('t2', makeFingerprint(text), markAt + 2_500, normaliseForFingerprint(text));
    q.ingest([queueOp('enqueue', 3_000, text), queueOp('dequeue', 3_500)]);
    expect(q.peek().map(turn => [turn.turnId, isHeldInCliQueue(turn)]))
      .toEqual([['t1', false], ['t2', false]]);
  });
});

describe('input the worker is still writing', () => {
  // Under tmux overload each chunk of a long first message waits on its own
  // send-keys, so typing it can outlast the TTL that runs from the mark.
  const TTL = 120_000;
  const markAt = Date.parse('2026-11-07T12:30:52.000Z');
  const text = '<user_message>a long first message typed into the composer chunk by chunk</user_message>';
  function marked(turnId = 't1', dispatchAttempt?: number): BridgeTurnQueue {
    const q = new BridgeTurnQueue();
    q.mark(turnId, makeFingerprint(text), markAt, normaliseForFingerprint(text), dispatchAttempt);
    return q;
  }

  it('keeps the mark while its write outlasts the TTL, so the submitted input still binds', () => {
    const started: string[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, turn => { started.push(turn.turnId); });
    q.mark('t1', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    q.holdForWrite('t1');
    expect(q.pruneExpired(TTL, markAt + 150_000)).toEqual([]);
    q.releaseWriteHold('t1', undefined, markAt + 155_000);
    expect(q.pruneExpired(TTL, markAt + 156_000)).toEqual([]);
    q.ingest([user('u1', text, new Date(markAt + 157_000).toISOString())]);
    expect(started).toEqual(['t1']);
  });

  it('runs the TTL from the moment the write settled', () => {
    const q = marked();
    q.holdForWrite('t1');
    q.releaseWriteHold('t1', undefined, markAt + 150_000);
    expect(q.pruneExpired(TTL, markAt + 150_000 + TTL)).toEqual([]);
    expect(q.pruneExpired(TTL, markAt + 150_000 + TTL + 1).map(t => t.turnId)).toEqual(['t1']);
  });

  it('holds only the exact turn and attempt being written', () => {
    const q = marked('t1', 2);
    q.mark('t2', makeFingerprint(text), markAt, normaliseForFingerprint(text));
    q.holdForWrite('t1', 1);
    q.holdForWrite('t3');
    expect(q.pruneExpired(TTL, markAt + TTL + 1).map(t => t.turnId)).toEqual(['t1', 't2']);
  });
});

// Real-shaped transcript (trimmed + sanitised from Claude Code 2.1.318): a Lark
// turn launches `run_in_background` Bash and ends; the task's
// `<task-notification>` then wakes the main thread, which answers on its own.
describe('Claude background-task wake turns', () => {
  const FIXTURE = new URL('./fixtures/claude-background-wake/wake-after-lark-turn.jsonl', import.meta.url);
  const LARK_PROMPT = '<user_message>盯一下 PR 的 CI，跑完告诉我结果</user_message>';

  /** Fixture events. `live` re-stamps them after `liveAfterMs` (records
   *  written while this queue watches); otherwise they keep their original,
   *  older timestamps (history a restarted worker replays). */
  function fixtureEvents(opts: { liveAfterMs?: number } = {}): TranscriptEvent[] {
    const events = readFileSync(FIXTURE, 'utf8').trim().split('\n').map(line => JSON.parse(line) as TranscriptEvent);
    if (opts.liveAfterMs === undefined) return events;
    const shift = opts.liveAfterMs + 1_000 - Date.parse(events[0].timestamp!);
    return events.map(ev => ({ ...ev, timestamp: new Date(Date.parse(ev.timestamp!) + shift).toISOString() }));
  }
  function withFinal(events: TranscriptEvent[], text: string): TranscriptEvent[] {
    return events.map(ev => ev.uuid === 'wake-a-final'
      ? { ...ev, message: { ...ev.message!, content: [{ type: 'text', text }] } }
      : ev);
  }
  function markLark(q: BridgeTurnQueue, turnId = 'lark-t1', prompt = LARK_PROMPT): void {
    q.mark(turnId, makeFingerprint(prompt), Date.now() - 60_000, normaliseForFingerprint(prompt));
  }
  function readyWake(q: BridgeTurnQueue) {
    const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    return { ready, wake: ready.find(turn => turn.isLocal) };
  }
  /** The worker's transcript-mode decision for a local turn. */
  async function suppressed(turn: ReturnType<typeof readyWake>['wake'], events: TranscriptEvent[], replyDelivery: 'send' | 'transcript') {
    const { trailingAssistantText } = await import('../src/services/claude-transcript.js');
    return shouldSuppressBridgeEmit({
      markTimeMs: turn!.markTimeMs,
      isLocal: turn!.isLocal,
      isScheduled: turn!.isScheduled,
      ...(turn!.isBackgroundWake ? { isBackgroundWake: true } : {}),
      finalText: trailingAssistantText(events, turn!.assistantUuids, {}),
      forwardLocalFinal: false,
    }, undefined, [], false, replyDelivery);
  }

  it('a live wake turn anchors to the launching Lark turn and is forwarded in transcript delivery', async () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    q.ingest(events);
    const { ready, wake } = readyWake(q);
    expect(ready.map(turn => turn.turnId)).toEqual(['lark-t1', 'local-headless-wake-a-final']);
    expect(wake).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'lark-t1', assistantUuids: ['wake-a-final'] });
    expect(await suppressed(wake, events, 'transcript')).toBe(false);
  });

  it('send delivery still suppresses the same wake turn', async () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    q.ingest(events);
    expect(await suppressed(readyWake(q).wake, events, 'send')).toBe(true);
  });

  it('a NOTHING_TO_SEND wake final stays silent in transcript delivery', async () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = withFinal(fixtureEvents({ liveAfterMs: Date.now() }), 'BOTMUX_NOTHING_TO_SEND');
    q.ingest(events);
    const { wake } = readyWake(q);
    expect(wake?.isBackgroundWake).toBe(true);
    expect(await suppressed(wake, events, 'transcript')).toBe(true);
  });

  it('anchors to the launching Lark turn, not a later one that ran in between', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const wakeAt = events.findIndex(ev => ev.uuid === 'wake-user');
    q.ingest(events.slice(0, wakeAt));
    q.mark('lark-t2', makeFingerprint('另一个问题'));
    q.ingest([user('lark-user-2', '另一个问题'), assistant('lark-a2', '答复'),
      { type: 'system', subtype: 'turn_duration', uuid: 'lark-duration-2' } as TranscriptEvent]);
    q.ingest(events.slice(wakeAt));
    expect(readyWake(q).wake).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'lark-t1' });
  });

  it('a wake replayed from before this queue existed stays an ordinary local turn', async () => {
    // Journal restore / rotation replays: the records predate the worker.
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents();
    q.ingest(events);
    const { wake } = readyWake(q);
    expect(wake?.isBackgroundWake).toBeFalsy();
    expect(await suppressed(wake, events, 'transcript')).toBe(true);
  });

  it('a wake whose notification the baseline absorbed stays an ordinary headless turn', () => {
    const q = new BridgeTurnQueue();
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const continuationAt = events.findIndex(ev => ev.uuid === 'wake-a-thinking');
    q.absorb(events.slice(0, continuationAt));
    q.ingest(events.slice(continuationAt));
    const { wake } = readyWake(q);
    expect(wake?.turnId).toBe('local-headless-wake-a-final');
    expect(wake?.isBackgroundWake).toBeFalsy();
  });

  it('a task launched from a terminal-typed turn has no anchor: its wake stays local', () => {
    const q = new BridgeTurnQueue();
    // An earlier Lark turn exists, but it is not the one that launched the task.
    q.mark('lark-t0', makeFingerprint('先看一下状态'));
    q.ingest([user('lark-user-0', '先看一下状态'), assistant('lark-a0', '状态正常'),
      { type: 'system', subtype: 'turn_duration', uuid: 'lark-duration-0' } as TranscriptEvent]);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    q.ingest(events);  // no Lark mark for this prompt: the launching turn is local
    const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    const wake = ready.find(turn => turn.assistantUuids.includes('wake-a-final'));
    expect(wake?.isBackgroundWake).toBeFalsy();
  });

  it('a sidechain notification does not open a wake turn', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() })
      .map(ev => ev.uuid === 'wake-user' ? { ...ev, isSidechain: true } : ev);
    q.ingest(events);
    expect(readyWake(q).wake?.isBackgroundWake).toBeFalsy();
  });

  it('a notification read while the Lark turn is still open neither splits it nor arms a wake', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    // Drop the Lark turn's duration marker: the notification lands inside it.
    const events = fixtureEvents({ liveAfterMs: Date.now() })
      .filter(ev => ev.uuid !== 'lark-duration' && ev.uuid !== 'lark-a-final');
    q.ingest(events);
    const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    expect(ready.map(turn => turn.turnId)).toEqual(['lark-t1']);
    expect(ready[0].assistantUuids).toEqual(['wake-a-final']);
    expect(ready.some(turn => turn.isBackgroundWake)).toBe(false);
  });

  /** A second Lark turn (`turnId`) that launches background task `taskId`, then
   *  ends — placed just before the fixture's wake notification. */
  function secondLarkLaunch(q: BridgeTurnQueue, events: TranscriptEvent[], turnId: string, taskId: string): TranscriptEvent[] {
    const prompt = '<user_message>另一个话题：跑下压测</user_message>';
    const wakeAt = Date.parse(events.find(ev => ev.uuid === 'wake-user')!.timestamp!);
    const iso = (offsetMs: number) => new Date(wakeAt - 30_000 + offsetMs).toISOString();
    q.mark(turnId, makeFingerprint(prompt), wakeAt - 31_000, normaliseForFingerprint(prompt));
    return [
      { type: 'user', uuid: `${turnId}-u`, timestamp: iso(0), message: { role: 'user', content: prompt } },
      { type: 'assistant', uuid: `${turnId}-launch`, timestamp: iso(10), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `call_${taskId}`, name: 'Bash', input: { command: 'run-load', run_in_background: true } }] } },
      { type: 'user', uuid: `${turnId}-ack`, timestamp: iso(20), toolUseResult: { backgroundTaskId: taskId }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call_${taskId}`, content: `Command running in background with ID: ${taskId}.` }] } },
      { type: 'assistant', uuid: `${turnId}-final`, timestamp: iso(30), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '压测已后台启动' }] } },
      { type: 'system', subtype: 'turn_duration', uuid: `${turnId}-duration`, timestamp: iso(40) },
    ] as TranscriptEvent[];
  }
  function notification(uuid: string, taskId: string, atMs: number): TranscriptEvent {
    return { type: 'user', uuid, timestamp: new Date(atMs).toISOString(), isSidechain: false, promptSource: 'system',
      message: { role: 'user', content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` } } as TranscriptEvent;
  }
  /** Ingest the fixture with `extra` notifications delivered right after (or,
   *  with `before`, right before) its own wake notification. */
  function wakeWithSiblings(q: BridgeTurnQueue, events: TranscriptEvent[], prelude: TranscriptEvent[], extra: (wakeAtMs: number) => TranscriptEvent[], before = false) {
    const wakeAt = events.findIndex(ev => ev.uuid === 'wake-user');
    q.ingest(events.slice(0, wakeAt));
    q.ingest(prelude);
    const siblings = extra(Date.parse(events[wakeAt].timestamp!));
    q.ingest(before ? [...siblings, ...events.slice(wakeAt)] : [events[wakeAt], ...siblings, ...events.slice(wakeAt + 1)]);
    return readyWake(q).ready.find(turn => turn.assistantUuids.includes('wake-a-final'));
  }

  it('notifications from tasks of two different Lark turns answered together fail closed', async () => {
    const q = new BridgeTurnQueue();
    markLark(q, 'om_topicA');
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const wake = wakeWithSiblings(q, events, secondLarkLaunch(q, events, 'om_topicB', 'taskB'),
      at => [notification('wake-b', 'taskB', at + 20)]);
    expect(wake?.turnId).toBe('local-headless-wake-a-final');
    expect(wake?.isBackgroundWake).toBeFalsy();
    expect(await suppressed(wake, events, 'transcript')).toBe(true);
  });

  it('notifications of two tasks launched by the same Lark turn still forward to it', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const wakeAt = Date.parse(events.find(ev => ev.uuid === 'wake-user')!.timestamp!);
    // Re-launch under the same anchor: the fixture's Lark turn also acks taskB.
    const launchB = { ...events.find(ev => ev.uuid === 'lark-ack')!, uuid: 'lark-ack-b',
      toolUseResult: { backgroundTaskId: 'taskB' } } as TranscriptEvent;
    const withB = events.flatMap(ev => ev.uuid === 'lark-ack' ? [ev, launchB] : [ev]);
    const wake = wakeWithSiblings(q, withB, [], () => [notification('wake-b', 'taskB', wakeAt + 20)]);
    expect(wake).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'lark-t1' });
  });

  for (const before of [false, true]) {
    it(`an anchored notification answered together with an unanchored one fails closed (unanchored ${before ? 'first' : 'second'})`, () => {
      const q = new BridgeTurnQueue();
      markLark(q);
      const events = fixtureEvents({ liveAfterMs: Date.now() });
      // taskZ was launched from the terminal (or before this worker): no anchor.
      const wake = wakeWithSiblings(q, events, [],
        at => [notification('wake-z', 'taskZ', before ? at - 20 : at + 20)], before);
      expect(wake?.turnId).toBe('local-headless-wake-a-final');
      expect(wake?.isBackgroundWake).toBeFalsy();
    });
  }

  it('a notification folded into a running Lark turn arms nothing even if that turn settles before the duration marker', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const byId = (id: string) => events.find(ev => ev.uuid === id)!;
    // The notice lands while the Lark turn is still collecting; the Lark
    // turn's final then settles it (released before its duration marker), so
    // the wake's answer arrives with nothing collecting and is synthesised.
    q.ingest(['lark-user-1', 'lark-a-launch', 'lark-ack', 'wake-user', 'lark-a-final'].map(byId));
    const first = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    expect(first.map(turn => turn.turnId)).toEqual(['lark-t1']);
    q.ingest(['wake-a-thinking', 'wake-a-final', 'wake-duration'].map(byId));
    const wake = readyWake(q).ready.find(turn => turn.assistantUuids.includes('wake-a-final'));
    expect(wake?.turnId).toBe('local-headless-wake-a-final');
    expect(wake?.isBackgroundWake).toBeFalsy();
  });

  /** Claude Code's API-error record (`isApiErrorMessage`, `<synthetic>` model). */
  function apiError(uuid: string, atMs: number, text = 'API Error: 500 {"type":"error","error":{"type":"api_error"}}'): TranscriptEvent {
    return { type: 'assistant', uuid, timestamp: new Date(atMs).toISOString(), isSidechain: false, isApiErrorMessage: true,
      message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] } } as TranscriptEvent;
  }
  /** Visible assistant text with no user record before it (a headless turn). */
  function laterText(uuid: string, atMs: number): TranscriptEvent {
    return { type: 'assistant', uuid, timestamp: new Date(atMs).toISOString(), isSidechain: false,
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '无关的后续输出' }] } } as TranscriptEvent;
  }

  it('a typed message that merely starts with the notification tag arms nothing', () => {
    // Bare (solo transcript) delivery puts a human's text into the CLI as-is;
    // only Claude Code's own notice record carries promptSource "system".
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() })
      .map(ev => ev.uuid === 'wake-user' ? { ...ev, promptSource: 'user' } : ev);
    q.ingest(events);
    const { wake } = readyWake(q);
    expect(wake?.turnId).toBe('local-headless-wake-a-final');
    expect(wake?.isBackgroundWake).toBeFalsy();
  });

  it('without turn_duration markers, an API error ends the wake: a later headless turn stays local', () => {
    // A transcript that never writes `turn_duration` (older Claude JSONL).
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() })
      .filter(ev => ev.subtype !== 'turn_duration');
    const byId = (id: string) => events.find(ev => ev.uuid === id)!;
    q.ingest(['lark-user-1', 'lark-a-launch', 'lark-ack', 'lark-a-final'].map(byId));
    q.noteDurationMarkerWaitExpired();
    expect(q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true }).map(turn => turn.turnId))
      .toEqual(['lark-t1']);
    const wakeAt = Date.parse(byId('wake-user').timestamp!);
    q.ingest([byId('wake-user'), apiError('wake-api-error', wakeAt + 2_000), laterText('later-a', wakeAt + 60_000)]);
    const later = readyWake(q).ready.find(turn => turn.assistantUuids.includes('later-a'));
    expect(later?.turnId).toBe('local-headless-later-a');
    expect(later?.isBackgroundWake).toBeFalsy();
    expect(later?.replyAnchorTurnId).toBeUndefined();
  });

  it('marker-less wake keeps a pre-text tool response open across its same-ID visible suffix', () => {
    // While a background wake is armed, a text-less leading tool_use must
    // buffer the response id and pending tool ids; the first visible suffix
    // synthesises the headless wake turn and must correlate back to that tool
    // block. Otherwise the suffix is accepted as completed while the tool has
    // not returned.
    const q = new BridgeTurnQueue();
    markLark(q, 'om_wake_split_tool', '盯一下后台任务');
    const t = Date.now();
    const isoAt = (ms: number) => new Date(ms).toISOString();
    q.ingest([
      user('w2-launch-user', '盯一下后台任务', isoAt(t)),
      { type: 'assistant', uuid: 'w2-launch-tool', timestamp: isoAt(t + 10), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call-task', name: 'Bash', input: { command: 'watch' } }] } } as TranscriptEvent,
      { type: 'user', uuid: 'w2-launch-ack', timestamp: isoAt(t + 20), isSidechain: false,
        toolUseResult: { backgroundTaskId: 'task-w2' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-task', content: 'running' }] } } as TranscriptEvent,
      { type: 'assistant', uuid: 'w2-launch-final', timestamp: isoAt(t + 30), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已启动' }] } } as TranscriptEvent,
    ]);
    q.noteDurationMarkerWaitExpired();
    expect(q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true })
      .map(turn => turn.turnId)).toEqual(['om_wake_split_tool']);

    // The settled task's completion notice opens the background wake.
    q.ingest([{ type: 'user', uuid: 'w2-wake-notice', timestamp: isoAt(t + 1_000), isSidechain: false,
      promptSource: 'system',
      message: { role: 'user', content: '<task-notification>\n<task-id>task-w2</task-id>\n<status>completed</status>\n</task-notification>' } } as TranscriptEvent]);

    // Text-less leading tool block of the wake response (shared message id).
    q.ingest([{ type: 'assistant', uuid: 'w2-wake-tool', timestamp: isoAt(t + 1_100), isSidechain: false,
      message: { id: 'w2-resp', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
        content: [{ type: 'tool_use', id: 'w2-call', name: 'Bash', input: { command: 'check' } }] } } as TranscriptEvent]);
    // Visible suffix of the SAME response; no tool result yet.
    q.ingest([{ type: 'assistant', uuid: 'w2-wake-suffix', parentUuid: 'w2-wake-tool', timestamp: isoAt(t + 1_200), isSidechain: false,
      message: { id: 'w2-resp', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
        content: [{ type: 'text', text: 'Checking the result.' }] } } as TranscriptEvent]);

    const wakeHead = q.peek()[0];
    expect(wakeHead).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'om_wake_split_tool' });
    expect(q.getOpenTurnEvidence(wakeHead!).unmatchedToolUseCount).toBe(1);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);

    // Tool result, then the next response closes the wake on its duration marker.
    q.ingest([{ type: 'user', uuid: 'w2-wake-result', parentUuid: 'w2-wake-tool', timestamp: isoAt(t + 8_000), isSidechain: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w2-call', content: 'ok' }] } } as TranscriptEvent]);
    q.ingest([
      { type: 'assistant', uuid: 'w2-wake-final', parentUuid: 'w2-wake-result', timestamp: isoAt(t + 8_200), isSidechain: false,
        message: { id: 'w2-resp-final', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done.' }] } } as TranscriptEvent,
      { type: 'system', subtype: 'turn_duration', uuid: 'w2-wake-duration', parentUuid: 'w2-wake-final', timestamp: isoAt(t + 8_200), isSidechain: false } as TranscriptEvent,
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    const wake = ready.find(turn => turn.isBackgroundWake);
    expect(wake).toMatchObject({
      isBackgroundWake: true,
      replyAnchorTurnId: 'om_wake_split_tool',
      terminalOutcome: { status: 'completed' },
    });
    expect(wake?.assistantUuids).toEqual(['w2-wake-suffix', 'w2-wake-final']);
  });

  it('marker-less wake resets the pre-text tool response identity at a new api-request boundary', () => {
    // A text-less tool response is buffered on the armed wake. Its tool result
    // arrives, then an authoritative main-thread api-request starts the next
    // model request. A final that reuses the same message id (proxy id reuse)
    // after that boundary must settle as the new response instead of being
    // correlated as a sibling of the pre-request tool block.
    const q = new BridgeTurnQueue();
    markLark(q, 'om_r3_request_boundary', '盯一下后台任务');
    const t = Date.now();
    const isoAt = (ms: number) => new Date(ms).toISOString();
    q.ingest([
      user('r3b-launch-user', '盯一下后台任务', isoAt(t)),
      { type: 'assistant', uuid: 'r3b-launch-tool', timestamp: isoAt(t + 10), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call-task', name: 'Bash', input: { command: 'watch' } }] } } as TranscriptEvent,
      { type: 'user', uuid: 'r3b-launch-ack', timestamp: isoAt(t + 20), isSidechain: false,
        toolUseResult: { backgroundTaskId: 'task-r3b' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-task', content: 'running' }] } } as TranscriptEvent,
      { type: 'assistant', uuid: 'r3b-launch-final', timestamp: isoAt(t + 30), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已启动' }] } } as TranscriptEvent,
    ]);
    q.noteDurationMarkerWaitExpired();
    expect(q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true })
      .map(turn => turn.turnId)).toEqual(['om_r3_request_boundary']);

    q.ingest([{ type: 'user', uuid: 'r3b-wake-notice', timestamp: isoAt(t + 1_000), isSidechain: false,
      promptSource: 'system',
      message: { role: 'user', content: '<task-notification>\n<task-id>task-r3b</task-id>\n<status>completed</status>\n</task-notification>' } } as TranscriptEvent]);

    q.ingest([{ type: 'assistant', uuid: 'r3b-wake-tool', timestamp: isoAt(t + 1_100), isSidechain: false,
      message: { id: 'w1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
        content: [{ type: 'tool_use', id: 'tu-tool', name: 'Bash', input: { command: 'check' } }] } } as TranscriptEvent]);
    q.ingest([{ type: 'user', uuid: 'r3b-wake-result', timestamp: isoAt(t + 1_200), isSidechain: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-tool', content: 'ok' }] } } as TranscriptEvent]);
    q.ingest([{ type: 'api-request', id: 'req-new-r3b', timestamp: isoAt(t + 1_300), querySource: 'repl_main_thread' } as TranscriptEvent]);
    q.ingest([{ type: 'assistant', uuid: 'r3b-wake-final', timestamp: isoAt(t + 1_400), isSidechain: false,
      message: { id: 'w1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done.' }] } } as TranscriptEvent]);

    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    const wake = ready.find(turn => turn.isBackgroundWake);
    expect(wake).toMatchObject({
      isBackgroundWake: true,
      replyAnchorTurnId: 'om_r3_request_boundary',
      terminalOutcome: { status: 'completed' },
    });
    expect(wake?.assistantUuids).toEqual(['r3b-wake-final']);
  });

  it.each([
    ['Stop hook feedback', {
      type: 'user', uuid: 'w-hook-feedback', isMeta: true,
      message: { role: 'user', content: 'Stop hook feedback: rewrite the answer.' },
    }],
    ['continuation attachment', {
      type: 'attachment', uuid: 'w-hook-attachment',
      attachment: { type: 'hook_blocking_error', hookEvent: 'Stop', hookName: 'Stop' },
    }],
    ['blocking summary', {
      type: 'system', subtype: 'stop_hook_summary', uuid: 'w-hook-summary',
      preventedContinuation: false, hookAdditionalContext: ['Continue.'],
    }],
  ] satisfies [string, TranscriptEvent][])(
    'pre-text wake clears the buffered tool identity at the %s boundary before headless synthesis',
    (_label, hookEv) => {
      // The wake is armed but has no visible text yet (collecting === null);
      // the split tool response identity lives on pendingBackgroundWake. A
      // Stop-hook forced continuation is a response boundary there too: the
      // buffered id must be dropped so the same-id final synthesises a
      // settleable headless wake turn instead of sticking to the old tool.
      const q = new BridgeTurnQueue();
      markLark(q, 'om_r5_wake_hook', '盯一下后台任务');
      const t = Date.now();
      const isoAt = (ms: number) => new Date(ms).toISOString();
      q.ingest([
        user('r5-launch-user', '盯一下后台任务', isoAt(t)),
        { type: 'assistant', uuid: 'r5-launch-tool', timestamp: isoAt(t + 10), isSidechain: false,
          message: { role: 'assistant', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'call-task', name: 'Bash', input: { command: 'watch' } }] } } as TranscriptEvent,
        { type: 'user', uuid: 'r5-launch-ack', timestamp: isoAt(t + 20), isSidechain: false,
          toolUseResult: { backgroundTaskId: 'task-r5' },
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-task', content: 'running' }] } } as TranscriptEvent,
        { type: 'assistant', uuid: 'r5-launch-final', timestamp: isoAt(t + 30), isSidechain: false,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已启动' }] } } as TranscriptEvent,
      ]);
      q.noteDurationMarkerWaitExpired();
      q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });

      q.ingest([{ type: 'user', uuid: 'r5-wake-notice', timestamp: isoAt(t + 1_000), isSidechain: false,
        promptSource: 'system',
        message: { role: 'user', content: '<task-notification>\n<task-id>task-r5</task-id>\n<status>completed</status>\n</task-notification>' } } as TranscriptEvent]);

      // Text-less tool block of the wake response is buffered on the wake.
      q.ingest([{ type: 'assistant', uuid: 'r5-wake-tool', timestamp: isoAt(t + 1_100), isSidechain: false,
        message: { id: 'w1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
          content: [{ type: 'tool_use', id: 'tu-tool', name: 'Bash', input: { command: 'check' } }] } } as TranscriptEvent]);
      // Stop-hook forced continuation arrives while still pre-text.
      q.ingest([hookEv]);
      // The post-continuation visible final reuses message id w1.
      q.ingest([{ type: 'assistant', uuid: 'r5-wake-final', timestamp: isoAt(t + 1_400), isSidechain: false,
        message: { id: 'w1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done.' }] } } as TranscriptEvent]);

      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      const wake = ready.find(turn => turn.isBackgroundWake);
      expect(wake).toMatchObject({
        isBackgroundWake: true,
        replyAnchorTurnId: 'om_r5_wake_hook',
        terminalOutcome: { status: 'completed' },
      });
      expect(wake?.assistantUuids).toEqual(['r5-wake-final']);
    },
  );

  it('holds a background wake at the idle terminalBoundary while its split tool is unresolved and keeps the final anchored', () => {
    // R7 P2: ingest-side correlation only suppresses terminalObserved. The
    // idle terminalBoundary drain can still pop the local isBackgroundWake
    // headless turn mid-tool (local turns skip the non-local open-turn and
    // Scenario3 re-attached holds). The later real final would then synthesise
    // a fresh local-headless turn and lose isBackgroundWake/replyAnchorTurnId.
    // The idle drain must hold the wake (bounded) through tool result -> final.
    const q = new BridgeTurnQueue();
    markLark(q, 'om_r7_chain', '盯一下后台任务');
    const t = Date.now();
    const isoAt = (ms: number) => new Date(ms).toISOString();
    q.ingest([
      user('r7-launch-user', '盯一下后台任务', isoAt(t)),
      { type: 'assistant', uuid: 'r7-launch-tool', timestamp: isoAt(t + 10), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call-task', name: 'Bash', input: { command: 'watch' } }] } } as TranscriptEvent,
      { type: 'user', uuid: 'r7-launch-ack', timestamp: isoAt(t + 20), isSidechain: false,
        toolUseResult: { backgroundTaskId: 'task-r7' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-task', content: 'running' }] } } as TranscriptEvent,
      { type: 'assistant', uuid: 'r7-launch-final', timestamp: isoAt(t + 30), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已启动' }] } } as TranscriptEvent,
    ]);
    q.noteDurationMarkerWaitExpired();
    q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });

    q.ingest([{ type: 'user', uuid: 'r7-wake-notice', timestamp: isoAt(t + 1_000), isSidechain: false,
      promptSource: 'system',
      message: { role: 'user', content: '<task-notification>\n<task-id>task-r7</task-id>\n<status>completed</status>\n</task-notification>' } } as TranscriptEvent]);

    // Text-less tool response buffered on the wake.
    q.ingest([{ type: 'assistant', uuid: 'r7-wake-tool', timestamp: isoAt(t + 1_100), isSidechain: false,
      message: { id: 'm1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
        content: [{ type: 'tool_use', id: 'tu-tool', name: 'Bash', input: { command: 'check' } }] } } as TranscriptEvent]);
    // Same-ID visible suffix synthesises the local background-wake headless turn.
    q.ingest([{ type: 'assistant', uuid: 'r7-wake-suffix', parentUuid: 'r7-wake-tool', timestamp: isoAt(t + 1_200), isSidechain: false,
      message: { id: 'm1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content',
        content: [{ type: 'text', text: 'Checking the result.' }] } } as TranscriptEvent]);

    const wakeHead = q.peek()[0];
    expect(wakeHead).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'om_r7_chain' });
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    // The screen-idle terminalBoundary drain must not pop the wake mid-tool.
    expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);
    expect(q.peek()[0]).toBe(wakeHead);

    // Tool result resolves the pending tool; the next response final closes it.
    q.ingest([{ type: 'user', uuid: 'r7-wake-result', parentUuid: 'r7-wake-tool', timestamp: isoAt(t + 8_000), isSidechain: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-tool', content: 'ok' }] } } as TranscriptEvent]);
    q.ingest([{ type: 'assistant', uuid: 'r7-wake-final', parentUuid: 'r7-wake-result', timestamp: isoAt(t + 8_200), isSidechain: false,
      message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done.' }] } } as TranscriptEvent]);

    const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    const wake = ready.find(turn => turn.isBackgroundWake);
    expect(wake).toMatchObject({
      isBackgroundWake: true,
      replyAnchorTurnId: 'om_r7_chain',
      terminalOutcome: { status: 'completed' },
    });
    expect(wake?.assistantUuids).toEqual(['r7-wake-suffix', 'r7-wake-final']);
  });

  it('reconciles a pre-text tool result against the armed wake buffer before suffix synthesis', () => {
    // When the tool result lands while the wake is still in its text-less
    // pre-text phase, its tool id must leave the wake buffer so the headless
    // turn synthesised from the later same-response suffix does not inherit a
    // stale unmatched-tool count.
    const q = new BridgeTurnQueue();
    markLark(q, 'om_r3_result_align', '盯一下后台任务');
    const t = Date.now();
    const isoAt = (ms: number) => new Date(ms).toISOString();
    q.ingest([
      user('r3c-launch-user', '盯一下后台任务', isoAt(t)),
      { type: 'assistant', uuid: 'r3c-launch-tool', timestamp: isoAt(t + 10), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call-task', name: 'Bash', input: { command: 'watch' } }] } } as TranscriptEvent,
      { type: 'user', uuid: 'r3c-launch-ack', timestamp: isoAt(t + 20), isSidechain: false,
        toolUseResult: { backgroundTaskId: 'task-r3c' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-task', content: 'running' }] } } as TranscriptEvent,
      { type: 'assistant', uuid: 'r3c-launch-final', timestamp: isoAt(t + 30), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已启动' }] } } as TranscriptEvent,
    ]);
    q.noteDurationMarkerWaitExpired();
    q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });

    q.ingest([{ type: 'user', uuid: 'r3c-wake-notice', timestamp: isoAt(t + 1_000), isSidechain: false,
      promptSource: 'system',
      message: { role: 'user', content: '<task-notification>\n<task-id>task-r3c</task-id>\n<status>completed</status>\n</task-notification>' } } as TranscriptEvent]);
    q.ingest([{ type: 'assistant', uuid: 'r3c-wake-tool', timestamp: isoAt(t + 1_100), isSidechain: false,
      message: { id: 'w1', role: 'assistant', stop_reason: 'prohibited_content',
        content: [{ type: 'tool_use', id: 'tu-tool', name: 'Bash', input: { command: 'check' } }] } } as TranscriptEvent]);
    q.ingest([{ type: 'user', uuid: 'r3c-wake-result', timestamp: isoAt(t + 1_200), isSidechain: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-tool', content: 'ok' }] } } as TranscriptEvent]);
    q.ingest([{ type: 'assistant', uuid: 'r3c-wake-suffix', parentUuid: 'r3c-wake-tool', timestamp: isoAt(t + 1_300), isSidechain: false,
      message: { id: 'w1', role: 'assistant', stop_reason: 'prohibited_content',
        content: [{ type: 'text', text: 'Checking the result.' }] } } as TranscriptEvent]);

    const head = q.peek()[0];
    expect(head).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'om_r3_result_align' });
    expect(q.getOpenTurnEvidence(head!).unmatchedToolUseCount).toBe(0);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
  });

  it('a wake cut by a provider error before any text lends nothing to a later headless turn (marker-writing transcript)', () => {
    // The Lark turn closed with its duration marker; the wake turn is cut by a
    // server error and writes no marker of its own; later assistant text
    // arrives with no user record before it.
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const wakeAt = events.findIndex(ev => ev.uuid === 'wake-user');
    const wakeAtMs = Date.parse(events[wakeAt].timestamp!);
    q.ingest([...events.slice(0, wakeAt + 1),
      apiError('wake-api-error', wakeAtMs + 2_000),
      laterText('later-a', wakeAtMs + 60_000)]);
    const later = readyWake(q).ready.find(turn => turn.assistantUuids.includes('later-a'));
    expect(later?.turnId).toBe('local-headless-later-a');
    expect(later?.isBackgroundWake).toBeFalsy();
    expect(later?.replyAnchorTurnId).toBeUndefined();
  });

  it('a wake cut by an API error before any text is not forwarded even if Claude carries on in the same turn', () => {
    // "Connection lost mid-response" is written as an API-error record, after
    // which Claude Code may keep going. The error fails the wake the same way
    // it fails a turn that is already collecting: no forwarded answer.
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const wakeAt = events.findIndex(ev => ev.uuid === 'wake-user');
    const cut = apiError('wake-api-error', Date.parse(events[wakeAt].timestamp!) + 1_000,
      'API Error: Connection lost mid-response. The response above may be incomplete.');
    q.ingest([...events.slice(0, wakeAt + 1), cut, ...events.slice(wakeAt + 1)]);
    const { wake } = readyWake(q);
    expect(wake?.turnId).toBe('local-headless-wake-a-final');
    expect(wake?.isBackgroundWake).toBeFalsy();
  });

  it('a wake that ends without visible text is closed by its own duration marker', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const byId = (id: string) => events.find(ev => ev.uuid === id)!;
    const wakeAtMs = Date.parse(byId('wake-user').timestamp!);
    q.ingest([...events.slice(0, events.findIndex(ev => ev.uuid === 'wake-user') + 1),
      byId('wake-a-thinking'), byId('wake-duration'),
      laterText('later-a', wakeAtMs + 60_000)]);
    const later = readyWake(q).ready.find(turn => turn.assistantUuids.includes('later-a'));
    expect(later?.turnId).toBe('local-headless-later-a');
    expect(later?.isBackgroundWake).toBeFalsy();
  });

  it('reports the launching turn of each running background task, once', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    q.ingest(events.slice(0, events.findIndex(ev => ev.uuid === 'wake-user')));
    expect(q.backgroundTaskAnchorTurnIds(['bxfr0j2hg', 'bxfr0j2hg', 'unknown-task'])).toEqual(['lark-t1']);
    expect(q.backgroundTaskAnchorTurnIds([])).toEqual([]);
  });

  /** A main-thread `run_in_background` launch (tool_use + its ack) at `atMs`. */
  function launchRecords(prefix: string, taskId: string, atMs: number): TranscriptEvent[] {
    return [
      { type: 'assistant', uuid: `${prefix}-launch`, timestamp: new Date(atMs).toISOString(), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `call_${taskId}`, name: 'Bash', input: { command: 'watch-ci', run_in_background: true } }] } },
      { type: 'user', uuid: `${prefix}-ack`, timestamp: new Date(atMs + 50).toISOString(), isSidechain: false,
        toolUseResult: { backgroundTaskId: taskId },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call_${taskId}`, content: `Command running in background with ID: ${taskId}.` }] } },
    ] as TranscriptEvent[];
  }
  /** The notice Claude Code folds into a turn already under way. */
  function absorbedNotice(uuid: string, taskId: string, atMs: number): TranscriptEvent {
    return { type: 'attachment', uuid, timestamp: new Date(atMs).toISOString(), isSidechain: false,
      attachment: { type: 'queued_command', commandMode: 'task-notification',
        prompt: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` } } as TranscriptEvent;
  }
  function duration(uuid: string, atMs: number): TranscriptEvent {
    return { type: 'system', subtype: 'turn_duration', uuid, timestamp: new Date(atMs).toISOString(), isSidechain: false } as TranscriptEvent;
  }

  it('a task the wake turn launches before it says anything inherits the wake\'s anchor', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const wakeAt = events.findIndex(ev => ev.uuid === 'wake-user');
    const t = Date.parse(events[wakeAt].timestamp!);
    q.ingest([...events.slice(0, wakeAt + 1), ...launchRecords('relaunch', 'task2', t + 1_000), ...events.slice(wakeAt + 1)]);
    expect(q.backgroundTaskAnchorTurnIds(['task2'])).toEqual(['lark-t1']);
    q.ingest([notification('wake2-user', 'task2', t + 120_000), laterText('wake2-final', t + 125_000), duration('wake2-duration', t + 126_000)]);
    const wake2 = readyWake(q).ready.find(turn => turn.assistantUuids.includes('wake2-final'));
    expect(wake2).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'lark-t1' });
  });

  for (const [form, position] of [['attachment', 'before'], ['attachment', 'after'], ['user record', 'after']] as const) {
    it(`a folded notice of another topic's task fails the wake closed (${form}, absorbed ${position} its first text)`, () => {
      const q = new BridgeTurnQueue();
      markLark(q, 'om_topicA');
      const events = fixtureEvents({ liveAfterMs: Date.now() });
      const wakeAt = events.findIndex(ev => ev.uuid === 'wake-user');
      const t = Date.parse(events[wakeAt].timestamp!);
      q.ingest(events.slice(0, wakeAt));
      q.ingest(secondLarkLaunch(q, events, 'om_topicB', 'taskB'));
      const foldAt = events.findIndex(ev => ev.uuid === (position === 'before' ? 'wake-a-thinking' : 'wake-duration'));
      const fold = form === 'attachment' ? absorbedNotice('fold-b', 'taskB', t + 3_000) : notification('fold-b', 'taskB', t + 3_000);
      q.ingest([...events.slice(wakeAt, foldAt), fold, ...events.slice(foldAt)]);
      const wake = readyWake(q).ready.find(turn => turn.assistantUuids.includes('wake-a-final'));
      expect(wake?.turnId).toBe('local-headless-wake-a-final');
      expect(wake?.isBackgroundWake).toBeFalsy();
      expect(wake?.replyAnchorTurnId).toBeUndefined();
    });
  }

  it('a folded notice of a task without an anchor fails the wake closed', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const foldAt = events.findIndex(ev => ev.uuid === 'wake-duration');
    const t = Date.parse(events[foldAt].timestamp!);
    q.ingest([...events.slice(0, foldAt), absorbedNotice('fold-z', 'taskZ', t - 100), ...events.slice(foldAt)]);
    expect(readyWake(q).wake?.isBackgroundWake).toBeFalsy();
  });

  it('a folded notice of a task from the same Lark turn keeps the wake forwarded', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() });
    const launchB = { ...events.find(ev => ev.uuid === 'lark-ack')!, uuid: 'lark-ack-b',
      toolUseResult: { backgroundTaskId: 'taskB' } } as TranscriptEvent;
    const withB = events.flatMap(ev => ev.uuid === 'lark-ack' ? [ev, launchB] : [ev]);
    const foldAt = withB.findIndex(ev => ev.uuid === 'wake-duration');
    const t = Date.parse(withB[foldAt].timestamp!);
    q.ingest([...withB.slice(0, foldAt), absorbedNotice('fold-b', 'taskB', t - 100), ...withB.slice(foldAt)]);
    expect(readyWake(q).wake).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'lark-t1' });
  });

  it('without turn_duration markers, a rate-limit record also ends the wake', () => {
    const q = new BridgeTurnQueue();
    markLark(q);
    const events = fixtureEvents({ liveAfterMs: Date.now() })
      .filter(ev => ev.subtype !== 'turn_duration');
    const byId = (id: string) => events.find(ev => ev.uuid === id)!;
    q.ingest(['lark-user-1', 'lark-a-launch', 'lark-ack', 'lark-a-final'].map(byId));
    q.noteDurationMarkerWaitExpired();
    q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    const wakeAt = Date.parse(byId('wake-user').timestamp!);
    const limited = { ...apiError('wake-limited', wakeAt + 2_000, 'API Error: Rate limit reached'), error: 'rate_limit' } as TranscriptEvent;
    q.ingest([byId('wake-user'), limited, laterText('later-a', wakeAt + 60_000)]);
    const later = readyWake(q).ready.find(turn => turn.assistantUuids.includes('later-a'));
    expect(later?.isBackgroundWake).toBeFalsy();
  });
});

describe('BridgeTurnQueue non-terminal Monitor mid-stream wake tagging & leading CoT observer', () => {
  function ts(baseMs: number, offsetMs: number): string {
    return new Date(baseMs + offsetMs).toISOString();
  }

  function monitorAck(
    uuid: string,
    atMs: number,
    taskId: string,
    opts: { persistent: boolean; timeoutMs?: number } = { persistent: false, timeoutMs: 1_800_000 },
  ): TranscriptEvent {
    return {
      type: 'user',
      uuid,
      timestamp: new Date(atMs).toISOString(),
      isSidechain: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${taskId}`, content: 'Monitor started' }] },
      toolUseResult: { taskId, timeoutMs: opts.timeoutMs ?? 1_800_000, persistent: opts.persistent },
    } as TranscriptEvent;
  }

  function bgAck(
    uuid: string,
    atMs: number,
    result: Record<string, unknown>,
  ): TranscriptEvent {
    return {
      type: 'user',
      uuid,
      timestamp: new Date(atMs).toISOString(),
      isSidechain: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${uuid}`, content: 'started' }] },
      toolUseResult: result,
    } as TranscriptEvent;
  }

  function noticeEv(
    uuid: string,
    atMs: number,
    content: string,
    extra: Record<string, unknown> = {},
  ): TranscriptEvent {
    return {
      type: 'user',
      uuid,
      timestamp: new Date(atMs).toISOString(),
      isSidechain: false,
      promptSource: 'system',
      turnOrigin: 'task_notification',
      message: { role: 'user', content },
      ...extra,
    } as TranscriptEvent;
  }

  function attachedNoticeEv(uuid: string, atMs: number, content: string): TranscriptEvent {
    return {
      type: 'attachment',
      uuid,
      timestamp: new Date(atMs).toISOString(),
      isSidechain: false,
      attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: content },
    } as unknown as TranscriptEvent;
  }

  function textEv(uuid: string, atMs: number, text: string, stopReason = 'end_turn'): TranscriptEvent {
    return {
      type: 'assistant',
      uuid,
      timestamp: new Date(atMs).toISOString(),
      isSidechain: false,
      message: { role: 'assistant', stop_reason: stopReason, content: [{ type: 'text', text }] },
    } as TranscriptEvent;
  }

  function durationEv(uuid: string, atMs: number): TranscriptEvent {
    return {
      type: 'system',
      subtype: 'turn_duration',
      uuid,
      timestamp: new Date(atMs).toISOString(),
    } as TranscriptEvent;
  }

  function larkUserEv(uuid: string, atMs: number, text: string): TranscriptEvent {
    return {
      type: 'user',
      uuid,
      timestamp: new Date(atMs).toISOString(),
      isSidechain: false,
      promptSource: 'user',
      message: { role: 'user', content: text },
    } as TranscriptEvent;
  }

  it('marks Lark-launched bounded Monitor mid-stream wake with wakeNonTerminalMonitor and preserves dispatchAttempt', () => {
    const base = Date.now() + 1_000;
    const q = new BridgeTurnQueue();
    q.mark('om_main', '盯一下构建', base, '盯一下构建', 3);
    q.ingest([
      larkUserEv('u1', base + 100, '盯一下构建'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false, timeoutMs: 1_800_000 }),
      textEv('a1', base + 300, '已开始后台盯构建'),
      durationEv('d1', base + 400),
      noticeEv('n1', base + 10_000, '<task-notification>\n<task-id>m1</task-id>\n<result>step 2 running</result>\n</task-notification>'),
      textEv('a2', base + 10_500, '继续等待…'),
      durationEv('d2', base + 10_600),
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready.map(t => t.turnId)).toEqual(['om_main', 'local-headless-a2']);
    expect(ready[0].wakeNonTerminalMonitor).toBeUndefined();
    expect(ready[1]).toMatchObject({
      turnId: 'local-headless-a2',
      isLocal: true,
      isBackgroundWake: true,
      replyAnchorTurnId: 'om_main',
      replyAnchorDispatchAttempt: 3,
      wakeNonTerminalMonitor: true,
    });
  });

  it('fails open (never sets wakeNonTerminalMonitor) on terminal statuses, Monitor expiry, expiresAtMs boundary, persistent:true, non-Monitor, unknown taskId, spoofed promptSource, and id-less notifications', () => {
    const base = Date.now() + 1_000;
    const cases: Array<{ name: string; build: () => TranscriptEvent[] }> = [
      ...(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'error'] as const).map(status => ({
        name: `terminal status=${status}`,
        build: () => [
          monitorAck('ack', base + 200, 'm1', { persistent: false, timeoutMs: 1_800_000 }),
          textEv('a1', base + 300, 'watching'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, `<task-notification>\n<task-id>m1</task-id>\n<status>${status}</status>\n</task-notification>`),
        ],
      })),
      {
        name: 'Monitor 30m [Monitor expired...] notification without <status>',
        build: () => [
          monitorAck('ack', base + 200, 'm1', { persistent: false, timeoutMs: 1_800_000 }),
          textEv('a1', base + 300, 'watching'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>[Monitor expired after 30m]</result>\n</task-notification>'),
        ],
      },
      {
        name: 'atMs === expiresAtMs exact boundary',
        build: () => [
          monitorAck('ack', base + 200, 'm1', { persistent: false, timeoutMs: 60_000 }),
          textEv('a1', base + 300, 'watching'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 200 + 60_000, '<task-notification>\n<task-id>m1</task-id>\n<result>late line</result>\n</task-notification>'),
        ],
      },
      {
        name: 'atMs > expiresAtMs past deadline',
        build: () => [
          monitorAck('ack', base + 200, 'm1', { persistent: false, timeoutMs: 60_000 }),
          textEv('a1', base + 300, 'watching'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 200 + 60_001, '<task-notification>\n<task-id>m1</task-id>\n<result>late line</result>\n</task-notification>'),
        ],
      },
      {
        name: 'persistent: true alert Monitor',
        build: () => [
          monitorAck('ack', base + 200, 'm-alert', { persistent: true, timeoutMs: 0 }),
          textEv('a1', base + 300, 'watching alerts'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m-alert</task-id>\n<result>ALERT: error spike</result>\n</task-notification>'),
        ],
      },
      {
        name: 'status-less subagent notification',
        build: () => [
          bgAck('ack', base + 200, { isAsync: true, status: 'async_launched', agentId: 'ag-1' }),
          textEv('a1', base + 300, 'dispatched'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>ag-1</task-id>\n<summary>subagent update</summary>\n</task-notification>'),
        ],
      },
      {
        name: 'status-less background shell notification',
        build: () => [
          bgAck('ack', base + 200, { backgroundTaskId: 'sh-1' }),
          textEv('a1', base + 300, 'dispatched'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>sh-1</task-id>\n<summary>shell update</summary>\n</task-notification>'),
        ],
      },
      {
        name: 'unknown taskId',
        build: () => [
          textEv('a1', base + 300, 'ok'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>unknown-m</task-id>\n<result>line</result>\n</task-notification>'),
        ],
      },
      {
        name: 'human-typed <task-notification> (promptSource !== system)',
        build: () => [
          monitorAck('ack', base + 200, 'm1', { persistent: false, timeoutMs: 1_800_000 }),
          textEv('a1', base + 300, 'watching'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>line</result>\n</task-notification>', { promptSource: 'user' }),
        ],
      },
      {
        name: 'id-less <task-notification> after Monitor notice',
        build: () => [
          monitorAck('ack', base + 200, 'm1', { persistent: false, timeoutMs: 1_800_000 }),
          textEv('a1', base + 300, 'watching'),
          durationEv('d1', base + 400),
          noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>line</result>\n</task-notification>'),
          noticeEv('n2', base + 5_100, '<task-notification>\n<summary>no id</summary>\n</task-notification>'),
        ],
      },
    ];

    for (const tc of cases) {
      const q = new BridgeTurnQueue();
      q.mark('om_main', 'start task', base, 'start task', 1);
      q.ingest([
        larkUserEv('u1', base + 100, 'start task'),
        ...tc.build(),
        textEv('a-wake', base + 90_000, 'wake output'),
        durationEv('d-wake', base + 90_100),
      ]);
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      const wake = ready.find(t => t.turnId === 'local-headless-a-wake');
      expect(wake, tc.name).toBeDefined();
      expect(wake?.wakeNonTerminalMonitor, tc.name).toBeUndefined();
    }
  });

  it('handles mixed-notice batches (both orderings), mid-turn folds, cross-attempt anchors, and mid-turn human prompts', () => {
    const base = Date.now() + 1_000;
    const runMixed = (order: 'mon-first' | 'agent-first') => {
      const q = new BridgeTurnQueue();
      q.mark('om_main', 'run both', base, 'run both', 1);
      const monNotice = noticeEv('n-mon', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>');
      const agentNotice = noticeEv('n-ag', base + 5_100, '<task-notification>\n<task-id>ag1</task-id>\n<status>completed</status>\n</task-notification>');
      q.ingest([
        larkUserEv('u1', base + 100, 'run both'),
        monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
        bgAck('ack-ag1', base + 250, { isAsync: true, status: 'async_launched', agentId: 'ag1' }),
        textEv('a1', base + 300, 'running'),
        durationEv('d1', base + 400),
        ...(order === 'mon-first' ? [monNotice, agentNotice] : [agentNotice, monNotice]),
        textEv('a-wake', base + 5_500, 'subagent finished'),
        durationEv('d-wake', base + 5_600),
      ]);
      const wake = q.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-wake');
      // Still routes back to om_main (same anchor), but MUST NOT be suppressed.
      expect(wake).toMatchObject({ isBackgroundWake: true, replyAnchorTurnId: 'om_main', replyAnchorDispatchAttempt: 1 });
      expect(wake?.wakeNonTerminalMonitor).toBeUndefined();
    };
    runMixed('mon-first');
    runMixed('agent-first');

    // Mid-turn attachment fold of terminal subagent AFTER first visible text disarms wakeNonTerminalMonitor.
    const qFold = new BridgeTurnQueue();
    qFold.mark('om_main', 'watch', base, 'watch', 1);
    qFold.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      bgAck('ack-ag1', base + 250, { isAsync: true, status: 'async_launched', agentId: 'ag1' }),
      textEv('a1', base + 300, 'ok'),
      durationEv('d1', base + 400),
      noticeEv('n-mon', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-wake-1', base + 5_200, 'still waiting', 'tool_use'),
      attachedNoticeEv('att-ag1', base + 5_300, '<task-notification>\n<task-id>ag1</task-id>\n<status>completed</status>\n</task-notification>'),
      textEv('a-wake-2', base + 5_400, 'agent done!'),
      durationEv('d-wake', base + 5_500),
    ]);
    const foldWake = qFold.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-wake-1');
    expect(foldWake?.wakeNonTerminalMonitor).toBeUndefined();

    // Two non-terminal Monitors from different dispatchAttempts of the same turnId fail closed on anchor,
    // while keeping wakeNonTerminalMonitor: true because BOTH notices are non-terminal Monitors.
    const qCrossAttempt = new BridgeTurnQueue();
    qCrossAttempt.mark('om_same', 'first try', base, 'first try', 1);
    qCrossAttempt.ingest([
      larkUserEv('u1', base + 100, 'first try'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'try 1'),
      durationEv('d1', base + 400),
    ]);
    qCrossAttempt.mark('om_same', 'second try', base + 500, 'second try', 2);
    qCrossAttempt.ingest([
      larkUserEv('u2', base + 600, 'second try'),
      monitorAck('ack-m2', base + 700, 'm2', { persistent: false }),
      textEv('a2', base + 800, 'try 2'),
      durationEv('d2', base + 900),
      noticeEv('n-m1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick1</result>\n</task-notification>'),
      noticeEv('n-m2', base + 5_100, '<task-notification>\n<task-id>m2</task-id>\n<result>tick2</result>\n</task-notification>'),
      textEv('a-both', base + 5_200, 'waiting on both'),
      durationEv('d-both', base + 5_300),
    ]);
    const crossWake = qCrossAttempt.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-both');
    expect(crossWake?.isBackgroundWake).toBeUndefined();
    expect(crossWake?.backgroundWakeUnrouted).toBe(true);
    expect(crossWake?.wakeNonTerminalMonitor).toBe(true);

    // Mid-turn human prompt folded into a Monitor wake disarms wakeNonTerminalMonitor.
    const qHumanFold = new BridgeTurnQueue();
    qHumanFold.mark('om_main', 'watch', base, 'watch', 1);
    qHumanFold.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'ok'),
      durationEv('d1', base + 400),
      noticeEv('n-mon', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-wake-1', base + 5_200, 'checking', 'tool_use'),
      {
        type: 'attachment',
        uuid: 'att-human',
        timestamp: new Date(base + 5_300).toISOString(),
        renderedRole: 'system',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '顺便看下日志' },
      } as unknown as TranscriptEvent,
      textEv('a-wake-2', base + 5_400, '好的，日志如下'),
      durationEv('d-wake', base + 5_500),
    ]);
    const humanFoldWake = qHumanFold.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-wake-1');
    expect(humanFoldWake?.wakeNonTerminalMonitor).toBeUndefined();
  });

  it('tracks Monitor metadata without Lark anchor (local launch, absorb with liveSinceMs, seedBackgroundTasks, resetBackgroundTasks)', () => {
    const base = Date.now() + 1_000;
    // 1. Local terminal turn launches Monitor (no Lark anchor) -> still marks wakeNonTerminalMonitor.
    const qLocal = new BridgeTurnQueue();
    qLocal.ingest([
      larkUserEv('u-local', base + 100, 'terminal prompt'),
      monitorAck('ack-m1', base + 200, 'm-local', { persistent: false }),
      textEv('a1', base + 300, 'local watching'),
      durationEv('d1', base + 400),
      noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m-local</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a2', base + 5_100, 'still waiting'),
      durationEv('d2', base + 5_200),
    ]);
    const localReady = qLocal.drainEmittable({ explicitTerminalOnly: true });
    expect(localReady[0].turnId).toBe('local-u-local');
    expect(localReady[0].wakeNonTerminalMonitor).toBeUndefined();
    expect(localReady[1]).toMatchObject({
      turnId: 'local-headless-a2',
      wakeNonTerminalMonitor: true,
    });
    expect(localReady[1].isBackgroundWake).toBeUndefined();

    // 2. seedBackgroundTasks() after re-attach & resetBackgroundTasks() on CLI respawn.
    const qSeed = new BridgeTurnQueue();
    qSeed.seedBackgroundTasks([{ taskId: 'm-reattach', kind: 'monitor', persistent: false, expiresAtMs: base + 1_800_000 }]);
    qSeed.ingest([
      noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m-reattach</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a1', base + 5_100, 'waiting'),
      durationEv('d1', base + 5_200),
    ]);
    expect(qSeed.drainEmittable({ explicitTerminalOnly: true })[0]?.wakeNonTerminalMonitor).toBe(true);
    qSeed.resetBackgroundTasks();
    qSeed.ingest([
      noticeEv('n2', base + 6_000, '<task-notification>\n<task-id>m-reattach</task-id>\n<result>tick2</result>\n</task-notification>'),
      textEv('a2', base + 6_100, 'after respawn'),
      durationEv('d2', base + 6_200),
    ]);
    expect(qSeed.drainEmittable({ explicitTerminalOnly: true })[0]?.wakeNonTerminalMonitor).toBeUndefined();

    // 3. absorb() respects liveSinceMs floor so dead-CLI Monitors are not seeded on /resume.
    const qAbsorb = new BridgeTurnQueue();
    qAbsorb.absorb(
      [
        monitorAck('ack-dead', base - 60_000, 'm-dead', { persistent: false }),
        monitorAck('ack-live', base + 100, 'm-live', { persistent: false }),
      ],
      { liveSinceMs: base },
    );
    qAbsorb.ingest([
      noticeEv('n-dead', base + 5_000, '<task-notification>\n<task-id>m-dead</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-dead', base + 5_100, 'dead'),
      durationEv('d-dead', base + 5_200),
      noticeEv('n-live', base + 6_000, '<task-notification>\n<task-id>m-live</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-live', base + 6_100, 'live'),
      durationEv('d-live', base + 6_200),
    ]);
    const absorbedReady = qAbsorb.drainEmittable({ explicitTerminalOnly: true });
    expect(absorbedReady[0]?.wakeNonTerminalMonitor).toBeUndefined();
    expect(absorbedReady[1]?.wakeNonTerminalMonitor).toBe(true);
  });

  it('streams leading thinking/tool_use/tool_result and text-less Monitor wakes to pendingWakeObserver with exact (turnId, dispatchAttempt) without early synthesis or duplicates', () => {
    const base = Date.now() + 1_000;
    const q = new BridgeTurnQueue();
    q.mark('om_main', '盯一下 CI', base, '盯一下 CI', 2);
    const activityEvents: Array<{ uuid?: string; anchor: { turnId: string; dispatchAttempt?: number } }> = [];
    const attributedEvents: Array<{ uuid?: string; turnId: string }> = [];
    const textlessFlushes: Array<{ turnId: string; dispatchAttempt?: number }> = [];

    q.ingest(
      [
        larkUserEv('u1', base + 100, '盯一下 CI'),
        monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
        textEv('a1', base + 300, '开始盯 CI'),
        durationEv('d1', base + 400),
      ],
      undefined,
      (ev, turn) => attributedEvents.push({ uuid: ev.uuid, turnId: turn.turnId }),
    );
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_main']);

    // Wake 1: leading thinking -> tool_use -> tool_result -> text -> duration.
    // Also includes a stray pre-assistant tool_result (must be ignored) and a combined thinking+text record (must go ONLY to onAssistantAttributed, not duplicate).
    q.ingest(
      [
        noticeEv('n1', base + 10_000, '<task-notification>\n<task-id>m1</task-id>\n<result>job 1/3 done</result>\n</task-notification>'),
        {
          type: 'user',
          uuid: 'stray-tr',
          timestamp: ts(base, 10_050),
          isSidechain: false,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: 'stray' }] },
        } as TranscriptEvent,
        {
          type: 'assistant',
          uuid: 'w1-think',
          timestamp: ts(base, 10_100),
          isSidechain: false,
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: '检查构建状态' }] },
        } as TranscriptEvent,
        {
          type: 'assistant',
          uuid: 'w1-tool',
          timestamp: ts(base, 10_200),
          isSidechain: false,
          message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-check', name: 'Bash', input: { command: 'echo ok' } }] },
        } as TranscriptEvent,
        {
          type: 'user',
          uuid: 'w1-tr',
          timestamp: ts(base, 10_300),
          isSidechain: false,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-check', content: 'ok' }] },
        } as TranscriptEvent,
        {
          type: 'assistant',
          uuid: 'w1-text',
          timestamp: ts(base, 10_400),
          isSidechain: false,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '继续等' }, { type: 'text', text: '继续等待…' }] },
        } as TranscriptEvent,
        durationEv('w1-dur', base + 10_500),
      ],
      undefined,
      (ev, turn) => attributedEvents.push({ uuid: ev.uuid, turnId: turn.turnId }),
      undefined,
      {
        onActivity: (ev, anchor) => activityEvents.push({ uuid: ev.uuid, anchor }),
        onTextlessComplete: anchor => textlessFlushes.push(anchor),
      },
    );

    expect(activityEvents).toEqual([
      { uuid: 'w1-think', anchor: { turnId: 'om_main', dispatchAttempt: 2 } },
      { uuid: 'w1-tool', anchor: { turnId: 'om_main', dispatchAttempt: 2 } },
      { uuid: 'w1-tr', anchor: { turnId: 'om_main', dispatchAttempt: 2 } },
    ]);
    expect(attributedEvents.filter(e => e.turnId === 'local-headless-w1-text')).toEqual([
      { uuid: 'w1-text', turnId: 'local-headless-w1-text' },
    ]);
    expect(textlessFlushes).toEqual([]);
    const w1Ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(w1Ready.map(t => t.turnId)).toEqual(['local-headless-w1-text']);

    // Wake 2: text-less Monitor micro-turn (thinking only, closed by turn_duration) -> NO headless turn, DOES flush onTextlessComplete!
    activityEvents.length = 0;
    q.ingest(
      [
        noticeEv('n2', base + 20_000, '<task-notification>\n<task-id>m1</task-id>\n<result>job 2/3 done</result>\n</task-notification>'),
        {
          type: 'assistant',
          uuid: 'w2-think',
          timestamp: ts(base, 20_100),
          isSidechain: false,
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: '还在跑，无需说话' }] },
        } as TranscriptEvent,
        durationEv('w2-dur', base + 20_200),
      ],
      undefined,
      undefined,
      undefined,
      {
        onActivity: (ev, anchor) => activityEvents.push({ uuid: ev.uuid, anchor }),
        onTextlessComplete: anchor => textlessFlushes.push(anchor),
      },
    );
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    expect(activityEvents).toEqual([{ uuid: 'w2-think', anchor: { turnId: 'om_main', dispatchAttempt: 2 } }]);
    expect(textlessFlushes).toEqual([{ turnId: 'om_main', dispatchAttempt: 2 }]);
  });

  it('ignores api-request-blob records even if they carry a uuid', () => {
    const base = Date.now() + 1_000;
    const q = new BridgeTurnQueue();
    q.mark('om_1', 'hello', base, 'hello', 1);
    q.ingest([
      {
        type: 'api-request-blob',
        uuid: 'blob-u',
        timestamp: ts(base, 50),
        message: { role: 'user', content: 'hello' },
      } as unknown as TranscriptEvent,
      larkUserEv('u1', base + 100, 'hello'),
      {
        type: 'api-request-blob',
        uuid: 'blob-a',
        timestamp: ts(base, 150),
        message: { role: 'assistant', content: [{ type: 'text', text: 'copied reply' }] },
      } as unknown as TranscriptEvent,
      textEv('a1', base + 200, 'real reply'),
      durationEv('d1', base + 300),
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready).toHaveLength(1);
    expect(ready[0].turnId).toBe('om_1');
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });

  it('disarms wakeNonTerminalMonitor on mid-wake TaskStop and TUI kill, and retires settled Monitors from metadata', () => {
    const base = Date.now() + 1_000;
    const q = new BridgeTurnQueue();
    q.mark('om_main', 'watch CI', base, 'watch CI', 1);
    q.ingest([
      larkUserEv('u1', base + 100, 'watch CI'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false, timeoutMs: 1_800_000 }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
      // Non-terminal tick arrives -> model calls TaskStop(m1) -> writes final failure report!
      noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>BUILD FAILED</result>\n</task-notification>'),
      {
        type: 'assistant', uuid: 'a-stop', timestamp: ts(base, 5_100), isSidechain: false,
        message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-stop', name: 'TaskStop', input: { task_id: 'm1' } }] },
      } as TranscriptEvent,
      {
        type: 'user', uuid: 'u-stop', timestamp: ts(base, 5_200), isSidechain: false,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-stop', content: 'stopped' }] },
        toolUseResult: { task_id: 'm1', task_type: 'monitor' },
      } as TranscriptEvent,
      textEv('a-report', base + 5_300, 'CI 构建失败，已停止监控'),
      durationEv('d-report', base + 5_400),
      // Late buffered status-less notice after TaskStop must also fail open (metadata retired).
      noticeEv('n-late', base + 6_000, '<task-notification>\n<task-id>m1</task-id>\n<result>trailing line</result>\n</task-notification>'),
      textEv('a-late', base + 6_100, '补充一条日志'),
      durationEv('d-late', base + 6_200),
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready.find(t => t.turnId === 'local-headless-a-report')?.wakeNonTerminalMonitor).toBeUndefined();
    expect(ready.find(t => t.turnId === 'local-headless-a-late')?.wakeNonTerminalMonitor).toBeUndefined();

    // TUI kill (queue-operation enqueue with killed) mid-wake disarms the active wake.
    const qKill = new BridgeTurnQueue();
    qKill.mark('om_main', 'watch CI', base, 'watch CI', 1);
    qKill.ingest([
      larkUserEv('u1', base + 100, 'watch CI'),
      monitorAck('ack-m2', base + 200, 'm2', { persistent: false, timeoutMs: 1_800_000 }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
      noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m2</task-id>\n<result>step 2</result>\n</task-notification>'),
      textEv('a-mid', base + 5_100, '正在检查', 'tool_use'),
      {
        type: 'queue-operation', operation: 'enqueue', timestamp: ts(base, 5_150),
        content: '<task-notification>\n<task-id>m2</task-id>\n<status>killed</status>\n</task-notification>',
      } as TranscriptEvent,
      textEv('a-end', base + 5_200, '监控已被手动停止'),
      durationEv('d-end', base + 5_300),
    ]);
    expect(qKill.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-mid')?.wakeNonTerminalMonitor).toBeUndefined();
  });

  it('promotes a mid-turn absorbed human Lark turn folded into a running Monitor wake instead of burying it', () => {
    const base = Date.now() + 1_000;
    const q = new BridgeTurnQueue();
    q.mark('om_t1', '盯 CI', base, '盯 CI', 1);
    q.ingest([
      larkUserEv('u1', base + 100, '盯 CI'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, '开始盯'),
      durationEv('d1', base + 400),
    ]);
    q.drainEmittable({ explicitTerminalOnly: true });

    // Monitor wake starts, then human sends om_t2 mid-wake (folded as system-rendered queued_command).
    q.mark('om_t2', '帮我看下 package.json', base + 5_050, '帮我看下 package.json', 1);
    q.ingest([
      noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-w1', base + 5_100, '检查中', 'tool_use'),
      {
        type: 'attachment',
        uuid: 'att-t2',
        timestamp: ts(base, 5_200),
        renderedRole: 'system',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '帮我看下 package.json' },
      } as unknown as TranscriptEvent,
      textEv('a-t2', base + 5_300, 'package.json 名称是 botmux'),
      durationEv('d-end', base + 5_400),
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    const wakeTurn = ready.find(t => t.turnId === 'local-headless-a-w1');
    const humanTurn = ready.find(t => t.turnId === 'om_t2');
    expect(wakeTurn?.wakeNonTerminalMonitor).toBe(true);
    expect(humanTurn).toMatchObject({
      turnId: 'om_t2',
      started: true,
      assistantUuids: ['a-t2'],
    });
    expect(humanTurn?.absorbedIntoTurnId).toBeUndefined();
    expect(humanTurn?.wakeNonTerminalMonitor).toBeUndefined();
  });

  it('keeps fail-open order-independent, respects closedByDurationMarker, handles omitted attachment commandMode, fails open on missing timestamps, and supports markerless turns + pre-text CoT flush', () => {
    const base = Date.now() + 1_000;

    // 1. [id-less, Monitor] order poisons pendingBackgroundWake even when initially undefined.
    const qOrder1 = new BridgeTurnQueue();
    qOrder1.mark('om_1', 'watch', base, 'watch', 1);
    qOrder1.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
      noticeEv('n-idless', base + 5_000, '<task-notification>\n<status>completed</status>\n</task-notification>'),
      noticeEv('n-mon', base + 5_050, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-wake', base + 5_100, 'combined answer'),
      durationEv('d-wake', base + 5_200),
    ]);
    expect(qOrder1.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-wake')?.wakeNonTerminalMonitor).toBeUndefined();

    // 2. [attachment(task-notification), Monitor] while idle also poisons pendingBackgroundWake.
    const qOrder2 = new BridgeTurnQueue();
    qOrder2.mark('om_1', 'watch', base, 'watch', 1);
    qOrder2.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      bgAck('ack-ag1', base + 210, { isAsync: true, status: 'async_launched', agentId: 'ag1' }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
      attachedNoticeEv('att-ag', base + 5_000, '<task-notification>\n<task-id>ag1</task-id>\n<status>completed</status>\n</task-notification>'),
      noticeEv('n-mon', base + 5_050, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-wake', base + 5_100, 'combined answer'),
      durationEv('d-wake', base + 5_200),
    ]);
    expect(qOrder2.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-wake')?.wakeNonTerminalMonitor).toBeUndefined();

    // 3. Same-batch trailing event after turn_duration does NOT retroactively disarm closed Wake 1.
    const qClosed = new BridgeTurnQueue();
    qClosed.mark('om_1', 'watch', base, 'watch', 1);
    qClosed.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
      noticeEv('n-m1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick 1</result>\n</task-notification>'),
      textEv('a-w1', base + 5_100, 'routine waiting'),
      durationEv('d-w1', base + 5_200),
      // Trailing attachment with omitted commandMode after d-w1 must NOT mutate closed Wake 1.
      {
        type: 'attachment', uuid: 'att-after', timestamp: ts(base, 5_300), isSidechain: false,
        attachment: { type: 'queued_command', prompt: '<task-notification>\n<task-id>ag-other</task-id>\n<status>completed</status>\n</task-notification>' },
      } as unknown as TranscriptEvent,
      noticeEv('n-m2', base + 5_350, '<task-notification>\n<task-id>m1</task-id>\n<result>tick 2</result>\n</task-notification>'),
      textEv('a-w2', base + 5_400, 'wake 2 with ag-other'),
      durationEv('d-w2', base + 5_500),
    ]);
    const closedReady = qClosed.drainEmittable({ explicitTerminalOnly: true });
    expect(closedReady.find(t => t.turnId === 'local-headless-a-w1')).toMatchObject({ wakeNonTerminalMonitor: true, isBackgroundWake: true });
    expect(closedReady.find(t => t.turnId === 'local-headless-a-w2')?.wakeNonTerminalMonitor).toBeUndefined();

    // 3b. Same-batch trailing absorbed human prompt after turn_duration must NOT retroactively disarm closed Wake 1.
    const qClosedHuman = new BridgeTurnQueue();
    qClosedHuman.mark('om_1', 'watch', base, 'watch', 1);
    qClosedHuman.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
      noticeEv('n-m1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick 1</result>\n</task-notification>'),
      textEv('a-w1', base + 5_100, 'routine waiting'),
      durationEv('d-w1', base + 5_200),
      {
        type: 'attachment', uuid: 'att-human-after-dur', timestamp: ts(base, 5_300),
        renderedRole: 'system',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '顺便看下状态' },
      } as unknown as TranscriptEvent,
    ]);
    expect(qClosedHuman.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-w1')?.wakeNonTerminalMonitor).toBe(true);

    // 4. Attachment with omitted commandMode folded mid-turn disarms collecting Monitor wake.
    const qOmittedMode = new BridgeTurnQueue();
    qOmittedMode.mark('om_1', 'watch', base, 'watch', 1);
    qOmittedMode.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
      noticeEv('n-m1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-w1', base + 5_100, 'checking', 'tool_use'),
      {
        type: 'attachment', uuid: 'att-no-mode', timestamp: ts(base, 5_150), isSidechain: false,
        attachment: { type: 'queued_command', prompt: '<task-notification>\n<task-id>ag1</task-id>\n<status>completed</status>\n</task-notification>' },
      } as unknown as TranscriptEvent,
      textEv('a-w2', base + 5_200, 'subagent finished'),
      durationEv('d-w', base + 5_300),
    ]);
    expect(qOmittedMode.drainEmittable({ explicitTerminalOnly: true }).find(t => t.turnId === 'local-headless-a-w1')?.wakeNonTerminalMonitor).toBeUndefined();

    // 5. Missing timestamp on Monitor notice fails open when Monitor has expiresAtMs;
    // absorb({ liveSinceMs }) ignores untimestamped launches and retires settled tasks.
    const qTs = new BridgeTurnQueue();
    qTs.absorb([
      { ...monitorAck('ack-notime', base + 100, 'm-notime', { persistent: false }), timestamp: undefined } as TranscriptEvent,
      monitorAck('ack-settled', base + 100, 'm-settled', { persistent: false }),
      {
        type: 'user', uuid: 'stop-settled', timestamp: ts(base, 150), isSidechain: false,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-s', content: 'stopped' }] },
        toolUseResult: { task_id: 'm-settled', task_type: 'monitor' },
      } as TranscriptEvent,
      monitorAck('ack-bounded', base + 200, 'm-bounded', { persistent: false, timeoutMs: 60_000 }),
    ], { liveSinceMs: base });
    qTs.ingest([
      noticeEv('n-nt', base + 5_000, '<task-notification>\n<task-id>m-notime</task-id>\n<result>t</result>\n</task-notification>'),
      textEv('a-nt', base + 5_100, 'nt'), durationEv('d-nt', base + 5_200),
      noticeEv('n-st', base + 6_000, '<task-notification>\n<task-id>m-settled</task-id>\n<result>t</result>\n</task-notification>'),
      textEv('a-st', base + 6_100, 'st'), durationEv('d-st', base + 6_200),
      { ...noticeEv('n-bm', base + 7_000, '<task-notification>\n<task-id>m-bounded</task-id>\n<result>t</result>\n</task-notification>'), timestamp: undefined } as TranscriptEvent,
      textEv('a-bm', base + 7_100, 'bm'), durationEv('d-bm', base + 7_200),
    ]);
    const tsReady = qTs.drainEmittable({ explicitTerminalOnly: true });
    expect(tsReady.every(t => t.wakeNonTerminalMonitor === undefined)).toBe(true);

    // 6. Markerless transcript (durationMarkerWaitExpired) opens Monitor wake after end_turn before idle pop.
    const qMarkerless = new BridgeTurnQueue();
    qMarkerless.mark('om_1', 'watch', base, 'watch', 1);
    qMarkerless.noteDurationMarkerWaitExpired();
    qMarkerless.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'watching', 'end_turn'),
      noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      textEv('a-w1', base + 5_100, 'still waiting', 'end_turn'),
    ]);
    const mlReady = qMarkerless.drainEmittable({ explicitTerminalOnly: true });
    expect(mlReady.find(t => t.turnId === 'local-headless-a-w1')?.wakeNonTerminalMonitor).toBe(true);

    // 7. Pre-text Monitor wake that emitted leading CoT preserves sticky cotAnchor when unrouted,
    // and flushes via onTextlessComplete on disarmed text-less turn_duration and pre-text API error.
    const qCot = new BridgeTurnQueue();
    qCot.mark('om_1', 'watch', base, 'watch', 4);
    const flushes: Array<{ turnId: string; dispatchAttempt?: number }> = [];
    const obs = {
      onActivity: () => {},
      onTextlessComplete: (anchor: { turnId: string; dispatchAttempt?: number }) => flushes.push(anchor),
    };
    qCot.ingest([
      larkUserEv('u1', base + 100, 'watch'),
      monitorAck('ack-m1', base + 200, 'm1', { persistent: false }),
      textEv('a1', base + 300, 'watching'),
      durationEv('d1', base + 400),
    ], undefined, undefined, undefined, obs);
    qCot.drainEmittable({ explicitTerminalOnly: true });
    // Case 7a: leading thinking -> unknown terminal notice (unroutes anchor) -> text -> cotAnchor preserved!
    qCot.ingest([
      noticeEv('n1', base + 5_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      { type: 'assistant', uuid: 'th1', timestamp: ts(base, 5_100), isSidechain: false, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'leading' }] } } as TranscriptEvent,
      attachedNoticeEv('att-unk', base + 5_150, '<task-notification>\n<task-id>unknown-x</task-id>\n<status>completed</status>\n</task-notification>'),
      textEv('a-u1', base + 5_200, 'merged'),
      durationEv('d-u1', base + 5_300),
    ], undefined, undefined, undefined, obs);
    const unroutedWake = qCot.drainEmittable({ explicitTerminalOnly: true })[0];
    expect(unroutedWake?.replyAnchorTurnId).toBeUndefined();
    expect(unroutedWake?.cotAnchor).toEqual({ turnId: 'om_1', dispatchAttempt: 4 });
    // Case 7b: text-less disarmed wake -> flushes onTextlessComplete at turn_duration!
    qCot.ingest([
      noticeEv('n2', base + 6_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      { type: 'assistant', uuid: 'th2', timestamp: ts(base, 6_100), isSidechain: false, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'disarmed textless' }] } } as TranscriptEvent,
      attachedNoticeEv('att-unk2', base + 6_150, '<task-notification>\n<task-id>unknown-y</task-id>\n<status>completed</status>\n</task-notification>'),
      durationEv('d-u2', base + 6_200),
    ], undefined, undefined, undefined, obs);
    // Case 7c: pre-text API error -> flushes onTextlessComplete!
    qCot.ingest([
      noticeEv('n3', base + 7_000, '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>'),
      { type: 'assistant', uuid: 'th3', timestamp: ts(base, 7_100), isSidechain: false, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'before error' }] } } as TranscriptEvent,
      { type: 'assistant', uuid: 'err3', timestamp: ts(base, 7_150), isSidechain: false, isApiErrorMessage: true, message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 500' }] } } as TranscriptEvent,
    ], undefined, undefined, undefined, obs);
    expect(flushes).toEqual([
      { turnId: 'om_1', dispatchAttempt: 4 },
      { turnId: 'om_1', dispatchAttempt: 4 },
    ]);
  });
});

describe('BridgeTurnQueue open-turn evidence, interrupts, and Scenario 3 unobserved-close recovery (#3702)', () => {
  const mkUser = (uuid: string, content: unknown, extra: Partial<TranscriptEvent> = {}): TranscriptEvent => ({
    type: 'user',
    uuid,
    parentUuid: null,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content },
    ...extra,
  });

  const mkAssistant = (
    uuid: string,
    parentUuid: string | null | undefined,
    content: unknown[],
    stopReason: string | null = null,
    extra: Partial<TranscriptEvent> = {},
  ): TranscriptEvent => ({
    type: 'assistant',
    uuid,
    ...(parentUuid !== undefined ? { parentUuid } : {}),
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', model: 'claude-opus-4-8', content, stop_reason: stopReason },
    ...extra,
  });

  const mkToolResult = (uuid: string, parentUuid: string | null | undefined, toolUseId: string): TranscriptEvent => ({
    type: 'user',
    uuid,
    ...(parentUuid !== undefined ? { parentUuid } : {}),
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
  });

  const mkDuration = (uuid: string, parentUuid: string | null | undefined): TranscriptEvent => ({
    type: 'system',
    subtype: 'turn_duration',
    uuid,
    ...(parentUuid !== undefined ? { parentUuid } : {}),
    timestamp: new Date().toISOString(),
  });

  it.each([
    'append order', 'ancestor order', 'unscoped replay', 'unrelated final', 'unrelated duration',
    'textless current duration', 'older identical user', 'same-tick identical user', 'missing user timestamp',
    'different native session', 'plugin user', 'different path', 'different generation', 'different inode',
    'cursor reset', 'expired window', 'proof on deadline-crossing poll',
  ] as const)('attributes a managed HTTP final only with exact native proof in %s', scenario => {
    const rawReads: string[] = [];
    const finalOwners: string[] = [];
    const durationOwners: string[] = [];
    const authorityEvents: string[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, undefined, events => {
      rawReads.push(...events.map(event => event.uuid!));
    });
    const turnId = 'trg_exact_http';
    const sessionId = '8a67fd00-3528-41d6-a316-2bf960c489ad';
    const path = `/t/${sessionId}.jsonl`;
    const prompt = 'Run the exact HTTP append-order check.';
    const startedAt = Date.now();
    const at = (offset: number) => new Date(startedAt + offset).toISOString();
    const attachment = (uuid: string, parentUuid: string, offset: number): TranscriptEvent => ({
      type: 'attachment', attachment: { type: 'hook_success' }, uuid, parentUuid, sessionId, timestamp: at(offset),
    });
    const ready: BridgePendingTurn[] = [];
    const rawOrder: string[] = [];
    let offset = 0;
    const poll = (events: TranscriptEvent[], switchSource = false) => {
      rawOrder.push(...events.map(event => event.uuid!));
      const start = switchSource && scenario === 'cursor reset' ? 0 : offset;
      offset = start + events.length * 128;
      const attributed = q.ingest(
        events,
        switchSource && scenario === 'different path' ? `/other/${sessionId}.jsonl` : path,
        (event, turn) => { if (event.uuid === 'final') finalOwners.push(turn.turnId); },
        (event, turn) => { if (event.uuid === 'duration') durationOwners.push(turn.turnId); },
        undefined,
        scenario !== 'unscoped replay' ? {
          nativeSessionId: sessionId,
          generation: switchSource && scenario === 'different generation' ? 2 : 1,
          fileIdentity: switchSource && scenario === 'different inode' ? '3:7' : '3:5',
          start, end: offset,
        } : undefined,
      );
      authorityEvents.push(...attributed.map(event => event.uuid!));
      ready.push(...q.drainEmittable({ explicitTerminalOnly: true }));
    };

    const staleTime = ['older identical user', 'same-tick identical user', 'missing user timestamp'].includes(scenario);
    const start = mkUser('user', prompt, {
      sessionId, ...(scenario === 'plugin user' ? { origin: { kind: 'plugin' } } : {}),
      timestamp: scenario === 'missing user timestamp' ? undefined
        : scenario === 'older identical user' ? at(-5_000) : scenario === 'same-tick identical user' ? at(0) : at(10),
    });
    const firstAttachment = attachment('first-attachment', scenario === 'unrelated final' ? 'final' : 'user', -1);
    const lastAttachment = attachment('last-attachment', 'first-attachment', 1490);
    if (scenario === 'different native session') lastAttachment.sessionId = 'another-session';
    const final = mkAssistant('final', 'last-attachment', [{ type: 'text', text: 'Exact reply.' }], 'end_turn', {
      sessionId, timestamp: at(1700),
    });
    const durationParent = scenario === 'textless current duration' ? 'user'
      : scenario === 'unrelated duration' ? 'unrelated-root' : 'final';
    const afterFinal = attachment('after-final', durationParent, 1780);
    const duration = { ...mkDuration('duration', 'after-final'), sessionId, timestamp: at(1790) };
    q.mark(turnId, makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
    if (scenario === 'ancestor order') {
      poll([start, firstAttachment]);
      poll([lastAttachment]);
      poll([final, afterFinal, duration]);
    } else {
      // Preserve producer append order, including a duration before a missing ancestor.
      poll([final]);
      const middle = [start, afterFinal, duration, firstAttachment];
      if (scenario === 'unrelated duration') middle.push({ type: 'other', uuid: 'unrelated-root', sessionId });
      poll(middle, true);
      if (scenario === 'append order' || scenario === 'proof on deadline-crossing poll') {
        expect(ready).toEqual([]);
        expect(finalOwners).toEqual([]);
        expect(durationOwners).toEqual([]);
      }
      if (scenario === 'expired window' || scenario === 'proof on deadline-crossing poll') {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt + 3_000);
        try {
          if (scenario === 'expired window') poll([]);
          else poll([lastAttachment]);
        } finally {
          clock.mockRestore();
        }
      }
      if (scenario !== 'proof on deadline-crossing poll') poll([lastAttachment], true);
    }

    expect(rawReads).toEqual(rawOrder);
    if (['append order', 'ancestor order', 'proof on deadline-crossing poll'].includes(scenario)) {
      expect(ready.map(turn => ({
        turnId: turn.turnId, local: turn.isLocal === true, exact: turn.exactContentMatch === true,
        assistants: turn.assistantUuids, terminal: turn.terminalObserved,
      }))).toEqual([{ turnId, local: false, exact: true, assistants: ['final'], terminal: true }]);
      expect(finalOwners).toEqual([turnId]);
      expect(durationOwners).toEqual([turnId]);
    } else if (['different path', 'different generation', 'different inode', 'cursor reset'].includes(scenario)) {
      // The read identity changed: the held inverted final is released through
      // ordinary fail-open attribution to a local headless turn — never to the
      // HTTP mark — and must not be dropped.
      expect(finalOwners).toEqual(['local-headless-final']);
    } else if (scenario === 'textless current duration') {
      expect(finalOwners).toEqual(['local-headless-final']);
      expect(durationOwners).toEqual([turnId]);
      expect(authorityEvents).toContain('duration');
      expect(authorityEvents).not.toContain('final');
      expect(ready.find(turn => turn.turnId === turnId)).toMatchObject({
        exactContentMatch: true, assistantUuids: [], terminalObserved: true,
      });
    } else {
      expect(finalOwners).toEqual(['local-headless-final']);
      expect(ready.find(turn => turn.turnId === turnId)?.assistantUuids ?? []).toEqual([]);
      if (scenario !== 'unscoped replay') {
        // The orphan final is excluded from the worker authority/turn-end return.
        expect(authorityEvents).not.toContain('final');
        if (['unrelated final', 'different native session', 'expired window'].includes(scenario)) {
          // The duration's native chain positively reaches the orphan final kept
          // as a local headless turn: it stays suppressed from the HTTP mark
          // and from the authority return.
          expect(durationOwners).not.toContain(turnId);
          expect(authorityEvents).not.toContain('duration');
        } else if (['older identical user', 'same-tick identical user', 'missing user timestamp', 'plugin user'].includes(scenario)) {
          // The non-current user is excluded from the HTTP mark and synthesises
          // a local turn; the consumed duration closes that local turn through
          // the ordinary path instead of being swallowed and stranding it.
          expect(durationOwners).toEqual(['local-user']);
          expect(authorityEvents).toContain('duration');
        } else {
          // 'unrelated duration': ancestry cannot reach the orphan; fail-open
          // ordinary close of the active HTTP mark (base-equivalent).
          expect(durationOwners).toEqual([turnId]);
          expect(authorityEvents).toContain('duration');
        }
      }
      if (staleTime) {
        expect(q.peek().find(turn => turn.turnId === turnId)?.started).toBe(false);
        const currentUser = mkUser('current-user', prompt, { sessionId, timestamp: at(1900) });
        const currentFinal = mkAssistant('current-final', 'current-user', [{ type: 'text', text: 'Current reply.' }], 'end_turn', {
          sessionId, timestamp: at(2000),
        });
        const currentDuration = { ...mkDuration('current-duration', 'current-final'), sessionId, timestamp: at(2100) };
        poll([currentUser, currentFinal, currentDuration]);
        expect(ready.find(turn => turn.turnId === turnId)).toMatchObject({
          exactContentMatch: true, assistantUuids: ['current-final'], terminalObserved: true,
        });
      }
    }
  });

  it('flushes a held managed-HTTP window when a scope-less ingest touches the same path', () => {
    // Overlap guard: while the repair window holds the inverted final
    // (suppressed from the loop, not yet seen), another same-path ingest
    // without a read scope (rotation flush / switch-live scan / scope-less
    // skip drain) must flush the held records through ordinary attribution
    // instead of dropping them past the committed cursor.
    const sessionId = '8a67fd00-3528-41d6-a316-2bf960c489ad';
    const path = `/t/${sessionId}.jsonl`;
    const prompt = 'Run the scope-less flush check.';
    const startedAt = Date.now();
    const at = (offset: number) => new Date(startedAt + offset).toISOString();
    const orphanFinal: TranscriptEvent = {
      type: 'assistant', uuid: 'orphan-final', parentUuid: 'last-attachment', sessionId,
      timestamp: at(1700),
      message: {
        role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Exact reply.' }],
      },
    };
    const q = new BridgeTurnQueue();
    const turnId = 'trg_scope_flush';
    q.mark(turnId, makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
    const scope = { nativeSessionId: sessionId, generation: 1, fileIdentity: '3:5', start: 0, end: 128 };

    const suppressed = q.ingest([orphanFinal], path, undefined, undefined, undefined, scope);
    expect(suppressed.map(event => event.uuid)).toEqual([]);

    // The scope-less call closes the window; its flush must feed the held
    // final through ordinary attribution (observer sees the local headless
    // ownership), not drop it.
    const attributedTo: string[] = [];
    q.ingest([], path, (event, turn) => {
      if (event.uuid === 'orphan-final') attributedTo.push(turn.turnId);
    });
    expect(attributedTo).toEqual(['local-headless-orphan-final']);

    // The native duration marker then closes the flushed headless turn and
    // the explicit-terminal drain releases it with the reply attached.
    const orphanDuration: TranscriptEvent = {
      type: 'system', subtype: 'turn_duration', uuid: 'orphan-duration',
      parentUuid: 'orphan-final', sessionId, timestamp: at(1800),
    };
    q.ingest([orphanDuration], path);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    const headless = ready.find(turn => turn.turnId === 'local-headless-orphan-final');
    expect(headless).toMatchObject({
      isLocal: true, assistantUuids: ['orphan-final'], terminalObserved: true,
      closedByDurationMarker: true,
    });
  });

  it('does not arm the managed-HTTP window on a visible assistant block without end_turn', () => {
    const sessionId = '8a67fd00-3528-41d6-a316-2bf960c489ad';
    const path = `/t/${sessionId}.jsonl`;
    const prompt = 'Run the non-terminal arming check.';
    const startedAt = Date.now();
    const streaming: TranscriptEvent = {
      type: 'assistant', uuid: 'stream-block', parentUuid: 'user', sessionId,
      timestamp: new Date(startedAt + 100).toISOString(),
      message: {
        role: 'assistant', model: 'claude-opus-4-8', stop_reason: null,
        content: [{ type: 'text', text: 'partial visible text' }],
      },
    };
    const q = new BridgeTurnQueue();
    q.mark('trg_nonterminal', makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
    const scope = { nativeSessionId: sessionId, generation: 1, fileIdentity: '3:5', start: 0, end: 200 };
    // The end_turn arming predicate must keep this batch on the ordinary path
    // (a non-terminal block is not the window's proven final anchor).
    const returned = q.ingest([streaming], path, undefined, undefined, undefined, scope);
    expect(returned.map(event => event.uuid)).toEqual(['stream-block']);
  });

  it('does not arm the managed-HTTP window past the event-count bound', () => {
    const sessionId = '8a67fd00-3528-41d6-a316-2bf960c489ad';
    const path = `/t/${sessionId}.jsonl`;
    const prompt = 'Run the event-count bound check.';
    const startedAt = Date.now();
    const finalEvent: TranscriptEvent = {
      type: 'assistant', uuid: 'big-final', parentUuid: 'last-attachment', sessionId,
      timestamp: new Date(startedAt + 1700).toISOString(),
      message: {
        role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Exact reply.' }],
      },
    };
    // 128 non-boundary progress records plus the qualifying final = 129,
    // one over MANAGED_HTTP_APPEND_MAX_EVENTS (128).
    const noise: TranscriptEvent[] = Array.from({ length: 128 }, (_, i) => ({
      type: 'progress', uuid: `progress-${i}`, sessionId,
      timestamp: new Date(startedAt + i).toISOString(),
    }));
    const batch = [finalEvent, ...noise];
    const q = new BridgeTurnQueue();
    q.mark('trg_bounds', makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
    const scope = { nativeSessionId: sessionId, generation: 1, fileIdentity: '3:5', start: 0, end: 100_000 };
    const returned = q.ingest(batch, path, undefined, undefined, undefined, scope);
    expect(returned).toHaveLength(129);
    expect(returned.some(event => event.uuid === 'big-final')).toBe(true);
  });

  // R2 regressions for review #6172086646 (CHANGES_REQUESTED at 8c791a1):
  // window teardown must release held evidence with correct provenance and
  // must not swallow legitimate current-turn duration markers.
  describe('managed-HTTP window teardown release (review 6172086646)', () => {
    const S = '8a67fd00-3528-41d6-a316-2bf960c489ad';
    const pathA = `/t/${S}.jsonl`;
    const pathB = `/t/other-${S}.jsonl`;
    const prompt = 'Run the exact HTTP append-order check.';
    const startedAt = Date.now();
    const at = (offset: number) => new Date(startedAt + offset).toISOString();
    const scopeOf = (start: number, end: number, over: Record<string, unknown> = {}) =>
      ({ nativeSessionId: S, generation: 1, fileIdentity: '3:5', start, end, ...over });
    const finalEvent = (uuid: string, parent: string): TranscriptEvent => ({
      type: 'assistant', uuid, parentUuid: parent, sessionId: S, timestamp: at(1700),
      message: { role: 'assistant', model: 'x', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Exact reply.' }] },
    });
    const userEvent = (uuid: string, text: string, parentUuid: string | null = null): TranscriptEvent => ({
      type: 'user', uuid, parentUuid, sessionId: S, timestamp: at(10),
      message: { role: 'user', content: [{ type: 'text', text }] },
    });
    const durationEvent = (uuid: string, parent: string): TranscriptEvent => ({
      type: 'system', subtype: 'turn_duration', uuid, parentUuid: parent, sessionId: S, timestamp: at(1790),
    });

    it('releases a cross-scope stale window under its original path so body recovery keeps the final', () => {
      const q = new BridgeTurnQueue();
      const turnId = 'trg_r2_b1';
      q.mark(turnId, makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
      const owners: string[] = [];
      q.ingest([finalEvent('r2-final', 'r2-att')], pathA,
        (ev, turn) => { if (ev.uuid === 'r2-final') owners.push(turn.turnId); },
        undefined, undefined, scopeOf(0, 128));
      // Identity discontinuity on a different path: the old window must be
      // released under path A, not stamped with path B. The observer is passed
      // on this call and forwarded to the recursive window release.
      q.ingest([userEvent('r2-user-b', prompt)], pathB,
        (ev, turn) => { if (ev.uuid === 'r2-final') owners.push(turn.turnId); },
        undefined, undefined,
        scopeOf(128, 256, { fileIdentity: '3:9' }));
      const headless = q.peek().find(turn => turn.turnId === 'local-headless-r2-final');
      expect(owners).toEqual(['local-headless-r2-final']);
      expect(headless?.sourceJsonlPath).toBe(pathA);
    });

    it('does not swallow the duration of a truncation-bound current turn', () => {
      const envelope = '<user_message> <botmux_task trusted="true"> Please run the migration and report results </botmux_task> </user_message>';
      const tail = 'Please run the migration and report results </botmux_task> </user_message>';
      const q = new BridgeTurnQueue();
      const turnId = 'trg_r2_b2a';
      q.mark(turnId, makeFingerprint(envelope), startedAt, normaliseForFingerprint(envelope));
      const durationOwners: string[] = [];
      q.ingest([finalEvent('r2-final', 'r2-att')], pathA, undefined, undefined, undefined, scopeOf(0, 128));
      // The recorded user line is the provable truncation tail (binds via
      // truncationMatch with exactContentMatch=false); its duration must close
      // the HTTP mark through the ordinary path.
      q.ingest([userEvent('r2-user', tail), durationEvent('r2-dur', 'r2-user')], pathA,
        undefined, (ev, turn) => { if (ev.uuid === 'r2-dur') durationOwners.push(turn.turnId); },
        undefined, scopeOf(128, 384));
      expect(durationOwners).toEqual([turnId]);
      const trg = q.peek().find(turn => turn.turnId === turnId);
      expect(trg?.started).toBe(true);
      expect(trg?.exactContentMatch).toBe(false);
      expect(trg?.closedByDurationMarker).toBe(true);
    });

    it('closes the current mark duration when the overflow release has no uuid index', () => {
      const q = new BridgeTurnQueue();
      const turnId = 'trg_r2_b2b';
      q.mark(turnId, makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
      const durationOwners: string[] = [];
      q.ingest([finalEvent('r2-final', 'r2-att')], pathA, undefined, undefined, undefined, scopeOf(0, 128));
      const noise: TranscriptEvent[] = Array.from({ length: 130 }, (_, i) => ({
        type: 'progress', uuid: `r2-noise-${i}`, sessionId: S, timestamp: at(i),
      }));
      q.ingest([...noise, userEvent('r2-user', prompt), durationEvent('r2-dur', 'r2-user')], pathA,
        undefined, (ev, turn) => { if (ev.uuid === 'r2-dur') durationOwners.push(turn.turnId); },
        undefined, scopeOf(128, 200_000));
      expect(durationOwners).toEqual([turnId]);
      expect(q.peek().find(turn => turn.turnId === turnId)?.closedByDurationMarker).toBe(true);
    });

    it('accepts an assistant backbone ancestor in the duration chain and settles the turn', () => {
      const q = new BridgeTurnQueue();
      const turnId = 'trg_r2_b2c';
      q.mark(turnId, makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
      const durationOwners: string[] = [];
      q.ingest([finalEvent('r2-final', 'r2-att')], pathA, undefined, undefined, undefined, scopeOf(0, 128));
      const thinking: TranscriptEvent = {
        type: 'assistant', uuid: 'r2-think', parentUuid: 'r2-user', sessionId: S, timestamp: at(1600),
        message: { role: 'assistant', model: 'x', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'hmm' }] },
      };
      q.ingest([userEvent('r2-user', prompt), thinking, durationEvent('r2-dur', 'r2-think')], pathA,
        undefined, (ev, turn) => { if (ev.uuid === 'r2-dur') durationOwners.push(turn.turnId); },
        undefined, scopeOf(128, 512));
      expect(durationOwners).toEqual([turnId]);
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.some(turn => turn.turnId === turnId)).toBe(true);
    });

    it('flushes the buffered window once under its original path at teardown', () => {
      const observedPaths: string[] = [];
      const q = new BridgeTurnQueue(undefined, undefined, undefined, (events, path) => {
        if (events.some(ev => ev.uuid === 'r2-final')) observedPaths.push(path);
      });
      const turnId = 'trg_r2_b3';
      q.mark(turnId, makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
      q.ingest([finalEvent('r2-final', 'r2-att')], pathA,
        undefined, undefined, undefined, scopeOf(0, 128));
      expect(q.peek()).toHaveLength(1);
      q.flushManagedHttpAppendWindow();
      q.flushManagedHttpAppendWindow();
      q.ingest([durationEvent('r2-dur', 'r2-final')], pathA);
      const ready = q.drainEmittable({ explicitTerminalOnly: true }).filter(turn => turn.isLocal);
      expect(ready).toEqual([expect.objectContaining({
        turnId: 'local-headless-r2-final', sourceJsonlPath: pathA, assistantUuids: ['r2-final'], closedByDurationMarker: true,
      })]);
      expect(observedPaths).toEqual([pathA]);
    });

    it('attributes held records before resetting generation-specific evidence', () => {
      const q = new BridgeTurnQueue();
      q.mark('trg_r2_reset', makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
      q.ingest([finalEvent('r2-reset-final', 'r2-reset-att')], pathA,
        undefined, undefined, undefined, scopeOf(0, 128));
      expect(q.peek()).toHaveLength(1);
      q.resetDurationMarkerVerdicts();
      expect(q.peek().find(turn => turn.isLocal)).toMatchObject({
        turnId: 'local-headless-r2-reset-final', sourceJsonlPath: pathA, assistantUuids: ['r2-reset-final'],
      });
    });

    it('keeps an isolated stale fallback duration out of HTTP authority and the new writer verdict', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(startedAt);
        const q = new BridgeTurnQueue();
        const oldPrompt = 'Run a previous turn.';
        q.mark('om_old', makeFingerprint(oldPrompt), startedAt - 3000, normaliseForFingerprint(oldPrompt));
        q.ingest([
          { ...userEvent('old-user', oldPrompt), timestamp: at(-2900) },
          { ...finalEvent('old-final', 'old-user'), timestamp: at(-2500) },
          { ...durationEvent('old-duration', 'old-final'), timestamp: at(-2400) },
        ], pathA);
        expect(q.drainEmittable({ explicitTerminalOnly: true }).map(turn => turn.turnId)).toEqual(['om_old']);
        q.resetDurationMarkerVerdicts();
        q.ingest([{
          ...userEvent('stale-nudge', '[Your previous response had no visible output. Please continue and produce a user-visible response.]', 'old-final'),
          timestamp: at(-100),
        }], pathA);

        const turnId = 'trg_after_rotation';
        q.mark(turnId, makeFingerprint(prompt), startedAt, normaliseForFingerprint(prompt));
        const scope = { generation: 2, fileIdentity: '3:9' };
        expect(q.ingest([finalEvent('stale-final', 'stale-nudge')], pathB,
          undefined, undefined, undefined, scopeOf(0, 128, scope))).toEqual([]);
        vi.advanceTimersByTime(PROVISIONAL_EXIT_WATCH_MS);
        const returned = q.ingest([
          userEvent('current-user', prompt),
          durationEvent('stale-duration', 'stale-final'),
          finalEvent('current-final', 'current-user'),
        ], pathB, undefined, undefined, undefined, scopeOf(128, 512, scope));

        expect(returned.map(ev => ev.uuid)).toEqual(['current-user', 'current-final']);
        expect(q.peek()).toHaveLength(1);
        const [current] = q.peek();
        expect(current).toMatchObject({ turnId, assistantUuids: ['current-final'] });
        expect(q.isFreshHeadAwaitingMarker(current)).toBe(true);
        q.ingest([durationEvent('current-duration', 'current-final')], pathB);
        expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([expect.objectContaining({
          turnId, closedByDurationMarker: true, assistantUuids: ['current-final'],
        })]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('tracks api-request, unmatched tool_use (including <synthetic>), tool_result, attachment, progress, and sidechain activity', () => {
    const q = new BridgeTurnQueue();
    q.mark('om_1', makeFingerprint('run full check'), Date.now(), 'run full check');
    q.ingest([
      mkUser('u1', 'run full check'),
      { type: 'api-request', id: 'req_1', querySource: 'repl_main_thread', timestamp: new Date().toISOString() },
      { type: 'api-request', id: 'req_side', querySource: 'side_question', timestamp: new Date().toISOString() },
    ], '/t/s.jsonl');

    const head = q.openLiveNonLocalTurn();
    expect(head?.turnId).toBe('om_1');
    const ev1 = q.getOpenTurnEvidence(head!);
    expect(ev1.apiRequestInFlight).toBe(true);
    expect(ev1.apiRequestObservedInGeneration).toBe(true);
    expect(ev1.unmatchedToolUseCount).toBe(0);
    expect(ev1.activitySeq).toBe(1);

    // Parallel tool_use + synthetic local tool_use keep unmatchedToolUseCount > 0.
    q.ingest([
      mkAssistant('a1', 'u1', [{ type: 'text', text: 'Checking files...' }]),
      mkAssistant('a2', 'a1', [{ type: 'tool_use', id: 't_bash', name: 'Bash', input: {} }], 'tool_use'),
      mkAssistant('a3', 'a2', [{ type: 'tool_use', id: 't_synth', name: 'ToolSearch', input: {} }], 'stop_sequence', {
        message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'tool_use', id: 't_synth', name: 'ToolSearch', input: {} }] },
      }),
    ], '/t/s.jsonl');
    const ev2 = q.getOpenTurnEvidence(head!);
    expect(ev2.apiRequestInFlight).toBe(false);
    expect(ev2.unmatchedToolUseCount).toBe(2);
    expect(ev2.activitySeq).toBeGreaterThan(ev1.activitySeq);

    // Sidechain & progress bump activitySeq while tools are pending.
    const seqBeforeSub = ev2.activitySeq;
    q.ingest([
      { type: 'progress', uuid: 'p1', parentUuid: 'a3', timestamp: new Date().toISOString() },
      { type: 'assistant', uuid: 'sub1', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] } },
    ], '/t/s.jsonl');
    expect(q.getOpenTurnEvidence(head!).activitySeq).toBe(seqBeforeSub + 2);

    // tool_result clears pending tool ids and marks awaitingPostToolAssistant; attachment reminder keeps it armed.
    q.ingest([
      mkToolResult('tr1', 'p1', 't_bash'),
      mkToolResult('tr2', 'tr1', 't_synth'),
      { type: 'attachment', uuid: 'att1', parentUuid: 'tr2', attachment: { type: 'inactivity_reminder' }, timestamp: new Date().toISOString() },
    ], '/t/s.jsonl');
    const ev3 = q.getOpenTurnEvidence(head!);
    expect(ev3.unmatchedToolUseCount).toBe(0);
    expect(ev3.awaitingPostToolAssistant).toBe(true);

    // Final end_turn + turn_duration closes openLiveNonLocalTurn().
    q.ingest([
      mkAssistant('a4', 'att1', [{ type: 'text', text: 'All green.' }], 'end_turn'),
      mkDuration('d1', 'a4'),
    ], '/t/s.jsonl');
    expect(q.openLiveNonLocalTurn()).toBeUndefined();
  });

  it.each([true, false])('keeps later blocks of a tool response open (observed result: %s)', observedResult => {
    const q = new BridgeTurnQueue();
    const prompt = 'check the working directory';
    const path = '/t/s.jsonl';
    q.mark('om_tool_response', makeFingerprint(prompt), Date.now(), prompt);
    q.ingest([mkUser('u1', prompt)], path);
    const head = q.peek()[0];
    const response = { id: 'm1', role: 'assistant', model: 'proxy-model', stop_reason: 'max_tokens' };

    q.ingest([{
      type: 'assistant', uuid: 'a_tool', parentUuid: 'u1',
      message: { ...response, content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'pwd' } }] },
    }], path);
    q.ingest([{
      type: 'assistant', uuid: 'a_note', parentUuid: 'a_tool',
      message: { ...response, content: [{ type: 'text', text: 'Checking the current directory.' }] },
    }], path);
    expect(q.openLiveNonLocalTurn()).toBe(head);
    expect(q.getOpenTurnEvidence(head).unmatchedToolUseCount).toBe(1);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);

    if (observedResult) {
      q.ingest([mkToolResult('tr1', 'a_note', 'tu1')], path);
      expect(q.getOpenTurnEvidence(head)).toMatchObject({ unmatchedToolUseCount: 0, awaitingPostToolAssistant: true });
    }
    q.ingest([{
      type: 'assistant', uuid: 'a_final', parentUuid: observedResult ? 'tr1' : 'a_note',
      message: { ...response, id: 'm2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
    }], path);
    expect(head.terminalOutcome).toEqual({ status: 'completed' });
    const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
    expect(ready).toEqual([head]);
  });

  it('accepts a terminal with a reused message ID after a new main-thread request', () => {
    const q = new BridgeTurnQueue();
    q.mark('om_new_request', makeFingerprint('check'), Date.now(), 'check');
    const message = { id: 'm1', role: 'assistant', stop_reason: 'end_turn' };
    q.ingest([
      mkUser('u1', 'check'),
      { type: 'assistant', uuid: 'a_tool', message: { ...message, content: [{ type: 'tool_use', id: 'tu1', name: 'Read' }] } },
      mkToolResult('tr1', 'a_tool', 'tu1'),
    ]);
    const head = q.peek()[0];
    q.ingest([{
      type: 'assistant', uuid: 'a_suffix',
      message: { ...message, content: [{ type: 'thinking', thinking: 'Checking.' }] },
    }]);
    expect(q.getOpenTurnEvidence(head).awaitingPostToolAssistant).toBe(true);

    q.ingest([
      { type: 'api-request', id: 'req2', querySource: 'repl_main_thread' },
      { type: 'assistant', uuid: 'a_final', message: { ...message, content: [{ type: 'text', text: 'Done.' }] } },
    ]);
    expect(q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true })).toEqual([head]);
    expect(head.terminalOutcome).toEqual({ status: 'completed' });
  });

  it.each([
    ['Stop hook feedback', {
      type: 'user', uuid: 'hook-feedback', isMeta: true,
      message: { role: 'user', content: 'Stop hook feedback: the answer must be rewritten to include the check result.' },
    }],
    ['continuation attachment', {
      type: 'attachment', uuid: 'hook-attachment',
      attachment: { type: 'hook_blocking_error', hookEvent: 'Stop', hookName: 'Stop' },
    }],
    ['blocking summary', {
      type: 'system', subtype: 'stop_hook_summary', uuid: 'hook-summary',
      preventedContinuation: false, hookAdditionalContext: ['Continue and rewrite the final answer.'],
    }],
  ] satisfies [string, TranscriptEvent][])(
    'clears the split tool response identity at the %s boundary so a reused-id final settles',
    (_label, hookEv) => {
      // A Stop-hook forced continuation is an explicit old-response-end /
      // continuation-start boundary, just like api-request. Without resetting
      // live.toolResponseId, a post-continuation final that reuses the message
      // id is correlated as a sibling of the pre-hook tool response and the
      // turn never reaches terminalObserved.
      const q = new BridgeTurnQueue();
      const prompt = 'check the working directory';
      const path = '/t/s.jsonl';
      q.mark('om_hook_boundary', makeFingerprint(prompt), Date.now(), prompt);
      q.ingest([mkUser('u1', prompt)], path);
      const head = q.peek()[0];
      const response = { id: 'm1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content' };
      q.ingest([{
        type: 'assistant', uuid: 'a_tool', parentUuid: 'u1',
        message: { ...response, content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'pwd' } }] },
      }], path);
      q.ingest([{
        type: 'assistant', uuid: 'a_suffix', parentUuid: 'a_tool',
        message: { ...response, content: [{ type: 'text', text: 'Checking.' }] },
      }], path);
      expect(q.openLiveNonLocalTurn()).toBe(head);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);

      q.ingest([hookEv], path);
      q.ingest([{
        type: 'assistant', uuid: 'a_final',
        message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
      }], path);

      const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
      expect(ready).toEqual([head]);
      expect(head.terminalOutcome).toEqual({ status: 'completed' });
    },
  );

  it('closes collecting turn as cancelled/user_interrupted on Esc/Ctrl-C markers without synthesising local-*', () => {
    for (const interruptEv of [
      mkUser('int1', [{ type: 'text', text: '[Request interrupted by user]' }], { parentUuid: 'a1' }),
      mkUser('int2', [{ type: 'text', text: '[Request interrupted by user for tool use]' }], { parentUuid: 'a1' }),
      mkUser('int3', [{ type: 'text', text: 'custom interrupted' }], { parentUuid: 'a1', interruptedMessageId: 'msg_9' }),
    ]) {
      const q = new BridgeTurnQueue();
      q.mark('om_int', makeFingerprint('long work'), Date.now(), 'long work');
      q.ingest([
        mkUser('u1', 'long work'),
        mkAssistant('a1', 'u1', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }], 'tool_use'),
        interruptEv,
      ], '/t/s.jsonl');
      expect(q.openLiveNonLocalTurn()).toBeUndefined();
      const drained = q.drainEmittable({ explicitTerminalOnly: true });
      expect(drained).toHaveLength(1);
      expect(drained[0].turnId).toBe('om_int');
      expect(drained[0].terminalOutcome).toEqual({
        status: 'cancelled',
        errorCode: 'user_interrupted',
        retryable: false,
      });
      // Must NOT leave a bogus `local-*` turn behind in the queue.
      expect(q.peek()).toEqual([]);
    }

    // Human prose merely quoting the interrupt marker is still a real prompt.
    const q2 = new BridgeTurnQueue();
    q2.mark('om_quote', makeFingerprint('Explain [Request interrupted by user] in logs'), Date.now(), 'Explain [Request interrupted by user] in logs');
    q2.ingest([mkUser('u_quote', 'Explain [Request interrupted by user] in logs')], '/t/s.jsonl');
    expect(q2.openLiveNonLocalTurn()?.turnId).toBe('om_quote');
  });

  it('Scenario 3A (no assistant rows & interim-text+tool_use): re-attaches late final to original om_A instead of local-headless-*', () => {
    for (const withInterimNarration of [false, true]) {
      const q = new BridgeTurnQueue();
      const markTs = Date.now() - 10_000;
      q.mark('om_A', makeFingerprint('investigate bug'), markTs, 'investigate bug');
      const beforePop: TranscriptEvent[] = [mkUser('u1', 'investigate bug')];
      let tailParent = 'u1';
      if (withInterimNarration) {
        beforePop.push(mkAssistant('a_nar', 'u1', [{ type: 'text', text: 'Let me check...' }]));
        beforePop.push(mkAssistant('a_tool', 'a_nar', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }], 'tool_use'));
        tailParent = 'a_tool';
      }
      q.ingest(beforePop, '/t/s.jsonl');

      // Bounded fallback pops om_A unobserved.
      const popped = q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      expect(popped.map(t => t.turnId)).toEqual(['om_A']);
      expect(popped[0].terminalObserved).toBeFalsy();

      // Late records arrive along the same parentUuid chain (tool_result -> attachment -> thinking -> final text -> turn_duration).
      q.ingest([
        mkToolResult('tr1', tailParent, 'tu1'),
        { type: 'attachment', uuid: 'att1', parentUuid: 'tr1', attachment: { type: 'inactivity_reminder' }, timestamp: new Date().toISOString() },
        mkAssistant('a_think', 'att1', [{ type: 'thinking', thinking: 'reasoning' }], 'end_turn'),
        mkAssistant('a_final', 'a_think', [{ type: 'text', text: 'Root cause fixed.' }], 'end_turn'),
        mkDuration('d1', 'a_final'),
      ], '/t/s.jsonl');

      const recovered = q.drainEmittable({ explicitTerminalOnly: true });
      expect(recovered).toHaveLength(1);
      expect(recovered[0].turnId).toBe('om_A');
      expect(recovered[0].isLocal).toBe(false);
      expect(recovered[0].assistantUuids).toEqual(['a_final']);
      expect(q.isLateUnobservedRecovery(recovered[0])).toBe(true);
      // One-shot: a later unrelated headless text must NOT attach to om_A again.
      q.ingest([mkAssistant('a_extra', 'd1', [{ type: 'text', text: 'stray' }], 'end_turn'), mkDuration('d2', 'a_extra')], '/t/s.jsonl');
      const extra = q.drainEmittable({ explicitTerminalOnly: true });
      expect(extra[0].turnId).toBe('local-headless-a_extra');
      expect(extra[0].isLocal).toBe(true);
    }
  });

  it.each([true, false])('retains tool response identity through an unobserved close (tool already read: %s)', toolAlreadyRead => {
    const q = new BridgeTurnQueue();
    const path = '/t/s.jsonl';
    q.mark('om_tool_recover', makeFingerprint('check'), Date.now(), 'check');
    q.ingest([mkUser('u1', 'check')], path);
    const message = { id: 'm1', role: 'assistant', stop_reason: 'prohibited_content' };
    const tool: TranscriptEvent = {
      type: 'assistant', uuid: 'a_tool', parentUuid: 'u1',
      message: { ...message, content: [{ type: 'tool_use', id: 'tu1', name: 'Read' }] },
    };
    if (toolAlreadyRead) q.ingest([tool], path);
    expect(q.drainEmittable({ terminalBoundary: true })[0]?.turnId).toBe('om_tool_recover');
    if (!toolAlreadyRead) q.ingest([tool], path);
    q.ingest([{
      type: 'assistant', uuid: 'a_suffix', parentUuid: 'a_tool',
      message: { ...message, content: [{ type: 'text', text: 'Checking.' }] },
    }], path);

    const reopened = q.openLiveNonLocalTurn();
    expect(reopened?.turnId).toBe('om_tool_recover');
    expect(q.getOpenTurnEvidence(reopened!).unmatchedToolUseCount).toBe(1);
    expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);
  });

  it.each([
    ['Stop hook feedback', {
      type: 'user', uuid: 's3-hook-feedback', isMeta: true,
      message: { role: 'user', content: 'Stop hook feedback: rewrite the answer.' },
    }, false],
    ['continuation attachment', {
      type: 'attachment', uuid: 's3-hook-attachment',
      attachment: { type: 'hook_blocking_error', hookEvent: 'Stop', hookName: 'Stop' },
    }, true],
    ['blocking summary', {
      type: 'system', subtype: 'stop_hook_summary', uuid: 's3-hook-summary',
      preventedContinuation: false, hookAdditionalContext: ['Continue.'],
    }, true],
  ] satisfies [string, TranscriptEvent, boolean][])(
    'Scenario3 anchor drops the tool identity at the %s boundary so the reused-id final settles',
    (_label, hookEv, recoversAnchor) => {
      // Kimi R6: the bounded unobserved drain snapshots recentUnobservedTurn
      // with toolResponseId=m1 from the original split response. A Stop-hook
      // continuation while only the anchor exists must invalidate that id;
      // otherwise the same-ID final recovers the Scenario3 turn and promotes
      // the stale id, sticking the final as a tool-response sibling.
      const q = new BridgeTurnQueue();
      const path = '/t/s.jsonl';
      q.mark('om_r6_s3', makeFingerprint('check'), Date.now(), 'check');
      q.ingest([mkUser('u1', 'check')], path);
      const message = { id: 'm1', role: 'assistant', stop_reason: 'prohibited_content' };
      q.ingest([
        {
          type: 'assistant', uuid: 'a_tool', parentUuid: 'u1',
          message: { ...message, content: [{ type: 'tool_use', id: 'tu1', name: 'Read' }] },
        },
        {
          type: 'assistant', uuid: 'a_text', parentUuid: 'a_tool',
          message: { ...message, content: [{ type: 'text', text: 'Checking.' }] },
        },
      ], path);
      const popped = q.drainEmittable({ terminalBoundary: true });
      expect(popped[0]?.turnId).toBe('om_r6_s3');
      expect(q.openLiveNonLocalTurn()).toBeUndefined();

      q.ingest([hookEv], path);
      q.ingest([{
        type: 'assistant', uuid: 'a_final', parentUuid: 'a_text',
        message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
      }], path);

      const ready = q.drainEmittable({ explicitTerminalOnly: true, releaseHeldTerminals: true });
      expect(ready).toHaveLength(1);
      expect(ready[0].terminalOutcome).toEqual({ status: 'completed' });
      if (recoversAnchor) {
        // The anchor already carried trailing text at the bounded drain, so the
        // late final restores as a `late-recovery-*` turn anchored to the
        // original Lark turn (Scenario 3A in-place card patching).
        expect(ready[0].turnId).toBe('late-recovery-a_final');
        expect(ready[0].replyAnchorTurnId).toBe('om_r6_s3');
      } else {
        // The feedback user record is a non-tool user event that invalidates
        // the late-recovery anchor (Wall 1); the final then synthesises a
        // local headless turn, which still settles completed.
        expect(ready[0].turnId.startsWith('local-headless-')).toBe(true);
      }
    },
  );

  it('Scenario 3 re-attachment restores execution evidence and survives another idle before the final', () => {
    for (const resultFirst of [false, true]) {
      const q = new BridgeTurnQueue();
      q.mark('om_reopen', makeFingerprint('reopen'), Date.now() - 1_000, 'reopen');
      q.ingest([
        mkUser('u1', 'reopen'),
        mkAssistant('a_nar', 'u1', [{ type: 'text', text: 'working' }]),
        mkAssistant('a_tool', 'a_nar', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }], 'tool_use'),
      ], '/t/s.jsonl');
      expect(q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true })[0]?.turnId)
        .toBe('om_reopen');

      if (resultFirst) q.ingest([mkToolResult('tr1', 'a_tool', 'tu1')], '/t/s.jsonl');
      q.ingest([
        mkAssistant('a_late', resultFirst ? 'tr1' : 'a_tool', [{ type: 'text', text: 'still working' }], null),
      ], '/t/s.jsonl');
      const reopened = q.openLiveNonLocalTurn();
      expect(reopened?.turnId).toBe('om_reopen');
      expect(q.getOpenTurnEvidence(reopened!)).toMatchObject({
        unmatchedToolUseCount: resultFirst ? 0 : 1,
        awaitingPostToolAssistant: false,
      });
      if (!resultFirst) {
        expect(q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true })).toEqual([]);
      }

      if (!resultFirst) q.ingest([mkToolResult('tr1', 'a_late', 'tu1')], '/t/s.jsonl');
      q.ingest([
        mkAssistant('a_final', 'tr1', [{ type: 'text', text: 'real final' }], 'end_turn'),
        mkDuration('d1', 'a_final'),
      ], '/t/s.jsonl');
      const recovered = q.drainEmittable({ explicitTerminalOnly: true });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({ turnId: 'om_reopen', isLocal: false });
    }
  });

  it('Scenario 3B (trailing text already emitted at unobserved pop): mints late-recovery-* anchored to om_A, unless covered by explicit send', () => {
    const q = new BridgeTurnQueue();
    q.mark('om_B', makeFingerprint('check status'), Date.now() - 5_000, 'check status');
    q.ingest([
      mkUser('u1', 'check status'),
      mkAssistant('a_partial', 'u1', [{ type: 'text', text: 'Starting check...' }], null),
    ], '/t/s.jsonl');
    const popped = q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
    expect(popped.map(t => t.turnId)).toEqual(['om_B']);

    q.ingest([
      mkAssistant('a_tool', 'a_partial', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }], 'tool_use'),
      mkToolResult('tr1', 'a_tool', 'tu1'),
      mkAssistant('a_final', 'tr1', [{ type: 'text', text: 'Final verified status.' }], 'end_turn'),
      mkDuration('d1', 'a_final'),
    ], '/t/s.jsonl');

    const recovered = q.drainEmittable({ explicitTerminalOnly: true });
    expect(recovered).toHaveLength(1);
    expect(recovered[0].turnId).toBe('late-recovery-a_final');
    expect(recovered[0].replyAnchorTurnId).toBe('om_B');
    expect(recovered[0].isLocal).toBe(false);
    expect(q.isLateUnobservedRecovery(recovered[0])).toBe(true);

    // When explicit final `botmux send` already covered om_B, stay on Sub-case 3A
    // (original turnId) so shouldSuppressBridgeEmit deduplicates against the send marker.
    const q2 = new BridgeTurnQueue();
    q2.mark('om_C', makeFingerprint('send reply'), Date.now() - 5_000, 'send reply');
    q2.ingest([mkUser('u2', 'send reply'), mkAssistant('a2_p', 'u2', [{ type: 'text', text: 'partial' }], null)], '/t/s.jsonl');
    q2.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
    q2.noteUnobservedTurnDeliveredBySend('om_C');
    q2.ingest([mkAssistant('a2_f', 'a2_p', [{ type: 'text', text: 'done' }], 'end_turn'), mkDuration('d2', 'a2_f')], '/t/s.jsonl');
    const rec2 = q2.drainEmittable({ explicitTerminalOnly: true });
    expect(rec2[0].turnId).toBe('om_C');
  });

  it('Four-wall leak proof: true local turns, slash commands, wakes, interrupts, parentUuid mismatches, file/generation switches NEVER attach to om_A', () => {
    const setupUnobserved = () => {
      const q = new BridgeTurnQueue();
      q.mark('om_A', makeFingerprint('im prompt'), Date.now() - 5_000, 'im prompt');
      q.ingest([mkUser('u1', 'im prompt')], '/t/s1.jsonl');
      q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      return q;
    };

    // 1. Local human prompt
    {
      const q = setupUnobserved();
      q.ingest([
        mkUser('u_local', 'local terminal cmd', { parentUuid: 'u1' }),
        mkAssistant('a_loc', 'u_local', [{ type: 'text', text: 'local answer' }], 'end_turn'),
        mkDuration('d_loc', 'a_loc'),
      ], '/t/s1.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('local-u_local');
      expect(out[0].isLocal).toBe(true);
    }

    // 2. Local slash command (`<command-name>/review</command-name>`) -> Wall 1 invalidates
    //    (test both parented off u_cmd AND directly parented off u1 so Wall 1 is verified independently of Wall 2)
    for (const parentOfReply of ['u_cmd', 'u1']) {
      const q = setupUnobserved();
      q.ingest([
        mkUser('u_cmd', '<command-name>/review</command-name>', { parentUuid: 'u1' }),
        mkAssistant('a_cmd', parentOfReply, [{ type: 'text', text: 'slash reply' }], 'end_turn'),
        mkDuration('d_cmd', 'a_cmd'),
      ], '/t/s1.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('local-headless-a_cmd');
      expect(out[0].isLocal).toBe(true);
    }

    // 3. `parentUuid: null` or foreign ancestor -> Wall 2 rejects
    for (const badParent of [null, 'unrelated-uuid']) {
      const q = setupUnobserved();
      q.ingest([
        mkAssistant('a_bad', badParent, [{ type: 'text', text: 'foreign reply' }], 'end_turn'),
        mkDuration('d_bad', 'a_bad'),
      ], '/t/s1.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('local-headless-a_bad');
      expect(out[0].isLocal).toBe(true);
    }

    // 4. Different transcript file -> Wall 3 rejects
    {
      const q = setupUnobserved();
      q.ingest([
        mkAssistant('a_other_file', 'u1', [{ type: 'text', text: 'other file reply' }], 'end_turn'),
        mkDuration('d_other', 'a_other_file'),
      ], '/t/s2.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('local-headless-a_other_file');
      expect(out[0].isLocal).toBe(true);
    }

    // 5. Generation reset / clearPending -> Wall 3 rejects
    for (const resetFn of [
      (q: BridgeTurnQueue) => q.clearPending(),
      (q: BridgeTurnQueue) => q.resetDurationMarkerVerdicts(),
      (q: BridgeTurnQueue) => q.markPendingTurnsCarriedAcrossGeneration(),
    ]) {
      const q = setupUnobserved();
      resetFn(q);
      q.ingest([
        mkAssistant('a_gen', 'u1', [{ type: 'text', text: 'post-reset reply' }], 'end_turn'),
        mkDuration('d_gen', 'a_gen'),
      ], '/t/s1.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('local-headless-a_gen');
      expect(out[0].isLocal).toBe(true);
    }

    // 6. `<task-notification>` background wake -> Wall 1 invalidates
    {
      const q = setupUnobserved();
      q.ingest([
        mkUser('u_wake', '<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>', {
          parentUuid: 'u1', promptSource: 'system', turnOrigin: 'task_notification',
        }),
        mkAssistant('a_wake', 'u_wake', [{ type: 'text', text: 'wake reply' }], 'end_turn'),
        mkDuration('d_wake', 'a_wake'),
      ], '/t/s1.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('local-headless-a_wake');
      expect(out[0].isLocal).toBe(true);
    }

    // 7. User interrupt -> Wall 1 invalidates
    {
      const q = setupUnobserved();
      q.ingest([
        mkUser('u_int', [{ type: 'text', text: '[Request interrupted by user]' }], { parentUuid: 'u1' }),
        mkAssistant('a_after_int', 'u1', [{ type: 'text', text: 'stray' }], 'end_turn'),
        mkDuration('d_after_int', 'a_after_int'),
      ], '/t/s1.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('local-headless-a_after_int');
      expect(out[0].isLocal).toBe(true);
    }
  });

  it('adversarial regressions: combined [text,tool_use], streaming null blocks, restoreDrained, >512 progress, manual compact, Skill meta, combined [tool_result,interrupt], Scenario 3 mid-tool hold, hasActiveOrQueuedHead', () => {
    // 1. Combined [text, tool_use] assistant record does NOT set hadTrailingVisibleText (keeps Scenario 3A)
    {
      const q = new BridgeTurnQueue();
      q.mark('om_comb', makeFingerprint('check comb'), Date.now() - 5_000, 'check comb');
      q.ingest([
        mkUser('u1', 'check comb'),
        mkAssistant('a1', 'u1', [
          { type: 'text', text: 'Checking...' },
          { type: 'tool_use', id: 'tu1', name: 'Read', input: {} },
        ], 'tool_use'),
      ], '/t/s.jsonl');
      q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      q.ingest([
        mkToolResult('tr1', 'a1', 'tu1'),
        mkAssistant('a2', 'tr1', [{ type: 'text', text: 'Final combined' }], 'end_turn'),
        mkDuration('d1', 'a2'),
      ], '/t/s.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('om_comb');
      expect(q.isLateUnobservedRecovery(out[0])).toBe(true);
    }

    // 2. Streaming thinking-only & narration-only stop_reason:null preserve apiRequestInFlight
    {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      q.mark('om_stream', makeFingerprint('stream check'), Date.now(), 'stream check');
      q.ingest([
        mkUser('u1', 'stream check'),
        { type: 'api-request', id: 'req_s1', querySource: 'repl_main_thread', timestamp: new Date().toISOString() },
        mkAssistant('a_think', 'u1', [{ type: 'thinking', thinking: 'hmm' }], null),
        mkAssistant('a_nar', 'a_think', [{ type: 'text', text: 'Writing file...' }], null),
      ], '/t/s.jsonl');
      expect(q.getOpenTurnEvidence(q.openLiveNonLocalTurn()!).apiRequestInFlight).toBe(true);
      // tool_use clears apiRequestInFlight and activates unmatchedToolUseCount
      q.ingest([mkAssistant('a_tu', 'a_nar', [{ type: 'tool_use', id: 'tu_w', name: 'Write', input: {} }], 'tool_use')], '/t/s.jsonl');
      const ev = q.getOpenTurnEvidence(q.openLiveNonLocalTurn()!);
      expect(ev.apiRequestInFlight).toBe(false);
      expect(ev.unmatchedToolUseCount).toBe(1);
    }

    // 3. restoreDrained clears recentUnobservedTurn and restores collecting (no duplicate / HOL deadlock)
    {
      const q = new BridgeTurnQueue();
      q.mark('om_rest', makeFingerprint('restore me'), Date.now() - 5_000, 'restore me');
      q.ingest([mkUser('u1', 'restore me')], '/t/s.jsonl');
      const popped = q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      q.restoreDrained(popped);
      expect(q.openLiveNonLocalTurn()?.turnId).toBe('om_rest');
      q.ingest([
        mkAssistant('a_ok', 'u1', [{ type: 'text', text: 'Recovered after restore' }], 'end_turn'),
        mkDuration('d_ok', 'a_ok'),
      ], '/t/s.jsonl');
      const drained = q.drainEmittable({ explicitTerminalOnly: true });
      expect(drained.map(t => t.turnId)).toEqual(['om_rest']);
      expect(drained[0].assistantUuids).toEqual(['a_ok']);
    }

    // 4. >512 progress records do not evict tool_use UUID from chainUuids
    {
      const q = new BridgeTurnQueue();
      q.mark('om_prog', makeFingerprint('long bash'), Date.now() - 5_000, 'long bash');
      const batch: TranscriptEvent[] = [
        mkUser('u1', 'long bash'),
        mkAssistant('a_tool', 'u1', [{ type: 'tool_use', id: 'tu_p', name: 'Bash', input: {} }], 'tool_use'),
      ];
      for (let i = 0; i < 600; i++) {
        batch.push({ type: 'progress', uuid: `p_${i}`, parentUuid: 'a_tool', timestamp: new Date().toISOString() });
      }
      q.ingest(batch, '/t/s.jsonl');
      q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      q.ingest([
        mkToolResult('tr_p', 'a_tool', 'tu_p'),
        mkAssistant('a_fin', 'tr_p', [{ type: 'text', text: 'Survived 600 progress rows' }], 'end_turn'),
        mkDuration('d_p', 'a_fin'),
      ], '/t/s.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('om_prog');
      expect(q.isLateUnobservedRecovery(out[0])).toBe(true);
    }

    // 5. Manual /compact does not upgrade awaitingPostToolAssistant; mid-turn Skill isMeta preserves parentUuid
    {
      const q = new BridgeTurnQueue();
      q.mark('om_mc', makeFingerprint('manual compact'), Date.now() - 5_000, 'manual compact');
      q.ingest([
        mkUser('u1', 'manual compact'),
        { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', parentUuid: null, compactMetadata: { trigger: 'manual' }, timestamp: new Date().toISOString() },
        { type: 'user', uuid: 'cs1', parentUuid: 'cb1', isCompactSummary: true, message: { role: 'user', content: 'summary' }, timestamp: new Date().toISOString() },
        { type: 'user', uuid: 'sk1', parentUuid: 'cs1', isMeta: true, message: { role: 'user', content: 'Skill instructions...' }, timestamp: new Date().toISOString() },
      ], '/t/s.jsonl');
      expect(q.getOpenTurnEvidence(q.openLiveNonLocalTurn()!).awaitingPostToolAssistant).toBe(false);
      q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      q.ingest([
        mkAssistant('a_sk', 'sk1', [{ type: 'text', text: 'Skill final' }], 'end_turn'),
        mkDuration('d_sk', 'a_sk'),
      ], '/t/s.jsonl');
      expect(q.drainEmittable({ explicitTerminalOnly: true })[0].turnId).toBe('om_mc');
    }

    // 6. Combined [tool_result, text: "[Request interrupted by user for tool use]"] closes as cancelled
    {
      const q = new BridgeTurnQueue();
      q.mark('om_ci', makeFingerprint('cancel combo'), Date.now(), 'cancel combo');
      q.ingest([
        mkUser('u1', 'cancel combo'),
        mkAssistant('a1', 'u1', [{ type: 'tool_use', id: 'tu_c', name: 'Bash', input: {} }], 'tool_use'),
        mkUser('u_ci', [
          { type: 'tool_result', tool_use_id: 'tu_c', content: 'partial', is_error: true },
          { type: 'text', text: '[Request interrupted by user for tool use]' },
        ], { parentUuid: 'a1' }),
      ], '/t/s.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out).toHaveLength(1);
      expect(out[0].turnId).toBe('om_ci');
      expect(out[0].terminalOutcome).toEqual({ status: 'cancelled', errorCode: 'user_interrupted', retryable: false });
      expect(q.peek()).toEqual([]);
    }

    // 7. Scenario 3 re-attached turn with narration + tool_use is NOT popped mid-tool at terminalBoundary
    {
      const q = new BridgeTurnQueue();
      q.mark('om_s3t', makeFingerprint('reattach tool'), Date.now() - 5_000, 'reattach tool');
      q.ingest([mkUser('u1', 'reattach tool')], '/t/s.jsonl');
      q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      q.ingest([
        mkAssistant('a_nar', 'u1', [{ type: 'text', text: 'Inspecting...' }], null),
        mkAssistant('a_tu', 'a_nar', [{ type: 'tool_use', id: 'tu_r', name: 'Read', input: {} }], 'tool_use'),
      ], '/t/s.jsonl');
      // Subsequent screen idle must NOT pop mid-tool!
      expect(q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true })).toEqual([]);
      q.ingest([
        mkToolResult('tr_r', 'a_tu', 'tu_r'),
        mkAssistant('a_real', 'tr_r', [{ type: 'text', text: 'Real late answer' }], 'end_turn'),
        mkDuration('d_r', 'a_real'),
      ], '/t/s.jsonl');
      const out = q.drainEmittable({ explicitTerminalOnly: true });
      expect(out[0].turnId).toBe('om_s3t');
      expect(out[0].assistantUuids).toContain('a_real');
    }

    // 8. hasActiveOrQueuedHead detects active local/scheduled/queued heads (Finding 1)
    {
      const q = new BridgeTurnQueue();
      q.ingest([{
        type: 'user', uuid: 'sf1', isMeta: true, turnOrigin: 'scheduled', scheduledFireId: 'fire_1',
        timestamp: new Date().toISOString(), message: { role: 'user', content: 'cron prompt' },
      }], '/t/s.jsonl');
      expect(q.openLiveNonLocalTurn()).toBeUndefined();
      expect(q.hasActiveOrQueuedHead()).toBe(true);
    }

    // 9. Unkeyed api-request does not double-count on replay, and same-ms id-less api-requests separated by a uuid do not collide
    {
      const q = new BridgeTurnQueue();
      const sameTs = '2026-11-24T12:00:00.000Z';
      q.mark('om_api', makeFingerprint('api key test'), Date.now(), 'api key test');
      q.ingest([
        mkUser('u1', 'api key test'),
        { type: 'api-request', querySource: 'repl_main_thread' }, // unkeyed -> skipped
        { type: 'api-request', querySource: 'repl_main_thread', timestamp: sameTs },
      ], '/t/s.jsonl');
      expect(q.getOpenTurnEvidence(q.openLiveNonLocalTurn()!).activitySeq).toBe(1);
      // Replay same batch -> idempotent
      q.ingest([{ type: 'api-request', querySource: 'repl_main_thread' }], '/t/s.jsonl');
      expect(q.getOpenTurnEvidence(q.openLiveNonLocalTurn()!).activitySeq).toBe(1);
      // After a tool_use + tool_result with a new uuid in the same ms, second id-less api-request is NOT dropped
      q.ingest([
        mkAssistant('a1', 'u1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }], 'tool_use'),
        mkToolResult('tr1', 'a1', 'tu1'),
        { type: 'api-request', querySource: 'repl_main_thread', timestamp: sameTs },
      ], '/t/s.jsonl');
      expect(q.getOpenTurnEvidence(q.openLiveNonLocalTurn()!).apiRequestInFlight).toBe(true);
    }
  });

  it('does not recount an id-less api-request when a replay batch starts at the request', () => {
    const q = new BridgeTurnQueue();
    const timestamp = '2026-11-25T00:00:00.000Z';
    const request = { type: 'api-request', querySource: 'repl_main_thread', timestamp };
    q.mark('om_api_replay', makeFingerprint('api replay'), Date.now(), 'api replay');
    q.ingest([
      mkUser('u1', 'api replay'),
      request,
      mkAssistant('a1', 'u1', [{ type: 'text', text: 'streaming' }], null),
    ], '/t/s.jsonl');
    const head = q.openLiveNonLocalTurn()!;
    const before = q.getOpenTurnEvidence(head).activitySeq;

    q.ingest([request], '/t/s.jsonl');

    expect(q.getOpenTurnEvidence(head).activitySeq).toBe(before);
  });
});

describe('BridgeTurnQueue API safety refusal terminal', () => {
  // The shape Claude Code writes when a turn ends on a refusal it does not
  // retry: an API-error frame carrying the stream's `stop_reason`.
  const refusalFrame = (uuid: string): TranscriptEvent => ({
    type: 'assistant', uuid, timestamp: '2026-12-05T10:00:05.000Z',
    isApiErrorMessage: true, error: 'invalid_request',
    message: {
      role: 'assistant', model: '<synthetic>', stop_reason: 'refusal',
      stop_details: { category: 'cyber', explanation: null },
      content: [{ type: 'text', text: "API Error: Claude Code can't help with this. Start a new session to continue." }],
    } as any,
  });
  const reply = (uuid: string, text: string): TranscriptEvent => ({
    type: 'assistant', uuid, timestamp: '2026-12-05T10:00:09.000Z',
    message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  });
  const duration = (uuid: string): TranscriptEvent => ({ type: 'system', subtype: 'turn_duration', uuid });

  it('ends the turn as a non-retryable refusal failure', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([user('u1'), refusalFrame('r1'), duration('d1')]);
    const [failed] = q.drainEmittable({ explicitTerminalOnly: true });
    expect(failed.turnId).toBe('t1');
    expect(failed.assistantUuids).toEqual([]);
    expect(failed.terminalOutcome).toEqual({ status: 'failed', errorCode: 'provider_invalid_request', retryable: false, safetyRefusal: true });
  });

  it('completes a turn whose refusal Claude Code itself retried on a fallback model', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([
      user('u1'),
      {
        type: 'system', subtype: 'model_refusal_fallback', uuid: 'fb1', timestamp: '2026-12-05T10:00:05.000Z',
        originalModel: 'claude-fable-5-1[1m]', fallbackModel: 'claude-opus-4-8[1m]', trigger: 'refusal',
        apiRefusalCategory: 'cyber',
      } as TranscriptEvent,
      reply('a1', 'Fixed the login error.'),
      duration('d1'),
    ]);
    const [done] = q.drainEmittable({ explicitTerminalOnly: true });
    expect(done.terminalOutcome).toEqual({ status: 'completed' });
  });

  it('completes a turn where the model declined in an ordinary reply', () => {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    q.ingest([user('u1'), reply('a1', "I can't help with that request."), duration('d1')]);
    const [done] = q.drainEmittable({ explicitTerminalOnly: true });
    expect(done.terminalOutcome).toEqual({ status: 'completed' });
  });
});

describe('BridgeTurnQueue safety refusal, recorded shapes (Claude Code 2.1.299–2.1.332)', () => {
  // De-identified from real transcripts: Claude Code first retries a refused
  // reply once on the same model (a notice plus a meta user record), and only
  // when that is refused too writes model_refusal_no_fallback and the
  // synthetic error frame that ends the turn.
  const ts = (s: number) => `2026-10-16T01:59:${String(s).padStart(2, '0')}.000Z`;
  const plainRefusal = (uuid: string, s: number): TranscriptEvent => ({
    type: 'assistant', uuid, timestamp: ts(s), requestId: `req_${uuid}`,
    message: {
      role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'cyber', explanation: null },
      content: [{ type: 'thinking', thinking: '…', signature: 'sig' }],
    } as any,
  } as TranscriptEvent);
  const continueOnce = (n: number, s: number): TranscriptEvent[] => [
    {
      type: 'system', subtype: 'informational', uuid: `notice-${n}`, timestamp: ts(s), level: 'notice',
      content: "Opus's safeguards stopped the response above · continuing once with that noted",
    } as TranscriptEvent,
    {
      type: 'user', uuid: `meta-${n}`, timestamp: ts(s), isMeta: true,
      message: { role: 'user', content: 'Your response above was stopped by a safety classifier.' },
    },
  ];
  const noFallback = (s: number): TranscriptEvent => ({
    type: 'system', subtype: 'model_refusal_no_fallback', uuid: 'nofb', timestamp: ts(s), level: 'warning',
    originalModel: 'Opus', apiRefusalCategory: 'cyber', refusedUserMessageUuid: null, content: '…',
  } as TranscriptEvent);
  const syntheticFrame = (s: number, stopDetails = true): TranscriptEvent => ({
    type: 'assistant', uuid: 'synthetic', timestamp: ts(s), isApiErrorMessage: true, error: 'invalid_request',
    message: {
      role: 'assistant', model: '<synthetic>', stop_reason: 'refusal',
      ...(stopDetails ? { stop_details: { type: 'refusal', category: 'cyber', explanation: null } } : {}),
      content: [{ type: 'text', text: "API Error: Claude Code can't help with this." }],
    } as any,
  });
  const answer = (s: number): TranscriptEvent => ({
    type: 'assistant', uuid: 'answer', timestamp: ts(s),
    message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
  });
  const duration = (s: number): TranscriptEvent => ({ type: 'system', subtype: 'turn_duration', uuid: 'dur', timestamp: ts(s) });

  /** Feed one record at a time and drain after each, as the worker does. */
  function play(events: TranscriptEvent[], opts: { explicitTerminalOnly?: boolean }) {
    const q = new BridgeTurnQueue();
    q.mark('t1');
    const emitted: ReturnType<BridgeTurnQueue['drainEmittable']> = [];
    for (const ev of [user('u1', 'fix the login error'), ...events]) {
      q.ingest([ev]);
      emitted.push(...q.drainEmittable(opts));
    }
    return emitted;
  }

  it.each([
    ['with the turn_duration marker', { explicitTerminalOnly: true }],
    ['without it', {}],
  ])('ends a twice-refused turn on the synthetic frame as a refusal (%s)', (_name, opts) => {
    const emitted = play([
      plainRefusal('r1', 2), ...continueOnce(1, 3), plainRefusal('r2', 17), noFallback(17), syntheticFrame(17), duration(18),
    ], opts);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.turnId).toBe('t1');
    expect(emitted[0]!.terminalOutcome).toEqual({ status: 'failed', errorCode: 'provider_invalid_request', retryable: false, safetyRefusal: true });
  });

  it.each([
    ['with the turn_duration marker', { explicitTerminalOnly: true }],
    ['without it', {}],
  ])('completes a turn the same model answered after one refused reply (%s)', (_name, opts) => {
    const emitted = play([plainRefusal('r1', 2), ...continueOnce(1, 3), answer(30), duration(31)], opts);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.terminalOutcome).toEqual({ status: 'completed' });
  });

  it('reads a synthetic frame without stop_details as a refusal (a gateway on 2.1.303 omits it)', () => {
    const emitted = play([...continueOnce(1, 3), noFallback(5), syntheticFrame(5, false), duration(6)], { explicitTerminalOnly: true });
    expect(emitted[0]!.terminalOutcome).toEqual({ status: 'failed', errorCode: 'provider_invalid_request', retryable: false, safetyRefusal: true });
  });
});

describe('BridgeTurnQueue unified expiry seam, clock injection, and bounded tracking', () => {
  const TTL = 120_000;
  const BASE = Date.parse('2026-12-01T10:00:00.000Z');

  function makeClock(initialMs = BASE) {
    let nowMs = initialMs;
    return {
      now: () => nowMs,
      set: (ms: number) => { nowMs = ms; },
      advance: (deltaMs: number) => { nowMs += deltaMs; return nowMs; },
    };
  }

  function makePendingTurn(overrides: Partial<BridgePendingTurn> = {}): BridgePendingTurn {
    return {
      turnId: 'om_pending',
      started: false,
      assistantUuids: [],
      markTimeMs: BASE,
      ...overrides,
    };
  }

  describe('evaluatePendingTurnExpiry pure seam', () => {
    it('filters non-finite TTL candidate timestamps instead of poisoning Math.max with NaN or Infinity', () => {
      const now = BASE + TTL + 1;
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        for (const field of ['cliQueueReleasedAtMs', 'writeSettledAtMs', 'heldWhileBusyAtMs'] as const) {
          const turn = makePendingTurn({ [field]: bad });
          expect(
            evaluatePendingTurnExpiry(turn, { maxAgeMs: TTL, now, busy: false }),
          ).toEqual({ expired: true, reason: 'ttl_expired' });
        }
      }
    });

    it('clamps future TTL candidate timestamps to now so NTP rollback yields non-negative age', () => {
      const turn = makePendingTurn({ writeSettledAtMs: BASE + 3_000 });
      // At now = BASE (before settled timestamp), clamped to now => age 0 => within TTL.
      expect(
        evaluatePendingTurnExpiry(turn, { maxAgeMs: TTL, now: BASE, busy: false }),
      ).toEqual({ expired: false, reason: 'within_ttl' });
      // At now = BASE + 3_000 + TTL, exact boundary => within TTL.
      expect(
        evaluatePendingTurnExpiry(turn, { maxAgeMs: TTL, now: BASE + 3_000 + TTL, busy: false }),
      ).toEqual({ expired: false, reason: 'within_ttl' });
      // At now = BASE + 3_000 + TTL + 1 => expired.
      expect(
        evaluatePendingTurnExpiry(turn, { maxAgeMs: TTL, now: BASE + 3_000 + TTL + 1, busy: false }),
      ).toEqual({ expired: true, reason: 'ttl_expired' });
    });

    it('filters non-finite writeHoldStartedAtMs and falls back to markTimeMs without extending write hold', () => {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const turn = makePendingTurn({
          writeInFlight: true,
          writeHoldStartedAtMs: bad,
          markTimeMs: BASE,
        });
        // Within write-hold cap measured from markTimeMs: still held.
        expect(
          evaluatePendingTurnExpiry(turn, { maxAgeMs: TTL, now: BASE + WRITE_IN_FLIGHT_HOLD_MAX_MS, busy: false }),
        ).toEqual({ expired: false, reason: 'write_hold' });
        // Past write-hold cap measured from markTimeMs: stale hold clears and TTL expires.
        expect(
          evaluatePendingTurnExpiry(turn, { maxAgeMs: TTL, now: BASE + WRITE_IN_FLIGHT_HOLD_MAX_MS + 1, busy: false }),
        ).toEqual({ expired: true, reason: 'ttl_expired', clearStaleWriteHold: true });
      }
      // If both writeHoldStartedAtMs and markTimeMs are non-finite, write hold never stalls expiry.
      const corruptBoth = makePendingTurn({
        writeInFlight: true,
        writeHoldStartedAtMs: Number.NaN,
        markTimeMs: Number.NaN,
      });
      expect(
        evaluatePendingTurnExpiry(corruptBoth, { maxAgeMs: TTL, now: BASE + TTL + 1, busy: false }),
      ).toEqual({ expired: false, reason: 'within_ttl', clearStaleWriteHold: true });
    });

    it('returns ineligible when now is non-finite or turn is already started/confirmed', () => {
      expect(
        evaluatePendingTurnExpiry(makePendingTurn(), { maxAgeMs: TTL, now: Number.NaN, busy: false }),
      ).toEqual({ expired: false, reason: 'ineligible' });
      expect(
        evaluatePendingTurnExpiry(makePendingTurn({ started: true }), { maxAgeMs: TTL, now: BASE + TTL + 1, busy: false }),
      ).toEqual({ expired: false, reason: 'ineligible' });
      expect(
        evaluatePendingTurnExpiry(makePendingTurn({ nativeEnqueueConfirmedAtMs: BASE }), { maxAgeMs: TTL, now: BASE + TTL + 1, busy: false }),
      ).toEqual({ expired: false, reason: 'ineligible' });
    });
  });

  describe('peekExpired and pruneExpired strict parity under clock skew and non-finite timestamps', () => {
    it.each([
      ['writeSettledAtMs'],
      ['cliQueueReleasedAtMs'],
      ['heldWhileBusyAtMs'],
    ] as const)('keeps peekExpired and pruneExpired strictly identical when %s is NaN or +/-Infinity', field => {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const q = new BridgeTurnQueue();
        q.mark('om_corrupt', undefined, BASE);
        const turn = q.peek()[0] as Record<string, unknown>;
        turn[field] = bad;
        const afterTtl = BASE + TTL + 1;
        const peeked = q.peekExpired(TTL, afterTtl).map(t => t.turnId);
        const pruned = q.pruneExpired(TTL, afterTtl).map(t => t.turnId);
        expect(peeked).toEqual(['om_corrupt']);
        expect(pruned).toEqual(peeked);
      }
    });

    it('keeps cliQueueReleasedAtMs=NaN from re-arming isHeldInCliQueue when cliQueuedAtMs is set', () => {
      const q = new BridgeTurnQueue();
      q.mark('om_released_nan', 'fp-released', BASE, 'released turn content long enough');
      const turn = q.peek()[0] as unknown as Record<string, unknown>;
      turn.cliQueuedAtMs = BASE - 1_000;
      turn.cliQueueReleasedAtMs = Number.NaN;
      expect(isHeldInCliQueue(q.peek()[0]!)).toBe(false);

      // Before TTL: pruneExpired must not clear cliQueueReleasedAtMs to undefined
      // and accidentally re-enable CLI queue hold.
      expect(q.peekExpired(TTL, BASE + TTL)).toEqual([]);
      expect(q.pruneExpired(TTL, BASE + TTL)).toEqual([]);
      expect(isHeldInCliQueue(q.peek()[0]!)).toBe(false);

      // Past TTL: both peekExpired and pruneExpired expire it consistently.
      expect(q.peekExpired(TTL, BASE + TTL + 1).map(t => t.turnId)).toEqual(['om_released_nan']);
      expect(q.pruneExpired(TTL, BASE + TTL + 1).map(t => t.turnId)).toEqual(['om_released_nan']);
    });

    it.each([
      ['writeSettledAtMs'],
      ['cliQueueReleasedAtMs'],
      ['heldWhileBusyAtMs'],
    ] as const)('clamps sub-skew NTP rollback on %s so peekExpired and pruneExpired agree and TTL is not stretched', field => {
      const clock = makeClock(BASE);
      const q = new BridgeTurnQueue({ now: clock.now });
      q.mark('om_ntp_ttl', undefined, BASE - 10_000);
      // Suppose timestamp was stamped at BASE + 3_000 (within 5s skew), then NTP rolled clock back to BASE.
      (q.peek()[0] as unknown as Record<string, unknown>)[field] = BASE + 3_000;

      // At rolled-back BASE: both peek and prune agree it is not yet expired; prune clamps anchor to BASE.
      expect(q.peekExpired(TTL)).toEqual([]);
      expect(q.pruneExpired(TTL)).toEqual([]);
      expect((q.peek()[0] as unknown as Record<string, unknown>)[field]).toBe(BASE);

      // Advance exactly TTL ms from rolled-back BASE: still within TTL.
      clock.advance(TTL);
      expect(q.peekExpired(TTL)).toEqual([]);
      expect(q.pruneExpired(TTL)).toEqual([]);

      // 1ms past TTL from rolled-back BASE (not stretched by the 3s rollback): both expire.
      clock.advance(1);
      const peeked = q.peekExpired(TTL).map(t => t.turnId);
      const pruned = q.pruneExpired(TTL).map(t => t.turnId);
      expect(peeked).toEqual(['om_ntp_ttl']);
      expect(pruned).toEqual(peeked);
    });

    it('clamps sub-skew NTP rollback and filters non-finite writeHoldStartedAtMs consistently across peek and prune', () => {
      // Case 1: sub-skew NTP rollback (3s future) on writeHoldStartedAtMs.
      const clock = makeClock(BASE);
      const qRollback = new BridgeTurnQueue({ now: clock.now });
      qRollback.mark('om_write_ntp', undefined, BASE - 10_000);
      qRollback.holdForWrite('om_write_ntp', undefined, BASE + 3_000);

      expect(qRollback.peekExpired(TTL)).toEqual([]);
      expect(qRollback.pruneExpired(TTL)).toEqual([]);
      expect(qRollback.peek()[0]?.writeHoldStartedAtMs).toBe(BASE);

      clock.advance(WRITE_IN_FLIGHT_HOLD_MAX_MS);
      expect(qRollback.peekExpired(TTL)).toEqual([]);
      expect(qRollback.pruneExpired(TTL)).toEqual([]);

      // 1ms past write-hold cap from rolled-back BASE (not +3s): both peek and prune expire it.
      clock.advance(1);
      expect(qRollback.peekExpired(TTL).map(t => t.turnId)).toEqual(['om_write_ntp']);
      expect(qRollback.pruneExpired(TTL).map(t => t.turnId)).toEqual(['om_write_ntp']);

      // Case 2: corrupted NaN / Infinity writeHoldStartedAtMs never causes peek/prune divergence.
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const qBad = new BridgeTurnQueue();
        qBad.mark('om_write_bad', undefined, BASE);
        qBad.holdForWrite('om_write_bad', undefined, BASE);
        (qBad.peek()[0] as unknown as Record<string, unknown>).writeHoldStartedAtMs = bad;

        const atExpired = BASE + WRITE_IN_FLIGHT_HOLD_MAX_MS + 1;
        const peeked = qBad.peekExpired(TTL, atExpired).map(t => t.turnId);
        const pruned = qBad.pruneExpired(TTL, atExpired).map(t => t.turnId);
        expect(peeked).toEqual(['om_write_bad']);
        expect(pruned).toEqual(peeked);
      }
    });

    it('clamps sub-skew NTP rollback on cliQueuedAtMs and conflict sinceMs consistently across peek and prune', () => {
      const clock = makeClock(BASE);
      const q = new BridgeTurnQueue({ now: clock.now });
      q.mark('om_cli_ntp', 'fp-cli', BASE - 10_000, 'cli queued turn content long enough');
      (q.peek()[0] as unknown as Record<string, unknown>).cliQueuedAtMs = BASE + 2_500;

      expect(q.peekExpired(TTL)).toEqual([]);
      expect(q.pruneExpired(TTL)).toEqual([]);
      expect(q.peek()[0]?.cliQueuedAtMs).toBe(BASE);

      clock.advance(CLI_QUEUE_HOLD_MAX_MS);
      expect(q.peekExpired(TTL)).toEqual([]);
      expect(q.pruneExpired(TTL)).toEqual([]);

      clock.advance(1);
      expect(q.peekExpired(TTL).map(t => t.turnId)).toEqual(['om_cli_ntp']);
      expect(q.pruneExpired(TTL).map(t => t.turnId)).toEqual(['om_cli_ntp']);
    });
  });

  describe('deterministic clock injection (opts.now)', () => {
    it('drives mark, write-hold release, peekExpired, and pruneExpired deterministically without fake timers', () => {
      const clock = makeClock(BASE);
      const startedLark: string[] = [];
      const q = new BridgeTurnQueue(
        undefined,
        undefined,
        turn => { startedLark.push(turn.turnId); },
        undefined,
        { now: clock.now },
      );

      q.mark('om_clock_1', makeFingerprint('clock injected prompt'));
      expect(q.peek()[0]?.markTimeMs).toBe(BASE);

      // Hold for write at BASE + 10s, release at BASE + 50s.
      clock.advance(10_000);
      q.holdForWrite('om_clock_1');
      expect(q.peek()[0]?.writeHoldStartedAtMs).toBe(BASE);

      clock.advance(40_000);
      q.releaseWriteHold('om_clock_1');
      expect(q.peek()[0]?.writeSettledAtMs).toBe(BASE + 50_000);

      // Advance exactly TTL from release -> not expired.
      clock.advance(TTL);
      expect(q.peekExpired(TTL)).toEqual([]);
      expect(q.pruneExpired(TTL)).toEqual([]);

      // Advance 1 more ms -> both peek and prune expire it.
      clock.advance(1);
      expect(q.peekExpired(TTL).map(t => t.turnId)).toEqual(['om_clock_1']);
      expect(q.pruneExpired(TTL).map(t => t.turnId)).toEqual(['om_clock_1']);
      expect(startedLark).toEqual([]);
    });

    it('uses injected clock for liveSinceMs so background wake routing respects deterministic time', () => {
      const clock = makeClock(BASE);
      const q = new BridgeTurnQueue({ now: clock.now });
      const prompt = 'launch background task deterministically';
      q.mark('om_launcher', makeFingerprint(prompt), BASE, normaliseForFingerprint(prompt));
      q.ingest([
        user('u-launch', prompt, new Date(BASE).toISOString()),
        {
          type: 'user',
          uuid: 'u-tool-launch',
          timestamp: new Date(BASE + 1_000).toISOString(),
          toolUseResult: { backgroundTaskId: 'bg-task-1' },
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'tool-bg-1',
              content: 'Command running in background with ID: bg-task-1. Output is being written to: /tmp/bg.log',
            }] as any,
          },
        } as TranscriptEvent,
        assistant('a-launch', 'started background job'),
        { type: 'system', subtype: 'turn_duration', uuid: 'd-launch', timestamp: new Date(BASE + 2_000).toISOString() },
      ]);
      expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_launcher']);

      // A wake stamped BEFORE injected liveSinceMs (BASE - 1) must NOT route as background wake.
      q.ingest([
        {
          type: 'user',
          uuid: 'u-old-notice',
          promptSource: 'system',
          timestamp: new Date(BASE - 1).toISOString(),
          message: { role: 'user', content: '<task-notification><task-id>bg-task-1</task-id><status>completed</status></task-notification>' },
        } as TranscriptEvent,
        assistant('a-old-wake', 'replayed wake'),
        { type: 'system', subtype: 'turn_duration', uuid: 'd-old-wake', timestamp: new Date(BASE + 3_000).toISOString() },
      ]);
      const [oldWake] = q.drainEmittable({ explicitTerminalOnly: true });
      expect(oldWake?.isBackgroundWake).not.toBe(true);

      // A wake stamped AT/AFTER injected liveSinceMs (BASE + 4_000) DOES route to om_launcher.
      q.ingest([
        {
          type: 'user',
          uuid: 'u-live-notice',
          promptSource: 'system',
          timestamp: new Date(BASE + 4_000).toISOString(),
          message: { role: 'user', content: '<task-notification><task-id>bg-task-1</task-id><status>completed</status></task-notification>' },
        } as TranscriptEvent,
        assistant('a-live-wake', 'live wake answer'),
        { type: 'system', subtype: 'turn_duration', uuid: 'd-live-wake', timestamp: new Date(BASE + 5_000).toISOString() },
      ]);
      const [liveWake] = q.drainEmittable({ explicitTerminalOnly: true });
      expect(liveWake?.isBackgroundWake).toBe(true);
      expect(liveWake?.replyAnchorTurnId).toBe('om_launcher');
    });
  });

  describe('bounded internal tracking collections', () => {
    it('exports positive default bounds for internal tracking sets and maps', () => {
      expect(MAX_SEEN_EVENT_KEYS).toBeGreaterThanOrEqual(1_000);
      expect(MAX_PENDING_CRON_CREATES).toBeGreaterThanOrEqual(64);
      expect(MAX_SCHEDULED_TASK_ANCHORS).toBeGreaterThanOrEqual(128);
      expect(MAX_CLI_QUEUE_MIRROR).toBeGreaterThanOrEqual(256);
    });

    it('evicts oldest seen keys FIFO when exceeding maxSeenKeys while preserving dedup for recent and active turns', () => {
      const q = new BridgeTurnQueue({ maxSeenKeys: 4 });
      // Absorb 6 historical events; only the newest 4 remain in the dedup window.
      q.absorb([
        assistant('hist-1', 'old 1'),
        assistant('hist-2', 'old 2'),
        assistant('hist-3', 'old 3'),
        assistant('hist-4', 'old 4'),
        assistant('hist-5', 'old 5'),
        assistant('hist-6', 'old 6'),
      ]);

      // Replaying events inside the bounded window is still deduplicated (no headless turn created).
      q.ingest([assistant('hist-5', 'old 5'), assistant('hist-6', 'old 6')]);
      expect(q.drainEmittable()).toEqual([]);

      // Active turn attribution and immediate replay dedup still work cleanly.
      q.mark('om_active', makeFingerprint('active question'));
      const activeEvents = [user('u-active', 'active question'), assistant('a-active', 'active answer')];
      q.ingest(activeEvents);
      q.ingest(activeEvents); // duplicate replay within window must be ignored
      const drained = q.drainEmittable();
      expect(drained).toHaveLength(1);
      expect(drained[0]?.turnId).toBe('om_active');
      expect(drained[0]?.assistantUuids).toEqual(['a-active']);

      // Oldest evicted key ('hist-1') was dropped from seen to cap memory growth.
      q.ingest([assistant('hist-1', 'evicted oldest')]);
      const afterEvict = q.drainEmittable();
      expect(afterEvict).toHaveLength(1);
      expect(afterEvict[0]?.assistantUuids).toEqual(['hist-1']);
    });

    it('evicts oldest unacknowledged pendingCronCreates while keeping recent CronCreate calls pairable', () => {
      const anchored: Array<[string, string | undefined]> = [];
      const q = new BridgeTurnQueue(
        undefined,
        (taskId, anchor) => { anchored.push([taskId, anchor]); },
        undefined,
        undefined,
        { maxPendingCronCreates: 2 },
      );

      q.mark('om_topic_a', makeFingerprint('schedule tasks'));
      q.ingest([
        user('u-cron', 'schedule tasks'),
        cronCreateCall('call-1'),
        cronCreateCall('call-2'),
        cronCreateCall('call-3'),
      ]);

      // call-1 was evicted when call-3 arrived; call-2 and call-3 remain pairable.
      q.ingest([
        cronCreateAck('call-1', 'task-1'),
        cronCreateAck('call-2', 'task-2'),
        cronCreateAck('call-3', 'task-3'),
      ]);

      expect(anchored).toEqual([
        ['task-2', 'om_topic_a'],
        ['task-3', 'om_topic_a'],
      ]);
      expect(q.scheduledTaskAnchor('task-1')).toBeUndefined();
      expect(q.scheduledTaskAnchor('task-2')).toBe('om_topic_a');
      expect(q.scheduledTaskAnchor('task-3')).toBe('om_topic_a');
    });

    it('bounds scheduledTaskAnchors FIFO on live creation and preserves live entries during bounded restore', () => {
      const q = new BridgeTurnQueue({ maxScheduledTaskAnchors: 3 });
      q.mark('om_topic_1', makeFingerprint('create schedules'));
      q.ingest([
        user('u-sched', 'create schedules'),
        cronCreateCall('c1'), cronCreateAck('c1', 'task-1'),
        cronCreateCall('c2'), cronCreateAck('c2', 'task-2'),
        cronCreateCall('c3'), cronCreateAck('c3', 'task-3'),
        cronCreateCall('c4'), cronCreateAck('c4', 'task-4'),
      ]);

      // task-1 evicted, latest 3 retained.
      expect(q.scheduledTaskAnchorsSnapshot().map(e => e.taskId)).toEqual(['task-2', 'task-3', 'task-4']);

      // Fresh queue with 1 live anchor + restoring 5 disk entries must keep the live entry
      // untouched and cap total entries at maxScheduledTaskAnchors (3).
      const qRestore = new BridgeTurnQueue({ maxScheduledTaskAnchors: 3 });
      qRestore.mark('om_live', makeFingerprint('live schedule'));
      qRestore.ingest([
        user('u-live', 'live schedule'),
        cronCreateCall('c-live'), cronCreateAck('c-live', 'task-live'),
      ]);
      qRestore.restoreScheduledTaskAnchors(new Map([
        ['task-live', 'om_stale_disk'],
        ['disk-1', 'om_d1'],
        ['disk-2', 'om_d2'],
        ['disk-3', 'om_d3'],
        ['disk-4', 'om_d4'],
      ]));

      expect(qRestore.scheduledTaskAnchor('task-live')).toBe('om_live');
      expect(qRestore.scheduledTaskAnchorsSnapshot()).toHaveLength(3);
      expect(qRestore.scheduledTaskAnchor('disk-3')).toBe('om_d3');
      expect(qRestore.scheduledTaskAnchor('disk-4')).toBe('om_d4');
      expect(qRestore.scheduledTaskAnchor('disk-1')).toBeUndefined();
    });

    it('bounds cliQueue mirror length and gracefully releases evicted held turns to normal TTL', () => {
      const clock = makeClock(BASE);
      const q = new BridgeTurnQueue({ now: clock.now, maxCliQueueMirror: 2 });
      const text1 = 'first queued prompt with enough length to match';
      const text2 = 'second queued prompt with enough length to match';
      const text3 = 'third queued prompt with enough length to match';
      q.mark('om_q1', makeFingerprint(text1), BASE, normaliseForFingerprint(text1));
      q.mark('om_q2', makeFingerprint(text2), BASE, normaliseForFingerprint(text2));
      q.mark('om_q3', makeFingerprint(text3), BASE, normaliseForFingerprint(text3));

      const enqueue = (offsetMs: number, content: string): TranscriptEvent => ({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: new Date(BASE + offsetMs).toISOString(),
        content,
      } as unknown as TranscriptEvent);

      q.ingest([
        enqueue(1_000, text1),
        enqueue(2_000, text2),
      ]);
      expect(q.peek().map(isHeldInCliQueue)).toEqual([true, true, false]);

      // 3rd enqueue exceeds maxCliQueueMirror=2: oldest entry (om_q1) is evicted
      // from the mirror and released to normal TTL at 3_000ms.
      q.ingest([enqueue(3_000, text3)]);
      expect(q.peek().map(isHeldInCliQueue)).toEqual([false, true, true]);
      expect(q.peek()[0]?.cliQueueReleasedAtMs).toBe(BASE + 3_000);

      // om_q1 now expires after 1 normal TTL from release (BASE + 3_000 + TTL + 1),
      // while om_q2 and om_q3 stay held in the CLI queue.
      clock.set(BASE + 3_000 + TTL + 1);
      expect(q.peekExpired(TTL).map(t => t.turnId)).toEqual(['om_q1']);
      expect(q.pruneExpired(TTL).map(t => t.turnId)).toEqual(['om_q1']);
    });
  });
});
