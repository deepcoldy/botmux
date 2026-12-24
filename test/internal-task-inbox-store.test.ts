import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
const dirs: string[] = [];
function fixture(clock?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'internal-inbox-')); dirs.push(dir);
  return { dir, store: new InternalTaskInboxStore(dir, 'target', clock) };
}
const envelope: InternalTaskEnvelope = { version: 1, eventId: 'event', kind: 'RESULT', taskId: 'task', parentTaskId: 'parent', attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'remote', targetAppId: 'target', executionChatId: 'group', executionRootId: 'root', payload: { output: 'done' } };
const fingerprint = 'a'.repeat(64);
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function databasePath(dir: string) {
  const directory = join(dir, 'internal-task-inbox-v1');
  return join(directory, readdirSync(directory).find(name => name.endsWith('.sqlite'))!);
}

function writeLockHolder(dbPath: string, holdMs: number) {
  const holderSource = `
    import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
    const db = openDatabaseSyncOrThrow(process.env.INBOX_TEST_DB);
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    process.stdout.write('HOLDER_READY\\n');
    process.stdin.once('data', () => {
      process.stdout.write('HOLD_STARTED\\n');
      setTimeout(() => {
        db.exec('ROLLBACK');
        db.close();
      }, ${JSON.stringify(holdMs)});
    });
  `;
  const holder = spawnTsEvalWithRepoImports(holderSource, {
    env: { ...process.env, INBOX_TEST_DB: dbPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let holderOutput = '';
  let holderError = '';
  holder.stdout?.on('data', chunk => { holderOutput += String(chunk); });
  holder.stderr?.on('data', chunk => { holderError += String(chunk); });
  holder.on('error', error => { holderError += String(error); });
  async function waitForOutput(marker: string) {
    const deadline = Date.now() + 20_000;
    while (!holderOutput.includes(marker) && Date.now() < deadline) {
      if (holder.exitCode !== null || holder.signalCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(holderOutput, holderError).toContain(marker);
  }
  return {
    waitForReady: () => waitForOutput('HOLDER_READY'),
    async startHold() {
      await new Promise<void>((resolve, reject) => {
        holder.stdin!.write('START_HOLD\n', error => error ? reject(error) : resolve());
      });
      // The holder ACK proves it started the hold timer. Keep the parent async
      // until then so Bun can deliver the barrier before the synchronous wait.
      await waitForOutput('HOLD_STARTED');
    },
    stop() { if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGTERM'); },
  };
}

describe('durable internal protocol inbox', () => {
  it('waits for a cross-process write lock longer than the old 5s budget', async () => {
    const { dir, store } = fixture();
    store.accept(envelope, fingerprint);
    const holdMs = 8_000;
    const holder = writeLockHolder(databasePath(dir), holdMs);

    try {
      await holder.waitForReady();
      // The hold clock has not started yet: pre-signal scheduling delays cannot
      // shorten the lock window or consume the assertion budget below.
      await new Promise(resolve => setTimeout(resolve, 1_000));
      const startedAt = performance.now();
      await holder.startHold();
      const result = store.accept(
        { ...envelope, eventId: 'lock-wait-event', taskId: 'lock-wait-task' },
        'b'.repeat(64),
      );
      const elapsedMs = performance.now() - startedAt;

      expect(result).toBe('new');
      expect(elapsedMs).toBeGreaterThanOrEqual(holdMs - 250);
    } finally {
      holder.stop();
    }
  }, 40_000);

  it('starts the processing lease after the claim write lock is acquired', async () => {
    const { dir, store } = fixture();
    store.accept(envelope, fingerprint);
    const leaseMs = 1_000;
    const holdMs = 2_000;
    const holder = writeLockHolder(databasePath(dir), holdMs);

    try {
      await holder.waitForReady();
      const tick = Date.now();
      const startedAt = performance.now();
      await holder.startHold();
      const first = store.claimDue(tick, 1, 3, leaseMs)[0];
      const acquiredAt = Date.now();
      const elapsedMs = performance.now() - startedAt;
      expect(first.attempts).toBe(1);
      expect(elapsedMs).toBeGreaterThan(leaseMs);

      // A second consumer runs 1ms after the first claim returned. The first
      // claim must still own a full lease even though lock waiting exceeded it.
      const secondStore = new InternalTaskInboxStore(dir, 'target');
      expect(secondStore.claimDue(acquiredAt + 1, 1, 3, leaseMs)).toEqual([]);
      store.settle(first, 'processed', 0);
      expect(store.receipt(envelope)).toMatchObject({ status: 'processed', attempts: 1 });
    } finally {
      holder.stop();
    }
  }, 30_000);

  it('recovers received results before processing without duplicate insertion', () => {
    const { dir, store } = fixture();
    expect(store.accept(envelope, fingerprint)).toBe('new');
    const restarted = new InternalTaskInboxStore(dir, 'target');
    expect(restarted.pending()).toEqual([envelope]);
    expect(restarted.accept(envelope, fingerprint)).toBe('duplicate');
    restarted.markProcessed(envelope, fingerprint);
    expect(new InternalTaskInboxStore(dir, 'target').pending()).toEqual([]);
    expect(store.accept(envelope, fingerprint)).toBe('duplicate');
  });
  it('does not replace an event with a conflicting replay', () => {
    const { store } = fixture(); store.accept(envelope, fingerprint);
    expect(store.accept({ ...envelope, payload: {} }, 'b'.repeat(64))).toBe('conflict');
    expect(store.pending()).toEqual([envelope, { ...envelope, payload: {} }]);
    expect(store.conflicts(envelope)).toMatchObject([{ fingerprint: 'b'.repeat(64), status: 'pending', envelope: { ...envelope, payload: {} } }]);
    expect(() => store.markProcessed(envelope, 'b'.repeat(64))).toThrow();
  });
  it('isolates receivers and rejects incorrectly routed events', () => {
    const { dir, store } = fixture(); store.accept(envelope, fingerprint);
    const other = new InternalTaskInboxStore(dir, 'other');
    expect(other.pending()).toEqual([]);
    expect(() => other.accept(envelope, fingerprint)).toThrow();
  });
  it('keeps cancellation before OFFER and accepts independent sender event namespaces', () => {
    const { store } = fixture();
    store.accept({ ...envelope, kind: 'CANCEL' }, fingerprint);
    store.accept({ ...envelope, kind: 'OFFER', eventId: 'offer' }, 'b'.repeat(64));
    store.accept({ ...envelope, sourceAppId: 'another' }, 'c'.repeat(64));
    expect(store.pending().map(e => e.kind)).toEqual(['CANCEL', 'OFFER', 'RESULT']);
  });
  it('fails closed on corrupt persistence instead of accepting a duplicate anew', () => {
    const { dir, store } = fixture(); store.accept(envelope, fingerprint);
    writeFileSync(databasePath(dir), '{broken');
    expect(() => store.accept(envelope, fingerprint)).toThrow();
  });
});

describe('inbox durable consumer fencing',()=>{
 it('fences stale completion after a processing lease is reclaimed',()=>{
  let now=0;
  const {store}=fixture(()=>now);store.accept(envelope,fingerprint,0);
  const first=store.claimDue(now,1,3,100)[0];expect(first.attempts).toBe(1);
  now=99;expect(store.claimDue(now,1,3,100)).toEqual([]);
  now=100;const replacement=store.claimDue(now,1,3,100)[0];expect(replacement.attempts).toBe(2);
  expect(()=>store.settle(first,'processed',0)).toThrow('internal inbox claim lost');
  store.settle(replacement,'quarantined',0,'permanent_rejection');
  store.ready(envelope.parentTaskId,1,101);now=500;expect(store.claimDue(now)).toEqual([]);
  expect(store.receipt(envelope)).toMatchObject({status:'quarantined',attempts:2,reason:'permanent_rejection'});
 });
 it('keeps non-result conflicting messages as audit-only quarantine',()=>{
  const {store}=fixture(),progress={...envelope,kind:'PROGRESS' as const};
  store.accept(progress,fingerprint);expect(store.accept({...progress,payload:{changed:true}},'b'.repeat(64))).toBe('conflict');
  expect(store.conflicts(progress)).toMatchObject([{status:'quarantined',reason:'event_fingerprint_conflict',envelope:{payload:{changed:true}}}]);
  expect(store.claimDue(Date.now())).toHaveLength(1);
 });
});
