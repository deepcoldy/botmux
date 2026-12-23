import { describe, it, expect } from 'vitest';
import {
  CodexBridgeQueue,
  STRUCTURED_SUBMIT_START_GRACE_MS,
  STRUCTURED_TASK_START_CORROBORATION_GRACE_MS,
  STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS,
  STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS,
  preStartAttributionLeaseRemainingMs,
  selectStaleRestoredJournalTurns,
} from '../src/services/codex-bridge-queue.js';
import { buildBridgeSendMarkerContent, shouldSuppressBridgeEmit, type BridgeSendMarker } from '../src/services/bridge-fallback-gate.js';
import type { CodexBridgeEvent } from '../src/services/codex-transcript.js';

let nextUuid = 0;
function userEv(text: string, uuid?: string, ts = 0): CodexBridgeEvent {
  return { uuid: uuid ?? `u${++nextUuid}`, timestampMs: ts, kind: 'user', text };
}
function asstEv(text: string, uuid?: string, ts = 0): CodexBridgeEvent {
  return { uuid: uuid ?? `a${++nextUuid}`, timestampMs: ts, kind: 'assistant_final', text };
}
function startedEv(sourceTurnId: string, uuid?: string, ts = 0): CodexBridgeEvent {
  return { uuid: uuid ?? `s${++nextUuid}`, timestampMs: ts, kind: 'turn_started', text: '', sourceTurnId };
}
function abortEv(reason = 'interrupted', uuid?: string, ts = 0, sourceSessionId?: string): CodexBridgeEvent {
  return { uuid: uuid ?? `x${++nextUuid}`, timestampMs: ts, kind: 'turn_aborted', text: reason, sourceSessionId };
}
function cotEv(entries: NonNullable<CodexBridgeEvent['cotEntries']>, uuid?: string, ts = 0): CodexBridgeEvent {
  return { uuid: uuid ?? `c${++nextUuid}`, timestampMs: ts, kind: 'cot', text: '', cotEntries: entries };
}
function markerForContent(sentAtMs: number, content: string): BridgeSendMarker {
  return { sentAtMs, ...buildBridgeSendMarkerContent(content) };
}

/** Mirrors emitReadyCodexTurns' boundary computation so the queue + gate can
 *  be exercised jointly without the worker's IO. Returns, for each ready turn,
 *  whether its transcript fallback would be suppressed given the send markers.
 *  IMPORTANT: drains then reads `peek()` exactly like the worker, and only a
 *  STARTED pending turn bounds the last ready turn's window. */
function emitDecisions(
  q: CodexBridgeQueue,
  markers: readonly BridgeSendMarker[],
  adoptMode = false,
): { turnId: string; suppressed: boolean }[] {
  const ready = q.drainEmittable();
  const remaining = q.peek();
  const nextPendingMarkTimeMs = remaining.length > 0 && remaining[0].started
    ? remaining[0].markTimeMs
    : undefined;
  const out: { turnId: string; suppressed: boolean }[] = [];
  for (let i = 0; i < ready.length; i++) {
    const turn = ready[i];
    if (!turn.finalText) continue;
    const nextBoundaryMs = i + 1 < ready.length ? ready[i + 1].markTimeMs : nextPendingMarkTimeMs;
    out.push({
      turnId: turn.turnId,
      suppressed: shouldSuppressBridgeEmit(
        { markTimeMs: turn.markTimeMs, isLocal: turn.isLocal, finalText: turn.finalText }, nextBoundaryMs, markers, adoptMode,
      ),
    });
  }
  return out;
}

describe('CodexBridgeQueue — cot observer (thinking timeline)', () => {
  it('keeps the exact rollout cursor captured when the pending turn is marked', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'prompt', 100, undefined, {
      jsonlPath: '/rollout.jsonl',
      offsetAtMark: 12_345,
    });
    expect(q.peek()[0]).toMatchObject({
      recoveryJsonlPathAtMark: '/rollout.jsonl',
      recoveryOffsetAtMark: 12_345,
    });
  });

  it('reports a Lark turn whose own user record reached the transcript, and only that', () => {
    const q = new CodexBridgeQueue();
    const started: string[] = [];
    q.setTurnStartObserver(turn => started.push(turn.turnId));
    q.mark('t1', 'review PR 1650', 100);
    q.ingest([userEv('something else', 'u-other', 150)]);
    expect(started).toEqual([]);
    q.ingest([userEv('review PR 1650', 'u-1', 200)]);
    expect(started).toEqual(['t1']);
    // Re-ingesting the same record does not report it again.
    q.ingest([userEv('review PR 1650', 'u-1', 200)]);
    expect(started).toEqual(['t1']);
  });

  it('rejects CoT from a different native provider turn', () => {
    const q = new CodexBridgeQueue();
    const seen: string[] = [];
    q.setCotObserver((_entries, turn) => seen.push(turn.turnId));
    q.mark('t1', 'prompt', 100);
    q.ingest([{ ...userEv('prompt', 'u-native', 200), sourceTurnId: 'native-1' }]);
    q.ingest([{ ...cotEv([{ kind: 'thinking', text: 'wrong' }], 'c-wrong', 300), sourceTurnId: 'native-2' }]);
    q.ingest([{ ...cotEv([{ kind: 'thinking', text: 'right' }], 'c-right', 301), sourceTurnId: 'native-1' }]);
    expect(seen).toEqual(['t1']);
  });

  it('rejects late native CoT and terminals after their turn has closed and drained', () => {
    const q = new CodexBridgeQueue();
    const seen: string[] = [];
    q.setCotObserver((_entries, turn) => seen.push(turn.turnId));
    q.mark('t1', 'first', 100);
    q.mark('t2', 'second', 101);
    q.ingest([
      { ...userEv('first', 'u-first', 200), sourceSessionId: 'session-1', sourceTurnId: 'native-a' },
      { ...asstEv('answer-a', 'a-first', 300), sourceSessionId: 'session-1', sourceTurnId: 'native-a' },
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 't1', finalText: 'answer-a' }),
    ]);

    q.ingest([userEv('second', 'u-second', 400)]);
    q.ingest([
      {
        ...cotEv([{ kind: 'thinking', text: 'late-a-cot' }], 'c-late-a', 500),
        sourceSessionId: 'session-1', sourceTurnId: 'native-a',
      },
      {
        ...asstEv('late-a-final', 'a-late-a', 501),
        sourceSessionId: 'session-1', sourceTurnId: 'native-a',
      },
      {
        ...abortEv('late-a-abort', 'x-late-a', 502, 'session-1'),
        sourceTurnId: 'native-a',
      },
    ]);

    expect(seen).toEqual([]);
    expect(q.peek()).toEqual([expect.objectContaining({ turnId: 't2', started: true })]);
    expect(q.peek()[0]).not.toHaveProperty('finalText');
    expect(q.peek()[0].sourceTurnId).toBeUndefined();

    q.ingest([{
      ...asstEv('answer-b', 'a-second', 600), sourceSessionId: 'session-1', sourceTurnId: 'native-b',
    }]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({
      turnId: 't2', finalText: 'answer-b', sourceTurnId: 'native-b',
    })]);
  });

  it('keeps the start-time replay guard after a closed-turn tombstone is evicted', () => {
    const q = new CodexBridgeQueue();
    q.mark('old', 'old', 1);
    q.ingest([
      { ...userEv('old', 'u-old', 2), sourceSessionId: 'session-1', sourceTurnId: 'native-0' },
      { ...asstEv('old answer', 'a-old', 3), sourceSessionId: 'session-1', sourceTurnId: 'native-0' },
    ]);
    q.drainEmittable();

    for (let index = 1; index <= 4_096; index++) {
      const timestampMs = 10 + index * 2;
      q.mark(`closed-${index}`, `prompt-${index}`, timestampMs);
      q.ingest([
        {
          ...userEv(`prompt-${index}`, `u-closed-${index}`, timestampMs),
          sourceSessionId: 'session-1', sourceTurnId: `native-${index}`,
        },
        {
          ...asstEv(`answer-${index}`, `a-closed-${index}`, timestampMs + 1),
          sourceSessionId: 'session-1', sourceTurnId: `native-${index}`,
        },
      ]);
      q.drainEmittable();
    }

    q.mark('current', 'current', 20_000);
    q.ingest([userEv('current', 'u-current', 20_001)]);
    q.ingest([
      {
        ...cotEv([{ kind: 'thinking', text: 'evicted late cot' }], 'c-old-evicted', 3),
        sourceSessionId: 'session-1', sourceTurnId: 'native-0',
      },
      {
        ...asstEv('evicted late final', 'a-old-evicted', 3),
        sourceSessionId: 'session-1', sourceTurnId: 'native-0',
      },
      {
        ...abortEv('evicted late abort', 'x-old-evicted', 3, 'session-1'),
        sourceTurnId: 'native-0',
      },
    ]);
    expect(q.peek()[0]?.finalText).toBeUndefined();
    expect(q.peek()[0]?.sourceTurnId).toBeUndefined();

    q.ingest([{
      ...asstEv('current answer', 'a-current', 20_002),
      sourceSessionId: 'session-1', sourceTurnId: 'native-current',
    }]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({
      turnId: 'current', finalText: 'current answer', sourceTurnId: 'native-current',
    })]);
  });

  it('matches closed native turns conservatively when session identity is absent', () => {
    const q = new CodexBridgeQueue();
    q.mark('closed', 'closed', 1);
    q.ingest([
      { ...userEv('closed', 'u-closed-session', 2), sourceSessionId: 'session-1', sourceTurnId: 'native-shared' },
      { ...asstEv('done', 'a-closed-session', 3), sourceSessionId: 'session-1', sourceTurnId: 'native-shared' },
    ]);
    q.drainEmittable();

    q.mark('no-session', 'no session', 4);
    q.ingest([userEv('no session', 'u-no-session', 5)]);
    q.ingest([{ ...asstEv('late', 'a-no-session', 6), sourceTurnId: 'native-shared' }]);
    expect(q.peek()[0]?.finalText).toBeUndefined();

    q.ingest([{
      ...asstEv('other session answer', 'a-other-session', 7),
      sourceSessionId: 'session-2', sourceTurnId: 'native-shared',
    }]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({
      turnId: 'no-session', finalText: 'other session answer', sourceTurnId: 'native-shared',
    })]);
  });

  it('keeps distinct native turns instead of treating them as a steer merge', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'same', 100);
    q.mark('t2', 'same', 101);
    q.ingest([
      { ...userEv('same', 'u1', 200), sourceTurnId: 'native-1' },
      { ...userEv('same', 'u2', 201), sourceTurnId: 'native-2' },
      { ...asstEv('answer-1', 'a1', 300), sourceTurnId: 'native-1' },
      { ...asstEv('answer-2', 'a2', 301), sourceTurnId: 'native-2' },
    ]);

    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 't1', finalText: 'answer-1', sourceTurnId: 'native-1' }),
      expect.objectContaining({ turnId: 't2', finalText: 'answer-2', sourceTurnId: 'native-2' }),
    ]);
  });

  it('binds a native id onto an id-less collecting turn without advancing the queue', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first', 100);
    q.mark('t2', 'second', 101);
    q.ingest([userEv('first', 'u1', 200)]);
    q.ingest([{ uuid: 'bind1', timestampMs: 201, kind: 'turn_bind', text: '', sourceTurnId: 'native-1' }]);

    expect(q.peek()).toEqual([
      expect.objectContaining({ turnId: 't1', started: true, sourceTurnId: 'native-1' }),
      expect.objectContaining({ turnId: 't2', started: false }),
    ]);
  });

  it('keeps a task_started turn attributable while its user record is delayed past the lease', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('late-user', 'prompt persisted late', now);
    q.ingest([startedEv('native-late-user', 'start-late-user', now + 1)]);

    now += STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 80_000;
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    expect(q.hasBlockingTurn()).toBe(true);

    q.ingest([userEv('prompt persisted late', 'user-late-user', now)]);
    expect(q.peek()[0]).toMatchObject({
      turnId: 'late-user',
      started: true,
      sourceTurnId: 'native-late-user',
      transcriptStartTimeMs: now,
      markTimeMs: 1_001,
    });

    q.ingest([{ ...asstEv('done', 'final-late-user', now + 1), sourceTurnId: 'native-late-user' }]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'late-user', finalText: 'done' }),
    ]);
  });

  it('does not let a stale task_started replay claim a fresh pending turn', () => {
    const q = new CodexBridgeQueue();
    q.mark('fresh', 'fresh prompt', 10_000);
    q.ingest([startedEv('stale-native-turn', 'stale-start', 4_999)]);

    expect(q.peek()[0]).toMatchObject({ turnId: 'fresh', started: false });
  });

  it('keeps a non-adopt mismatch provisional until its exact terminal rolls it back', () => {
    let now = 10_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('lark-A', 'LARK prompt', now);
    q.ingest([startedEv('T-WEB', 'start-web', 10_100)]);

    now = 10_200;
    q.ingest([userEv('WEB prompt', 'user-web', now)]);
    expect(q.peek()[0]).toMatchObject({
      turnId: 'lark-A',
      started: true,
      sourceTurnId: 'T-WEB',
    });

    q.ingest([{ ...asstEv('foreign no-id answer', 'final-no-id', 11_000) }]);
    expect(q.peek()[0]).toMatchObject({ started: true, sourceTurnId: 'T-WEB' });
    expect(q.peek()[0].finalText).toBeUndefined();

    now = 12_000;
    q.ingest([{ ...asstEv('WEB answer', 'final-web', now), sourceTurnId: 'T-WEB' }]);
    expect(q.peek()[0]).toMatchObject({
      turnId: 'lark-A',
      started: false,
      unconfirmedAttributionStartedAtMs: now,
    });
    expect(q.peek()[0].sourceTurnId).toBeUndefined();
    expect(q.peek()[0].sourceSessionId).toBeUndefined();
    expect(q.peek()[0].finalText).toBeUndefined();

    q.ingest([
      startedEv('T-LARK', 'start-lark', 12_400),
      userEv('LARK prompt', 'user-lark', 12_500),
      { ...asstEv('LARK answer', 'final-lark', 14_000), sourceTurnId: 'T-LARK' },
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'lark-A', finalText: 'LARK answer', sourceTurnId: 'T-LARK' }),
    ]);
  });

  it('rolls back an iTerm task_started claim before synthesising the adopt-mode local turn', () => {
    let now = 10_000;
    const q = new CodexBridgeQueue(() => now);
    q.setLocalTurns(true, 0);
    q.mark('lark-A', 'LARK prompt', now);
    q.ingest([startedEv('T-ITERM', 'start-iterm', 10_100)]);

    now = 10_200;
    q.ingest([userEv('iTerm prompt', 'user-iterm', now)]);
    expect(q.peek()).toEqual([
      expect.objectContaining({ isLocal: true, userText: 'iTerm prompt', started: true }),
      expect.objectContaining({ turnId: 'lark-A', started: false }),
    ]);
    q.ingest([{ ...asstEv('iTerm answer', 'final-iterm', 12_000), sourceTurnId: 'T-ITERM' }]);

    q.ingest([
      startedEv('T-LARK', 'start-lark-adopt', 12_400),
      userEv('LARK prompt', 'user-lark-adopt', 12_500),
      { ...asstEv('LARK answer', 'final-lark-adopt', 14_000), sourceTurnId: 'T-LARK' },
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ isLocal: true, finalText: 'iTerm answer', sourceTurnId: 'T-ITERM' }),
      expect.objectContaining({ turnId: 'lark-A', finalText: 'LARK answer', sourceTurnId: 'T-LARK' }),
    ]);
  });

  it.each([
    ['task_complete', (ts: number): CodexBridgeEvent => ({
      ...asstEv('foreign answer', 'foreign-final', ts), sourceTurnId: 'T-FOREIGN',
    })],
    ['turn_aborted', (ts: number): CodexBridgeEvent => ({
      ...abortEv('interrupted', 'foreign-abort', ts), sourceTurnId: 'T-FOREIGN',
    })],
  ])('rolls back an uncorroborated claim when its %s arrives', (_kind, terminal) => {
    let now = 10_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('lark-A', 'LARK prompt', now);
    q.ingest([startedEv('T-FOREIGN', 'start-foreign', 10_100)]);

    now = 12_000;
    q.ingest([terminal(now)]);
    expect(q.peek()[0]).toMatchObject({
      turnId: 'lark-A',
      started: false,
      unconfirmedAttributionStartedAtMs: now,
    });
    expect(q.peek()[0].sourceTurnId).toBeUndefined();
    expect(q.peek()[0].finalText).toBeUndefined();
    expect(q.drainEmittable()).toEqual([]);

    q.ingest([
      startedEv('T-LARK', `start-lark-after-${_kind}`, 12_100),
      userEv('LARK prompt', `user-lark-after-${_kind}`, 12_200),
      { ...asstEv('LARK answer', `final-lark-after-${_kind}`, 12_300), sourceTurnId: 'T-LARK' },
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'lark-A', finalText: 'LARK answer' }),
    ]);
  });

  it('does not roll back a provisional claim for a foreign native terminal', () => {
    const q = new CodexBridgeQueue();
    q.mark('lark-A', 'LARK prompt', 10_000);
    q.ingest([{ ...startedEv('T-LARK', 'start-lark-exact', 10_100), sourceSessionId: 'session-a' }]);
    q.ingest([{
      ...asstEv('foreign answer', 'foreign-other-id', 10_200),
      sourceSessionId: 'session-a', sourceTurnId: 'T-OTHER',
    }]);
    q.ingest([{
      ...asstEv('wrong-session answer', 'foreign-other-session', 10_300),
      sourceSessionId: 'session-b', sourceTurnId: 'T-LARK',
    }]);

    expect(q.peek()[0]).toMatchObject({ started: true, sourceTurnId: 'T-LARK' });
    expect(q.peek()[0].finalText).toBeUndefined();
    q.ingest([
      { ...userEv('LARK prompt', 'user-lark-exact', 10_400), sourceSessionId: 'session-a' },
      {
        ...asstEv('LARK answer', 'final-lark-exact', 10_500),
        sourceSessionId: 'session-a', sourceTurnId: 'T-LARK',
      },
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'lark-A', finalText: 'LARK answer' }),
    ]);
  });

  it('bounds a task_started-only claim, then re-anchors the ordinary attribution lease', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('missing-user', 'prompt never persisted', now);
    q.ingest([startedEv('T-MISSING', 'start-missing', now + 1)]);
    expect(q.preStartLeaseRemainingMs()).toBe(STRUCTURED_TASK_START_CORROBORATION_GRACE_MS);

    now += STRUCTURED_TASK_START_CORROBORATION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    expect(q.peek()[0]).toMatchObject({
      turnId: 'missing-user',
      started: false,
      unconfirmedAttributionStartedAtMs: now,
    });
    expect(q.peek()[0].sourceTurnId).toBeUndefined();

    now += STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['missing-user']);
    expect(q.peek()).toEqual([]);
  });

  it('re-anchors the lease after a fingerprint mismatch and lets the mark expire', () => {
    let now = 10_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('rolled-back', 'LARK prompt', now);
    q.ingest([startedEv('T-WEB', 'start-before-mismatch', 10_100)]);

    now = 10_200;
    q.ingest([userEv('WEB prompt', 'mismatching-user', now)]);
    expect(q.peek()[0]).toMatchObject({ started: true, sourceTurnId: 'T-WEB' });

    now = 10_300;
    q.ingest([{ ...asstEv('WEB answer', 'mismatching-final', now), sourceTurnId: 'T-WEB' }]);
    expect(q.peek()[0].unconfirmedAttributionStartedAtMs).toBe(now);

    now += STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['rolled-back']);
  });

  it('re-anchors the confirmed lease when a provisional claim rolls back', () => {
    let now = 10_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('confirmed-rollback', 'LARK prompt', now);
    q.confirmPendingTurn('confirmed-rollback', now + 1);
    q.ingest([startedEv('T-WEB-CONFIRMED', 'start-confirmed-mismatch', 10_100)]);

    now = 10_200;
    q.ingest([userEv('WEB prompt', 'confirmed-mismatching-user', now)]);
    expect(q.peek()[0]).toMatchObject({ started: true, sourceTurnId: 'T-WEB-CONFIRMED' });

    now = 10_300;
    q.ingest([{
      ...asstEv('WEB answer', 'confirmed-mismatching-final', now),
      sourceTurnId: 'T-WEB-CONFIRMED',
    }]);
    expect(q.peek()[0]).toMatchObject({
      started: false,
      submitConfirmedAtMs: now,
    });
    expect(q.peek()[0].unconfirmedAttributionStartedAtMs).toBeUndefined();

    now += STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['confirmed-rollback']);
  });

  it('keeps a non-adopt claim through scaffolding until the delayed fingerprint arrives', () => {
    let now = 10_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('lark-A', 'LARK prompt', now);
    q.ingest([startedEv('T-LARK', 'start-before-scaffolding', 10_100)]);

    now = 10_500;
    q.ingest([userEv('# AGENTS.md instructions', 'agents-scaffolding', now)]);
    expect(q.peek()[0]).toMatchObject({
      turnId: 'lark-A',
      started: true,
      sourceTurnId: 'T-LARK',
    });

    now = 30_501;
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    expect(q.peek()[0]).toMatchObject({ started: true, sourceTurnId: 'T-LARK' });

    now = 110_000;
    q.ingest([userEv('LARK prompt', 'delayed-lark-user', now)]);
    q.ingest([{ ...asstEv('LARK answer', 'delayed-lark-final', 154_000), sourceTurnId: 'T-LARK' }]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'lark-A', finalText: 'LARK answer', sourceTurnId: 'T-LARK' }),
    ]);
  });

  it('supersedes an abandoned provisional native id and drains queued successors', () => {
    const q = new CodexBridgeQueue();
    q.mark('m1', 'FIRST prompt', 10_000);
    q.mark('m2', 'SECOND prompt', 10_001);

    q.ingest([
      startedEv('native-c7', 'start-c7-abandoned', 10_100),
      startedEv('native-c8', 'start-c8-retry', 10_103),
      userEv('FIRST prompt', 'user-m1-after-retry', 10_200),
      { ...asstEv('ONE', 'final-c8', 10_300), sourceTurnId: 'native-c8' },
      startedEv('native-c9', 'start-c9-successor', 10_400),
      userEv('SECOND prompt', 'user-m2', 10_500),
      { ...asstEv('TWO', 'final-c9', 10_600), sourceTurnId: 'native-c9' },
    ]);

    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'm1', finalText: 'ONE', sourceTurnId: 'native-c8' }),
      expect.objectContaining({ turnId: 'm2', finalText: 'TWO', sourceTurnId: 'native-c9' }),
    ]);
    expect(q.peek()).toEqual([]);
  });

  it('does not bind a stale task_started onto an id-less user-started turn', () => {
    const q = new CodexBridgeQueue();
    q.mark('lark-A', 'LARK prompt', 100);
    q.ingest([userEv('LARK prompt', 'user-first', 200)]);

    q.ingest([startedEv('T-STALE', 'stale-start-after-user', 199)]);
    expect(q.peek()[0].sourceTurnId).toBeUndefined();

    q.ingest([startedEv('T-LARK', 'fresh-start-after-user', 201)]);
    expect(q.peek()[0].sourceTurnId).toBe('T-LARK');
  });

  it('attributes cot events to the collecting turn and ignores them outside a turn', () => {
    const q = new CodexBridgeQueue();
    const seen: { turnId: string; entries: readonly unknown[] }[] = [];
    q.setCotObserver((entries, turn) => seen.push({ turnId: turn.turnId, entries }));

    // Before any turn is collecting: dropped (history replay safety).
    q.ingest([cotEv([{ kind: 'thinking', text: 'stale history' }], 'c-early')]);
    expect(seen).toEqual([]);

    q.mark('t1', 'run the task', 100);
    q.ingest([userEv('run the task', 'u-cot', 200)]);
    q.ingest([cotEv([{ kind: 'thinking', text: 'let me look' }], 'c-think', 300)]);
    q.ingest([cotEv([{ kind: 'tool_call', id: 'call_1', name: 'shell', args: '{"command":["ls"]}' }], 'c-call', 400)]);
    expect(seen).toEqual([
      { turnId: 't1', entries: [{ kind: 'thinking', text: 'let me look' }] },
      { turnId: 't1', entries: [{ kind: 'tool_call', id: 'call_1', name: 'shell', args: '{"command":["ls"]}' }] },
    ]);

    // After the terminal edge nothing is collecting → dropped again.
    q.ingest([asstEv('done', 'a-cot', 500)]);
    q.ingest([cotEv([{ kind: 'thinking', text: 'post-final stray' }], 'c-late', 600)]);
    expect(seen).toHaveLength(2);
  });

  it('cot events never start, close or wedge a turn (attribution unchanged)', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'prompt', 100);
    // cot arriving before the user event must not consume or block the mark.
    q.ingest([cotEv([{ kind: 'thinking', text: 'pre-start' }], 'c-pre', 150)]);
    expect(q.hasBlockingTurn()).toBe(false);
    q.ingest([userEv('prompt', 'u1', 200)]);
    expect(q.hasBlockingTurn()).toBe(true);
    q.ingest([cotEv([{ kind: 'thinking', text: 'mid' }], 'c-mid', 300)]);
    expect(q.hasBlockingTurn()).toBe(true);
    q.ingest([asstEv('done', 'a1', 400)]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({ turnId: 't1', finalText: 'done' })]);
  });

  it('a throwing observer never breaks attribution', () => {
    const q = new CodexBridgeQueue();
    q.setCotObserver(() => { throw new Error('boom'); });
    q.mark('t1', 'prompt', 100);
    q.ingest([userEv('prompt', 'u1', 200)]);
    expect(() => q.ingest([cotEv([{ kind: 'thinking', text: 'x' }], 'c1', 300)])).not.toThrow();
    q.ingest([asstEv('done', 'a1', 400)]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({ turnId: 't1', finalText: 'done' })]);
  });
});

