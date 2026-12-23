import { describe, expect, it } from 'vitest';
import { createInternalTaskState, transitionInternalTask, type InternalTaskEvent, type TaskContract, type TaskResult } from '../src/core/internal-task-state.js';
const contract = (taskId: string, dependencies: string[] = []): TaskContract => ({ taskId, operationId: `op:${taskId}`, dependencies, inputDigest: 'input', contractDigest: 'contract', producerId: 'worker', });
const result: TaskResult = { evidence: ['artifact'], output: { answer: 42 }, sideEffect: 'none' };
function harness() {
  let state = createInternalTaskState('parent'); let seq = 0;
  return {
    get state() { return state; },
    reload() { state = JSON.parse(JSON.stringify(state)); },
    send(event: Omit<InternalTaskEvent, 'parentTaskId' | 'eventId'> & Record<string, unknown>) {
      const transition = transitionInternalTask(state, { parentTaskId: 'parent', eventId: `e${++seq}`, ...event } as InternalTaskEvent);
      state = transition.state; return transition.actions;
    },
  };
}
describe('internal task pure state transitions', () => {
  it('advances declared dependencies without parent wake; joins once after restart', () => {
    const h = harness();
    expect(h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b'), contract('c', ['a', 'b'])] }).map(a => a.taskId)).toEqual(['a', 'b']);
    h.send({ kind: 'park', planRevision: 1 });
    expect(h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result })).toEqual([]);
    h.reload();
    expect(h.send({ kind: 'result', planRevision: 1, taskId: 'b', attempt: 1, result }).map(a => a.kind)).toEqual(['offer']);
    expect(h.send({ kind: 'result', planRevision: 1, taskId: 'c', attempt: 1, result }).map(a => a.kind)).toEqual(['wake_review']);
    h.reload();
    expect(h.send({ kind: 'result', planRevision: 1, taskId: 'c', attempt: 1, result })).toEqual([]);
  });
  it('handles result before park without a lost wake', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    expect(h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result })).toEqual([]);
    h.reload();
    expect(h.send({ kind: 'park', planRevision: 1 }).map(a => a.kind)).toEqual(['wake_review']);
    expect(h.send({ kind: 'park', planRevision: 1 })).toEqual([]);
  });
  it('retains cancel-before-offer tombstones and rejects delayed starts and results', () => {
    const h = harness(); h.send({ kind: 'cancel', planRevision: 1, taskId: 'a' }); h.reload();
    expect(h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] })).toEqual([]);
    h.send({ kind: 'started', planRevision: 1, taskId: 'a', attempt: 1 });
    h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
    expect(h.state.tasks.a.status).toBe('cancelled');
    const p = harness(); p.send({ kind: 'cancel', planRevision: 1 });
    expect(p.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] })).toEqual([]);
    expect(p.state.phase).toBe('cancelled');
  });
  it('ignores old attempts and never blindly retries unknown side effects', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    h.send({ kind: 'failed', planRevision: 1, taskId: 'a', attempt: 1, result });
    expect(h.send({ kind: 'retry', planRevision: 1, taskId: 'a', attempt: 1 })[0].attempt).toBe(2);
    h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
    expect(h.state.tasks.a.status).toBe('offered');
    h.send({ kind: 'failed', planRevision: 1, taskId: 'a', attempt: 2, result: { ...result, sideEffect: 'unknown' } });
    expect(h.send({ kind: 'retry', planRevision: 1, taskId: 'a', attempt: 2 })).toEqual([]);
    expect(h.state.tasks.a.attempt).toBe(2);
  });
  it('permits a new review wake after an explicit safe retry, not duplicate parks', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    h.send({ kind: 'park', planRevision: 1 });
    const first = h.send({ kind: 'failed', planRevision: 1, taskId: 'a', attempt: 1, result });
    expect(first[0].kind).toBe('wake_review');
    h.send({ kind: 'retry', planRevision: 1, taskId: 'a', attempt: 1 });
    h.send({ kind: 'park', planRevision: 1 });
    const second = h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 2, result });
    expect(second[0].kind).toBe('wake_review');
    expect(second[0].id).not.toBe(first[0].id);
  });
  it('invalidates changed plans; reuse requires explicit matching provenance', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
    const original = structuredClone(h.state);
    expect(() => h.send({ kind: 'plan', planRevision: 2, tasks: [{ ...contract('a'), inputDigest: 'changed' }], reuse: [{ taskId: 'a', fromRevision: 1, fromAttempt: 1 }] })).toThrow('Unverified');
    expect(h.state).toEqual(original);
    expect(h.send({ kind: 'plan', planRevision: 2, tasks: [contract('a')], reuse: [{ taskId: 'a', fromRevision: 1, fromAttempt: 1 }] })).toEqual([]);
    expect(h.state.tasks.a.result).toEqual(result);
    expect(h.send({ kind: 'plan', planRevision: 3, tasks: [contract('a')] })).toEqual([]);
    h.send({ kind: 'result', planRevision: 2, taskId: 'a', attempt: 1, result });
    expect(h.state.tasks.a.status).toBe('completed');
    expect(h.state.tasks.a.executionRevision).toBe(1);
  });
  it('replay preserves state and wrong parent cannot mutate it', () => {
    const state = createInternalTaskState('parent');
    const event: InternalTaskEvent = { kind: 'plan', parentTaskId: 'parent', eventId: 'e', planRevision: 1, tasks: [contract('a')] };
    const first = transitionInternalTask(state, event);
    expect(state.planRevision).toBe(0);
    expect(transitionInternalTask(first.state, event)).toEqual({ state: first.state, actions: [] });
    expect(transitionInternalTask(first.state, { ...event, parentTaskId: 'other', eventId: 'x' }).state).toBe(first.state);
  });
  it('rejects cyclic and missing dependencies atomically', () => {
    const h = harness();
    expect(() => h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a', ['b'])] })).toThrow('Missing');
    expect(() => h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a', ['b']), contract('b', ['a'])] })).toThrow('Cyclic');
    expect(h.state.version).toBe(0);
  });
});

