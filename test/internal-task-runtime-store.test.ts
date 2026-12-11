import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalTaskRuntimeStore, drainInternalTaskInbox } from '../src/core/internal-task-runtime-store.js';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs: string[] = [];
const contract = { taskId: 'a', operationId: 'op:a', dependencies: [], inputDigest: 'input', contractDigest: 'contract', producerId: 'worker' };
const envelope: InternalTaskEnvelope = { version: 1, eventId: 'result', kind: 'RESULT', taskId: 'a', parentTaskId: 'parent', attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'worker', targetAppId: 'main', executionChatId: 'group', executionRootId: 'root', payload: { outcome: 'completed', evidence: ['file'], output: 'done', sideEffect: 'none' } };
const fp = 'a'.repeat(64);
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-runtime-')); dirs.push(dir);
  const runtime = new InternalTaskRuntimeStore(dir, 'main'), inbox = new InternalTaskInboxStore(dir, 'main');
  runtime.transition({ kind: 'plan', eventId: 'plan', parentTaskId: 'parent', planRevision: 1, tasks: [contract] });
  runtime.bindExecutionRoute('parent', 'a', 1, 1, { producerId: 'worker', chatId: 'group', rootId: 'root' });
  runtime.transition({ kind: 'park', eventId: 'park', parentTaskId: 'parent', planRevision: 1 });
  return { dir, runtime, inbox };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe('durable internal task runtime', () => {
  it('recovers state+outbox and replays after crash before inbox processing receipt', () => {
    const { dir, runtime, inbox } = fixture(); inbox.accept(envelope, fp);
    expect(runtime.acceptReport(envelope, fp)).toBe('processed'); // crash before inbox mark
    const restored = new InternalTaskRuntimeStore(dir, 'main');
    expect(restored.snapshot('parent')?.phase).toBe('review');
    expect(drainInternalTaskInbox(new InternalTaskInboxStore(dir, 'main'), restored)).toEqual({ processed: 1, pending: 0 });
    expect(restored.pendingActions('parent').map(a => a.kind)).toEqual(['wake_review']);
    const wake = restored.pendingActions('parent')[0];
    restored.markActionDelivered('parent', wake.id);
    expect(new InternalTaskRuntimeStore(dir, 'main').pendingActions('parent')).toEqual([]);
  });
  it('serializes compare-and-swap updates and preserves old state on conflict', () => {
    const { runtime } = fixture(); const before = runtime.snapshot('parent')!;
    expect(() => runtime.transition({ kind: 'cancel', eventId: 'cancel', parentTaskId: 'parent', planRevision: 1 }, before.version - 1)).toThrow('version conflict');
    expect(runtime.snapshot('parent')).toEqual(before);
    runtime.transition({ kind: 'cancel', eventId: 'cancel', parentTaskId: 'parent', planRevision: 1 }, before.version);
    expect(runtime.snapshot('parent')?.phase).toBe('cancelled');
  });
  it('100 ordinary progress reports create no wake and no model work', () => {
    const { runtime, inbox } = fixture();
    for (let i = 1; i <= 100; i++) inbox.accept({ ...envelope, eventId: `progress${i}`, seq: i, kind: 'PROGRESS', payload: {} }, fp);
    expect(drainInternalTaskInbox(inbox, runtime)).toEqual({ processed: 100, pending: 0 });
    expect(runtime.pendingActions('parent').map(a => a.kind)).toEqual(['offer']);
    expect(runtime.snapshot('parent')?.phase).toBe('waiting');
  });
  it('rejects forged producers and malformed results; keeps unsupported work pending', () => {
    const { runtime, inbox } = fixture();
    expect(runtime.acceptReport({ ...envelope, sourceAppId: 'other' }, fp)).toBe('rejected');
    expect(runtime.acceptReport({ ...envelope, executionRootId: 'wrong' }, fp)).toBe('rejected');
    expect(runtime.acceptReport({ ...envelope, payload: {} }, fp)).toBe('rejected');
    inbox.accept({ ...envelope, kind: 'OFFER' }, fp);
    expect(drainInternalTaskInbox(inbox, runtime)).toEqual({ processed: 0, pending: 1 });
    expect(runtime.snapshot('parent')?.tasks.a.status).toBe('offered');
  });
  it('does not lose RESULT behind a higher-sequence progress and ignores cancelled completion', () => {
    const { runtime } = fixture();
    runtime.acceptReport({ ...envelope, eventId: 'progress', kind: 'PROGRESS', seq: 10 }, fp);
    expect(runtime.acceptReport(envelope, fp)).toBe('processed');
    expect(runtime.snapshot('parent')?.tasks.a.status).toBe('completed');
    expect(runtime.acceptReport(envelope, 'b'.repeat(64))).toBe('processed');
    expect(runtime.snapshot('parent')?.tasks.a.result?.sideEffect).toBe('unknown');
    expect(runtime.executionFacts('parent')[0].facts).toHaveLength(2);
    runtime.transition({ kind: 'cancel', parentTaskId: 'parent', eventId: 'cancel', planRevision: 1 });
    runtime.acceptReport({ ...envelope, eventId: 'late' }, fp);
    expect(runtime.snapshot('parent')?.phase).toBe('cancelled');
  });
  it('isolates a corrupt parent while another parent consumes its result', () => {
    const { dir, runtime, inbox } = fixture();
    runtime.transition({ kind: 'plan', eventId: 'other-plan', parentTaskId: 'broken', planRevision: 1, tasks: [contract] });
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    writeFileSync(join(dir, 'internal-task-runtime-v1', hash('main'), `${hash('broken')}.json`), '{corrupt');
    const bad = { ...envelope, parentTaskId: 'broken', eventId: 'bad' };
    inbox.accept(bad, fp); inbox.accept(envelope, fp);
    const drained = drainInternalTaskInbox(inbox, runtime);
    expect(drained.processed).toBe(1); expect(drained.pending).toBe(1);
    expect(drained.errors).toHaveLength(1);
    expect(drained.errors?.[0]).toMatchObject({ parentTaskId: 'broken', eventId: 'bad' });
    expect(inbox.pending()).toEqual([bad]);
    expect(runtime.snapshot('parent')?.phase).toBe('review');
  });
  it('does not disguise global inbox corruption as a per-parent failure', () => {
    const { runtime } = fixture();
    const inbox = { pendingEntries(): never { throw new Error('global inbox corruption'); }, markProcessed() {} };
    expect(() => drainInternalTaskInbox(inbox, runtime)).toThrow('global inbox corruption');
  });

});
