import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { InternalTaskWorkerInbox, type InternalTaskEnvelope } from '../src/services/internal-task-transport.js';
import { internalTaskFingerprint } from '../src/services/internal-task-protocol.js';
import { reconcileInternalWorkerCancellation } from '../src/services/internal-task-worker-runtime.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
function root(): string { const p = mkdtempSync(join(tmpdir(), 'cancel-caller-')); dirs.push(p); return p; }
function offer(id: string): InternalTaskEnvelope {
  return { version: 1, eventId: `offer-${id}`, kind: 'OFFER', taskId: id, parentTaskId: `p-${id}`, attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'main', targetAppId: 'worker', executionChatId: 'group', executionRootId: `root-${id}`, payload: {} };
}
function admit(w: InternalTaskWorkerInbox, e: InternalTaskEnvelope) {
  expect(w.acceptControl(e, internalTaskFingerprint(e))).toBe('processed');
}

it('does not mark cancellation handled when never_started release returns false and slot stays unbound', async () => {
  const w = new InternalTaskWorkerInbox(root(), 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const sid = w.claimOffers(1000)[0].sessionId;
  admit(w, { ...offer('a'), eventId: 'cancel-a', kind: 'CANCEL' });

  // Simulate releaseSlot()===false without a binding having won (e.g. the
  // two-phase finalize did not commit but the slot is still present).
  const release = vi.spyOn(w, 'releaseSlot').mockReturnValue(false);
  const handled = vi.spyOn(w, 'cancellationHandled');
  const close = vi.fn(async () => ({ ok: false }));

  const outcome = await reconcileInternalWorkerCancellation(w, sid, close, 1000, 50);

  expect(release).toHaveBeenCalled();
  expect(handled).not.toHaveBeenCalled();
  expect(outcome).toBe('reconcile');
  expect(w.occupiedSlots()).toBe(1);
});

it('routes to the precise generation path when a bind wins during the release gap', async () => {
  const w = new InternalTaskWorkerInbox(root(), 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const claim = w.claimOffers(1000)[0];
  const sid = claim.sessionId;
  admit(w, { ...offer('a'), eventId: 'cancel-a', kind: 'CANCEL' });

  // releaseSlot fails/returns false; concurrently the startup bound gen 7.
  vi.spyOn(w, 'releaseSlot').mockImplementation(() => {
    w.bindSlotExecution(sid, 'turn-won-7', 7);
    return false;
  });
  const handled = vi.spyOn(w, 'cancellationHandled');
  const close = vi.fn(async () => ({ ok: false }));

  const outcome = await reconcileInternalWorkerCancellation(w, sid, close, 1000, 50);

  // It must re-read the binding and dispatch the native close, never mark
  // handled while the slot is occupied.
  expect(handled).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalled();
  expect(outcome).toBe('reconcile'); // no receipt in this probe -> durable retry
  expect(w.occupiedSlots()).toBe(1);
});