describe('plan revision execution and dependency identity regressions', () => {
  it('preserves independent running task B and accepts its original execution revision', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b')] });
    h.send({ kind: 'started', planRevision: 1, taskId: 'b', attempt: 1 });
    const actions = h.send({ kind: 'plan', planRevision: 2, tasks: [{ ...contract('a'), inputDigest: 'new' }, contract('b')] });
    expect(actions.some(a => a.kind === 'cancel' && a.taskId === 'b')).toBe(false);
    expect(h.state.tasks.b.status).toBe('running');
    h.send({ kind: 'result', planRevision: 1, taskId: 'b', attempt: 1, result });
    expect(h.state.tasks.b.status).toBe('completed');
  });
  it('rejects result reuse when dependency changes despite unchanged input/contract digests', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('c'), contract('b', ['a'])] });
    for (const taskId of ['a', 'c', 'b']) h.send({ kind: 'result', planRevision: 1, taskId, attempt: 1, result });
    expect(() => h.send({ kind: 'plan', planRevision: 2, tasks: [contract('a'), contract('c'), contract('b', ['c'])], reuse: ['a', 'c', 'b'].map(taskId => ({ taskId, fromRevision: 1, fromAttempt: 1 })) })).toThrow();
  });
  it('rejects unknown domain events instead of treating them as failed results', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    expect(() => h.send({ kind: 'TYPO', planRevision: 1, taskId: 'a', attempt: 1 })).toThrow();
  });
});