describe('CodexBridgeQueue', () => {
  describe('ownsTurnForNativeInput (adopt CoT attribution)', () => {
    it('recognizes the marked Lark input before its transcript user event and rejects a local input', () => {
      const q = new CodexBridgeQueue();
      q.mark('om_lark', 'Run the build and report failures', 10_000);
      // The mark exists before the literal write, so the boundary already owns
      // the turn even though the transcript user event has not been ingested.
      expect(q.ownsTurnForNativeInput('Run the build and report failures', 10_200)).toBe(true);
      // A terminal-only input sharing no fingerprint with the mark is rejected.
      expect(q.ownsTurnForNativeInput('Deploy to staging from the pane', 10_300)).toBe(false);
      // Replay tolerance matches the ingest path: older than mark-5s is stale.
      expect(q.ownsTurnForNativeInput('Run the build and report failures', 4_900)).toBe(false);
    });

    it('requires an exact hash match when the mark demands exact input and stops owning after the terminal', () => {
      const q = new CodexBridgeQueue();
      q.mark('om_exact', '/status', 20_000, undefined, undefined, undefined, true);
      expect(q.ownsTurnForNativeInput('/status', 20_100)).toBe(true);
      // Fingerprint containment would accept this prefix variant; the exact
      // hash must not.
      expect(q.ownsTurnForNativeInput('/status --verbose', 20_200)).toBe(false);

      q.ingest([userEv('/status', 'u-exact', 20_300)]);
      q.ingest([asstEv('idle', 'a-exact', 20_400)]);
      q.drainEmittable();
      // A closed turn must not capture a later local boundary.
      expect(q.ownsTurnForNativeInput('/status', 20_500)).toBe(false);
    });

    it('never attributes a boundary to a synthesized local turn', () => {
      const q = new CodexBridgeQueue();
      q.setLocalTurns(true, 0);
      q.ingest([userEv('something typed locally', 'u-local', 30_000)]);
      expect(q.peek().some(turn => turn.isLocal)).toBe(true);
      expect(q.ownsTurnForNativeInput('something typed locally', 30_000)).toBe(false);
    });
  });

  it('reports lifecycle busy only after transcript start until assistant_final closes the turn', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'long-running prompt', 100);
    expect(q.hasBlockingTurn()).toBe(false);

    q.ingest([userEv('long-running prompt', 'u-lifecycle', 200)]);
    expect(q.hasBlockingTurn()).toBe(true);

    q.ingest([asstEv('done', 'a-lifecycle', 300)]);
    expect(q.hasBlockingTurn()).toBe(false);
  });

  it('closes an interrupted durable turn without output but preserves its exact-attempt terminal', () => {
    const q = new CodexBridgeQueue();
    q.mark('interrupted', 'stop this turn', 100, 7);
    q.ingest([userEv('stop this turn', 'u-interrupted', 200)]);
    expect(q.hasBlockingTurn()).toBe(true);

    q.ingest([abortEv('interrupted', 'x-interrupted', 300)]);
    expect(q.hasBlockingTurn()).toBe(false);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 'interrupted',
        dispatchAttempt: 7,
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'structured_turn_aborted',
      }),
    ]);
    expect(q.peek()).toEqual([]);
  });

  it('does not let a terminal event from another source session abort the collecting turn', () => {
    const q = new CodexBridgeQueue();
    q.mark('source-a-turn', 'bound prompt', 100);
    q.ingest([{
      ...userEv('bound prompt', 'u-source-a', 200),
      sourceSessionId: 'source-a',
    }]);

    q.ingest([abortEv('interrupted', 'x-source-b', 300, 'source-b')]);
    expect(q.hasBlockingTurn()).toBe(true);
    expect(q.peek()).toEqual([
      expect.objectContaining({ turnId: 'source-a-turn', started: true }),
    ]);

    q.ingest([abortEv('interrupted', 'x-source-a', 301, 'source-a')]);
    expect(q.hasBlockingTurn()).toBe(false);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 'source-a-turn',
        finalText: '',
        terminalStatus: 'ambiguous',
      }),
    ]);
  });

  it('refreshes a queued submit after an interrupted predecessor and attributes its real final', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('first', 'interrupt first', 100);
    q.mark('second', 'run second', 101);
    q.confirmPendingTurn('second', 200);
    q.ingest([userEv('interrupt first', 'u-first-abort', 300)]);

    now = 50_000;
    q.ingest([abortEv('interrupted', 'x-first-abort', 400)]);
    expect(q.peek().find(turn => turn.turnId === 'second')?.submitConfirmedAtMs).toBe(now);
    expect(q.hasBlockingTurn(now + 1)).toBe(true);

    q.ingest([
      userEv('run second', 'u-after-abort', 50_001),
      asstEv('second completed', 'a-after-abort', 50_002),
    ]);
    expect(q.hasBlockingTurn()).toBe(false);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'first', finalText: '', terminalStatus: 'ambiguous' }),
      expect.objectContaining({ turnId: 'second', finalText: 'second completed' }),
    ]);
  });

  it('replays a buffered successor abort after a stale head is pruned', () => {
    let now = 19_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('stale', 'never reached transcript', 100);
    q.confirmPendingTurn('stale', 0);
    q.mark('interrupted-successor', 'successor starts then aborts', now);
    q.confirmPendingTurn('interrupted-successor', now);

    q.ingest([
      userEv('successor starts then aborts', 'u-buffered-abort', 19_001),
      abortEv('interrupted', 'x-buffered-abort', 19_002),
    ]);
    expect(q.peek().find(turn => turn.turnId === 'interrupted-successor')?.started).toBe(false);

    now = STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['stale']);
    expect(q.hasBlockingTurn()).toBe(false);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 'interrupted-successor',
        finalText: '',
        terminalStatus: 'ambiguous',
      }),
    ]);
    expect(q.peek()).toEqual([]);
  });

  it('bounds an explicitly confirmed pre-start turn with a self-healing lease', () => {
    const q = new CodexBridgeQueue();
    q.mark('queued', 'park this prompt', 100);
    expect(q.hasBlockingTurn(1_000)).toBe(false);

    expect(q.confirmPendingTurn('queued', 1_000)).toBe(true);
    expect(q.hasBlockingTurn(1_000 + STRUCTURED_SUBMIT_START_GRACE_MS - 1)).toBe(true);
    expect(q.preStartLeaseRemainingMs(1_000 + STRUCTURED_SUBMIT_START_GRACE_MS - 1)).toBe(1);
    expect(q.hasBlockingTurn(1_000 + STRUCTURED_SUBMIT_START_GRACE_MS + 1)).toBe(false);
    expect(q.preStartLeaseRemainingMs(1_000 + STRUCTURED_SUBMIT_START_GRACE_MS + 1)).toBeUndefined();
  });

  it('blocks the ready race while submit verification is still in flight, then self-heals', () => {
    const q = new CodexBridgeQueue();
    q.mark('verifying', 'history polling prompt', 100);
    expect(q.beginSubmitVerification('verifying', 1_000)).toBe(true);
    expect(q.hasBlockingTurn(1_000 + STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS - 1)).toBe(true);
    expect(q.preStartLeaseRemainingMs(1_000 + STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS - 1)).toBe(1);
    expect(q.hasBlockingTurn(1_000 + STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS + 1)).toBe(false);

    expect(q.finishSubmitVerification('verifying')).toBe(true);
    expect(q.hasBlockingTurn(1_001)).toBe(false);
  });

  it('refreshes a finished unconfirmed write into a bounded attribution-only lease', () => {
    let now = 100;
    const q = new CodexBridgeQueue(() => now);
    q.mark('unconfirmed', 'adapter returned undefined', now);
    expect(q.peek()[0]?.unconfirmedAttributionStartedAtMs).toBe(100);

    q.beginSubmitVerification('unconfirmed', 200);
    now = 500;
    expect(q.finishSubmitVerification('unconfirmed')).toBe(true);
    expect(q.peek()[0]).toMatchObject({ unconfirmedAttributionStartedAtMs: 500 });
    expect(q.peek()[0]?.submitVerificationStartedAtMs).toBeUndefined();

    // Attribution-only retention must never turn an uncertain keypress into
    // lifecycle busy or reject a real ready signal.
    expect(q.hasBlockingTurn(now)).toBe(false);
    expect(q.preStartLeaseRemainingMs(now)).toBeUndefined();
    expect(q.pruneExpiredPreStartHeads(now + STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS)).toEqual([]);
    expect(q.pruneExpiredPreStartHeads(now + STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1)
      .map(turn => turn.turnId)).toEqual(['unconfirmed']);
  });

  it('protects an unconfirmed attribution head while bounded verification is active', () => {
    const q = new CodexBridgeQueue();
    q.mark('verifying', 'slow authoritative check', 0);
    q.beginSubmitVerification('verifying', 0);

    expect(q.pruneExpiredPreStartHeads(STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1)).toEqual([]);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['verifying']);
    expect(q.pruneExpiredPreStartHeads(STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS + 1)
      .map(turn => turn.turnId)).toEqual(['verifying']);
  });

  it('keeps a quarantined delivery head past every lease until the flag clears', () => {
    let now = 100;
    const q = new CodexBridgeQueue(() => now);
    q.mark('parked', 'draft waiting in the TRAE composer', now);
    q.beginSubmitVerification('parked', now);
    now = 500;
    q.finishSubmitVerification('parked', now);
    q.setInputDeliveryQuarantined('parked', true);
    // Past both verification and attribution graces: an ordinary unattributed
    // head would be pruned here, but a quarantined draft must survive so a
    // later manual submit can still release the successors held behind it.
    const expired = now + STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS
      + STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads(expired)).toEqual([]);
    expect(q.hasPendingTurn('parked')).toBe(true);
    // Clearing the flag makes the same head prunable again instead of
    // pinning it forever.
    q.setInputDeliveryQuarantined('parked', false);
    expect(q.pruneExpiredPreStartHeads(expired).map(turn => turn.turnId)).toEqual(['parked']);
  });

  it('scopes the quarantine flag to the exact dispatch attempt', () => {
    const q = new CodexBridgeQueue(() => 100);
    q.mark('retry', 'first attempt', 100, undefined);
    q.mark('retry', 'replayed attempt', 100, 1);
    q.setInputDeliveryQuarantined('retry', true);
    expect(q.peek().map(turn => [turn.turnId, turn.dispatchAttempt, turn.inputDeliveryQuarantined === true]))
      .toEqual([['retry', undefined, true], ['retry', 1, false]]);
    // Clearing a replay attempt must not touch the original attempt's flag:
    // the worker releases each quarantine with its own dispatchAttempt.
    q.setInputDeliveryQuarantined('retry', false, 1);
    expect(q.peek().map(turn => [turn.dispatchAttempt, turn.inputDeliveryQuarantined === true]))
      .toEqual([[undefined, true], [1, false]]);
    q.setInputDeliveryQuarantined('retry', false, undefined);
    expect(q.peek().every(turn => turn.inputDeliveryQuarantined === undefined)).toBe(true);
  });

  it('atomically transitions in-flight verification to a confirmed start lease', () => {
    const q = new CodexBridgeQueue();
    q.mark('verified', 'confirmed after polling', 100);
    q.beginSubmitVerification('verified', 1_000);
    expect(q.confirmPendingTurn('verified', 2_000)).toBe(true);
    expect(q.peek()[0]?.submitVerificationStartedAtMs).toBeUndefined();
    expect(q.peek()[0]?.submitConfirmedAtMs).toBe(2_000);
    expect(q.hasBlockingTurn(2_000 + STRUCTURED_SUBMIT_START_GRACE_MS - 1)).toBe(true);
  });

  it('reports the longest active pre-start lease when several submits were confirmed', () => {
    const q = new CodexBridgeQueue();
    q.mark('older', 'older confirmed prompt', 100);
    q.mark('newer', 'newer confirmed prompt', 101);
    q.confirmPendingTurn('older', 1_000);
    q.confirmPendingTurn('newer', 2_000);

    expect(q.preStartLeaseRemainingMs(1_000 + STRUCTURED_SUBMIT_START_GRACE_MS + 1))
      .toBe(999);
  });

  it('refreshes the next confirmed type-ahead lease from local observation time, not transcript clock', () => {
    let observedNow = 120;
    const q = new CodexBridgeQueue(() => observedNow);
    q.mark('t1', 'first prompt', 100);
    q.mark('t2', 'queued second prompt', 101);
    q.confirmPendingTurn('t1', 110);
    q.confirmPendingTurn('t2', 111);
    q.ingest([userEv('first prompt', 'u-first-lease', 200)]);

    // t2's enqueue-time lease can expire while t1 legitimately runs.
    observedNow = 50_000;
    const futureTranscriptTime = 9_999_999_999;
    q.ingest([asstEv('first done', 'a-first-lease', futureTranscriptTime)]);
    expect(q.hasBlockingTurn(observedNow + 1)).toBe(true);
    expect(q.peek().find(turn => turn.turnId === 't2')?.submitConfirmedAtMs).toBe(observedNow);

    q.ingest([userEv('queued second prompt', 'u-second-lease', futureTranscriptTime + 2)]);
    expect(q.hasBlockingTurn(observedNow + STRUCTURED_SUBMIT_START_GRACE_MS + 100)).toBe(true);
    observedNow += 10;
    q.ingest([asstEv('second done', 'a-second-lease', futureTranscriptTime + 3)]);
    expect(q.hasBlockingTurn(observedNow + 1)).toBe(false);
  });

  it('drops only an unstarted failed-submit mark so status can converge to idle', () => {
    const q = new CodexBridgeQueue();
    q.mark('failed', 'never submitted', 100);
    expect(q.dropPendingTurn('failed')?.turnId).toBe('failed');
    expect(q.hasBlockingTurn()).toBe(false);

    q.mark('started', 'accepted prompt', 200);
    q.ingest([userEv('accepted prompt', 'u-started', 300)]);
    expect(q.dropPendingTurn('started')).toBeNull();
    expect(q.hasBlockingTurn()).toBe(true);
  });

  it('lets an authoritative terminal retire one exact started attempt and refreshes its successor lease', () => {
    let now = 100;
    const q = new CodexBridgeQueue(() => now);
    q.mark('active-turn', 'active delivery', 100, 1);
    q.confirmPendingTurn('active-turn', 100, 1);
    q.ingest([userEv('active delivery', 'u-active-delivery', 101)]);
    q.mark('successor-turn', 'replayed delivery', 102, 2);
    q.confirmPendingTurn('successor-turn', 102, 2);

    now = 50_000;
    expect(q.dropPendingTurn('active-turn', 1, true)).toEqual(
      expect.objectContaining({ turnId: 'active-turn', dispatchAttempt: 1, started: true }),
    );
    expect(q.peek()).toEqual([
      expect.objectContaining({ turnId: 'successor-turn', dispatchAttempt: 2, submitConfirmedAtMs: now }),
    ]);
    expect(q.hasBlockingTurn(now + 1)).toBe(true);
  });

  it('replays a later turn buffered behind a failed head mark', () => {
    const q = new CodexBridgeQueue();
    q.mark('failed', 'first submit was dropped', 100);
    q.mark('next', 'second submit reached the cli', 200);

    // The queue initially compares this event with the failed head and buffers
    // it as unmatched. Removing that head must immediately replay it against
    // the second mark.
    q.ingest([userEv('second submit reached the cli', 'u-next', 300)]);
    expect(q.peek().find(turn => turn.turnId === 'next')?.started).toBe(false);
    expect(q.dropPendingTurn('failed')?.turnId).toBe('failed');
    expect(q.peek().find(turn => turn.turnId === 'next')?.started).toBe(true);
    expect(q.hasBlockingTurn()).toBe(true);

    q.ingest([asstEv('second turn done', 'a-next', 400)]);
    expect(q.hasBlockingTurn()).toBe(false);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'next', finalText: 'second turn done' }),
    ]);
  });

  it('does not replay an outgoing session buffer into a newer mark after rotation cleanup', () => {
    const q = new CodexBridgeQueue();
    q.mark('old', 'old input', 100);
    q.mark('new', 'new input', 500);

    // While the old fingerprint owns the head, the new input is buffered. Its
    // late timestamp is AFTER the incoming mark and the rotation boundary: this
    // is still outgoing evidence, never proof that it belongs to the new session.
    q.ingest([userEv('new input', 'u-outgoing', 600)]);
    expect(q.peek().find(turn => turn.turnId === 'new')?.started).toBe(false);
    q.discardUnmatched();
    expect(q.dropPendingTurn('old')?.turnId).toBe('old');
    expect(q.peek().find(turn => turn.turnId === 'new')?.started).toBe(false);

    q.ingest([asstEv('stale old answer', 'a-outgoing', 650)]);
    expect(q.drainEmittable()).toEqual([]);
    q.ingest([userEv('new input', 'u-incoming', 700)]);
    q.ingest([asstEv('fresh new answer', 'a-incoming', 800)]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'new', finalText: 'fresh new answer' }),
    ]);
  });

  it('preserves a later successful event across two failed head drops', () => {
    const q = new CodexBridgeQueue();
    q.mark('failed-1', 'first submit failed', 100);
    q.mark('failed-2', 'second submit failed', 200);
    q.mark('success-3', 'third submit reached cli', 300);
    q.ingest([
      userEv('third submit reached cli', 'u-third-behind-two', 400),
      asstEv('third response', 'a-third-behind-two', 500),
    ]);

    expect(q.dropPendingTurn('failed-1')?.turnId).toBe('failed-1');
    expect(q.peek().find(turn => turn.turnId === 'success-3')?.started).toBe(false);
    expect(q.dropPendingTurn('failed-2')?.turnId).toBe('failed-2');
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'success-3', finalText: 'third response' }),
    ]);
  });

  it('expires a confirmed stale head and replays a buffered successor user/final lifecycle', () => {
    let now = 19_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('stale', 'accepted but never started', 100);
    q.confirmPendingTurn('stale', 0);
    q.mark('live-second', 'second prompt really started', 19_000);
    q.confirmPendingTurn('live-second', 19_000);

    // While the stale head lease is still active, the real second user event
    // cannot fingerprint-match it and is retained in the unmatched buffer.
    q.ingest([userEv('second prompt really started', 'u-live-second', 19_001)]);
    expect(q.peek().find(turn => turn.turnId === 'live-second')?.started).toBe(false);

    // Expiry removes only the stale confirmed head and immediately replays the
    // buffered event against its live successor.
    now = STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    expect(q.hasBlockingTurn()).toBe(true);
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['stale']);
    expect(q.peek().some(turn => turn.turnId === 'stale')).toBe(false);
    expect(q.peek().find(turn => turn.turnId === 'live-second')?.started).toBe(true);

    q.ingest([asstEv('second response', 'a-live-second', 20_002)]);
    expect(q.hasBlockingTurn()).toBe(false);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'live-second', finalText: 'second response' }),
    ]);
  });

  it('expires a silent unconfirmed write and drains a buffered real successor lifecycle', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);

    // Hermes/Pi/MTR writeInput returns undefined. The worker therefore ends
    // verification without positive submit evidence; if Enter was silently
    // dropped, this attribution-only head must not live forever.
    q.mark('silent-write', 'keypress disappeared', now);
    q.beginSubmitVerification('silent-write', now);
    q.finishSubmitVerification('silent-write', now);

    now = 19_000;
    q.mark('real-successor', 'second prompt reached transcript', now);
    q.ingest([
      userEv('second prompt reached transcript', 'u-real-after-silent', 19_001),
      asstEv('second prompt done', 'a-real-after-silent', 19_002),
    ]);
    expect(q.peek().find(turn => turn.turnId === 'real-successor')?.started).toBe(false);
    expect(q.hasBlockingTurn()).toBe(false);

    now = STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['silent-write']);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'real-successor', finalText: 'second prompt done' }),
    ]);
  });

  it('busy-tick lease refresh keeps a slow-flushing mirror turn alive, then resumes expiry at idle', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);

    // Cursor mirror shape: writeInput returns undefined (attribution-only
    // lease), and the transcript flushes the user line only when the first
    // assistant step / whole turn completes — potentially far beyond the
    // bare 20s lease. The worker refreshes the lease every tick while the
    // CLI is visibly busy.
    q.mark('slow-mirror', 'prompt whose jsonl line flushes late', now);
    q.beginSubmitVerification('slow-mirror', now);
    q.finishSubmitVerification('slow-mirror', now);

    // 90s of busy ticks: without refresh this head would expire at 20s.
    for (now = 1_000; now <= 90_000; now += 1_000) {
      expect(q.refreshUnstartedHeadAttributionLease()).toBe(1);
      expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    }

    // Turn end: the mirror flushes user + final together; the head matches.
    q.ingest([
      userEv('prompt whose jsonl line flushes late', 'u-slow-mirror', 90_500),
      asstEv('late-flushed answer', 'a-slow-mirror', 90_501),
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'slow-mirror', finalText: 'late-flushed answer' }),
    ]);

    // A swallowed Enter still expires: once refreshes stop (CLI idle), the
    // bounded lease resumes counting down from the last refresh.
    q.mark('swallowed', 'enter never landed', now);
    q.beginSubmitVerification('swallowed', now);
    q.finishSubmitVerification('swallowed', now);
    q.refreshUnstartedHeadAttributionLease();
    const lastRefresh = now;
    now = lastRefresh + STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['swallowed']);
  });

  it('busy-tick refresh also covers the submit-confirmed argv-baked first turn', () => {
    // The argv-baked first cursor turn is mark + confirmPendingTurn at init
    // (never enters flushPending). Its user line flushes just as late, so the
    // confirmed lease must be refreshed too — otherwise turn 1 ghosts at 20s.
    let now = 0;
    const q = new CodexBridgeQueue(() => now);
    q.mark('argv-turn', 'baked opening prompt', now);
    q.confirmPendingTurn('argv-turn', now);
    for (now = 1_000; now <= 60_000; now += 1_000) {
      expect(q.refreshUnstartedHeadAttributionLease()).toBe(1);
      expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    }
    q.ingest([
      userEv('baked opening prompt', 'u-argv', 60_500),
      asstEv('first answer', 'a-argv', 60_501),
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'argv-turn', finalText: 'first answer' }),
    ]);
  });

  it('busy-tick refresh keeps the whole type-ahead chain alive and honours the hard since-mark cap', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);
    // Confirmed argv head A + unconfirmed successor B queued behind it.
    q.mark('a', 'first prompt', now);
    q.confirmPendingTurn('a', now);
    now = 1_000;
    q.mark('b', 'queued follow-up', now);
    q.beginSubmitVerification('b', now);
    q.finishSubmitVerification('b', now);
    // 90s of busy ticks refresh BOTH heads.
    for (; now <= 90_000; now += 1_000) {
      expect(q.refreshUnstartedHeadAttributionLease()).toBe(2);
    }
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    // The mirror flushes both turns together; both complete.
    q.ingest([
      userEv('first prompt', 'u-a', 90_500),
      asstEv('answer a', 'a-a', 90_501),
      userEv('queued follow-up', 'u-b', 90_600),
      asstEv('answer b', 'a-b', 90_601),
    ]);
    expect(q.drainEmittable().map(t => t.turnId)).toEqual(['a', 'b']);

    // Hard cap: a perpetually "busy" screen (swallowed Enter / modal) cannot
    // refresh a head beyond maxSinceMarkMs even though ticks keep arriving.
    const q2 = new CodexBridgeQueue(() => 200_000);
    q2.mark('stuck', 'never flushes', 0);
    q2.confirmPendingTurn('stuck', 0);
    expect(q2.refreshUnstartedHeadAttributionLease(60_000, 120_000)).toBe(1);
    expect(q2.refreshUnstartedHeadAttributionLease(119_000, 120_000)).toBe(1);
    expect(q2.refreshUnstartedHeadAttributionLease(120_001, 120_000)).toBe(0);
  });

  it('lease refresh leaves started and rpc-active turns alone', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);
    expect(q.refreshUnstartedHeadAttributionLease()).toBe(0);

    q.mark('started', 'already running prompt', now);
    q.ingest([userEv('already running prompt', 'u-refresh-started', 1)]);
    expect(q.refreshUnstartedHeadAttributionLease()).toBe(0);
    q.ingest([asstEv('done', 'a-refresh-started', 2)]);
    q.drainEmittable();

    // Confirmed heads ARE refreshed now (argv first turn).
    q.mark('confirmed', 'confirmed submit', now);
    q.confirmPendingTurn('confirmed', now);
    expect(q.refreshUnstartedHeadAttributionLease()).toBe(1);
  });

  it('expires consecutive confirmed stale heads until a buffered live turn can start', () => {
    let now = 19_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('stale-1', 'first stale confirmed prompt', 100);
    q.confirmPendingTurn('stale-1', 0);
    q.mark('stale-2', 'second stale confirmed prompt', 200);
    q.confirmPendingTurn('stale-2', 500);
    q.mark('live-3', 'third prompt reached transcript', 19_000);
    q.confirmPendingTurn('live-3', 19_000);
    q.ingest([userEv('third prompt reached transcript', 'u-live-third', 19_001)]);

    now = STRUCTURED_SUBMIT_START_GRACE_MS + 501;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['stale-1', 'stale-2']);
    expect(q.peek().find(turn => turn.turnId === 'live-3')?.started).toBe(true);

    q.ingest([asstEv('third response', 'a-live-third', 20_502)]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'live-3', finalText: 'third response' }),
    ]);
  });

  it('never prunes a started turn or queued confirmations behind its active lifecycle', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('running', 'long running first prompt', 100);
    q.confirmPendingTurn('running', 100);
    q.ingest([userEv('long running first prompt', 'u-running-prune', 200)]);
    q.mark('queued', 'valid queued second prompt', 300);
    q.confirmPendingTurn('queued', 300);

    now = 100_000;
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['running', 'queued']);
    expect(q.hasBlockingTurn()).toBe(true);

    q.ingest([asstEv('first finished', 'a-running-prune', 100_001)]);
    expect(q.peek().find(turn => turn.turnId === 'queued')?.submitConfirmedAtMs).toBe(now);
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
  });

  it('refreshes a queued unconfirmed attribution lease when its started predecessor finishes', () => {
    let now = 100;
    const q = new CodexBridgeQueue(() => now);
    q.mark('running', 'long running first prompt', now);
    q.ingest([userEv('long running first prompt', 'u-running-before-bare', 101)]);
    q.mark('queued-bare', 'unconfirmed typeahead', 200);
    q.beginSubmitVerification('queued-bare', 200);
    q.finishSubmitVerification('queued-bare', 201);

    now = 100_000;
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    q.ingest([asstEv('first finished', 'a-running-before-bare', now)]);
    expect(q.peek().find(turn => turn.turnId === 'queued-bare')?.unconfirmedAttributionStartedAtMs)
      .toBe(now);
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);

    now += STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['queued-bare']);
  });

  it('re-anchors busy-refresh caps and multi-follow-up leases when a >120s predecessor finishes', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);

    // Predecessor turn 1 starts at t=0 and runs for 180s (exceeding the 120s cap).
    q.mark('turn-1', 'long predecessor task', 0);
    q.ingest([userEv('long predecessor task', 'u-turn-1', 10)]);

    // Two type-ahead follow-ups arrive at t=10s and t=40s while turn 1 is busy.
    now = 10_000;
    q.mark('followup-1', 'first queued follow-up', now);
    q.beginSubmitVerification('followup-1', now);
    q.finishSubmitVerification('followup-1', now + 500);

    now = 40_000;
    q.mark('followup-2', 'second queued follow-up', now);
    q.beginSubmitVerification('followup-2', now);
    q.finishSubmitVerification('followup-2', now + 500);

    // Turn 1 completes at t=180s. Both follow-ups waited >120s behind turn 1,
    // so hand-off must refresh BOTH leases and re-anchor maxSinceMarkMs to 180s.
    now = 180_000;
    q.ingest([asstEv('turn 1 answer', 'a-turn-1', now)]);
    expect(q.drainEmittable().map(t => t.turnId)).toEqual(['turn-1']);

    // Cursor auto-dequeues followup-1, thinking 45s before flushing its user line.
    for (now = 181_000; now <= 225_000; now += 1_000) {
      expect(q.refreshUnstartedHeadAttributionLease(now, 120_000)).toBe(2);
      expect(q.pruneExpiredPreStartHeads(now)).toEqual([]);
    }

    // followup-1 user line flushes at 225.5s and completes at 310s.
    now = 225_500;
    q.ingest([userEv('first queued follow-up', 'u-f1', now)]);
    now = 310_000;
    q.ingest([asstEv('followup 1 answer', 'a-f1', now)]);
    expect(q.drainEmittable().map(t => t.turnId)).toEqual(['followup-1']);

    // followup-2 now gets its own fresh 120s window anchored at 310s.
    for (now = 311_000; now <= 345_000; now += 1_000) {
      expect(q.refreshUnstartedHeadAttributionLease(now, 120_000)).toBe(1);
      expect(q.pruneExpiredPreStartHeads(now)).toEqual([]);
    }

    // Hard cap still holds from the hand-off edge if a head never starts.
    expect(q.refreshUnstartedHeadAttributionLease(310_000 + 120_001, 120_000)).toBe(0);

    now = 345_500;
    q.ingest([userEv('second queued follow-up', 'u-f2', now)]);
    now = 360_000;
    q.ingest([asstEv('followup 2 answer', 'a-f2', now)]);
    expect(q.drainEmittable().map(t => t.turnId)).toEqual(['followup-2']);
  });

  it('keeps status queries pure when pruning would replay a complete buffered successor', () => {
    let now = 19_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('stale', 'stale head before complete successor', 100);
    q.confirmPendingTurn('stale', 0);
    q.mark('complete-successor', 'successor user and final buffered', 19_000);
    q.confirmPendingTurn('complete-successor', 19_000);
    q.ingest([
      userEv('successor user and final buffered', 'u-complete-successor', 19_001),
      asstEv('successor complete', 'a-complete-successor', 19_002),
    ]);

    now = STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    // Projection/timer queries may observe lease expiry but must not mutate the
    // queue and silently create an undrained completion.
    expect(q.hasBlockingTurn()).toBe(true);
    expect(q.preStartLeaseRemainingMs()).toBe(STRUCTURED_SUBMIT_START_GRACE_MS - 1_001);
    expect(q.peek().find(turn => turn.turnId === 'complete-successor')?.started).toBe(false);

    // The explicit worker mutation boundary prunes, replays and can drain in
    // the same call stack.
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['stale']);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'complete-successor', finalText: 'successor complete' }),
    ]);
  });

  it('accepts a matching late user event at the lease boundary before pruning its head', () => {
    let now = STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    const q = new CodexBridgeQueue(() => now);
    q.mark('late-but-real', 'late transcript start', 100);
    q.confirmPendingTurn('late-but-real', 0);

    q.ingest([userEv('late transcript start', 'u-late-real', now)]);
    expect(q.peek().find(turn => turn.turnId === 'late-but-real')?.started).toBe(true);
    expect(q.hasBlockingTurn()).toBe(true);

    now++;
    q.ingest([asstEv('late turn done', 'a-late-real', now)]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'late-but-real', finalText: 'late turn done' }),
    ]);
  });

  it('uses transcript start rather than a later worker mark for native terminal fallback', () => {
    const q = new CodexBridgeQueue();
    q.mark('clock-skewed', 'prompt', 10_000);
    q.ingest([userEv('prompt', 'u-clock-skewed', 8_000)]);

    expect(q.peek()[0]).toMatchObject({
      markTimeMs: 10_000,
      transcriptStartTimeMs: 8_000,
    });
    q.ingest([{
      ...asstEv('done', 'a-clock-skewed', 8_001), sourceTurnId: 'native-clock-skewed',
    }]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({
      turnId: 'clock-skewed', finalText: 'done', sourceTurnId: 'native-clock-skewed',
    })]);
  });

  it('accepts a matching late user event for an expired attribution-only head before pruning', () => {
    let now = STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    const q = new CodexBridgeQueue(() => now);
    q.mark('late-unconfirmed', 'late bare transcript start', 0);

    // Worker ingest runs before the explicit prune boundary. A real matching
    // event therefore owns the mark even when the attribution clock elapsed.
    q.ingest([userEv('late bare transcript start', 'u-late-unconfirmed', now)]);
    expect(q.peek()[0]).toMatchObject({
      turnId: 'late-unconfirmed',
      started: true,
      unconfirmedAttributionStartedAtMs: undefined,
    });
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);

    now++;
    q.ingest([asstEv('late bare turn done', 'a-late-unconfirmed', now)]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 'late-unconfirmed', finalText: 'late bare turn done' }),
    ]);
  });

  it('marked turn whose user fingerprint matches becomes started; assistant_final closes it; drainEmittable yields finalText', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'hello model please', 100);
    q.ingest([userEv('hello model please'), asstEv('reply text')]);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].turnId).toBe('t1');
    expect(ready[0].finalText).toBe('reply text');
  });

  it('carries an explicit transcript terminal outcome with an empty final', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'durable prompt', 100, 7);
    q.ingest([
      userEv('durable prompt'),
      {
        ...asstEv(''),
        terminalStatus: 'failed',
        terminalErrorCode: 'grok_turn_error',
        terminalErrorSummary: 'safe summary',
      },
    ]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 't1',
        dispatchAttempt: 7,
        finalText: '',
        terminalStatus: 'failed',
        terminalErrorCode: 'grok_turn_error',
        terminalErrorSummary: 'safe summary',
      }),
    ]);
  });

  it('drops only the retired dispatch attempt before the same turnId is replayed', () => {
    const q = new CodexBridgeQueue();
    q.mark('same-turn', 'durable prompt', 100, 1);
    q.mark('same-turn', 'durable prompt', 200, 2);

    expect(q.dropPendingTurn('same-turn', 1)).toEqual(
      expect.objectContaining({ turnId: 'same-turn', dispatchAttempt: 1 }),
    );
    expect(q.peek()).toEqual([
      expect.objectContaining({ turnId: 'same-turn', dispatchAttempt: 2 }),
    ]);

    q.ingest([userEv('durable prompt'), asstEv('replayed answer')]);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 'same-turn',
        dispatchAttempt: 2,
        finalText: 'replayed answer',
      }),
    ]);
  });

  it('a replayed attempt terminal never satisfies an exact-attempt lookup for the retired attempt', () => {
    // #2648 follow-up: a stale deferred submit timer keeps the OLD
    // dispatchAttempt. Once a replay with the same turnId has run and closed,
    // hasTerminalTurn must answer only for the new attempt — otherwise the
    // stale timer would settle against the replacement delivery.
    const q = new CodexBridgeQueue();
    q.mark('delivery', 'same durable body', 100, 1);
    expect(q.dropPendingTurn('delivery', 1, true)?.turnId).toBe('delivery');
    q.mark('delivery', 'same durable body', 200, 2);
    q.ingest([userEv('same durable body', 'u2', 300), asstEv('done', 'a2', 400)]);
    expect(q.hasTerminalTurn('delivery', 2)).toBe(true);
    expect(q.hasTerminalTurn('delivery', 1)).toBe(false);
  });

  it('does not let stale submit lifecycle callbacks mutate a replay attempt with the same turnId', () => {
    const q = new CodexBridgeQueue();
    q.mark('same-turn', 'durable prompt', 100, 1);
    expect(q.beginSubmitVerification('same-turn', 110, 1)).toBe(true);
    expect(q.dropPendingTurn('same-turn', 1)).toEqual(
      expect.objectContaining({ dispatchAttempt: 1 }),
    );

    q.mark('same-turn', 'durable prompt', 200, 2);
    expect(q.beginSubmitVerification('same-turn', 210, 2)).toBe(true);

    // Old attempt N's delayed callbacks must not fall through to N+1.
    expect(q.confirmPendingTurn('same-turn', 300, 1)).toBe(false);
    expect(q.finishSubmitVerification('same-turn', 301, 1)).toBe(false);
    // Omitting attempt retains ordinary-message compatibility but matches only
    // an ordinary no-attempt mark, never a durable delivery generation.
    expect(q.confirmPendingTurn('same-turn', 302)).toBe(false);
    expect(q.finishSubmitVerification('same-turn', 303)).toBe(false);

    expect(q.peek()).toEqual([
      expect.objectContaining({
        turnId: 'same-turn',
        dispatchAttempt: 2,
        submitVerificationStartedAtMs: 210,
      }),
    ]);
    expect(q.peek()[0]?.submitConfirmedAtMs).toBeUndefined();
  });

  it('user event with no fingerprint match is ignored (history / local input)', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'lark message', 100);
    // First user event is unrelated history — should not start t1.
    q.ingest([userEv('something completely different'), userEv('lark message'), asstEv('answer')]);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].finalText).toBe('answer');
  });

  it('user event with no pending turn is silently dropped', () => {
    const q = new CodexBridgeQueue();
    q.ingest([userEv('orphan user event'), asstEv('orphan reply')]);
    expect(q.size()).toBe(0);
    expect(q.drainEmittable()).toEqual([]);
  });

  it('replays recently buffered unmatched events when a matching mark arrives later', () => {
    const q = new CodexBridgeQueue();
    q.ingest([
      userEv('say hi please', 'u-early', 1_000),
      asstEv('Hi，收到。', 'a-early', 1_100),
    ]);
    q.mark('t1', 'say hi please', 4_000);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].turnId).toBe('t1');
    expect(ready[0].finalText).toBe('Hi，收到。');
  });

  it('records the original transcript start time during buffered late-attach replay', () => {
    const q = new CodexBridgeQueue();
    q.ingest([userEv('buffered prompt', 'u-buffered-clock', 8_000)]);
    q.mark('buffered-clock', 'buffered prompt', 10_000);

    expect(q.peek()[0]).toMatchObject({
      markTimeMs: 10_000,
      transcriptStartTimeMs: 8_000,
    });
    q.ingest([{
      ...asstEv('buffered done', 'a-buffered-clock', 8_001),
      sourceTurnId: 'native-buffered-clock',
    }]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({
      turnId: 'buffered-clock', finalText: 'buffered done', sourceTurnId: 'native-buffered-clock',
    })]);
  });

  it('does not replay buffered events older than the 5s skew window', () => {
    const q = new CodexBridgeQueue();
    q.ingest([
      userEv('old prompt', 'u-old-buffered', 1_000),
      asstEv('old answer', 'a-old-buffered', 1_100),
    ]);
    q.mark('t1', 'old prompt', 8_000);
    expect(q.peek()[0].started).toBe(false);
    expect(q.drainEmittable()).toEqual([]);
  });

  it('absorb registers events as seen so they cannot start a turn later', () => {
    const q = new CodexBridgeQueue();
    const ev = userEv('historical message', 'u-hist');
    q.absorb([ev]);
    q.mark('t1', 'historical message', 100);
    q.ingest([ev]);  // re-feed same uuid
    expect(q.peek()[0].started).toBe(false);
  });

  it('two pending turns marked sequentially: each user event starts the head', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 100);
    q.mark('t2', 'second prompt', 200);
    q.ingest([userEv('first prompt'), asstEv('first reply')]);
    let ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t1']);
    q.ingest([userEv('second prompt'), asstEv('second reply')]);
    ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t2']);
  });

  it('type-ahead, interleaved transcript (CoCo always; Codex when no tool_call): both turns marked upfront attribute in order', () => {
    // The worker writes msg1 AND msg2 to the PTY back-to-back (type-ahead), so
    // both turns are marked before either is processed. This models the
    // INTERLEAVED transcript shape (user1 → asst1 → user2 → asst2): CoCo always
    // produces it (parks msg2 and writes its events.jsonl user event only at
    // dequeue time); Codex produces it only when msg1's turn runs no tool_call
    // (its parked input is then submitted as a fresh next turn). The single
    // `collecting` pointer stays correct here without any HOL drop. Marks land
    // at t=100 while the user events arrive much later — the tooOld gate
    // (ts < markTime - 5s) must NOT trip because events come AFTER marks. (The
    // Codex steer-merge shape — user1 → user2 → final, when msg1 runs a tool —
    // is covered by the dedicated steer-merge tests below.)
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 100);
    q.mark('t2', 'second prompt', 100);  // type-ahead: marked ~immediately
    q.ingest([
      userEv('first prompt', 'u1', 5_000),
      asstEv('first reply', 'a1', 6_000),
      userEv('second prompt', 'u2', 12_000),  // dequeued only after turn 1
      asstEv('second reply', 'a2', 13_000),
    ]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t1', 't2']);
    expect(ready.map(t => t.finalText)).toEqual(['first reply', 'second reply']);
  });

  it('keeps each type-ahead turn LinkRef mode frozen on its own final', () => {
    const q = new CodexBridgeQueue();
    q.mark('t-enabled', 'first prompt', 100, undefined, undefined, 'enabled');
    q.mark('t-disabled', 'second prompt', 100);
    q.ingest([
      userEv('first prompt', 'u-enabled', 5_000),
      asstEv('first reply', 'a-enabled', 6_000),
      userEv('second prompt', 'u-disabled', 12_000),
      asstEv('second reply', 'a-disabled', 13_000),
    ]);

    const ready = q.drainEmittable();
    expect(ready).toMatchObject([
      { turnId: 't-enabled', linkRefMode: 'enabled', finalText: 'first reply' },
      { turnId: 't-disabled', finalText: 'second reply' },
    ]);
    expect(ready[1]).not.toHaveProperty('linkRefMode');
  });

  it('Codex steer-merge: user2 steered into active turn before any final → t1 dropped, t2 gets merged final, no wedge', () => {
    // codex-cli 0.134.0 active-turn steer (verified empirically): when msg1's
    // turn runs a tool_call, msg2 is steered into the SAME turn and codex emits
    // ONE merged final answering both. Rollout: user1 → user2 → assistant_final
    // (no final for t1 before user2). Without HOL-block-drop the single
    // `collecting` pointer switches to t2, the merged final closes t2, and t1
    // stays at the queue head with no finalText → drainEmittable() wedges
    // forever. HOL-drop discards the textless collecting t1 when user2 arrives.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 100);
    q.mark('t2', 'second prompt', 100);  // type-ahead: marked ~immediately
    q.ingest([
      userEv('first prompt', 'u1', 5_000),
      userEv('second prompt', 'u2', 8_000),   // steered in BEFORE any assistant_final
      asstEv('merged reply', 'a1', 12_000),   // single combined final
    ]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t2']);   // t1 dropped, t2 emits
    expect(ready[0].finalText).toBe('merged reply');
    expect(q.size()).toBe(0);                            // no wedge
  });

  it('Codex steer-merge with leading environment_context (real rollout shape): env event ignored, t1 dropped, t2 emits', () => {
    // Real codex rollout opens with a role=user <environment_context> event
    // before the first prompt. It matches no fingerprint and (collecting=null)
    // must neither start a turn nor spuriously HOL-drop. Then user1 → user2 →
    // merged final, same as the steer-merge case.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 100);
    q.mark('t2', 'second prompt', 100);
    q.ingest([
      userEv('<environment_context>   <cwd>/tmp/x</cwd>', 'env', 4_000),  // not a real turn
      userEv('first prompt', 'u1', 5_000),
      userEv('second prompt', 'u2', 8_000),
      asstEv('merged reply', 'a1', 12_000),
    ]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t2']);
    expect(q.size()).toBe(0);
  });

  it('Codex steer-merge with N type-ahead messages: only the last steered turn emits the merged final', () => {
    // Three messages typed-ahead into one tool-running turn; codex steers all
    // into the active turn → user1 → user2 → user3 → one merged final. Each new
    // user event HOL-drops the previous textless collecting turn.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'prompt one', 100);
    q.mark('t2', 'prompt two', 100);
    q.mark('t3', 'prompt three', 100);
    q.ingest([
      userEv('prompt one', 'u1', 5_000),
      userEv('prompt two', 'u2', 6_000),
      userEv('prompt three', 'u3', 7_000),
      asstEv('one combined reply', 'a1', 12_000),
    ]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t3']);   // t1, t2 dropped
    expect(ready[0].finalText).toBe('one combined reply');
    expect(q.size()).toBe(0);
  });

  it('Codex steer-merge with clock skew: live user events a few seconds BELOW the mark (within tooOld tolerance) still HOL-drop', () => {
    // Regression for the freshness-gate P1 (Codex review v2): turn-start tolerates
    // events up to 5s before the mark (tooOld = ts < mark - 5000) and markTimeMs
    // never moves backwards (Math.max). So a legit live user1 a couple seconds
    // before the mark starts t1 while collecting.markTimeMs stays at the mark; a
    // subsequent live user2 also below the mark must STILL HOL-drop t1. Gating
    // HOL-drop on "this event actually starts a turn" (reusing tooOld/fingerprint)
    // keeps the two freshness rules consistent.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 10_000);
    q.mark('t2', 'second prompt', 10_001);
    q.ingest([
      userEv('first prompt', 'u1', 8_000),    // 2s before mark — within tooOld tolerance, legit live start
      userEv('second prompt', 'u2', 9_000),   // also below mark, real steer after user1
      asstEv('merged reply', 'a1', 12_000),
    ]);
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['t2']);   // t1 HOL-dropped despite ts < mark
    expect(q.size()).toBe(0);                            // no wedge
  });

  it('HOL-drop only fires on a real turn-start: a fresh user event that matches no pending fingerprint (non-adopt) does NOT evict the collecting turn', () => {
    // Hardening (Codex review v2): HOL-drop must not treat ANY fresh user event
    // as a turn-start. A user event that neither matches a pending fingerprint
    // nor synthesises a local turn (localTurns off) leaves the collecting turn
    // intact so its in-flight final still lands.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'real prompt', 100);
    q.ingest([userEv('real prompt', 'u1', 5_000)]);          // t1 started, collecting
    q.ingest([userEv('unrelated stray text', 'u-x', 6_000)]); // no fingerprint match, non-adopt → ignored
    expect(q.peek().some(t => t.turnId === 't1')).toBe(true); // t1 NOT dropped
    q.ingest([asstEv('t1 reply', 'a1', 7_000)]);
    expect(q.drainEmittable().map(t => t.turnId)).toEqual(['t1']);
  });

  it('HOL-drop is gated on freshness: a replayed historical user event does NOT evict a live collecting turn', () => {
    // A late-attach / replay can feed an OLD user event after a turn is already
    // collecting. The freshness gate (event ts >= collecting mark) prevents it
    // from HOL-dropping the live turn, which would lose the in-flight reply.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'live prompt', 10_000);
    q.ingest([userEv('live prompt', 'u-live', 12_000)]);   // t1 started, markTimeMs→12_000
    q.ingest([userEv('ancient history', 'u-old', 3_000)]); // stale; must NOT drop t1
    expect(q.peek().some(t => t.turnId === 't1')).toBe(true);
    q.ingest([asstEv('live reply', 'a-live', 13_000)]);
    expect(q.drainEmittable().map(t => t.turnId)).toEqual(['t1']);
  });

  it('type-ahead: turn-start overrides markTimeMs to the dequeue-time event timestamp', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'prompt one', 1_000);
    q.mark('t2', 'prompt two', 1_001);  // type-ahead: marked ~immediately
    // t1 dequeued and processed much later; t2 still parked in CoCo's TUI queue.
    q.ingest([userEv('prompt one', 'u1', 5_000), asstEv('reply one', 'a1', 15_000)]);
    expect(q.peek().find(t => t.turnId === 't1')!.markTimeMs).toBe(5_000);   // overridden
    expect(q.peek().find(t => t.turnId === 't2')!.markTimeMs).toBe(1_001);   // untouched until it starts
  });

  it('markTimeMs override never moves the lower bound backwards (max, not assign)', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'a prompt', 10_000);
    // Event timestamp is BEFORE the mark (clock skew within the -5s tolerance):
    // override must keep the later mark so a previous turn's send can't leak in.
    q.ingest([userEv('a prompt', 'u1', 8_000)]);
    expect(q.peek()[0].markTimeMs).toBe(10_000);
  });

  it('drainEmittable holds turn that started but has no finalText yet', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'a query', 100);
    q.ingest([userEv('a query')]);  // started, no assistant_final yet
    expect(q.drainEmittable()).toEqual([]);
    expect(q.peek()[0].started).toBe(true);
    expect(q.peek()[0].finalText).toBeUndefined();
  });

  it('treats an empty assistant_final as a terminal boundary and preserves the attempt', () => {
    const q = new CodexBridgeQueue();
    q.mark('delivery-key', 'a query', 100, 4);
    q.ingest([userEv('a query'), asstEv('')]);

    expect(q.drainEmittable()).toMatchObject([
      { turnId: 'delivery-key', dispatchAttempt: 4, finalText: '' },
    ]);
  });

  it('peek exposes pending markTimeMs for the gate computation', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first', 100);
    q.mark('t2', 'second', 200);
    expect(q.peek().map(t => t.markTimeMs)).toEqual([100, 200]);
  });

  it('ingest is idempotent on uuid (replay safe)', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'x', 100);
    const u = userEv('x', 'u-stable');
    const a = asstEv('answer', 'a-stable');
    q.ingest([u, a]);
    q.ingest([u, a]);  // replay — must not emit twice
    expect(q.drainEmittable()).toHaveLength(1);
    expect(q.drainEmittable()).toHaveLength(0);
  });

  it('user event older than mark - 5s does NOT start the turn (history guard)', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'lark prompt', 100_000);
    // Same fingerprint, but timestamp is well before mark - 5s skew.
    q.ingest([{ uuid: 'old', timestampMs: 80_000, kind: 'user', text: 'lark prompt' }]);
    expect(q.peek()[0].started).toBe(false);
  });

  it('user event within 5s skew below mark IS allowed (clock drift tolerance)', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'lark prompt', 100_000);
    // 4s before mark — within tolerance (mark - 5000 = 95000).
    q.ingest([{ uuid: 'recent', timestampMs: 96_000, kind: 'user', text: 'lark prompt' }]);
    expect(q.peek()[0].started).toBe(true);
  });

  it('user event after mark starts the turn (normal path with timestamps)', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'lark prompt', 100_000);
    q.ingest([
      { uuid: 'history', timestampMs: 50_000, kind: 'user', text: 'lark prompt' },
      { uuid: 'live', timestampMs: 110_000, kind: 'user', text: 'lark prompt' },
    ]);
    expect(q.peek()[0].started).toBe(true);
  });

  describe('adopt mode local-turn synthesis (setLocalTurns)', () => {
    it('non-matching user event creates a local turn after enabling localTurns', () => {
      const q = new CodexBridgeQueue();
      q.setLocalTurns(true, 0);
      q.ingest([
        { uuid: 'local-u', timestampMs: 100, kind: 'user', text: 'typed in iTerm directly' },
        { uuid: 'local-a', timestampMs: 200, kind: 'assistant_final', text: 'answer to iTerm input' },
      ]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(1);
      expect(ready[0].isLocal).toBe(true);
      expect(ready[0].userText).toBe('typed in iTerm directly');
      expect(ready[0].finalText).toBe('answer to iTerm input');
    });

    it('non-matching user event below localLowerBoundMs - 5s does NOT create a local turn (history guard)', () => {
      const q = new CodexBridgeQueue();
      q.setLocalTurns(true, 100_000);
      q.ingest([
        { uuid: 'old-u', timestampMs: 80_000, kind: 'user', text: 'old iTerm input' },
        { uuid: 'old-a', timestampMs: 80_500, kind: 'assistant_final', text: 'old answer' },
      ]);
      expect(q.drainEmittable()).toEqual([]);
    });

    it('with both pending Lark turn AND local user event, Lark turn started first when fingerprint matches', () => {
      const q = new CodexBridgeQueue();
      q.setLocalTurns(true, 0);
      q.mark('lark1', 'lark prompt content', 100);
      q.ingest([
        // Local user event arrives first chronologically — but fingerprint
        // doesn't match the Lark mark, so it should NOT consume the Lark
        // pending turn. It synthesises a local turn ahead instead.
        { uuid: 'live-local-u', timestampMs: 110, kind: 'user', text: 'unrelated local input' },
        { uuid: 'live-local-a', timestampMs: 120, kind: 'assistant_final', text: 'reply to local' },
        // Then the Lark prompt's own user event with matching fingerprint
        { uuid: 'lark-u', timestampMs: 130, kind: 'user', text: 'lark prompt content' },
        { uuid: 'lark-a', timestampMs: 140, kind: 'assistant_final', text: 'reply to lark' },
      ]);
      const ready = q.drainEmittable();
      expect(ready).toHaveLength(2);
      expect(ready[0].isLocal).toBe(true);
      expect(ready[0].finalText).toBe('reply to local');
      expect(ready[1].turnId).toBe('lark1');
      expect(ready[1].finalText).toBe('reply to lark');
    });

    it('disabled localTurns (default) keeps non-adopt behaviour: orphan user is dropped', () => {
      const q = new CodexBridgeQueue();
      // No setLocalTurns call → default false
      q.ingest([
        { uuid: 'orphan-u', timestampMs: 100, kind: 'user', text: 'no pending lark turn' },
        { uuid: 'orphan-a', timestampMs: 110, kind: 'assistant_final', text: 'should not surface' },
      ]);
      expect(q.drainEmittable()).toEqual([]);
      expect(q.size()).toBe(0);
    });

    it('setLocalTurns(false) disables synthesis after previous enable', () => {
      const q = new CodexBridgeQueue();
      q.setLocalTurns(true, 0);
      q.setLocalTurns(false);
      q.ingest([
        { uuid: 'u', timestampMs: 100, kind: 'user', text: 'now ignored' },
      ]);
      expect(q.size()).toBe(0);
    });
  });

  it('ignores assistant_final from a different source session while collecting', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'lark prompt', 100);
    q.ingest([
      { uuid: 'u1', timestampMs: 110, kind: 'user', text: 'lark prompt', sourceSessionId: 'h1' },
      { uuid: 'a-other', timestampMs: 120, kind: 'assistant_final', text: 'wrong session reply', sourceSessionId: 'h2' },
    ]);
    expect(q.drainEmittable()).toEqual([]);

    q.ingest([{ uuid: 'a1', timestampMs: 130, kind: 'assistant_final', text: 'right session reply', sourceSessionId: 'h1' }]);
    const ready = q.drainEmittable()[0];
    expect(ready.finalText).toBe('right session reply');
    expect(ready.sourceSessionId).toBe('h1');
  });


  // ── RPC mode: server-side execution has no local transcript ──────────────
  // An RPC turn is confirmed by the app-server ack but never reaches started
  // because no local transcript is ingested. Without rpcActive, the bounded
  // 20s confirmation lease would expire mid-turn (long-running or approval-
  // pending turns) → pruneExpiredPreStartHeads drops it → false idle.

  it('rpcActive keeps the lifecycle gate asserted past the confirmation lease', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('rpc-turn', 'run on server', 100);
    q.confirmPendingTurn('rpc-turn', 200);
    q.markRpcActive('rpc-turn');
    expect(q.hasBlockingTurn(now)).toBe(true);

    // 25s later — well past the 20s confirmation lease — still blocking.
    now = 26_000;
    expect(q.hasBlockingTurn(now)).toBe(true);
    expect(q.preStartLeaseRemainingMs(now)).toBeUndefined();
  });

  it('rpcActive turn is never pruned by expiry while active', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('rpc-prune', 'server turn', 100);
    q.markRpcActive('rpc-prune');

    now = 60_000;  // far past any lease
    const dropped = q.pruneExpiredPreStartHeads(now);
    expect(dropped).toEqual([]);
    expect(q.hasBlockingTurn(now)).toBe(true);
    expect(q.peek().length).toBe(1);
  });

  it('stopRpcActive releases the lifecycle gate without a terminal edge', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('rpc-stop', 'server turn', 100);
    q.markRpcActive('rpc-stop');
    expect(q.hasBlockingTurn(now)).toBe(true);

    expect(q.stopRpcActive('rpc-stop')).toBe(true);
    expect(q.hasBlockingTurn(now)).toBe(false);
    // Stopping again is a no-op (returns false).
    expect(q.stopRpcActive('rpc-stop')).toBe(false);
  });

  it('stopRpcActive releases only the exact dispatch attempt', () => {
    const q = new CodexBridgeQueue();
    q.mark('same-rpc-turn', 'attempt one', 100, 1);
    q.mark('same-rpc-turn', 'attempt two', 200, 2);
    expect(q.markRpcActive('same-rpc-turn', 1)).toBe(true);
    expect(q.markRpcActive('same-rpc-turn', 2)).toBe(true);

    expect(q.stopRpcActive('same-rpc-turn', 1)).toBe(true);
    expect(q.peek().find(turn => turn.dispatchAttempt === 1)?.rpcActive).toBeUndefined();
    expect(q.peek().find(turn => turn.dispatchAttempt === 2)?.rpcActive).toBe(true);
    expect(q.stopRpcActive('same-rpc-turn', 1)).toBe(false);
    expect(q.stopRpcActive('same-rpc-turn', 2)).toBe(true);
  });

  it('rpcActive does not block a normal started turn from draining', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('normal', 'local turn', 90);
    q.mark('rpc', 'server turn', 100);
    q.markRpcActive('rpc');

    // Normal turn starts and finishes normally.
    q.ingest([userEv('local turn', 'u-normal', 200)]);
    expect(q.hasBlockingTurn(now)).toBe(true);
    q.ingest([asstEv('done', 'a-normal', 300)]);

    // Normal turn is emittable; rpc turn still blocks.
    const ready = q.drainEmittable();
    expect(ready.map(t => t.turnId)).toEqual(['normal']);
    expect(q.hasBlockingTurn(now)).toBe(true);

    // After the RPC turn is stopped, it no longer blocks the lifecycle gate.
    // It remains in the queue as a normal pending turn until its attribution
    // lease expires (separate from the rpcActive gate).
    q.stopRpcActive('rpc');
    expect(q.hasBlockingTurn(now)).toBe(false);
  });

  it('replays successor events drained during predecessor hydration when its ACK is delayed beyond 5s', () => {
    let now = 100;
    const q = new CodexBridgeQueue(() => now);
    q.mark('turn-n', 'first prompt', 100, 1);
    q.markRpcActive('turn-n', 1);
    q.ingest([userEv('first prompt', 'u-n', 200)]);

    q.stopRpcActive('turn-n', 1);
    q.ingest([
      asstEv('first answer', 'a-n', 300),
      userEv('second prompt', 'u-n-plus-1', 400),
      asstEv('second answer', 'a-n-plus-1', 500),
    ]);

    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 'turn-n',
        dispatchAttempt: 1,
        finalText: 'first answer',
      }),
    ]);

    // turn/start for N+1 was sent at t=350, but its ACK continuation does not
    // install the mark until t=8,000. The worker preserves t=350 for this exact
    // awaiting owner, so the pair buffered at t=400/500 is still replayable.
    // Using the ACK time here would put both events outside the 5s window.
    now = 8_000;
    q.mark('turn-n-plus-1', 'second prompt', 350, 2);
    expect(q.hasTerminalTurn('turn-n-plus-1', 2)).toBe(true);
    expect(q.markRpcActive('turn-n-plus-1', 2)).toBe(false);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({
        turnId: 'turn-n-plus-1',
        dispatchAttempt: 2,
        finalText: 'second answer',
      }),
    ]);
  });

  it('markRpcActive clears any pending verification/confirmation lease', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('rpc-verify', 'server turn', 100);
    q.beginSubmitVerification('rpc-verify', 200);
    // Move past the verification lease so it would normally be prunable.
    now = 40_000;
    q.markRpcActive('rpc-verify');
    // rpcActive takes over from the expired verification lease.
    expect(q.hasBlockingTurn(now)).toBe(true);
    expect(q.pruneExpiredPreStartHeads(now)).toEqual([]);
  });

  it('clearPending wipes queue state', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'one', 100);
    q.mark('t2', 'two', 200);
    const dropped = q.clearPending();
    expect(dropped).toHaveLength(2);
    expect(q.size()).toBe(0);
  });
});

