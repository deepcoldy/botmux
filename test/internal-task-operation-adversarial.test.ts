import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs: string[] = [];
const a = { taskId: 'a', operationId: 'order:1:write', dependencies: [], producerId: 'worker', inputDigest: 'i', contractDigest: 'c' };
const b = { ...a, taskId: 'b', operationId: 'order:1:notify', dependencies: ['a'] };
let sequence = 0;
function fixture(tasks = [a]) {
  const dir = mkdtempSync(join(tmpdir(), 'internal-operation-review-')); dirs.push(dir);
  const store = new InternalTaskRuntimeStore(dir, 'main');
  store.transition({ kind: 'plan', parentTaskId: 'parent', planRevision: 1, eventId: 'plan', tasks });
  store.bindExecutionRoute('parent', 'a', 1, 1, { producerId: 'worker', chatId: 'group', rootId: 'root-a' });
  return { store, dir };
}
function report(store: InternalTaskRuntimeStore, taskId: string, attempt: number, outcome: 'completed' | 'failed', sideEffect: 'none' | 'confirmed' | 'unknown', output: unknown = null) {
  const seq = ++sequence;
  const envelope: InternalTaskEnvelope = { version: 1, eventId: `event-${seq}`, kind: 'RESULT', taskId, parentTaskId: 'parent', attempt, planRevision: 1, seq, sourceAppId: 'worker', targetAppId: 'main', executionChatId: 'group', executionRootId: `root-${taskId}`, payload: { outcome, sideEffect, output, evidence: ['execution-receipt'] } };
  expect(store.acceptReport(envelope, seq.toString(16).padStart(64, '0'))).toBe('processed');
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe('independent operation-ledger adversarial review', () => {
  it('retains both failed-none and completed-confirmed facts and blocks renamed execution', () => {
    const { store, dir } = fixture();
    report(store, 'a', 1, 'failed', 'none'); report(store, 'a', 1, 'completed', 'confirmed', 'written');
    const restored = new InternalTaskRuntimeStore(dir, 'main');
    expect(restored.executionFacts('parent')[0].facts.map(f => f.result.sideEffect)).toEqual(['none', 'confirmed']);
    restored.transition({ kind: 'plan', parentTaskId: 'parent', planRevision: 2, eventId: 'rename', tasks: [{ ...a, taskId: 'renamed', producerId: 'other' }] });
    expect(restored.pendingActions('parent').filter(x => x.kind === 'offer')).toEqual([]);
  });
  it('old-attempt identical none report cannot hide an unresolved current execution', () => {
    const { store } = fixture(); report(store, 'a', 1, 'failed', 'none');
    store.transition({ kind: 'retry', eventId: 'retry', parentTaskId: 'parent', planRevision: 1, taskId: 'a', attempt: 1 });
    store.bindExecutionRoute('parent', 'a', 1, 2, { producerId: 'worker', chatId: 'group', rootId: 'root-a' });
    expect(store.pendingActions('parent').some(x => x.kind === 'offer' && x.attempt === 2)).toBe(true);
    report(store, 'a', 1, 'failed', 'none');
    expect(store.pendingActions('parent').some(x => x.kind === 'offer' && x.attempt === 2)).toBe(true);
  });
  it('old-attempt none cannot unlock a renamed third execution while attempt two is unresolved', () => {
    const { store, dir } = fixture(); report(store, 'a', 1, 'failed', 'none');
    store.transition({ kind: 'retry', eventId: 'retry', parentTaskId: 'parent', planRevision: 1, taskId: 'a', attempt: 1 });
    report(store, 'a', 1, 'failed', 'none');
    const restored = new InternalTaskRuntimeStore(dir, 'main');
    restored.transition({ kind: 'plan', eventId: 'renamed', parentTaskId: 'parent', planRevision: 2, tasks: [{ ...a, taskId: 'third', producerId: 'other' }] });
    expect(restored.pendingActions('parent').filter(x => x.kind === 'offer')).toEqual([]);
    expect(restored.executionFacts('parent').some(e => e.taskId === 'third')).toBe(false);
  });
  it('late upstream conflict freezes already offered downstream and retains late downstream evidence', () => {
    const { store } = fixture([a, b]); report(store, 'a', 1, 'completed', 'none', 'data');
    store.bindExecutionRoute('parent', 'b', 1, 1, { producerId: 'worker', chatId: 'group', rootId: 'root-b' });
    expect(store.pendingActions('parent').some(x => x.kind === 'offer' && x.taskId === 'b')).toBe(true);
    report(store, 'a', 1, 'completed', 'confirmed', 'changed');
    expect(store.pendingActions('parent').some(x => x.kind === 'offer' && x.taskId === 'b')).toBe(false);
    expect(store.pendingActions('parent').some(x => x.kind === 'cancel' && x.taskId === 'b')).toBe(true);
    report(store, 'b', 1, 'failed', 'none');
    expect(store.executionFacts('parent').find(e => e.taskId === 'b')?.facts).toHaveLength(1);
    expect(store.snapshot('parent')?.tasks.b.result?.sideEffect).toBe('unknown');
  });
  it('cannot remove dependency and rename a frozen downstream operation to bypass upstream reconciliation', () => {
    const { store } = fixture([a, b]); report(store, 'a', 1, 'completed', 'none', 'data');
    store.bindExecutionRoute('parent', 'b', 1, 1, { producerId: 'worker', chatId: 'group', rootId: 'root-b' });
    report(store, 'a', 1, 'completed', 'confirmed', 'changed'); report(store, 'b', 1, 'failed', 'none');
    store.transition({ kind: 'plan', eventId: 'rename-downstream', parentTaskId: 'parent', planRevision: 2, tasks: [{ ...b, taskId: 'renamed-b', producerId: 'other', dependencies: [] }] });
    expect(store.pendingActions('parent').filter(x => x.kind === 'offer')).toEqual([]);
  });
  it('treats a reserved __proto__ operation id as an own ledger key without losing the record or crashing', () => {
    const { store, dir } = fixture([{ ...a, operationId: '__proto__' }]);
    const envelope: InternalTaskEnvelope = { version: 1, eventId: 'proto-1', kind: 'RESULT', taskId: 'a', parentTaskId: 'parent', attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'worker', targetAppId: 'main', executionChatId: 'group', executionRootId: 'root-a', payload: { outcome: 'completed', evidence: ['execution-receipt'], output: 'written', sideEffect: 'confirmed' } };
    const fp = 'a'.repeat(64);
    expect(store.acceptReport(envelope, fp)).toBe('processed');
    const restored = new InternalTaskRuntimeStore(dir, 'main');
    const facts = restored.executionFacts('parent');
    expect(facts).toHaveLength(1);
    expect(facts[0]!.operationId).toBe('__proto__');
    expect(facts[0]!.facts).toHaveLength(1);
    // The ledger survives reload and the same fingerprint is recognized as a duplicate.
    expect(restored.acceptReport(envelope, fp)).toBe('duplicate');
  });
});
