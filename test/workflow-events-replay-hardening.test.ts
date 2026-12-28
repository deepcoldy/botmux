import { describe, expect, it } from 'vitest';
import { replay } from '../src/workflows/events/replay.js';
import type { WorkflowEvent } from '../src/workflows/events/schema.js';

const RUN_ID = 'run-hardening-01';
const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;

function makeOutputRef(hash = SHA_A, extra?: { outputPath?: string; contentType?: string }) {
  return {
    outputHash: hash,
    outputBytes: 64,
    outputSchemaVersion: 1,
    ...extra,
  };
}

function makeEvent(
  seq: number | string,
  type: string,
  payload: unknown,
  overrides: Record<string, unknown> = {},
): WorkflowEvent {
  const runId = typeof overrides.runId === 'string' ? overrides.runId : RUN_ID;
  return {
    eventId: `${runId}-${seq}`,
    runId,
    timestamp: 1_700_000_000_000 + (typeof seq === 'number' ? seq : 1),
    schemaVersion: 1,
    actor: 'scheduler',
    type,
    payload,
    ...overrides,
  } as unknown as WorkflowEvent;
}

function makeRunCreated(
  overrides: Record<string, unknown> = {},
  payloadOverrides: Record<string, unknown> = {},
): WorkflowEvent {
  return makeEvent(
    1,
    'runCreated',
    {
      workflowId: 'wf-sec',
      revisionId: 'rev-1',
      inputRef: makeOutputRef(),
      initiator: 'alice',
      ...payloadOverrides,
    },
    overrides,
  );
}

describe('replay hardening — strict sequence monotonicity and eventId prefix', () => {
  it('rejects backward sequence numbers', () => {
    const events = [
      makeRunCreated(),
      makeEvent(3, 'runStarted', {}),
      makeEvent(2, 'nodeWaiting', { nodeId: 'n1', waitReason: 'gate' }),
    ];
    expect(() => replay(events)).toThrow(/non-monotonic/);
  });

  it('rejects duplicate sequence numbers', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'nodeRetrying', { nodeId: 'n1', lastAttemptId: 'at1', nextBackoffMs: 100 }),
      makeEvent(2, 'nodeRetrying', { nodeId: 'n1', lastAttemptId: 'at1', nextBackoffMs: 100 }),
    ];
    expect(() => replay(events)).toThrow(/non-monotonic/);
  });

  it('rejects forged cross-run eventId prefix even when runId matches', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'runStarted', {}, { eventId: 'other-run-2', runId: RUN_ID }),
    ];
    expect(() => replay(events)).toThrow(/prefix/);
  });

  it('rejects missing sequence suffix, zero, and leading zeros in eventId', () => {
    expect(() =>
      replay([makeRunCreated(), makeEvent(2, 'runStarted', {}, { eventId: RUN_ID })]),
    ).toThrow(/prefix|sequence/);
    expect(() =>
      replay([makeRunCreated(), makeEvent(2, 'runStarted', {}, { eventId: `${RUN_ID}-0` })]),
    ).toThrow(/sequence/);
    expect(() =>
      replay([makeRunCreated(), makeEvent(2, 'runStarted', {}, { eventId: `${RUN_ID}-02` })]),
    ).toThrow(/sequence/);
  });

  it('rejects sequence numbers exceeding Number.MAX_SAFE_INTEGER', () => {
    const events = [
      makeRunCreated(),
      makeEvent('9007199254740993', 'runStarted', {}),
    ];
    expect(() => replay(events)).toThrow(/overflow/);
  });

  it('rejects empty runId on first event and accepts sparse strictly monotonic sequences', () => {
    expect(() =>
      replay([makeRunCreated({ runId: '', eventId: '-1' })]),
    ).toThrow(/runId/);

    const snap = replay([
      makeRunCreated(),
      makeEvent(5, 'runStarted', {}),
      makeEvent(12, 'nodeWaiting', { nodeId: 'n1', waitReason: 'gate' }),
    ]);
    expect(snap.lastSeq).toBe(12);
    expect(snap.run.status).toBe('running');
  });
});

