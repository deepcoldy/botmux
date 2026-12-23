import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { InternalTaskWorkerInbox, type InternalTaskEnvelope } from '../src/services/internal-task-transport.js';
import { internalTaskFingerprint } from '../src/services/internal-task-protocol.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
function root(): string { const p = mkdtempSync(join(tmpdir(), 'slot-stop-race-')); dirs.push(p); return p; }
function offer(id: string): InternalTaskEnvelope {
  return { version: 1, eventId: `offer-${id}`, kind: 'OFFER', taskId: id, parentTaskId: `p-${id}`, attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'main', targetAppId: 'worker', executionChatId: 'group', executionRootId: `root-${id}`, payload: {} };
}
function admit(w: InternalTaskWorkerInbox, e: InternalTaskEnvelope) {
  expect(w.acceptControl(e, internalTaskFingerprint(e))).toBe('processed');
}
function dbPath(dir: string, appId: string): string {
  return join(dir, 'internal-task-transport-v1', createHash('sha256').update(appId).digest('hex') + '.sqlite');
}
const neverStarted = JSON.stringify({ reason: 'never_started', workerGeneration: null, turnId: null });

it('a binding supersedes a speculative never-started pending so native-close can finalize', () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const claim = w.claimOffers(1000)[0];
  const sid = claim.sessionId;
  admit(w, { ...offer('a'), eventId: 'cancel-a', kind: 'CANCEL' });

  // Residual state from the release gap: tx1 committed the never-started intent
  // but finish had not run before the startup bound a generation.
  const db = openDatabaseSyncOrThrow(dbPath(dir, 'worker'));
  db.prepare('INSERT INTO worker_slot_stop_pending(session_id,control_id,proof) VALUES(?,?,?)').run(sid, claim.id, neverStarted);
  db.close();

  const turnId = 'turn-gen-2';
  w.bindSlotExecution(sid, turnId, 2);

  // Bind revoked the speculative intent in the same transaction.
  const check = openDatabaseSyncOrThrow(dbPath(dir, 'worker'));
  const pending = check.prepare('SELECT proof FROM worker_slot_stop_pending WHERE session_id=?').get(sid);
  check.close();
  // bun:sqlite returns null, node:sqlite undefined for no row.
  expect(pending ?? undefined).toBeUndefined();

  // The binding-wins path never emitted a never-started STOPPED.
  expect(w.pendingReports().some(e => e.kind === 'STOPPED' && (e.payload as { reason?: string }).reason === 'never_started')).toBe(false);
  expect(w.occupiedSlots()).toBe(1);

  // The precise generation-bound native-close proof is no longer rejected as
  // conflicting and finalizes the slot exactly once.
  expect(w.releaseSlot(sid, { reason: 'native_close', workerGeneration: 2, turnId })).toBe(true);
  expect(w.occupiedSlots()).toBe(0);
  const stopped = w.pendingReports().filter(e => e.kind === 'STOPPED');
  expect(stopped).toHaveLength(1);
  expect(stopped[0].payload).toMatchObject({ reason: 'native_close', workerGeneration: 2, turnId });
});

it('restart recoverSlotStops supersedes a stale never-started pending left with a bound slot', () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const claim = w.claimOffers(1000)[0];
  const sid = claim.sessionId;
  admit(w, { ...offer('a'), eventId: 'cancel-a', kind: 'CANCEL' });

  // Startup bound first; an old-code/interleaved release left the intent row.
  w.bindSlotExecution(sid, 'turn-gen-3', 3);
  const db = openDatabaseSyncOrThrow(dbPath(dir, 'worker'));
  db.prepare('INSERT INTO worker_slot_stop_pending(session_id,control_id,proof) VALUES(?,?,?)').run(sid, claim.id, neverStarted);
  db.close();

  const errors: unknown[] = [];
  const restored = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  expect(() => restored.recoverSlotStops(e => errors.push(e))).not.toThrow();
  expect(errors).toHaveLength(0);

  // The stale intent was dropped without a never-started STOPPED and without
  // deleting the still-bound slot.
  expect(restored.pendingReports().some(e => e.kind === 'STOPPED')).toBe(false);
  expect(restored.occupiedSlots()).toBe(1);
  const check = openDatabaseSyncOrThrow(dbPath(dir, 'worker'));
  expect(check.prepare('SELECT COUNT(*) AS n FROM worker_slot_stop_pending').get() as { n: number }).toMatchObject({ n: 0 });
  check.close();

  // Recovery can still finish via the exact native-close proof.
  expect(restored.releaseSlot(sid, { reason: 'native_close', workerGeneration: 3, turnId: 'turn-gen-3' })).toBe(true);
  expect(restored.occupiedSlots()).toBe(0);
});

it('recoverSlotStops still finalizes a never-started intent when no binding won', () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const claim = w.claimOffers(1000)[0];
  const sid = claim.sessionId;
  admit(w, { ...offer('a'), eventId: 'cancel-a', kind: 'CANCEL' });
  const db = openDatabaseSyncOrThrow(dbPath(dir, 'worker'));
  db.prepare('INSERT INTO worker_slot_stop_pending(session_id,control_id,proof) VALUES(?,?,?)').run(sid, claim.id, neverStarted);
  db.close();

  const restored = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  restored.recoverSlotStops(() => {});
  expect(restored.occupiedSlots()).toBe(0);
  const stopped = restored.pendingReports().filter(e => e.kind === 'STOPPED');
  expect(stopped).toHaveLength(1);
  expect(stopped[0].payload).toMatchObject({ reason: 'never_started', workerGeneration: null, turnId: null });
});
