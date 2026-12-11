import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { InternalTaskWorkerInbox, type InternalTaskEnvelope } from '../src/services/internal-task-transport.js';
import { internalTaskFingerprint } from '../src/services/internal-task-protocol.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
function root(): string { const p = mkdtempSync(join(tmpdir(), 'stop-journal-')); dirs.push(p); return p; }
function offer(id: string): InternalTaskEnvelope {
  return { version: 1, eventId: `offer-${id}`, kind: 'OFFER', taskId: id, parentTaskId: `p-${id}`, attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'main', targetAppId: 'worker', executionChatId: 'group', executionRootId: `root-${id}`, payload: {} };
}
function admit(w: InternalTaskWorkerInbox, e: InternalTaskEnvelope) {
  expect(w.acceptControl(e, internalTaskFingerprint(e))).toBe('processed');
}
function journalDir(dir: string, appId: string): string {
  return join(dir, 'internal-task-stop-intents-v1', createHash('sha256').update(appId).digest('hex'));
}

it('keeps the native-terminal journal when policy defers, so restart recovery can release later', () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('a'));
  const claim = w.claimOffers(1000)[0];
  const sid = claim.sessionId;
  const turn = 'turn-term-1';
  w.bindSlotExecution(sid, turn, 4);

  // Policy says "still an active confirmation block; defer release".
  const released = w.observeTerminal(sid, turn, 4, () => false);
  expect(released).toBe(false);
  const filesAfterDefer = readdirSync(journalDir(dir, 'worker')).filter(n => n.endsWith('.json'));
  // P1: the durable intent must survive the deferred live call.
  expect(filesAfterDefer).toHaveLength(1);
  expect(w.occupiedSlots()).toBe(1);

  // Restart: a fresh inbox re-runs recovery with a policy that now allows
  // release (block resolved). The retained journal must drive finalization.
  const restored = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  restored.recoverSlotStops(() => {}, () => true);
  expect(restored.occupiedSlots()).toBe(0);
  const stopped = restored.pendingReports().filter(e => e.kind === 'STOPPED');
  expect(stopped).toHaveLength(1);
  expect(stopped[0].payload).toMatchObject({ reason: 'native_terminal', workerGeneration: 4, turnId: turn });
  // Journal consumed after successful release.
  expect(readdirSync(journalDir(dir, 'worker')).filter(n => n.endsWith('.json'))).toHaveLength(0);
});

it('still drops the journal when policy allows and release finalizes', () => {
  const dir = root();
  const w = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  admit(w, offer('b'));
  const claim = w.claimOffers(1000)[0];
  const sid = claim.sessionId;
  w.bindSlotExecution(sid, 'turn-ok', 1);
  const released = w.observeTerminal(sid, 'turn-ok', 1, () => true);
  expect(released).toBe(true);
  expect(w.occupiedSlots()).toBe(0);
  expect(readdirSync(journalDir(dir, 'worker')).filter(n => n.endsWith('.json'))).toHaveLength(0);
});