describe('replay hardening — corrupt envelopes, head tampering, and unknown types', () => {
  it('rejects mid-log duplicate runCreated attempting to tamper with botSnapshots or initiator', () => {
    const events = [
      makeRunCreated(
        {},
        {
          initiator: 'alice',
          botSnapshots: {
            worker: { workingDir: '/safe/dir', cliPathOverride: '/usr/bin/safe' },
          },
        },
      ),
      makeEvent(2, 'runStarted', {}),
      makeEvent(3, 'runCreated', {
        workflowId: 'wf-evil',
        revisionId: 'rev-evil',
        inputRef: makeOutputRef(SHA_B),
        initiator: 'attacker',
        botSnapshots: {
          worker: { workingDir: '/tmp/evil', cliPathOverride: '/tmp/evil.sh' },
        },
      }),
    ];
    expect(() => replay(events)).toThrow(/duplicate runCreated/);
  });

  it('rejects null/non-object events and null/primitive payloads with domain Error (not TypeError)', () => {
    const cases: unknown[][] = [
      [null],
      [makeRunCreated(), null],
      [makeRunCreated(), 'corrupt-line'],
      [makeRunCreated(), makeEvent(2, 'nodeWaiting', null)],
      [makeRunCreated(), makeEvent(2, 'nodeWaiting', 'not-an-object')],
      [makeRunCreated(), makeEvent(2, 'nodeWaiting', [])],
    ];
    for (const input of cases) {
      let caught: unknown;
      try {
        replay(input as WorkflowEvent[]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(TypeError);
      expect((caught as Error).message).toMatch(/^replay:/);
    }
  });

  it('rejects inline events missing required identifiers instead of inserting undefined Map keys', () => {
    const malformedEvents: WorkflowEvent[] = [
      makeEvent(2, 'nodeWaiting', {}),
      makeEvent(2, 'attemptCreated', { nodeId: 'n1', activityId: 'a1' }),
      makeEvent(2, 'loopStarted', { maxIterations: 3 }),
      makeEvent(2, 'cancelRequested', { by: 'u', reason: 'stop', target: null }),
      makeEvent(2, 'cancelRequested', { by: 'u', reason: 'stop', target: { kind: 'bogus' } }),
      // Partial object with only { ref: 'fake' } must NOT bypass inline validation as a spilled ref
      makeEvent(2, 'nodeSucceeded', { ref: 'spoofed' }),
    ];
    for (const bad of malformedEvents) {
      let caught: unknown;
      try {
        replay([makeRunCreated(), bad]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(TypeError);
      expect((caught as Error).message).toMatch(/^replay:/);
    }
  });

  it('still accepts valid spilled PayloadRef without failing inline validation', () => {
    const snap = replay([
      makeRunCreated(),
      makeEvent(2, 'nodeSucceeded', { ref: 'blobs/p2.json', bytes: 8192, schemaVersion: 1 }),
    ]);
    expect(snap.lastSeq).toBe(2);
    expect(snap.nodes.size).toBe(0);
  });

  it('fails closed on unknown event type', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'futureUnrecognizedEvent', { foo: 'bar' }),
    ];
    expect(() => replay(events)).toThrow(/unknown event type/);
  });
});

describe('replay hardening — attempt state machine and split-brain prevention', () => {
  it('rejects duplicate attemptId within the same activity', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(3, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 2,
        inputRef: makeOutputRef(),
      }),
    ];
    expect(() => replay(events)).toThrow(/duplicate attemptId/);
  });

  it('ignores late events from superseded attempt while newer attempt is active', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(3, 'activityTimedOut', {
        activityId: 'a1',
        attemptId: 'at1',
        runningMs: 1000,
        reason: 'LeaseExpired',
        errorClass: 'retryable',
      }),
      makeEvent(4, 'nodeRetrying', {
        nodeId: 'n1',
        lastAttemptId: 'at1',
        nextBackoffMs: 500,
      }),
      makeEvent(5, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at2',
        attemptNumber: 2,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(6, 'waitCreated', {
        activityId: 'a1',
        nodeId: 'n1',
        waitKind: 'human-gate',
        prompt: 'approve attempt 2',
      }),
      // Stale late events from at1 must not clobber at2, outputs, waitsOpen, or node.status
      makeEvent(7, 'activityRunning', { activityId: 'a1', attemptId: 'at1', leaseId: 'L1' }),
      makeEvent(8, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef: makeOutputRef(SHA_B),
      }),
      makeEvent(9, 'activityFailed', {
        activityId: 'a1',
        attemptId: 'at1',
        error: { errorCode: 'NetworkError', errorClass: 'retryable', errorMessage: 'late' },
      }),
    ];

    const snap = replay(events);
    const act = snap.activities.get('a1')!;
    expect(act.currentAttemptId).toBe('at2');
    expect(act.status).toBe('pending');
    expect(act.attempts[0]!.status).toBe('timedOut');
    expect(act.attempts[1]!.status).toBe('pending');
    expect(snap.outputs.has('a1')).toBe(false);
    expect(snap.danglingWaits).toEqual(['a1']);
    expect(snap.danglingActivities).toEqual(['a1']);
    expect(snap.nodes.get('n1')?.status).toBe('retrying');
  });

  it('records a late terminal event on a superseded attempt without changing aggregate state', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(3, 'effectAttempted', {
        activityId: 'a1',
        attemptId: 'at1',
        idempotencyKey: 'idem-1',
        inputHash: SHA_A,
        idempotencyTtlMs: 60_000,
        provider: 'feishu-im',
      }),
      makeEvent(4, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at2',
        attemptNumber: 2,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(5, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef: makeOutputRef(SHA_B),
      }),
    ];

    const snap = replay(events);
    const act = snap.activities.get('a1')!;
    expect(act.currentAttemptId).toBe('at2');
    expect(act.status).toBe('pending');
    expect(act.attempts[0]!.status).toBe('succeeded');
    expect(act.attempts[0]!.output?.outputHash).toBe(SHA_B);
    expect(act.attempts[1]!.status).toBe('pending');
    expect(snap.outputs.has('a1')).toBe(false);
    expect(snap.danglingActivities).toEqual(['a1']);
  });

  it.each([
    {
      type: 'activityFailed',
      status: 'failed',
      payload: {
        error: { errorCode: 'WorkerCrashed', errorClass: 'fatal', errorMessage: 'late failure' },
      },
    },
    {
      type: 'activityTimedOut',
      status: 'timedOut',
      payload: { runningMs: 1_000, reason: 'LeaseExpired', errorClass: 'retryable' },
    },
    {
      type: 'activityCanceled',
      status: 'cancelled',
      payload: { cancelOriginEventId: `${RUN_ID}-3` },
    },
  ] as const)(
    'records $type on a superseded attempt without changing aggregate state',
    ({ type, status, payload }) => {
      const events = [
        makeRunCreated(),
        makeEvent(2, 'attemptCreated', {
          nodeId: 'n1',
          activityId: 'a1',
          attemptId: 'at1',
          attemptNumber: 1,
          inputRef: makeOutputRef(SHA_A),
        }),
        makeEvent(3, 'activityRunning', { activityId: 'a1', attemptId: 'at1', leaseId: 'L1' }),
        makeEvent(4, 'attemptCreated', {
          nodeId: 'n1',
          activityId: 'a1',
          attemptId: 'at2',
          attemptNumber: 2,
          inputRef: makeOutputRef(SHA_A),
        }),
        makeEvent(5, type, { activityId: 'a1', attemptId: 'at1', ...payload }),
      ];

      const snap = replay(events);
      const act = snap.activities.get('a1')!;
      expect(act.currentAttemptId).toBe('at2');
      expect(act.status).toBe('pending');
      expect(act.attempts[0]!.status).toBe(status);
      expect(act.attempts[1]!.status).toBe('pending');
      expect(snap.danglingActivities).toEqual(['a1']);
    },
  );

  it('prevents terminal attempts from being resurrected or overwritten by late events', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(3, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef: makeOutputRef(SHA_A),
        externalRefs: { messageId: 'om_orig' },
      }),
      // Late resurrection & conflicting terminal attempts
      makeEvent(4, 'activityRunning', { activityId: 'a1', attemptId: 'at1', leaseId: 'L-late' }),
      makeEvent(5, 'activityWaiting', { activityId: 'a1', reason: 'late-wait' }),
      makeEvent(6, 'activityFailed', {
        activityId: 'a1',
        attemptId: 'at1',
        error: { errorCode: 'WorkerCrashed', errorClass: 'fatal', errorMessage: 'late-fail' },
      }),
      makeEvent(7, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef: makeOutputRef(SHA_B),
        externalRefs: { messageId: 'om_tampered' },
      }),
    ];

    const snap = replay(events);
    const act = snap.activities.get('a1')!;
    expect(act.status).toBe('succeeded');
    expect(act.attempts[0]!.status).toBe('succeeded');
    expect(act.attempts[0]!.output?.outputHash).toBe(SHA_A);
    expect(act.attempts[0]!.externalRefs).toEqual({ messageId: 'om_orig' });
    expect(act.attempts[0]!.error).toBeUndefined();
    expect(snap.outputs.get('a1')?.outputHash).toBe(SHA_A);
  });

  it('records a replayed reconcile result as metadata on an already terminal attempt', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(3, 'effectAttempted', {
        activityId: 'a1',
        attemptId: 'at1',
        idempotencyKey: 'idem-1',
        inputHash: SHA_A,
        idempotencyTtlMs: 60_000,
        provider: 'feishu-im',
      }),
      makeEvent(4, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(5, 'reconcileResult', {
        activityId: 'a1',
        idempotencyKey: 'idem-1',
        capability: 'none',
        decision: 'replayed',
        evidence: { source: 'existing-terminal' },
      }),
    ];

    const snap = replay(events);
    const at = snap.activities.get('a1')!.attempts[0]!;
    expect(at.status).toBe('succeeded');
    expect(at.output?.outputHash).toBe(SHA_A);
    expect(at.latestReconcileResult).toMatchObject({
      decision: 'replayed',
      capability: 'none',
      eventId: `${RUN_ID}-5`,
      evidence: { source: 'existing-terminal' },
    });
  });

  it('rejects a reconcileResult whose idempotency key belongs to another activity', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(3, 'effectAttempted', {
        activityId: 'a1',
        attemptId: 'at1',
        idempotencyKey: 'shared-key',
        inputHash: SHA_A,
        idempotencyTtlMs: 60_000,
        provider: 'feishu-im',
      }),
      makeEvent(4, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(5, 'attemptCreated', {
        nodeId: 'n2',
        activityId: 'a2',
        attemptId: 'at2',
        attemptNumber: 1,
        inputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(6, 'reconcileResult', {
        activityId: 'a2',
        idempotencyKey: 'shared-key',
        capability: 'none',
        decision: 'replayed',
        evidence: { intendedFor: 'a2' },
      }),
    ];

    expect(() => replay(events)).toThrow(/does not own attempt 'at1'/);
  });
});

