import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { InternalTaskConfirmationStore } from '../src/services/internal-task-confirmation.js';
import type { InternalTaskState } from '../src/core/internal-task-state.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
const hex = (n: string) => createHash('sha256').update(n).digest('hex');

function harness() {
  const dataDir = mkdtempSync(join(tmpdir(), 'confirm-gc-'));
  dirs.push(dataDir);
  const appId = 'worker';
  const store = new InternalTaskConfirmationStore(dataDir, appId);
  const blockId = hex('block-1');
  const parentTaskId = 'parent';
  const taskId = 'task-a';
  // InternalTaskConfirmationStore hashes appId via canonicalJson (a string is
  // JSON-quoted), so the per-app directory is sha256(JSON.stringify(appId)).
  const dir = join(dataDir, 'internal-task-confirmation-v1', createHash('sha256').update(JSON.stringify(appId)).digest('hex'));
  const binding = {
    version: 1, appId, parentTaskId, taskId, planRevision: 1, attempt: 1, blockId,
    executorAppId: 'worker', executionChatId: 'g', executionRootId: 'r',
    askSessionId: 'ask-s', requestId: 'req-1', requesterOpenId: 'ou_x', chatId: 'g',
    question: 'ok?', blockedAt: 1, receiptIdentity: hex('receipt-1'),
  };
  // Write the hot binding directly (compact only reads the JSON + snapshot).
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${blockId}.json`), JSON.stringify(binding));
  const task = (over: Record<string, unknown>) => ({
    taskId, status: 'failed', executionRevision: 1, attempt: 1, producerId: 'worker', ...over,
  });
  const snapshot = (taskOver: Record<string, unknown> | null, phase = 'active') => ({
    parentTaskId, planRevision: 1, phase, tasks: taskOver === null ? {} : { [taskId]: task(taskOver) },
  }) as unknown as InternalTaskState;
  return { dataDir, store, blockId, path: join(dir, `${blockId}.json`), snapshot };
}

it('does not retire an unsent binding on a bare failed state that F2 can revive', () => {
  const f = harness();
  // Same revision/attempt/producer, status failed -> must stay hot.
  expect(f.store.compactTerminals(() => f.snapshot({ status: 'failed' }))).toBe(0);
  expect(existsSync(f.path)).toBe(true);
  // F2 revival to pending also keeps it eligible for same-block rebind.
  expect(f.store.compactTerminals(() => f.snapshot({ status: 'pending' }))).toBe(0);
  expect(existsSync(f.path)).toBe(true);
});

it('still retires on cancelled / completed / revision or attempt advance / resumed block', () => {
  const f = harness();
  expect(f.store.compactTerminals(() => f.snapshot({ status: 'completed' }))).toBe(1);
  expect(existsSync(f.path)).toBe(false);

  const g = harness();
  expect(g.store.compactTerminals(() => g.snapshot({ status: 'failed', executionRevision: 2 }))).toBe(1);
  expect(existsSync(g.path)).toBe(false);

  const h = harness();
  expect(h.store.compactTerminals(() => h.snapshot({ status: 'failed', attempt: 2 }))).toBe(1);
  expect(existsSync(h.path)).toBe(false);

  const i = harness();
  expect(i.store.compactTerminals(() => i.snapshot({ status: 'failed', resumedBlocks: [i.blockId] }))).toBe(1);
  expect(existsSync(i.path)).toBe(false);

  const j = harness();
  expect(j.store.compactTerminals(() => j.snapshot(null, 'cancelled'))).toBe(1);
  expect(existsSync(j.path)).toBe(false);
});
