import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { INTERNAL_TASK_INBOX_BUSY_TIMEOUT_MS, InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-inbox-')); dirs.push(dir);
  return { dir, store: new InternalTaskInboxStore(dir, 'target') };
}
const envelope: InternalTaskEnvelope = { version: 1, eventId: 'event', kind: 'RESULT', taskId: 'task', parentTaskId: 'parent', attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'remote', targetAppId: 'target', executionChatId: 'group', executionRootId: 'root', payload: { output: 'done' } };
const fingerprint = 'a'.repeat(64);
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe('durable internal protocol inbox', () => {
  it('aligns the steady-state SQLite lock wait with other durable stores', () => {
    expect(INTERNAL_TASK_INBOX_BUSY_TIMEOUT_MS).toBe(30_000);
  });

  it('waits for a cross-process write lock longer than the old 5s budget', async () => {
    const { dir, store } = fixture();
    store.accept(envelope, fingerprint);
    const dbPath = join(
      dir,
      'internal-task-inbox-v1',
      readdirSync(join(dir, 'internal-task-inbox-v1')).find(name => name.endsWith('.sqlite'))!,
    );

    const holderSource = `
      import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
      const db = openDatabaseSyncOrThrow(process.env.INBOX_TEST_DB);
      db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      process.stdout.write('HOLDER_READY\\n');
      await new Promise(resolve => setTimeout(resolve, 5200));
      db.exec('ROLLBACK');
      db.close();
    `;
    const holder = spawnTsEvalWithRepoImports(holderSource, {
      env: { ...process.env, INBOX_TEST_DB: dbPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let holderOutput = '';
    let holderError = '';
    holder.stdout?.on('data', chunk => { holderOutput += String(chunk); });
    holder.stderr?.on('data', chunk => { holderError += String(chunk); });

    try {
      const readyDeadline = Date.now() + 20_000;
      while (!holderOutput.includes('HOLDER_READY') && Date.now() < readyDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(holderOutput, holderError).toContain('HOLDER_READY');

      const startedAt = Date.now();
      const result = store.accept(
        { ...envelope, eventId: 'lock-wait-event', taskId: 'lock-wait-task' },
        'b'.repeat(64),
      );
      const elapsedMs = Date.now() - startedAt;

      expect(result).toBe('new');
      expect(elapsedMs).toBeGreaterThan(4_500);
    } finally {
      holder.kill('SIGTERM');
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
    const directory = join(dir, 'internal-task-inbox-v1');
    writeFileSync(join(directory, readdirSync(directory).find(p => p.endsWith('.sqlite'))!), '{broken');
    expect(() => store.accept(envelope, fingerprint)).toThrow();
  });
});

describe('inbox durable consumer fencing',()=>{
 it('fences stale completion after a processing lease is reclaimed',()=>{
  const {store}=fixture();store.accept(envelope,fingerprint,0);
  const first=store.claimDue(0,1,3,100)[0];expect(first.attempts).toBe(1);
  expect(store.claimDue(99,1,3,100)).toEqual([]);
  const replacement=store.claimDue(100,1,3,100)[0];expect(replacement.attempts).toBe(2);
  expect(()=>store.settle(first,'processed',0)).toThrow('internal inbox claim lost');
  store.settle(replacement,'quarantined',0,'permanent_rejection');
  store.ready(envelope.parentTaskId,1,101);expect(store.claimDue(500)).toEqual([]);
  expect(store.receipt(envelope)).toMatchObject({status:'quarantined',attempts:2,reason:'permanent_rejection'});
 });
 it('keeps non-result conflicting messages as audit-only quarantine',()=>{
  const {store}=fixture(),progress={...envelope,kind:'PROGRESS' as const};
  store.accept(progress,fingerprint);expect(store.accept({...progress,payload:{changed:true}},'b'.repeat(64))).toBe('conflict');
  expect(store.conflicts(progress)).toMatchObject([{status:'quarantined',reason:'event_fingerprint_conflict',envelope:{payload:{changed:true}}}]);
  expect(store.claimDue(Date.now())).toHaveLength(1);
 });
});