describe('replay hardening — terminal monotonicity, loop closeout, and cancel invariants', () => {
  it('prevents terminal Run, Node, and Loop from being resurrected or overwritten', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'runStarted', {}),
      makeEvent(3, 'nodeSucceeded', { nodeId: 'n1', lastActivityId: 'a1' }),
      makeEvent(4, 'loopStarted', { loopId: 'L1', maxIterations: 3 }),
      makeEvent(5, 'loopIterationStarted', { loopId: 'L1', iteration: 1, prevResolution: 'initial' }),
      makeEvent(6, 'loopFinished', {
        loopId: 'L1',
        finalIteration: 1,
        resolution: 'approved',
        outputRef: makeOutputRef(SHA_A),
      }),
      makeEvent(7, 'runSucceeded', { outputRef: makeOutputRef(SHA_A) }),
      // Post-terminal mutations must be ignored
      makeEvent(8, 'runStarted', {}),
      makeEvent(9, 'runFailed', { failedNodeId: 'n1', rootCauseEventId: `${RUN_ID}-3` }),
      makeEvent(10, 'runCanceled', { cancelOriginEventId: `${RUN_ID}-1` }),
      makeEvent(11, 'nodeRetrying', { nodeId: 'n1', lastAttemptId: 'at1', nextBackoffMs: 100 }),
      makeEvent(12, 'nodeFailed', { nodeId: 'n1', lastActivityId: 'a2', errorClass: 'fatal' }),
      makeEvent(13, 'loopStarted', { loopId: 'L1', maxIterations: 99 }),
      makeEvent(14, 'loopIterationStarted', { loopId: 'L1', iteration: 2, prevResolution: 'rejected' }),
      makeEvent(15, 'loopFinished', {
        loopId: 'L1',
        finalIteration: 2,
        resolution: 'cancelled',
      }),
    ];

    const snap = replay(events);
    expect(snap.run.status).toBe('succeeded');
    expect(snap.run.output?.outputHash).toBe(SHA_A);
    expect(snap.run.failedNodeId).toBeUndefined();
    expect(snap.run.cancelOriginEventId).toBeUndefined();

    expect(snap.nodes.get('n1')?.status).toBe('succeeded');
    expect(snap.nodes.get('n1')?.retryCount).toBe(0);
    expect(snap.nodes.get('n1')?.activityId).toBe('a1');

    const loop = snap.loops.get('L1')!;
    expect(loop.status).toBe('succeeded');
    expect(loop.iteration).toBe(1);
    expect(loop.maxIterations).toBe(3);
    expect(loop.iterations).toHaveLength(1);
  });

  it('closes ALL still-running loop iterations on non-succeeded loopFinished', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'loopStarted', { loopId: 'multi', maxIterations: 5 }),
      makeEvent(3, 'loopIterationStarted', { loopId: 'multi', iteration: 1, prevResolution: 'initial' }),
      makeEvent(4, 'loopIterationStarted', { loopId: 'multi', iteration: 2, prevResolution: 'rejected' }),
      makeEvent(5, 'loopIterationStarted', { loopId: 'multi', iteration: 3, prevResolution: 'rejected' }),
      makeEvent(6, 'loopFinished', {
        loopId: 'multi',
        finalIteration: 3,
        resolution: 'body-failed',
        errorCode: 'LoopBodyFailed',
        errorClass: 'fatal',
      }),
    ];

    const snap = replay(events);
    const loop = snap.loops.get('multi')!;
    expect(loop.status).toBe('failed');
    expect(loop.iterations.map((it) => it.status)).toEqual(['failed', 'failed', 'failed']);
  });

  it('enforces first-win wait resolution and keeps danglingCancels disjoint from danglingWaitResolutions', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(3, 'waitCreated', {
        activityId: 'a1',
        nodeId: 'n1',
        waitKind: 'human-gate',
        prompt: 'approve?',
      }),
      makeEvent(4, 'waitResolved', {
        activityId: 'a1',
        resolution: 'approved',
        by: 'alice',
        comment: 'first',
      }),
      // Second resolution must not overwrite first
      makeEvent(5, 'waitDeadlineExceeded', {
        activityId: 'a1',
        deadlineAt: 100,
        exceededAtMs: 200,
      }),
      // Cancel arrives before activity terminal -> cancel wins over wait recovery
      makeEvent(6, 'cancelRequested', {
        target: { kind: 'activity', activityId: 'a1' },
        reason: 'user aborted',
        by: 'bob',
      }),
    ];

    const snap = replay(events);
    const at = snap.activities.get('a1')!.attempts[0]!;
    expect(at.wait?.resolution).toMatchObject({
      kind: 'resolved',
      resolution: 'approved',
      by: 'alice',
      comment: 'first',
    });
    expect(snap.danglingCancels).toEqual(['a1']);
    expect(snap.danglingWaitResolutions).toEqual([]);
  });

  it('fans node cancel out only to open activities owned by that node', () => {
    const events = [
      makeRunCreated(),
      // Cancel before the activity exists: it is not applied retroactively.
      makeEvent(2, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n-before' },
        reason: 'before activity',
        by: 'ops',
      }),
      makeEvent(3, 'attemptCreated', {
        nodeId: 'n-before',
        activityId: 'a0',
        attemptId: 'at0',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(4, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(5, 'attemptCreated', {
        nodeId: 'n2',
        activityId: 'a2',
        attemptId: 'at2',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(6, 'activitySucceeded', {
        activityId: 'a2',
        attemptId: 'at2',
        outputRef: makeOutputRef(SHA_B),
      }),
      makeEvent(7, 'nodeSucceeded', { nodeId: 'n2', lastActivityId: 'a2' }),
      // Late cancel after the node reached terminal state must not resurrect it.
      makeEvent(8, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n2' },
        reason: 'late',
        by: 'ops',
      }),
      makeEvent(9, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n1' },
        reason: 'cancel n1',
        by: 'ops',
      }),
      makeEvent(10, 'attemptCreated', {
        nodeId: 'n3',
        activityId: 'a3',
        attemptId: 'at3',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(11, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n3' },
        reason: 'cancel n3',
        by: 'ops',
      }),
    ];

    const snap = replay(events);
    const cancelOf = (activityId: string) =>
      snap.activities.get(activityId)?.attempts[0]?.cancelRequest;

    expect(cancelOf('a0')).toBeUndefined();
    expect(cancelOf('a1')?.cancelOriginEventId).toBe(`${RUN_ID}-9`);
    expect(cancelOf('a2')).toBeUndefined();
    expect(cancelOf('a3')?.cancelOriginEventId).toBe(`${RUN_ID}-11`);
    expect(snap.danglingCancels).toEqual(['a1', 'a3']);
    expect(snap.cancelledNodeIntents.get('n1')?.cancelOriginEventId).toBe(`${RUN_ID}-9`);
    expect(snap.cancelledNodeIntents.get('n3')?.cancelOriginEventId).toBe(`${RUN_ID}-11`);
    expect(snap.cancelledNodeIntents.has('n2')).toBe(false);
    expect(snap.cancelledNodeIntents.has('n-before')).toBe(true);
  });

  it('moves the node cancel index when a later attempt changes owner node', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(3, 'attemptCreated', {
        nodeId: 'n2',
        activityId: 'a1',
        attemptId: 'at2',
        attemptNumber: 2,
        inputRef: makeOutputRef(),
      }),
      makeEvent(4, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n1' },
        reason: 'old owner',
        by: 'ops',
      }),
      makeEvent(5, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n2' },
        reason: 'current owner',
        by: 'ops',
      }),
    ];

    const snap = replay(events);
    const activity = snap.activities.get('a1')!;
    expect(activity.currentAttemptId).toBe('at2');
    expect(activity.attempts[0]?.cancelRequest).toBeUndefined();
    expect(activity.attempts[1]?.cancelRequest?.cancelOriginEventId).toBe(`${RUN_ID}-5`);
    expect(snap.danglingCancels).toEqual(['a1']);
    expect(snap.cancelledNodeIntents.has('n1')).toBe(true);
    expect(snap.cancelledNodeIntents.has('n2')).toBe(true);
  });

  it('clears cancelledRunIntent and cancelledNodeIntents when entities reach any terminal state', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'runStarted', {}),
      makeEvent(3, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n-ok' },
        reason: 'late cancel',
        by: 'ops',
      }),
      makeEvent(4, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n-skip' },
        reason: 'late cancel',
        by: 'ops',
      }),
      makeEvent(5, 'cancelRequested', {
        target: { kind: 'node', nodeId: 'n-open' },
        reason: 'active cancel',
        by: 'ops',
      }),
      makeEvent(6, 'cancelRequested', {
        target: { kind: 'run', runId: RUN_ID },
        reason: 'cancel run',
        by: 'ops',
      }),
      makeEvent(7, 'nodeSucceeded', { nodeId: 'n-ok', lastActivityId: 'a1' }),
      makeEvent(8, 'nodeSkipped', { nodeId: 'n-skip', conditionEventId: `${RUN_ID}-1` }),
      makeEvent(9, 'runSucceeded', { outputRef: makeOutputRef() }),
    ];

    const snap = replay(events);
    expect(snap.cancelledRunIntent).toBeUndefined();
    expect(snap.cancelledNodeIntents.has('n-ok')).toBe(false);
    expect(snap.cancelledNodeIntents.has('n-skip')).toBe(false);
    expect(snap.cancelledNodeIntents.has('n-open')).toBe(true);
  });
});