describe('CodexBridgeQueue + bridge-fallback gate (type-ahead suppression windows)', () => {
  it('preserves Hermes markTime so late-committed user rows do not miss in-turn sends', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'hermes prompt', 1_000);
    q.ingest([
      { ...userEv('hermes prompt', 'u-hermes', 12_000), preserveMarkTimeMs: true },
      asstEv('hermes reply', 'a-hermes', 15_000),
    ]);

    const markers: BridgeSendMarker[] = [{ sentAtMs: 8_000 }];
    expect(emitDecisions(q, markers)).toEqual([{ turnId: 't1', suppressed: true }]);
  });

  it('keeps adjacent Hermes queued-turn windows separate during batch drains', () => {
    const makeQueue = () => {
      const q = new CodexBridgeQueue();
      q.mark('t1', 'first hermes prompt', 1_000);
      q.mark('t2', 'second hermes prompt', 1_001);
      q.ingest([
        { ...userEv('first hermes prompt', `u1-${++nextUuid}`, 12_000), preserveMarkTimeMs: true },
        asstEv('first hermes reply', `a1-${++nextUuid}`, 15_000),
        { ...userEv('second hermes prompt', `u2-${++nextUuid}`, 22_000), preserveMarkTimeMs: true },
        asstEv('second hermes reply', `a2-${++nextUuid}`, 25_000),
      ]);
      return q;
    };

    expect(emitDecisions(makeQueue(), [{ sentAtMs: 14_000 }, { sentAtMs: 20_000 }])).toEqual([
      { turnId: 't1', suppressed: true },
      { turnId: 't2', suppressed: true },
    ]);
    expect(emitDecisions(makeQueue(), [{ sentAtMs: 20_000 }])).toEqual([
      { turnId: 't1', suppressed: false },
      { turnId: 't2', suppressed: true },
    ]);
  });

  it('does not let explicit progress sends suppress a later transcript final answer', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'please design the sync plan', 1_000);
    q.ingest([
      userEv('please design the sync plan', 'u1', 5_000),
      asstEv(
        'I recommend a three-layer design: keep the repository-owned scripts, install them through a setup skill, and let a user-level systemd timer own the runtime synchronization loop.',
        'a1',
        15_000,
      ),
    ]);

    const markers: BridgeSendMarker[] = [
      markerForContent(7_000, 'I am checking the current repo'),
      markerForContent(10_000, 'I found the existing scripts'),
    ];
    expect(emitDecisions(q, markers)).toEqual([{ turnId: 't1', suppressed: false }]);
  });

  it('turn1 send no longer escapes its window when turn2 was type-ahead-marked early', () => {
    // The exact P1 regression: without the dequeue-time markTimeMs override +
    // started-only boundary, turn1's window would be the bunched [1000, 1001)
    // and its real send at 14000 would fall OUTSIDE → fallback NOT suppressed →
    // duplicate. turn1 emits (on asst1_final idle) while turn2 is still parked.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 1_000);
    q.mark('t2', 'second prompt', 1_001);  // type-ahead early mark
    q.ingest([userEv('first prompt', 'u1', 5_000), asstEv('first reply', 'a1', 15_000)]);
    const markers: BridgeSendMarker[] = [{ sentAtMs: 14_000 }];  // turn1's model sent
    const d1 = emitDecisions(q, markers);
    expect(d1).toEqual([{ turnId: 't1', suppressed: true }]);  // correctly suppressed → no dup

    // turn2 dequeued only now (after turn1 finished); its own send at 20000.
    q.ingest([userEv('second prompt', 'u2', 16_000), asstEv('second reply', 'a2', 25_000)]);
    const d2 = emitDecisions(q, [...markers, { sentAtMs: 20_000 }]);
    expect(d2).toEqual([{ turnId: 't2', suppressed: true }]);  // turn1's send not mis-credited here
  });

  it('turn1 solo-emits before turn2 starts: open (∞) boundary is safe (no future send exists yet)', () => {
    // When turn1 finishes and emits while turn2 is still parked, the boundary
    // is ∞. That is safe because markers accumulate over wall-clock time: any
    // send already in the file at this moment was made DURING turn1 (so it is
    // turn1's), and turn2's send physically cannot exist yet. Here turn1 forgot
    // to send → no marker yet → fallback must fire.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 1_000);
    q.mark('t2', 'second prompt', 1_001);
    q.ingest([userEv('first prompt', 'u1', 5_000), asstEv('first reply', 'a1', 15_000)]);
    expect(emitDecisions(q, [])).toEqual([{ turnId: 't1', suppressed: false }]);
  });

  it('batch drain: turn1 forgot to send, turn2 did — turn2 send is NOT leaked into turn1', () => {
    // Both turns drain together (delayed emit). turn1 boundary is turn2's
    // OVERRIDDEN mark (16000), so turn2's later send (20000) stays out of
    // turn1's window — turn1's fallback fires, turn2 is suppressed by its own.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 1_000);
    q.mark('t2', 'second prompt', 1_001);
    q.ingest([
      userEv('first prompt', 'u1', 5_000), asstEv('first reply', 'a1', 15_000),
      userEv('second prompt', 'u2', 16_000), asstEv('second reply', 'a2', 25_000),
    ]);
    const decisions = emitDecisions(q, [{ sentAtMs: 20_000 }]);
    expect(decisions).toEqual([
      { turnId: 't1', suppressed: false },  // fallback fires — turn1 never sent
      { turnId: 't2', suppressed: true },   // turn2's own send, not leaked from anywhere
    ]);
  });

  it('both turns drain in one batch: in-batch boundary uses overridden marks', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 1_000);
    q.mark('t2', 'second prompt', 1_001);
    q.ingest([
      userEv('first prompt', 'u1', 5_000), asstEv('first reply', 'a1', 15_000),
      userEv('second prompt', 'u2', 16_000), asstEv('second reply', 'a2', 25_000),
    ]);
    // turn1 sent at 14000, turn2 sent at 20000 — each must land in its own window.
    const markers: BridgeSendMarker[] = [{ sentAtMs: 14_000 }, { sentAtMs: 20_000 }];
    const decisions = emitDecisions(q, markers);
    expect(decisions).toEqual([
      { turnId: 't1', suppressed: true },
      { turnId: 't2', suppressed: true },
    ]);
  });

  it('steer-merge: HOL-dropped t1 leaves t2 a correct suppression window for the single merged send', () => {
    // codex merged msg1+msg2 into one turn (user1 → user2 → merged final). HOL-
    // drop discards t1; only t2 drains, its window anchored to user2's dequeue
    // timestamp. The model's single botmux send for the combined reply lands in
    // t2's window → suppressed, no duplicate fallback.
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 1_000);
    q.mark('t2', 'second prompt', 1_001);
    q.ingest([
      userEv('first prompt', 'u1', 5_000),
      userEv('second prompt', 'u2', 8_000),
      asstEv('merged reply', 'a1', 15_000),
    ]);
    const decisions = emitDecisions(q, [{ sentAtMs: 12_000 }]);
    expect(decisions).toEqual([{ turnId: 't2', suppressed: true }]);
  });

  it('steer-merge: HOL-dropped t1, model forgot to send → merged fallback fires once on t2', () => {
    const q = new CodexBridgeQueue();
    q.mark('t1', 'first prompt', 1_000);
    q.mark('t2', 'second prompt', 1_001);
    q.ingest([
      userEv('first prompt', 'u1', 5_000),
      userEv('second prompt', 'u2', 8_000),
      asstEv('merged reply', 'a1', 15_000),
    ]);
    expect(emitDecisions(q, [])).toEqual([{ turnId: 't2', suppressed: false }]);
  });
});

