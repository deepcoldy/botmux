import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { InternalTaskConsumer } from '../src/services/internal-task-consumer.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';

const dirs: string[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => { vi.useRealTimers(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const a = { taskId: 'a', operationId: 'op-a', dependencies: [], inputDigest: 'i', contractDigest: 'c', producerId: 'w' };
const b = { taskId: 'b', operationId: 'op-b', dependencies: [], inputDigest: 'i', contractDigest: 'c', producerId: 'w' };

function envelope(over: Partial<InternalTaskEnvelope> = {}): InternalTaskEnvelope {
  return { version: 1, eventId: 'E', kind: 'RESULT', taskId: 'a', parentTaskId: 'p', attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'w', targetAppId: 'main', executionChatId: 'g', executionRootId: 'root-a', payload: { outcome: 'completed', evidence: ['e1'], output: 'v1', sideEffect: 'none' }, ...over };
}

async function runVariant(mutate: (e: InternalTaskEnvelope) => InternalTaskEnvelope, originalKind: InternalTaskEnvelope['kind'] = 'RESULT') {
  const dir = mkdtempSync(join(tmpdir(), 'internal-conflict-variant-')); dirs.push(dir);
  const runtime = new InternalTaskRuntimeStore(dir, 'main');
  const inbox = new InternalTaskInboxStore(dir, 'main');
  runtime.transition({ kind: 'plan', parentTaskId: 'p', eventId: 'plan', planRevision: 1, tasks: [a, b] });
  runtime.bindExecutionRoute('p', 'a', 1, 1, { producerId: 'w', chatId: 'g', rootId: 'root-a' });
  runtime.bindExecutionRoute('p', 'b', 1, 1, { producerId: 'w', chatId: 'g', rootId: 'root-b' });

  const original = envelope({ kind: originalKind });
  inbox.accept(original, 'a'.repeat(64));
  const c1 = new InternalTaskConsumer({ getResources: () => ({ inbox, runtime }), baseDelayMs: 10 });
  c1.start(); await vi.advanceTimersByTimeAsync(50); c1.stop();

  const rewritten = mutate(envelope());
  const acceptOutcome = inbox.accept(rewritten, 'b'.repeat(64));
  expect(acceptOutcome).toBe('conflict');

  const c2 = new InternalTaskConsumer({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: new InternalTaskRuntimeStore(dir, 'main') }), baseDelayMs: 10 });
  c2.start(); await vi.advanceTimersByTimeAsync(200); c2.stop();

  const restored = new InternalTaskRuntimeStore(dir, 'main');
  return { restored, dir, inbox };
}

describe('conflict attribution always prefers immutable intake identity', () => {
  it('variant 1: replacement points at another registered execution B still reconciles original A', async () => {
    const { restored } = await runVariant(e => ({ ...e, taskId: 'b', executionRootId: 'root-b', payload: { outcome: 'completed', evidence: ['e2'], output: 'v2', sideEffect: 'confirmed' } }));
    const ops = restored.snapshot('p')?.reconciledOperations ?? [];
    expect(ops).toContain('op-a');
    // op-b must not be wrongly frozen by an event that belongs to op-a.
    expect(restored.executionFacts('p').find(x => x.taskId === 'a')?.facts).toHaveLength(2);
  });

  it('variant 2: rewritten parentTaskId is resolved via original parent', async () => {
    const { restored } = await runVariant(e => ({ ...e, parentTaskId: 'other-parent' }));
    expect(restored.snapshot('p')?.reconciledOperations).toContain('op-a');
  });

  it('variant 3: original event was PROGRESS with no RESULT fact and identity rewritten', async () => {
    const { restored } = await runVariant(e => ({ ...e, taskId: 'missing', payload: { outcome: 'completed', evidence: ['e2'], output: 'v2', sideEffect: 'confirmed' } }), 'PROGRESS');
    expect(restored.snapshot('p')?.reconciledOperations).toContain('op-a');
  });

  it('variant 4: rewritten executionRootId passes via original route identity', async () => {
    const { restored } = await runVariant(e => ({ ...e, executionRootId: 'other-root', payload: { outcome: 'completed', evidence: ['e2'], output: 'v2', sideEffect: 'confirmed' } }));
    expect(restored.snapshot('p')?.reconciledOperations).toContain('op-a');
  });

  it('out-of-order: conflict RESULT before an uncommitted original PROGRESS still forces reconciliation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'internal-conflict-order-')); dirs.push(dir);
    const runtime = new InternalTaskRuntimeStore(dir, 'main');
    const inbox = new InternalTaskInboxStore(dir, 'main');
    runtime.transition({ kind: 'plan', parentTaskId: 'p', eventId: 'plan', planRevision: 1, tasks: [a] });
    runtime.bindExecutionRoute('p', 'a', 1, 1, { producerId: 'w', chatId: 'g', rootId: 'root-a' });

    // Original PROGRESS never committed (pre-commit failure) and backs off.
    const progress: InternalTaskEnvelope = { version: 1, eventId: 'E', kind: 'PROGRESS', taskId: 'a', parentTaskId: 'p', attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'w', targetAppId: 'main', executionChatId: 'g', executionRootId: 'root-a', payload: {} };
    inbox.accept(progress, 'a'.repeat(64));
    const progressClaim = inbox.claimDue(Date.now(), 10, 8)[0]!;
    inbox.settle(progressClaim, 'retryable', Date.now() + 3_600_000, 'retryable');

    // Conflict RESULT for the same event id arrives and is processed first.
    const conflict: InternalTaskEnvelope = { ...progress, kind: 'RESULT', payload: { outcome: 'completed', evidence: ['e2'], output: 'v2', sideEffect: 'confirmed' } };
    expect(inbox.accept(conflict, 'b'.repeat(64))).toBe('conflict');

    const consumer = new InternalTaskConsumer({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: new InternalTaskRuntimeStore(dir, 'main') }), baseDelayMs: 10 });
    consumer.start(); await vi.advanceTimersByTimeAsync(200); consumer.stop();

    const restored = new InternalTaskRuntimeStore(dir, 'main');
    expect(restored.snapshot('p')?.reconciledOperations).toContain('op-a');
    // The conflict fact is recorded exactly once on the original execution.
    expect(restored.executionFacts('p').find(e => e.taskId === 'a')?.facts.filter(f => f.fingerprint === 'b'.repeat(64))).toHaveLength(1);

    // Read-only recovery after a lost settlement finds the committed fact and
    // does not require another mutating acceptReport.
    const claim = inbox.claimDue(Date.now(), 10, 1)[0];
    // The conflict row is already quarantined/settled; directly verify recovery
    // evidence against the store.
    const freshRuntime = new InternalTaskRuntimeStore(dir, 'main');
    expect(freshRuntime.hasProcessedReport(conflict, 'b'.repeat(64), { originalEventKey: JSON.stringify(['main', 'w', 'E']), originalIdentity: { parentTaskId: 'p', taskId: 'a', planRevision: 1, attempt: 1, sourceAppId: 'w', chatId: 'g', rootId: 'root-a' } })).toBe(true);
    expect(claim).toBeUndefined();
  });

  it('parent-rewritten conflict row is revived by the original parent ready and reconciles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'internal-conflict-parent-')); dirs.push(dir);
    const runtime = new InternalTaskRuntimeStore(dir, 'main');
    const inbox = new InternalTaskInboxStore(dir, 'main');
    runtime.transition({ kind: 'plan', parentTaskId: 'p', eventId: 'plan', planRevision: 1, tasks: [a] });
    // Route deliberately not bound yet: both reports park.
    const original: InternalTaskEnvelope = envelope({});
    inbox.accept(original, 'a'.repeat(64));
    const rewrittenParent: InternalTaskEnvelope = envelope({ parentTaskId: 'Q' });
    expect(inbox.accept(rewrittenParent, 'b'.repeat(64))).toBe('conflict');

    const parked = new InternalTaskConsumer({ getResources: () => ({ inbox, runtime }), baseDelayMs: 10, maxAttempts: 1 });
    parked.start(); await vi.advanceTimersByTimeAsync(100); parked.stop();
    expect(inbox.receipt(original)).toMatchObject({ status: 'suspended' });

    // Bind the ORIGINAL parent route, bumping its ready epoch, then restart.
    runtime.bindExecutionRoute('p', 'a', 1, 1, { producerId: 'w', chatId: 'g', rootId: 'root-a' });
    const resumed = new InternalTaskConsumer({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: new InternalTaskRuntimeStore(dir, 'main') }), baseDelayMs: 10 });
    resumed.start(); await vi.advanceTimersByTimeAsync(400); resumed.stop();

    const restored = new InternalTaskRuntimeStore(dir, 'main');
    expect(restored.snapshot('p')?.reconciledOperations).toContain('op-a');
  });
});