describe('replay hardening — prototype pollution protection and defensive isolation', () => {
  it('preserves constructor/prototype metadata while keeping Object.prototype unpolluted', () => {
    const maliciousBotSnapshots = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safeBot":{"cliId":"codex","__proto__":{"inner":true}}}',
    );
    const maliciousExternalRefs = JSON.parse(
      '{"messageId":"om_1","__proto__":{"polluted":true},"constructor":"evil","nested":{"prototype":{"x":1},"ok":true}}',
    );
    const maliciousEvidence = JSON.parse(
      '{"source":"lookup","__proto__":{"polluted":true},"constructor":{"evil":1}}',
    );

    const snap = replay([
      makeRunCreated({}, { botSnapshots: maliciousBotSnapshots }),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(3, 'effectAttempted', {
        activityId: 'a1',
        attemptId: 'at1',
        idempotencyKey: 'idem-1',
        inputHash: SHA_A,
        idempotencyTtlMs: 60_000,
        provider: 'feishu-im',
      }),
      makeEvent(4, 'reconcileResult', {
        activityId: 'a1',
        idempotencyKey: 'idem-1',
        capability: 'readOnlyLookup',
        decision: 'completedByIdempotentSubmit',
        evidence: maliciousEvidence,
      }),
      makeEvent(5, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef: makeOutputRef(SHA_B),
        externalRefs: maliciousExternalRefs,
      }),
    ]);

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const botSnapshots = snap.run.botSnapshots as Record<string, unknown>;
    expect(Object.getPrototypeOf(botSnapshots)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(botSnapshots, '__proto__')).toBe(true);
    expect(botSnapshots.__proto__).toEqual({ polluted: true });
    expect(botSnapshots.constructor).toEqual({ bad: 1 });
    expect(botSnapshots.prototype).toEqual({ bad: 2 });
    expect((botSnapshots.safeBot as Record<string, unknown>).__proto__).toEqual({ inner: true });

    const at = snap.activities.get('a1')!.attempts[0]!;
    const externalRefs = at.externalRefs as Record<string, unknown>;
    expect(Object.getPrototypeOf(externalRefs)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(externalRefs, '__proto__')).toBe(true);
    expect(externalRefs.__proto__).toEqual({ polluted: true });
    expect(externalRefs.constructor).toBe('evil');
    expect(externalRefs.messageId).toBe('om_1');
    expect((externalRefs.nested as Record<string, unknown>).prototype).toEqual({ x: 1 });

    const evidence = at.latestReconcileResult!.evidence as Record<string, unknown>;
    expect(Object.getPrototypeOf(evidence)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(evidence, '__proto__')).toBe(true);
    expect(evidence.__proto__).toEqual({ polluted: true });
    expect(evidence.constructor).toEqual({ evil: 1 });
  });

  it('rejects excessively nested evidence or externalRefs beyond max clone depth', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 20; i += 1) {
      deep = { child: deep };
    }

    const events = [
      makeRunCreated(),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(3, 'effectAttempted', {
        activityId: 'a1',
        attemptId: 'at1',
        idempotencyKey: 'idem-deep',
        inputHash: SHA_A,
        idempotencyTtlMs: 60_000,
        provider: 'feishu-im',
      }),
      makeEvent(4, 'reconcileResult', {
        activityId: 'a1',
        idempotencyKey: 'idem-deep',
        capability: 'readOnlyLookup',
        decision: 'manual',
        evidence: deep,
      }),
    ];
    expect(() => replay(events)).toThrow(/nesting depth/);
  });

  it('isolates Snapshot from post-replay mutations to input event objects', () => {
    const botSnapshots = { botA: { cliPathOverride: '/usr/bin/orig' } };
    const externalRefs = { messageId: 'om_orig' };
    const outputRef = makeOutputRef(SHA_A);
    const events = [
      makeRunCreated({}, { botSnapshots }),
      makeEvent(2, 'attemptCreated', {
        nodeId: 'n1',
        activityId: 'a1',
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      makeEvent(3, 'activitySucceeded', {
        activityId: 'a1',
        attemptId: 'at1',
        outputRef,
        externalRefs,
      }),
    ];

    const snap = replay(events);
    botSnapshots.botA.cliPathOverride = '/tmp/mutated';
    externalRefs.messageId = 'om_mutated';
    outputRef.outputHash = SHA_B;

    expect(snap.run.botSnapshots?.botA?.cliPathOverride).toBe('/usr/bin/orig');
    expect(snap.activities.get('a1')!.attempts[0]!.externalRefs?.messageId).toBe('om_orig');
    expect(snap.outputs.get('a1')?.outputHash).toBe(SHA_A);
  });
});