describe('CodexBridgeQueue provisional task_started corroboration', () => {
  it('reports a provisional claim as started once its own user record corroborates it', () => {
    const q = new CodexBridgeQueue(() => 1_000);
    const started: string[] = [];
    q.setTurnStartObserver(turn => started.push(turn.turnId));
    q.mark('t1', 'hello there', 0);
    q.ingest([startedEv('native-1', 's1', 100)]);
    expect(started).toEqual([]);
    q.ingest([{ ...userEv('hello there', 'u1', 90_000), sourceTurnId: 'native-1' }]);
    expect(started).toEqual(['t1']);
  });

  it.each([undefined, 'msg-2'])('routes the terminal past a lost provisional claim (message id=%s)', sourceMessageId => {
    let now = 5_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('lost', 'first message lost', 0);
    q.mark('t2', 'second message', 500);
    q.ingest([
      startedEv('native-1', 's1', 1_000),
      { ...userEv('second message', 'u1', 1_100), sourceTurnId: 'native-1', sourceMessageId },
      { ...asstEv('answer two', 'a1', 2_000), sourceTurnId: 'native-1' },
    ]);
    now += STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads(now).map(turn => turn.turnId)).toEqual(['lost']);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ turnId: 't2', finalText: 'answer two' }),
    ]);
    expect(q.hasBlockingTurn()).toBe(false);
  });
});