describe('dependency invalidation and reconciliation', () => {
  it('cancels changed dependency closure but preserves an independent branch', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b', ['a']), contract('c', ['b']), contract('d')] });
    h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
    h.send({ kind: 'started', planRevision: 1, taskId: 'b', attempt: 1 });
    h.send({ kind: 'started', planRevision: 1, taskId: 'd', attempt: 1 });
    const actions = h.send({ kind: 'plan', planRevision: 2, tasks: [{ ...contract('a'), inputDigest: 'changed' }, contract('b', ['a']), contract('c', ['b']), contract('d')] });
    expect(actions.filter(a => a.kind === 'cancel').map(a => a.taskId)).toEqual(['b']);
    expect(h.state.tasks.d.executionRevision).toBe(1);
    expect(h.state.tasks.d.status).toBe('running');
    expect(h.state.tasks.b.status).toBe('failed');
    expect(h.state.tasks.c.status).toBe('failed');
  });
  it('requires actual preserved dependency result identity for reuse', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b', ['a'])] });
    for (const taskId of ['a', 'b']) h.send({ kind: 'result', planRevision: 1, taskId, attempt: 1, result });
    expect(h.state.tasks.b.dependencyResults.a).toBe(h.state.tasks.a.resultIdentity);
    expect(() => h.send({ kind: 'plan', planRevision: 2, tasks: [{ ...contract('a'), inputDigest: 'changed' }, contract('b', ['a'])], reuse: [{ taskId: 'b', fromRevision: 1, fromAttempt: 1 }] })).toThrow('Unverified');
    h.send({ kind: 'plan', planRevision: 2, tasks: [contract('a'), contract('b', ['a'])], reuse: ['a', 'b'].map(taskId => ({ taskId, fromRevision: 1, fromAttempt: 1 })) });
    expect(h.state.tasks.b.status).toBe('completed');
  });
  it('freezes operation and dependents and cannot clear reconciliation by renaming task', () => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b', ['a'])] });
    h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
    const actions = h.send({ kind: 'reconcile', planRevision: 1, operationId: 'op:a', reason: 'conflicting late write receipt' });
    expect(actions.some(a => a.kind === 'cancel' && a.taskId === 'b')).toBe(true);
    expect(h.state.tasks.a.result?.sideEffect).toBe('unknown');
    expect(h.state.tasks.b.status).toBe('failed');
    h.reload();
    expect(h.send({ kind: 'plan', planRevision: 2, tasks: [{ ...contract('renamed'), operationId: 'op:a', producerId: 'other' }] }).some(a => a.kind === 'offer')).toBe(false);
    expect(h.state.tasks.renamed.result?.sideEffect).toBe('unknown');
  });
  it.each([
    { kind: 'result', result: { ...result, evidence: [] } },
    { kind: 'failed', result: { ...result, evidence: [] } },
    { kind: 'result', result: { ...result, sideEffect: { toString: () => 'none' } } },
    { kind: 'result', result: { ...result, evidence: [1] } },
    { kind: 'started', attempt: 0 },
  ])('rejects malformed/unsupported result proof %#', malformed => {
    const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    const before = structuredClone(h.state);
    expect(() => h.send({ planRevision: 1, taskId: 'a', attempt: 1, ...malformed })).toThrow();
    expect(h.state).toEqual(before);
  });
});


it('preserves an unchanged completed dependency and its running dependent without explicit reuse', () => {
  const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b', ['a']), contract('c')] });
  h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
  h.send({ kind: 'started', planRevision: 1, taskId: 'b', attempt: 1 });
  const identity = h.state.tasks.a.resultIdentity;
  const actions = h.send({ kind: 'plan', planRevision: 2, tasks: [contract('a'), contract('b', ['a']), { ...contract('c'), inputDigest: 'changed' }] });
  expect(actions.some(a => a.kind === 'cancel' && (a.taskId === 'a' || a.taskId === 'b'))).toBe(false);
  expect(h.state.tasks.a.resultIdentity).toBe(identity);
  expect(h.state.tasks.a.executionRevision).toBe(1);
  expect(h.state.tasks.b.status).toBe('running');
  expect(h.state.tasks.b.dependencyResults.a).toBe(identity);
});


