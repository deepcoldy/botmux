import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { ProtectedResultStore, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import { createProtectedResultReadAuthorizationHost, runWithProtectedResultReadAuthorization } from '../src/services/protected-result-read-authorization.js';

const roots: string[] = [];
const context: ProtectedResultContext = { appId: 'cli_writer', pluginId: 'private-operation', sessionId: 'session_one',
  turnId: 'om_write', ownerUnionId: 'on_owner', chatId: 'oc_source' };
const document = { kind: 'document' as const, id: 'doc_original' };
const ordinary = { kind: 'document' as const, id: 'doc_ordinary' };
const binding = { appId: 'cli_reader', userUnionId: 'on_reader', sessionId: 'session_read', taskId: 'om_read', chatId: 'oc_source' };

function fixture(options: ConstructorParameters<typeof ProtectedResultStore>[1] = {}) {
  const root = mkdtempSync(join(tmpdir(), 'protected-objects-')); roots.push(root);
  const store = new ProtectedResultStore(root, options);
  store.begin(context, 'receipt_objects', 'b'.repeat(64));
  return { root, store };
}
async function proof() {
  return createProtectedResultReadAuthorizationHost({
    resolveRequest: async () => ({ messageId: binding.taskId, senderType: 'user', userUnionId: binding.userUnionId,
      chatId: binding.chatId, originalText: '请读取这个文档', references: [document] }),
    checkPermission: async () => true,
  }).authorize(binding);
}
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('durable object-only protected operation completion', () => {
  it('settles object-only receipts atomically, survives restart and never fabricates a final IM response', async () => {
    const { root, store } = fixture(); store.registerObject(context, 'receipt_objects', document);
    const grant = await proof();
    runWithProtectedResultReadAuthorization(binding, grant, () => expect(() => store.checkObjectReadable(document)).toThrow());
    expect(() => store.checkObjectReadable(ordinary)).not.toThrow();
    store.completeObjects(context, 'receipt_objects');
    const restarted = new ProtectedResultStore(root);
    expect(restarted.status(context, 'receipt_objects')).toMatchObject({ status: 'delivered', messageIds: [], attachmentCount: 0 });
    expect(restarted.completedFinal(context.appId, context.sessionId, context.turnId)).toBeUndefined();
    expect(restarted.isObjectProtected(document)).toBe(true);
    expect(() => restarted.checkObjectReadable(document)).toThrow(/read_denied/);
    expect(() => restarted.checkObjectReadable(ordinary)).not.toThrow();
    runWithProtectedResultReadAuthorization(binding, grant, () => expect(() => restarted.checkObjectReadable(document)).not.toThrow());
    expect(() => restarted.update(context, 'receipt_objects', { status: 'delivered' })).toThrow(/primary_missing/);
    expect(() => restarted.update(context, 'receipt_objects', { message: { messageId: 'om_fake', kind: 'primary' } })).toThrow(/already_complete/);
  });

  it('is idempotent and a late failure cannot downgrade completed originals', () => {
    const { root, store } = fixture(); store.registerObject(context, 'receipt_objects', document);
    store.completeObjects(context, 'receipt_objects');
    const directory = join(root, 'protected-results-v1'); const name = readdirSync(directory).find(name => name.endsWith('.json'))!;
    const before = readFileSync(join(directory, name), 'utf8');
    store.completeObjects(context, 'receipt_objects');
    expect(readFileSync(join(directory, name), 'utf8')).toBe(before);
    store.update(context, 'receipt_objects', { status: 'unknown' });
    expect(store.status(context, 'receipt_objects').status).toBe('delivered');
    expect(store.begin(context, 'receipt_objects', 'b'.repeat(64)).created).toBe(false);
  });

  it('rejects empty, pending registration, mixed IM and aborted receipts without relaxing ordinary delivery validation', () => {
    const empty = fixture(); expect(() => empty.store.completeObjects(context, 'receipt_objects')).toThrow(/objects_missing/);
    expect(() => empty.store.update(context, 'receipt_objects', { status: 'delivered' })).toThrow(/primary_missing/);
    empty.store.update(context, 'receipt_objects', { status: 'aborted' });
    expect(() => empty.store.completeObjects(context, 'receipt_objects')).toThrow();
    const upload = fixture(); upload.store.registerObject(context, 'receipt_objects', document);
    upload.store.update(context, 'receipt_objects', { resourceRegistrationPending: true });
    expect(() => upload.store.completeObjects(context, 'receipt_objects')).toThrow(/resources_pending/);
    const mixed = fixture(); mixed.store.registerObject(context, 'receipt_objects', document);
    mixed.store.update(context, 'receipt_objects', { message: { messageId: 'om_attachment', kind: 'attachment' } });
    expect(() => mixed.store.completeObjects(context, 'receipt_objects')).toThrow(/not_object_only/);
    expect(() => mixed.store.update(context, 'receipt_objects', { status: 'delivered' })).toThrow(/primary_missing/);
  });

  it('retains the original fence when completion persistence fails and permits safe reconciliation', async () => {
    let fail = false;
    const { root, store } = fixture({ persist(path, content) {
      if (fail) throw new Error('disk unavailable');
      atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
    } });
    store.registerObject(context, 'receipt_objects', document); fail = true;
    expect(() => store.completeObjects(context, 'receipt_objects')).toThrow('disk unavailable');
    const restarted = new ProtectedResultStore(root); const grant = await proof();
    expect(restarted.status(context, 'receipt_objects').status).toBe('pending');
    runWithProtectedResultReadAuthorization(binding, grant, () => expect(() => restarted.checkObjectReadable(document)).toThrow());
    expect(() => restarted.checkObjectReadable(ordinary)).not.toThrow();
    restarted.update(context, 'receipt_objects', { status: 'unknown' });
    restarted.completeObjects(context, 'receipt_objects');
    expect(restarted.status(context, 'receipt_objects').status).toBe('delivered');
    runWithProtectedResultReadAuthorization(binding, grant, () => expect(() => restarted.checkObjectReadable(document)).not.toThrow());
  });

  it('fences all chatless documents only while object provenance is unknown, and preserves explicit source-chat fences', () => {
    const { store } = fixture();
    expect(() => store.checkObjectReadable(ordinary)).toThrow();
    expect(() => store.checkObjectReadable({ ...ordinary, chatId: 'oc_other' })).not.toThrow();
    store.registerObject(context, 'receipt_objects', document);
    expect(() => store.checkObjectReadable(ordinary)).not.toThrow();
    expect(() => store.checkObjectReadable({ ...ordinary, chatId: context.chatId })).toThrow();
    expect(() => store.checkObjectReadable(document)).toThrow();
    store.update(context, 'receipt_objects', { resourceRegistrationPending: true });
    expect(() => store.checkObjectReadable(ordinary)).toThrow();
    store.update(context, 'receipt_objects', { resourceRegistrationPending: false });
    store.completeObjects(context, 'receipt_objects');
    expect(() => store.checkObjectReadable({ ...ordinary, chatId: context.chatId })).not.toThrow();
  });

  it('keeps an unregistered provider result fail-closed when object registration fails after durable intent', () => {
    let fail = false;
    const { root, store } = fixture({ persist(path, content) {
      if (fail) throw new Error('registration unavailable');
      atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
    } });
    fail = true;
    expect(() => store.registerObject(context, 'receipt_objects', document)).toThrow('registration unavailable');
    const restarted = new ProtectedResultStore(root);
    expect(() => restarted.completeObjects(context, 'receipt_objects')).toThrow(/objects_missing/);
    expect(() => restarted.checkObjectReadable(document)).toThrow();
    expect(() => restarted.checkObjectReadable(ordinary)).toThrow();
    restarted.registerObject(context, 'receipt_objects', document);
    expect(() => restarted.checkObjectReadable(ordinary)).not.toThrow();
    restarted.completeObjects(context, 'receipt_objects');
    expect(() => restarted.checkObjectReadable(document)).toThrow();
  });

  it('does not expire unknown originals or convert completion into an IM final during overlapping retries', () => {
    vi.useFakeTimers(); const { store } = fixture(); store.registerObject(context, 'receipt_objects', document);
    store.update(context, 'receipt_objects', { status: 'unknown' }); vi.advanceTimersByTime(30 * 24 * 60 * 60_000);
    expect(() => store.checkObjectReadable(document)).toThrow();
    expect(store.begin({ ...context, turnId: 'om_retry' }, 'receipt_objects', 'b'.repeat(64)).created).toBe(false);
    store.completeObjects(context, 'receipt_objects');
    expect(store.completedFinal(context.appId, context.sessionId, 'om_retry')).toBeUndefined();
    expect(() => store.checkObjectReadable(document)).toThrow();
    expect(() => store.checkObjectReadable(ordinary)).not.toThrow();
  });
});
