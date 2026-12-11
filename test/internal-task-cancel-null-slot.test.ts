import './helpers/require-fenced-data-dir.js';
import { recordInternalNativeClose } from '../src/core/internal-task-native-close.js';
import { createHash } from 'node:crypto';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { InternalTaskWorkerInbox, type InternalTaskEnvelope } from '../src/services/internal-task-transport.js';
import { internalTaskFingerprint } from '../src/services/internal-task-protocol.js';
import { reconcileInternalWorkerCancellation } from '../src/services/internal-task-worker-runtime.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
function root(): string { const p = mkdtempSync(join(tmpdir(), 'internal-cancel-null-slot-')); dirs.push(p); return p; }
function offer(id: string): InternalTaskEnvelope {
  return { version: 1, eventId: `offer-${id}`, kind: 'OFFER', taskId: id, parentTaskId: `p-${id}`, attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'main', targetAppId: 'worker', executionChatId: 'group', executionRootId: `root-${id}`, payload: {} };
}
function admit(w: InternalTaskWorkerInbox, e: InternalTaskEnvelope) {
  expect(w.acceptControl(e, internalTaskFingerprint(e))).toBe('processed');
}

it('releases a claimed-but-never-bound slot when CANCEL lands before session/worker start', async () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const claim = w.claimOffers(1000);
  expect(claim).toHaveLength(1);
  const sid = claim[0].sessionId;
  // claimOffers persists session_id and inserts a NULL-generation/turn slot, but
  // hydration/session creation has not bound a native execution.
  expect(w.slotExecution(sid)).toEqual({ workerGeneration: null, turnId: null });

  const cancel = { ...offer('a'), eventId: 'cancel-a', kind: 'CANCEL' as const };
  admit(w, cancel);

  const close = vi.fn(async () => ({ ok: true, outcome: 'closed' }));
  const outcome = await reconcileInternalWorkerCancellation(w, sid, close, 1000, 2000);

  expect(outcome).toBe('stopped');
  expect(close).not.toHaveBeenCalled();
  expect(w.occupiedSlots()).toBe(0);
  const stopped = w.pendingReports().find(e => e.kind === 'STOPPED');
  expect(stopped).toMatchObject({
    taskId: 'a', targetAppId: 'main',
    payload: { reason: 'never_started', workerGeneration: null, turnId: null },
  });
  // The cancellation is handled: a restarted inbox must not resurrect the slot.
  const restored = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  restored.recoverActiveIndexes();
  expect(restored.occupiedSlots()).toBe(0);
  // Capacity is reclaimed for the next queued offer.
  admit(restored, offer('b'));
  expect(restored.claimOffers(2000).map(c => c.envelope.taskId)).toEqual(['b']);
});

it('does not release a null slot whose control is not cancelled', async () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const sid = w.claimOffers(1000)[0].sessionId;
  // No CANCEL: releaseSlot must refuse (status still starting), and the
  // reconciliation stays unconfirmed rather than fabricating a no-start proof.
  const close = vi.fn(async () => ({ ok: true, outcome: 'closed' }));
  const outcome = await reconcileInternalWorkerCancellation(w, sid, close, 1000, 2000);
  expect(outcome).toBe('reconcile');
  expect(w.occupiedSlots()).toBe(1);
  expect(w.pendingReports().some(e => e.kind === 'STOPPED')).toBe(false);
});

it.each(['bind', 'refused', 'missing', 'native'] as const)(
  'retains cancellation until a durable stop across a %s release and restart', async order => {
    const dir = root();
    const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
    const other = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
    const e = offer('a');
    admit(w, e);
    const sid = w.claimOffers(1000)[0].sessionId;
    const bind = () => other.bindSlotExecution(sid, 'turn-2', 2);
    if (order === 'native') bind();
    admit(w, { ...e, eventId: 'cancel', kind: 'CANCEL' });
    if (order === 'bind') {
      // Interleave two real SQLite writers after committing the intent.
      const store = w as unknown as { finishSlotStop(id: string): boolean };
      const finish = store.finishSlotStop.bind(w);
      store.finishSlotStop = id => { bind(); return finish(id); };
    } else if (order === 'missing') {
      w.slotExecution = () => undefined;
    } else {
      w.releaseSlot = () => false;
    }
    const receipt = () => recordInternalNativeClose(dir, 'worker', sid, {
      eventId: e.eventId, turnId: 'turn-2', workerGeneration: 2,
    });
    if (order === 'native') receipt();
    const close = vi.fn(async () => ({ ok: false }));
    expect(await reconcileInternalWorkerCancellation(w, sid, close, 1000)).toBe('reconcile');
    expect(close).toHaveBeenCalledTimes(order === 'bind' ? 1 : 0);
    expect(w.occupiedSlots()).toBe(1);
    expect(w.pendingReports().some(r => r.kind === 'STOPPED')).toBe(false);
    const restored = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
    restored.recoverActiveIndexes();
    const next = restored.cancellationReconciliation(sid)!.nextAt;
    expect(restored.pendingCancelledSessions(next)).toEqual([sid]);
    if (order !== 'bind' && order !== 'native') bind();
    expect(await reconcileInternalWorkerCancellation(restored, sid, async notify => {
      receipt();
      notify();
      return { ok: true, outcome: 'closed' };
    }, next)).toBe('stopped');
    expect(restored.occupiedSlots()).toBe(0);
    other.deferCancellation(sid, 'native_close_unconfirmed', next + 1);
    expect(restored.cancellationReconciliation(sid)).toBeUndefined();
    expect(restored.pendingCancelledSessions(Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(restored.pendingReports().filter(r => r.kind === 'STOPPED').map(r => r.payload))
      .toEqual([{ reason: 'native_close', workerGeneration: 2, turnId: 'turn-2' }]);
  },
);

it('recovers a legacy handled cancellation that still owns a bound slot', () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const sid = w.claimOffers(1000)[0].sessionId;
  w.bindSlotExecution(sid, 'turn-2', 2);
  admit(w, { ...offer('a'), eventId: 'cancel', kind: 'CANCEL' });
  // Simulate a database from a binary that consumed the cancellation too early.
  const db = openDatabaseSyncOrThrow(join(dir, 'internal-task-transport-v1',
    createHash('sha256').update('worker').digest('hex') + '.sqlite'));
  db.prepare('INSERT INTO worker_cancel_handled(session_id) VALUES(?)').run(sid);
  db.prepare('DELETE FROM worker_cancel_pending WHERE session_id=?').run(sid);
  db.close();
  const restored = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  restored.recoverActiveIndexes();
  expect(restored.pendingCancelledSessions()).toEqual([sid]);
  expect(restored.occupiedSlots()).toBe(1);
});