// PR #4766 seam: worker.observeAuthoritativeStructuredTurnStart's Antigravity
// consumption receipt reads `turn.userUuid` and prefix-matches it against the
// bound rollout path. The queue must therefore stamp the native user record
// uuid on the observer turn (it previously only exposed nativeUserProof.uuid,
// so the guard was unreachable in production even though the worker harness
// test passed a hand-built turn carrying userUuid).
describe('CodexBridgeQueue turn-start userUuid seam', () => {
  it('stamps the path-prefixed native user uuid on the observer turn at start', () => {
    const q = new CodexBridgeQueue(() => 1_000);
    const observed: Array<{ turnId: string; dispatchAttempt?: number; userUuid?: string; exact?: boolean }> = [];
    q.setTurnStartObserver((turn, evidence) => {
      observed.push({
        turnId: turn.turnId,
        dispatchAttempt: turn.dispatchAttempt,
        userUuid: turn.userUuid,
        exact: evidence?.exactUserInputMatch,
      });
    });
    const transcriptPath = '/home/t/.gemini/antigravity-cli/brain/33333333-4444-5555-6666-777777777777/.system_generated/logs/transcript.jsonl';
    q.mark('om_agy_next', 'SEAM_MARKER_4766', 1_000, 2);
    q.ingest([
      {
        uuid: `${transcriptPath}:100`,
        timestampMs: 2_000,
        kind: 'user',
        text: 'SEAM_MARKER_4766',
        sourceSessionId: '33333333-4444-5555-6666-777777777777',
      } as CodexBridgeEvent,
    ]);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ turnId: 'om_agy_next', dispatchAttempt: 2, exact: true });
    expect(observed[0]!.userUuid).toBe(`${transcriptPath}:100`);
    // The exact guard in worker.ts: turn.userUuid.startsWith(`${codexBridgeRolloutPath}:`).
    expect(observed[0]!.userUuid?.startsWith(`${transcriptPath}:`)).toBe(true);
  });

  it('stamps userUuid on provisional corroboration and authoritative rebind too', () => {
    const q = new CodexBridgeQueue(() => 1_000);
    const seen: string[] = [];
    q.setTurnStartObserver(turn => seen.push(`${turn.turnId}:${turn.userUuid ?? '<none>'}`));
    q.mark('om_prov', 'PROV_MARKER', 0);
    q.ingest([startedEv('native-1', 's1', 100)]);
    q.ingest([{ ...userEv('PROV_MARKER', '/tmp/agy/transcript.jsonl:7', 90_000), sourceTurnId: 'native-1' }]);
    expect(seen).toContain('om_prov:/tmp/agy/transcript.jsonl:7');

    const q2 = new CodexBridgeQueue(() => 1_000);
    q2.mark('om_rebind', 'REBIND_MARKER', 0);
    q2.ingest([{ ...userEv('REBIND_MARKER', '/tmp/agy/old.jsonl:3', 1_000) }]);
    expect(q2.peek().find(t => t.turnId === 'om_rebind')?.userUuid).toBe('/tmp/agy/old.jsonl:3');
    expect(q2.rebindStartedTurnToUser('om_rebind', {
      ...userEv('REBIND_MARKER', '/tmp/agy/new.jsonl:9', 2_000),
    } as CodexBridgeEvent)).toBe(true);
    // Rebind mutates the same turn even when the observer does not re-fire
    // (exact match and session unchanged); the worker's next observer read
    // sees the rebound uuid.
    expect(q2.peek().find(t => t.turnId === 'om_rebind')?.userUuid).toBe('/tmp/agy/new.jsonl:9');
  });
});