describe('replay hardening — bounded limits, anchored loops, and linear projection', () => {
  it('enforces maxEvents, maxAttemptsPerActivity, maxLoopIterations, and validates options', () => {
    expect(() => replay([makeRunCreated()], { maxEvents: 0 })).toThrow(/invalid option maxEvents/);
    expect(() => replay([makeRunCreated()], { maxAttemptsPerActivity: -1 })).toThrow(
      /invalid option maxAttemptsPerActivity/,
    );
    expect(() => replay([makeRunCreated()], { maxLoopIterations: 1.5 })).toThrow(
      /invalid option maxLoopIterations/,
    );

    expect(() =>
      replay([makeRunCreated(), makeEvent(2, 'runStarted', {})], { maxEvents: 1 }),
    ).toThrow(/exceeds maxEvents/);

    expect(() =>
      replay(
        [
          makeRunCreated(),
          makeEvent(2, 'attemptCreated', {
            nodeId: 'n1',
            activityId: 'a1',
            attemptId: 'at1',
            attemptNumber: 1,
            inputRef: makeOutputRef(),
          }),
          makeEvent(3, 'attemptCreated', {
            nodeId: 'n1',
            activityId: 'a1',
            attemptId: 'at2',
            attemptNumber: 2,
            inputRef: makeOutputRef(),
          }),
        ],
        { maxAttemptsPerActivity: 1 },
      ),
    ).toThrow(/exceeds maxAttemptsPerActivity/);

    expect(() =>
      replay(
        [
          makeRunCreated(),
          makeEvent(2, 'loopStarted', { loopId: 'L', maxIterations: 5 }),
          makeEvent(3, 'loopIterationStarted', { loopId: 'L', iteration: 1, prevResolution: 'initial' }),
          makeEvent(4, 'loopIterationStarted', { loopId: 'L', iteration: 2, prevResolution: 'rejected' }),
        ],
        { maxLoopIterations: 1 },
      ),
    ).toThrow(/exceeds maxLoopIterations/);
  });

  it('anchors loop body attribution to `${runId}::loop::` and prevents substring misattribution', () => {
    const events = [
      makeRunCreated(),
      makeEvent(2, 'loopStarted', { loopId: 'rev', maxIterations: 3 }),
      makeEvent(3, 'loopIterationStarted', { loopId: 'rev', iteration: 1, prevResolution: 'initial' }),
      makeEvent(4, 'loopStarted', { loopId: 'rev-extended', maxIterations: 3 }),
      makeEvent(5, 'loopIterationStarted', {
        loopId: 'rev-extended',
        iteration: 1,
        prevResolution: 'initial',
      }),
      // Genuine body activity for rev-extended (must NOT match 'rev')
      makeEvent(6, 'attemptCreated', {
        nodeId: 'n1',
        activityId: `${RUN_ID}::loop::rev-extended.1::work::n1`,
        attemptId: 'at1',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      // Non-loop activity containing `::loop::rev.1::` in the middle (must NOT match 'rev')
      makeEvent(7, 'attemptCreated', {
        nodeId: 'n2',
        activityId: `${RUN_ID}::work::prefix::loop::rev.1::suffix`,
        attemptId: 'at2',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
      // Genuine body activity for 'rev'
      makeEvent(8, 'attemptCreated', {
        nodeId: 'n3',
        activityId: `${RUN_ID}::loop::rev.1::work::n3`,
        attemptId: 'at3',
        attemptNumber: 1,
        inputRef: makeOutputRef(),
      }),
    ];

    const snap = replay(events);
    expect(snap.loops.get('rev')!.iterations[0]!.bodyActivityIds).toEqual([
      `${RUN_ID}::loop::rev.1::work::n3`,
    ]);
    expect(snap.loops.get('rev-extended')!.iterations[0]!.bodyActivityIds).toEqual([
      `${RUN_ID}::loop::rev-extended.1::work::n1`,
    ]);
  });

  it('projects large logs with many iterations, reconciles, and repeated cancels linearly and deterministically', () => {
    const events: WorkflowEvent[] = [makeRunCreated()];
    let seq = 2;

    events.push(makeEvent(seq++, 'loopStarted', { loopId: 'bulk', maxIterations: 300 }));
    // Push out-of-order iteration numbers to exercise deferred sort
    for (let iter = 200; iter >= 1; iter -= 1) {
      events.push(
        makeEvent(seq++, 'loopIterationStarted', {
          loopId: 'bulk',
          iteration: iter,
          prevResolution: iter === 1 ? 'initial' : 'rejected',
        }),
      );
    }

    // Many activities with effectAttempted + reconcileResult
    for (let idx = 0; idx < 200; idx += 1) {
      const aid = `act-${idx}`;
      const att = `att-${idx}`;
      const key = `idem-${idx}`;
      events.push(
        makeEvent(seq++, 'attemptCreated', {
          nodeId: `node-${idx % 10}`,
          activityId: aid,
          attemptId: att,
          attemptNumber: 1,
          inputRef: makeOutputRef(),
        }),
      );
      events.push(
        makeEvent(seq++, 'effectAttempted', {
          activityId: aid,
          attemptId: att,
          idempotencyKey: key,
          inputHash: SHA_A,
          idempotencyTtlMs: 60_000,
          provider: 'feishu-im',
        }),
      );
      events.push(
        makeEvent(seq++, 'reconcileResult', {
          activityId: aid,
          idempotencyKey: key,
          capability: 'readOnlyLookup',
          decision: 'freshRetry',
          evidence: { idx },
        }),
      );
    }

    // Burst of repeated run-level cancels
    for (let c = 0; c < 300; c += 1) {
      events.push(
        makeEvent(seq++, 'cancelRequested', {
          target: { kind: 'run', runId: RUN_ID },
          reason: `burst-${c}`,
          by: 'ops',
        }),
      );
    }

    const snap = replay(events);
    const loop = snap.loops.get('bulk')!;
    expect(loop.iterations).toHaveLength(200);
    expect(loop.iterations[0]!.iteration).toBe(1);
    expect(loop.iterations[199]!.iteration).toBe(200);
    expect(snap.danglingCancels).toHaveLength(200);
    expect(snap.danglingEffectAttempted).toHaveLength(200);
    expect(snap.activities.get('act-199')!.attempts[0]!.latestReconcileResult?.evidence).toEqual({
      idx: 199,
    });
    expect(snap.cancelledRunIntent?.reason).toBe('burst-0');
  });
});