it('persists reconciliation for downstream operations and never clears it on late none', () => {
  const h = harness(); h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b', ['a'])] });
  h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
  h.send({ kind: 'reconcile', planRevision: 1, operationId: 'op:a', reason: 'contradicting receipt' });
  expect(h.state.reconciledOperations).toEqual(['op:a', 'op:b']);
  const barriers = [...h.state.replayBarriers];
  h.send({ kind: 'failed', planRevision: 1, taskId: 'b', attempt: 1, result });
  h.send({ kind: 'retry', planRevision: 1, taskId: 'b', attempt: 1 });
  expect(h.state.tasks.b.result?.sideEffect).toBe('unknown');
  expect(h.state.replayBarriers).toEqual(barriers);
  h.reload();
  const actions = h.send({ kind: 'plan', planRevision: 2, tasks: [{ ...contract('renamed-b'), operationId: 'op:b' }] });
  expect(actions.some(action => action.kind === 'offer')).toBe(false);
  expect(h.state.tasks['renamed-b'].result?.sideEffect).toBe('unknown');
});

describe('plan revisions preserve durable terminal outcomes', () => {
  it('keeps a failed side-effect-free task failed across an unchanged higher revision until explicit retry', () => {
    const h = harness();
    h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    h.send({ kind: 'failed', planRevision: 1, taskId: 'a', attempt: 1, result });
    expect(h.state.tasks.a.status).toBe('failed');
    const r2 = h.send({ kind: 'plan', planRevision: 2, tasks: [contract('a')] });
    expect(h.state.tasks.a.status).toBe('failed');
    expect(h.state.tasks.a.executionRevision).toBe(1);
    expect(r2.some(action => action.kind === 'offer' && action.taskId === 'a')).toBe(false);
    // Explicit retry is still the only safe resume path and remains honoured.
    const retry = h.send({ kind: 'retry', planRevision: 1, taskId: 'a', attempt: 1 });
    expect(h.state.tasks.a.attempt).toBe(2);
    expect(['pending', 'offered']).toContain(h.state.tasks.a.status);
    expect(retry.some(action => action.kind === 'offer' && action.taskId === 'a')).toBe(true);
  });

  it('does not resurrect a pre-offer cancelled dependency-blocked task on an unchanged revision', () => {
    const h = harness();
    h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a'), contract('b', ['a'])] });
    expect(h.state.tasks.b.status).toBe('pending');
    h.send({ kind: 'cancel', planRevision: 1, taskId: 'b' });
    expect(h.state.tasks.b.status).toBe('cancelled');
    // Upstream completes later; the offer loop must not revive the cancelled task.
    h.send({ kind: 'result', planRevision: 1, taskId: 'a', attempt: 1, result });
    expect(h.state.tasks.b.status).toBe('cancelled');
    // An unrelated higher revision with identical contracts must keep it cancelled.
    const r2 = h.send({ kind: 'plan', planRevision: 2, tasks: [contract('a'), contract('b', ['a'])] });
    expect(h.state.tasks.b.status).toBe('cancelled');
    expect(r2.some(action => action.kind === 'offer' && action.taskId === 'b')).toBe(false);
  });

  it('still replans a terminal task when its contract changes', () => {
    const h = harness();
    h.send({ kind: 'plan', planRevision: 1, tasks: [contract('a')] });
    h.send({ kind: 'failed', planRevision: 1, taskId: 'a', attempt: 1, result });
    const changed = { ...contract('a'), inputDigest: 'new-input' };
    const r2 = h.send({ kind: 'plan', planRevision: 2, tasks: [changed] });
    // A changed contract is a new planning intent; it is rebuilt (and offered).
    expect(h.state.tasks.a.executionRevision).toBe(2);
    expect(r2.some(action => action.kind === 'offer' && action.taskId === 'a')).toBe(true);
  });
});