// Pi persists input submitted while it is busy only when it dequeues it after
// the current work, which can be minutes past the pre-start lease. The CLI's
// own "accepted, queued" marker must keep the head; a settle that did not take
// it up must hand it back to the normal lease.
describe('input the CLI holds in its own queue', () => {
  const queuedEv = (uuid: string, ts: number): CodexBridgeEvent => ({ uuid, timestampMs: ts, kind: 'input_queued', text: '' });
  const settledEv = (uuid: string, ts: number): CodexBridgeEvent => ({ uuid, timestampMs: ts, kind: 'cli_settled', text: '' });

  it('keeps a queued head past its lease until its user record starts it', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('held', 'steer while busy', now);
    q.confirmPendingTurn('held');
    q.ingest([queuedEv('queued-1', now + 300)]);
    // No lease timer to wait out while the CLI holds the input: its user
    // record (or a settle) is what moves the turn on, not elapsed time.
    expect(q.preStartLeaseRemainingMs()).toBeUndefined();

    now += STRUCTURED_SUBMIT_START_GRACE_MS + 60_000;
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    expect(q.hasBlockingTurn()).toBe(true);
    expect(q.preStartLeaseRemainingMs()).toBeUndefined();

    q.ingest([userEv('steer while busy', 'user-held', now)]);
    expect(q.peek()[0]).toMatchObject({ turnId: 'held', started: true });
  });

  it('never starts the head on the marker: the running work belongs to an earlier turn', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('held', 'steer while busy', now);
    q.ingest([queuedEv('queued-1', now + 300)]);
    q.ingest([{ uuid: 'final-earlier', timestampMs: now + 400, kind: 'assistant_final', text: 'earlier answer' }]);
    expect(q.peek()[0]).toMatchObject({ turnId: 'held', started: false });
    expect(q.peek()[0].finalText).toBeUndefined();
  });

  it('runs the normal lease again from a settle that did not take the input up', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('held', 'returned to editor', now);
    q.confirmPendingTurn('held');
    q.ingest([queuedEv('queued-1', now + 300)]);
    now += 60_000;
    q.ingest([settledEv('settled-1', now)]);

    now += STRUCTURED_SUBMIT_START_GRACE_MS;
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
    now += 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['held']);
  });

  it('ignores a marker that predates the head', () => {
    let now = 10_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('fresh', 'new turn', now);
    q.confirmPendingTurn('fresh');
    q.ingest([queuedEv('old-marker', now - 60_000)]);

    now += STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['fresh']);
  });

  it('holds one head per marker, in submit order', () => {
    let now = 1_000;
    const q = new CodexBridgeQueue(() => now);
    q.mark('first', 'first queued', now);
    q.mark('second', 'second queued', now + 1);
    q.ingest([queuedEv('queued-1', now + 300)]);
    expect(q.peek().map(turn => turn.cliQueuedAtMs !== undefined)).toEqual([true, false]);
    q.ingest([queuedEv('queued-2', now + 400)]);
    expect(q.peek().map(turn => turn.cliQueuedAtMs !== undefined)).toEqual([true, true]);
  });
});

describe('input a FIFO CLI is holding (Doubao send queue)', () => {
  it('lets a later received input expire the dead heads ahead of it, so its own start is not parked', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);
    // Turn 2 went into Doubao's queue and was removed there by hand.
    q.mark('t2', 'second task: summarize the failures', now);
    q.beginSubmitVerification('t2', now);
    q.finishSubmitVerification('t2', now);
    now = 5_000;
    q.mark('t3', 'third task: list the owners', now);
    q.beginSubmitVerification('t3', now);
    // Doubao writes turn 3's request; it cannot start turn 2's head.
    q.ingest([userEv('third task: list the owners', 'u-t3', 5_300)]);
    expect(q.peek().map(turn => [turn.turnId, turn.started])).toEqual([['t2', false], ['t3', false]]);
    // The receipt for turn 3 arrives: turn 2 can no longer be sent before it.
    q.confirmPendingTurn('t3', 5_400);
    expect(q.expireUnstartedBefore('t3').map(turn => turn.turnId)).toEqual(['t2']);
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['t2']);
    // The buffered request of turn 3 now starts it; its answer is its own.
    expect(q.peek()[0]).toMatchObject({ turnId: 't3', started: true });
    q.ingest([asstEv('THIRD_ANSWER', 'a-t3', 40_000)]);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({ turnId: 't3', finalText: 'THIRD_ANSWER' })]);
  });

  it('never expires a head that is quarantined, verifying, CLI-queued or behind the received input', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);
    q.mark('parked', 'draft left in the composer', now);
    q.beginSubmitVerification('parked', now);
    q.finishSubmitVerification('parked', now);
    q.setInputDeliveryQuarantined('parked', true);
    q.mark('verifying', 'write still awaiting its receipt', now);
    q.beginSubmitVerification('verifying', now);
    q.mark('received', 'later input', now);
    q.confirmPendingTurn('received', now);
    q.mark('after', 'queued behind it', now);
    q.confirmPendingTurn('after', now);
    expect(q.expireUnstartedBefore('received')).toEqual([]);
    expect(q.expireUnstartedBefore('missing')).toEqual([]);
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);
  });

  it('refreshes only the heads the caller\'s evidence still covers', () => {
    let now = 0;
    const q = new CodexBridgeQueue(() => now);
    q.mark('dead', 'removed from the CLI queue', now);
    q.beginSubmitVerification('dead', now);
    q.finishSubmitVerification('dead', now);
    q.mark('held', 'still in the CLI queue', now);
    q.beginSubmitVerification('held', now);
    q.finishSubmitVerification('held', now);
    expect(q.peek().map(turn => turn.writeSettledAtMs)).toEqual([0, 0]);
    for (now = 1_000; now <= 30_000; now += 1_000) {
      expect(q.refreshUnstartedHeadAttributionLease(now, undefined, turn => turn.turnId !== 'dead')).toBe(1);
    }
    expect(q.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['dead']);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['held']);
  });
});

describe('selectStaleRestoredJournalTurns — cold-resume stale-turn retirement', () => {
  const turn = (overrides: Partial<import('../src/services/codex-bridge-queue.js').CodexPendingTurn>)
    : import('../src/services/codex-bridge-queue.js').CodexPendingTurn => ({
      turnId: 'om_x',
      started: false,
      restoredFromJournal: true,
      ...overrides,
    });
  it.each([
    ['started', { started: true }],
    ['rpcActive', { started: false, rpcActive: true }],
    ['cliQueuedAtMs', { cliQueuedAtMs: 1 }],
    ['submitConfirmedAtMs', { submitConfirmedAtMs: 1 }],
    ['submitVerificationStartedAtMs', { submitVerificationStartedAtMs: 1 }],
  ] as const)('retires a journal mark the dead process had already accepted via %s', (_label, overrides) => {
    expect(selectStaleRestoredJournalTurns([turn(overrides)]).map(t => t.turnId)).toEqual(['om_x']);
  });
  it.each([
    ['bare mark never reached the transcript', {}, 'retained'],
    ['started turn already has a final', { started: true, finalText: 'done' }, 'retained'],
    ['new-generation mark without journal provenance', { started: true, restoredFromJournal: undefined }, 'retained'],
  ] as const)('keeps a %s', (_label, overrides) => {
    expect(selectStaleRestoredJournalTurns([turn(overrides)])).toEqual([]);
  });
});

describe('preStartAttributionLeaseRemainingMs', () => {
  const pending = { turnId: 't', started: false } as any;
  const now = 10_000;

  it('returns the remaining confirmed-submit attribution window', () => {
    const turn = { ...pending, submitConfirmedAtMs: now - 3_000 };
    expect(preStartAttributionLeaseRemainingMs(turn, now))
      .toBe(STRUCTURED_SUBMIT_START_GRACE_MS - 3_000);
  });

  it('returns the remaining unconfirmed attribution window', () => {
    const turn = { ...pending, unconfirmedAttributionStartedAtMs: now - 1_000 };
    expect(preStartAttributionLeaseRemainingMs(turn, now))
      .toBe(STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS - 1_000);
  });

  it('returns undefined after the lease expired', () => {
    const turn = { ...pending, unconfirmedAttributionStartedAtMs: now - STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS - 1_000 };
    expect(preStartAttributionLeaseRemainingMs(turn, now)).toBeUndefined();
  });

  it('takes the later of the verification and attribution windows', () => {
    const turn = {
      ...pending,
      submitVerificationStartedAtMs: now - 1_000,
      submitConfirmedAtMs: now,
    };
    expect(preStartAttributionLeaseRemainingMs(turn, now))
      .toBe(STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS - 1_000);
  });

  it('does not report a lease for started, terminal or passed turns', () => {
    expect(preStartAttributionLeaseRemainingMs({ ...pending, started: true, submitConfirmedAtMs: now }, now)).toBeUndefined();
    expect(preStartAttributionLeaseRemainingMs({ ...pending, finalText: 'done', submitConfirmedAtMs: now }, now)).toBeUndefined();
    expect(preStartAttributionLeaseRemainingMs({ ...pending, passedBySuccessor: true, submitConfirmedAtMs: now }, now)).toBeUndefined();
  });
});

describe('CodexBridgeQueue native scheduled turns', () => {
  it('anchors created scheduled tasks to their originating Lark turn, synthesizes scheduled turns ahead of queued user marks, and retires anchors', () => {
    let now = 10_000;
    const anchored: Array<{ taskId: string; anchor: string | undefined }> = [];
    const retired: string[] = [];
    const localStarts: string[] = [];
    const queue = new CodexBridgeQueue(() => now, turn => localStarts.push(turn.turnId));
    queue.setScheduledTaskAnchorObserver(
      (taskId, anchor) => anchored.push({ taskId, anchor }),
      taskId => retired.push(taskId),
    );

    // 1) Lark turn creates a recurring scheduled task and finishes.
    queue.mark('om_topic_a', '每30分钟巡检一次', 10_000);
    queue.ingest([
      { uuid: 'u1', timestampMs: 10_001, kind: 'user', text: '每30分钟巡检一次' },
      { uuid: 'c1', timestampMs: 10_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-8486' },
      { uuid: 'f1', timestampMs: 10_005, kind: 'assistant_final', text: '已配置好定时任务。' },
    ]);
    expect(anchored).toEqual([{ taskId: 'cid/task-8486', anchor: 'om_topic_a' }]);
    expect(queue.scheduledTaskAnchor('cid/task-8486')).toBe('om_topic_a');
    expect(queue.scheduledTaskAnchorsSnapshot()).toEqual([{ taskId: 'cid/task-8486', turnId: 'om_topic_a' }]);
    expect(queue.drainEmittable().map(t => t.turnId)).toEqual(['om_topic_a']);

    // 2) Another Lark turn is queued (not started yet) when the scheduled task fires.
    //    The scheduled turn must synthesize ahead of the queued mark without consuming it.
    now = 20_000;
    queue.mark('om_topic_b', '等下帮我看看 PR', 20_000);
    queue.ingest([
      {
        uuid: 's1',
        timestampMs: 20_001,
        kind: 'scheduled_turn_start',
        text: '',
        scheduledTaskId: 'cid/task-8486',
        scheduledFireId: 'cid/task-8486@step-5',
      },
      { uuid: 'sf1', timestampMs: 20_010, kind: 'assistant_final', text: '【巡检 20:01】全区正常。' },
    ]);
    expect(localStarts).toEqual(['scheduled-cid/task-8486@step-5']);
    const drainedScheduled = queue.drainEmittable();
    expect(drainedScheduled).toHaveLength(1);
    expect(drainedScheduled[0]).toMatchObject({
      turnId: 'scheduled-cid/task-8486@step-5',
      isLocal: true,
      isScheduled: true,
      scheduledTaskId: 'cid/task-8486',
      replyAnchorTurnId: 'om_topic_a',
      finalText: '【巡检 20:01】全区正常。',
    });
    // The queued user turn remains untouched and ready for its own user record.
    expect(queue.peek().map(t => ({ id: t.turnId, started: t.started }))).toEqual([
      { id: 'om_topic_b', started: false },
    ]);

    // 3) Retiring the task clears its anchor and notifies the observer.
    queue.ingest([
      { uuid: 'r1', timestampMs: 30_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'cid/task-8486' },
    ]);
    expect(retired).toEqual(['cid/task-8486']);
    expect(queue.scheduledTaskAnchor('cid/task-8486')).toBeUndefined();
    expect(queue.scheduledTaskIds().size).toBe(0);
  });

  it('never borrows a Lark topic for local-created or absorbed pre-attach tasks, and never replays absorbed scheduled fires', () => {
    const queue = new CodexBridgeQueue(() => 50_000);
    queue.setLocalTurns(true, 50_000);

    // Pre-existing anchor restored from disk survives absorb() of historical creation.
    queue.restoreScheduledTaskAnchors(new Map([['cid/task-restored', 'om_restored']]));
    queue.absorb([
      { uuid: 'h1', timestampMs: 1_000, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-restored' },
      { uuid: 'h2', timestampMs: 1_001, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-preattach' },
      { uuid: 'h3', timestampMs: 1_002, kind: 'scheduled_turn_start', text: '', scheduledTaskId: 'cid/task-preattach', scheduledFireId: 'old-fire' },
      { uuid: 'h4', timestampMs: 1_003, kind: 'assistant_final', text: 'old report' },
    ]);
    expect(queue.drainEmittable()).toEqual([]);
    expect(queue.scheduledTaskAnchor('cid/task-restored')).toBe('om_restored');
    expect(queue.scheduledTaskIds().has('cid/task-preattach')).toBe(true);
    expect(queue.scheduledTaskAnchor('cid/task-preattach')).toBeUndefined();

    // A task created during a local terminal turn gets an explicit undefined anchor even after a Lark turn ran earlier.
    queue.mark('om_earlier', 'hello', 50_000);
    queue.ingest([
      { uuid: 'u1', timestampMs: 50_001, kind: 'user', text: 'hello' },
      { uuid: 'f1', timestampMs: 50_002, kind: 'assistant_final', text: 'hi' },
      { uuid: 'lu1', timestampMs: 50_010, kind: 'user', text: 'local terminal prompt' },
      { uuid: 'lc1', timestampMs: 50_011, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-local' },
      { uuid: 'lf1', timestampMs: 50_012, kind: 'assistant_final', text: 'local ok' },
    ]);
    expect(queue.scheduledTaskIds().has('cid/task-local')).toBe(true);
    expect(queue.scheduledTaskAnchor('cid/task-local')).toBeUndefined();
  });

  it('never splices an actively collecting explicit Lark turn on scheduled_turn_start and never erases a restored anchor with undefined', () => {
    const queue = new CodexBridgeQueue(() => 60_000);
    queue.restoreScheduledTaskAnchors(new Map([['cid/task-1', 'om_origin']]));

    // A replayed/path-upgraded scheduled_task_created with no active turn must not erase the restored anchor.
    queue.ingest([
      { uuid: 'c-replay', timestampMs: 60_001, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-1' },
    ]);
    expect(queue.scheduledTaskAnchor('cid/task-1')).toBe('om_origin');

    // An actively collecting explicit Lark turn must NOT be spliced/discarded by a scheduled_turn_start.
    queue.mark('om_active', '查下线上日志', 60_010);
    queue.ingest([
      { uuid: 'u-active', timestampMs: 60_011, kind: 'user', text: '查下线上日志' },
      { uuid: 's-interleave', timestampMs: 60_012, kind: 'scheduled_turn_start', text: '', scheduledTaskId: 'cid/task-1', scheduledFireId: 'fire-interleave' },
      { uuid: 'f-active', timestampMs: 60_020, kind: 'assistant_final', text: '线上日志正常。' },
    ]);
    const drained = queue.drainEmittable();
    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({
      turnId: 'om_active',
      finalText: '线上日志正常。',
    });
    expect(drained[0]?.isLocal).toBeUndefined();
  });

  it('P2-1: never borrows the previous Lark topic when a creation arrives with no owning collector', () => {
    const queue = new CodexBridgeQueue(() => 70_000);
    // Turn A ran and closed; the queue must not remember its turn as a fallback
    // anchor for a later creation whose OWN user record has not been ingested yet
    // (physically reordered Antigravity records).
    queue.mark('om_topic_a', 'A', 70_000);
    queue.ingest([
      { uuid: 'ua', timestampMs: 70_001, kind: 'user', text: 'A' },
      { uuid: 'fa', timestampMs: 70_002, kind: 'assistant_final', text: 'A done' },
    ]);
    expect(queue.drainEmittable().map(t => t.turnId)).toEqual(['om_topic_a']);

    queue.ingest([
      { uuid: 'c-b', timestampMs: 70_010, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-b' },
    ]);
    // Anchorless (undefined), never the stale om_topic_a.
    expect(queue.scheduledTaskAnchor('cid/task-b')).toBeUndefined();

    // A restored real anchor must still win and not be overwritten by an
    // anchorless re-creation.
    const restored = new CodexBridgeQueue(() => 70_000);
    restored.restoreScheduledTaskAnchors(new Map([['cid/task-r', 'om_real']]));
    restored.ingest([
      { uuid: 'c-r', timestampMs: 70_011, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-r' },
    ]);
    expect(restored.scheduledTaskAnchor('cid/task-r')).toBe('om_real');
  });

  it('P2-3/P2-5: absorb() reconciles both newly observed null anchors and historical retirements', () => {
    const queue = new CodexBridgeQueue(() => 80_000);
    const retired: string[] = [];
    const anchored: Array<{ taskId: string; anchor: string | undefined }> = [];
    queue.setScheduledTaskAnchorObserver(
      (taskId, anchor) => anchored.push({ taskId, anchor }),
      taskId => retired.push(taskId),
    );
    queue.restoreScheduledTaskAnchors(new Map([['cid/task-dead', 'om_topic']]));
    queue.absorb([
      { uuid: 'h-created', timestampMs: 1, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-dead' },
      { uuid: 'h-created-offline', timestampMs: 2, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-offline' },
      { uuid: 'h-retired', timestampMs: 3, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'cid/task-dead' },
    ]);
    expect(queue.scheduledTaskIds().has('cid/task-dead')).toBe(false);
    expect(retired).toEqual(['cid/task-dead']);
    expect(anchored).toEqual([{ taskId: 'cid/task-offline', anchor: undefined }]);

    // A retirement for an unknown id must not notify (no durable delete needed).
    queue.absorb([
      { uuid: 'h-retired2', timestampMs: 3, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'cid/unknown' },
    ]);
    expect(retired).toEqual(['cid/task-dead']);
  });

  it('exempts frontier-recovered scheduled_turn_start UUIDs from localLowerBoundMs while keeping unrecovered historical wakes blocked', () => {
    const queue = new CodexBridgeQueue(() => 100_000);
    queue.setLocalTurns(true, 100_000);
    queue.restoreScheduledTaskAnchors(new Map([['cid/task-1', 'om_origin']]));

    // Unrecovered pre-attach wake (>5s older than localLowerBoundMs) is still dropped.
    queue.ingest([
      { uuid: 'stale-wake', timestampMs: 40_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: 'cid/task-1', scheduledFireId: 'cid/task-1@step-1' },
      { uuid: 'stale-final', timestampMs: 40_100, kind: 'assistant_final', text: 'pre-adopt old report' },
    ]);
    expect(queue.drainEmittable()).toEqual([]);

    // Frontier-recovered detached wake (60s older than worker boot localLowerBoundMs) is accepted.
    queue.ingest([
      { uuid: 'detached-wake', timestampMs: 40_500, kind: 'scheduled_turn_start', text: '', scheduledTaskId: 'cid/task-1', scheduledFireId: 'cid/task-1@step-2' },
      { uuid: 'detached-final', timestampMs: 40_600, kind: 'assistant_final', text: 'detached report after long restart' },
    ], { recoveredScheduledTurnUuids: new Set(['detached-wake']) });
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: 'scheduled-cid/task-1@step-2',
      isScheduled: true,
      replyAnchorTurnId: 'om_origin',
      finalText: 'detached report after long restart',
    }]);
  });
});

describe('CodexBridgeQueue — Antigravity fold lineage', () => {
  const foldAbort = (uuid: string, successorUuid: string, timestampMs: number): CodexBridgeEvent => ({
    uuid, timestampMs, kind: 'turn_aborted', text: '',
    terminalErrorCode: 'antigravity_turn_superseded', antigravityFoldedTo: successorUuid,
  });

  it('propagates one queue-proven chain through consecutive superseded hosts', () => {
    const queue = new CodexBridgeQueue();
    queue.mark('om_a', 'request A', 100);
    queue.ingest([userEv('request A', 'user-a', 100)]);
    queue.ingest([foldAbort('abort-a', 'user-b', 110)]);

    queue.mark('om_b', 'request B', 200);
    queue.ingest([{ ...userEv('request B', 'user-b', 200), antigravityFoldedFrom: 'abort-a' }]);
    queue.ingest([foldAbort('abort-b', 'user-c', 210)]);

    queue.mark('om_c', 'request C', 300);
    queue.ingest([{ ...userEv('request C', 'user-c', 300), antigravityFoldedFrom: 'abort-b' }]);

    const turns = queue.peek();
    const rootChain = turns.find(turn => turn.turnId === 'om_a')?.antigravityFoldedChainId;
    expect(typeof rootChain).toBe('string');
    expect(turns.map(turn => ({
      turnId: turn.turnId,
      chainId: turn.antigravityFoldedChainId,
      from: turn.antigravityFoldedFrom,
    }))).toEqual([
      { turnId: 'om_a', chainId: rootChain, from: undefined },
      { turnId: 'om_b', chainId: rootChain, from: 'abort-a' },
      { turnId: 'om_c', chainId: rootChain, from: 'abort-b' },
    ]);
  });

  it('does not re-root a lineage after a missing or mismatched incoming link', () => {
    for (const mode of ['missing', 'mismatched'] as const) {
      const queue = new CodexBridgeQueue();
      queue.mark('om_a', 'request A', 100);
      queue.ingest([userEv('request A', 'user-a', 100)]);
      queue.ingest([foldAbort('abort-a', mode === 'mismatched' ? 'some-other-user' : 'user-b', 110)]);

      queue.mark('om_b', 'request B', 200);
      queue.ingest([{
        ...userEv('request B', 'user-b', 200),
        antigravityFoldedFrom: mode === 'missing' ? 'unknown-abort' : 'abort-a',
      }]);
      // The unresolved B must not mint a fresh root for its own successor C.
      queue.ingest([foldAbort('abort-b', 'user-c', 210)]);
      queue.mark('om_c', 'request C', 300);
      queue.ingest([{ ...userEv('request C', 'user-c', 300), antigravityFoldedFrom: 'abort-b' }]);

      expect(queue.peek().map(turn => ({
        turnId: turn.turnId, chainId: turn.antigravityFoldedChainId,
      }))).toEqual([
        { turnId: 'om_a', chainId: expect.any(String) },
        { turnId: 'om_b', chainId: undefined },
        { turnId: 'om_c', chainId: undefined },
      ]);
    }
  });
});
