import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TakeoverAdmission, takeoverReceipt, type TakeoverInput } from '../src/services/takeover-admission.js';
import { TakeoverAttachments } from '../src/services/takeover-attachments.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { TakeoverConfig } from '../src/services/takeover-config.js';
import { TakeoverQueueStore } from '../src/services/takeover-queue-store.js';
import { TakeoverRuntime, type TakeoverRuntimeEvent, type TakeoverSend, type TakeoverSendResult, type TakeoverRuntimeDownload } from '../src/services/takeover-runtime.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const TTL = 72 * 60 * 60 * 1000;
const received = 1_800_000_000_000;
const roots: string[] = [];
const handles: { close(): void }[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function input(messageId = 'om_input', extra: Partial<TakeoverInput> = {}): TakeoverInput {
  return { appId: 'cli_test', sessionKey: 'oc_chat:om_root', messageId, chatId: 'oc_chat',
    senderId: 'ou_authenticated', replyInThread: true, receivedAtMs: received,
    text: 'private request', original: { message: { content: 'private request' }, sender: { id: 'ou_authenticated' } },
    resources: [{ type: 'file', key: 'private-key', name: '../../private-name', messageId: 'om_forward' }], ...extra };
}
function fixture(options: { send?: TakeoverSend; download?: TakeoverRuntimeDownload; batchSize?: number; sendTimeoutMs?: number; attachmentTimeoutMs?: number; maxInFlightSends?: number; maxInFlightAttachments?: number } = {}) {
  const root = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'takeover-runtime-'));
  roots.push(root);
  const clock = { now: received };
  const configPath = join(root, 'takeover.json');
  const dbPath = join(root, 'queue', 'queue.sqlite');
  const attachmentRoot = join(root, 'attachments');
  const config = new TakeoverConfig(configPath, () => clock.now);
  const store = new TakeoverQueueStore(dbPath, () => clock.now);
  const attachments = new TakeoverAttachments(attachmentRoot, () => clock.now);
  const events: TakeoverRuntimeEvent[] = [];
  const sent: Parameters<TakeoverSend>[] = [];
  let generation = received;
  const enable = (enabled: boolean) => {
    writeFileSync(configPath, JSON.stringify({ version: 1, enabled, apps: ['cli_test'] }));
    generation += 1000;
    utimesSync(configPath, new Date(generation), new Date(generation));
  };
  const runtime = new TakeoverRuntime({ store, attachments,
    now: () => clock.now, observe: event => { events.push(event); }, batchSize: options.batchSize,
    sendTimeoutMs: options.sendTimeoutMs, attachmentTimeoutMs: options.attachmentTimeoutMs,
    maxInFlightSends: options.maxInFlightSends, maxInFlightAttachments: options.maxInFlightAttachments,
    send: (...args) => { sent.push(args); return options.send?.(...args) ?? Promise.resolve({ status: 'accepted', messageId: 'om_receipt' }); },
    download: options.download ?? (async (_input, _resource, path) => { writeFileSync(path, 'real attachment bytes'); }),
  });
  handles.push(runtime, store);
  const authorized: TakeoverInput[] = [];
  const status: string[] = [];
  const admission = new TakeoverAdmission({ enabled: appId => config.enabled(appId), queue: runtime.queue,
    receipt: runtime.receipt, retain: runtime.retain,
    authorize: value => { authorized.push(value); return value.senderId === 'ou_authenticated' && value.sessionKey === 'oc_chat:om_root'; },
    acknowledge: async (_value, text) => { status.push(text); }, now: () => clock.now,
  });
  return { root, clock, configPath, dbPath, attachmentRoot, config, store, attachments, events, sent, enable, runtime, admission, authorized, status };
}

// Only external Lark/download ports and the clock are controlled: all queue,
// admission, configuration, attachment and SQLite paths below are real.
describe('composed passive takeover runtime', () => {
  it('is inert while off, including startup maintenance, and leaves exact-session authorization in the parent', async () => {
    const f = fixture();
    expect(f.admission.tryHandle('cli_test', () => { throw Error('must not parse'); })).toBeUndefined();
    await f.runtime.maintain('cli_test');
    expect(existsSync(join(f.root, 'queue'))).toBe(false);
    expect(existsSync(f.attachmentRoot)).toBe(false);
    expect(f.sent).toEqual([]);
    f.enable(true);
    await f.admission.tryHandle('cli_test', () => input('denied', { sessionKey: 'another-session', text: '/status' }));
    expect(f.authorized).toHaveLength(1);
    expect(f.status).toEqual([]);
    expect(existsSync(f.dbPath)).toBe(false);
    await f.admission.tryHandle('cli_test', () => input('status', { text: '/status', resources: [] }));
    expect(f.status).toHaveLength(1);
    expect(existsSync(f.dbPath)).toBe(false);
    await f.admission.tryHandle('cli_other', () => input('wrong-app'));
    expect(f.sent).toEqual([]);
    f.enable(false);
    expect(f.admission.tryHandle('cli_test', () => input())).toBeUndefined();
    expect(existsSync(f.dbPath)).toBe(false);
  });

  it('commits original input, stamps before invoking Lark, starts within 5s without waiting for attachments or API completion', async () => {
    const reply = deferred<TakeoverSendResult>();
    const bytes = deferred<void>();
    let downloadStarted = false;
    const f = fixture({ send: async () => {
      expect(f.events.at(-1)).toMatchObject({ phase: 'started', receivedAtMs: received, sendStartedAtMs: received + 123 });
      expect(f.store.pending('cli_test', input().sessionKey)[0].rawEventJson).toBe(JSON.stringify(input().original));
      expect(downloadStarted).toBe(false);
      return reply.promise;
    }, download: async (_input, _resource, path) => { downloadStarted = true; await bytes.promise; writeFileSync(path, 'late bytes'); } });
    f.enable(true);
    f.clock.now += 123;
    const handling = f.admission.tryHandle('cli_test', () => input());
    expect(f.sent).toHaveLength(1);
    expect(downloadStarted).toBe(true);
    expect(f.store.pendingReceipts('cli_test')).toHaveLength(1);
    expect(f.events[0].startDelayMs).toBeLessThanOrEqual(5000);
    f.clock.now += 8000;
    reply.resolve({ status: 'accepted', messageId: 'om_confirmed' });
    await handling;
    expect(f.store.pendingReceipts('cli_test')).toEqual([]);
    expect(f.events.filter(event => event.phase === 'completed')).toEqual([expect.objectContaining({
      receivedAtMs: received, sendStartedAtMs: received + 123, sendCompletedAtMs: received + 8123,
      startDelayMs: 123, completionDelayMs: 8123, outcome: 'accepted',
    })]);
    expect(JSON.stringify(f.events)).not.toMatch(/private|ou_authenticated|oc_chat|om_root|om_forward/);
    expect(f.store.pending('cli_test', input().sessionKey)).toHaveLength(1);
    bytes.resolve();
    await f.runtime.maintain('cli_test');
  });

  it('retains unknown duties and immutable UUID/target through off, reopen, duplicate input and reenable', async () => {
    const f = fixture({ send: async () => ({ status: 'unknown' }) });
    f.enable(true);
    await f.admission.tryHandle('cli_test', () => input());
    const original = f.store.pendingReceipts('cli_test')[0];
    expect(original).toBeDefined();
    f.runtime.close(); f.store.close();
    f.enable(false);
    const store = new TakeoverQueueStore(f.dbPath, () => f.clock.now);
    handles.push(store);
    const sent: Parameters<TakeoverSend>[] = [];
    const runtime = new TakeoverRuntime({ store, attachments: f.attachments,
      now: () => f.clock.now, send: async (...args) => { sent.push(args); return { status: 'unknown' }; },
      download: async (_input, _resource, path) => { writeFileSync(path, 'restored'); } });
    handles.push(runtime);
    await runtime.maintain('cli_test');
    expect(sent[0][0]).toEqual({ appId: original.appId, sessionKey: original.sessionKey, messageId: original.messageId,
      chatId: original.chatId, senderId: original.senderId, replyInThread: original.replyInThread });
    expect(sent[0][2]).toBe(original.receiptId);
    expect(store.pendingReceipts('cli_test')).toEqual([original]);
    f.enable(true);
    runtime.queue().enqueue(input('om_input', { chatId: 'oc_changed', senderId: 'ou_changed', resources: [] }));
    await runtime.receipt(input());
    expect(sent[1][0]).toMatchObject({ chatId: 'oc_chat', senderId: 'ou_authenticated' });
    expect(sent[1][2]).toBe(original.receiptId);
    expect(store.pendingReceipts('cli_test')).toEqual([original]);
  });

  it('does not cancel an admitted receipt when config turns off or resend while its external call is in flight', async () => {
    const reply = deferred<TakeoverSendResult>();
    const f = fixture({ send: () => reply.promise });
    f.enable(true);
    const first = f.admission.tryHandle('cli_test', () => input('om_input', { resources: [] }));
    f.enable(false);
    const maintenance = f.runtime.maintain('cli_test');
    expect(f.runtime.maintain('cli_test')).toBe(maintenance);
    const duplicate = f.runtime.receipt(input());
    expect(f.sent).toHaveLength(1);
    reply.resolve({ status: 'accepted', messageId: 'om_confirmed' });
    await Promise.all([first, maintenance, duplicate]);
    expect(f.store.pendingReceipts('cli_test')).toEqual([]);
    f.enable(true);
    await f.admission.tryHandle('cli_test', () => input('om_input', { resources: [] }));
    expect(f.sent).toHaveLength(1);
  });

  it('bounds a timed-out send, retains its duty and lock until actual completion, and never ACKs a late success', async () => {
    const reply = deferred<TakeoverSendResult>();
    const f = fixture({ sendTimeoutMs: 20, send: () => reply.promise });
    f.enable(true);
    await f.admission.tryHandle('cli_test', () => input('om_input', { resources: [] }));
    expect(f.sent[0][3].aborted).toBe(true);
    expect(f.store.pendingReceipts('cli_test')).toHaveLength(1);
    expect(f.events.some(event => event.phase === 'timeout')).toBe(true);
    expect(f.events.some(event => event.phase === 'completed')).toBe(false);
    await f.runtime.maintain('cli_test');
    expect(f.sent).toHaveLength(1);
    reply.resolve({ status: 'accepted', messageId: 'om_late' });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.store.pendingReceipts('cli_test')).toHaveLength(1);
    expect(f.events.at(-1)).toMatchObject({ phase: 'completed', outcome: 'unknown' });
    await f.runtime.maintain('cli_test');
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1][2]).toBe(f.sent[0][2]);
    expect(f.store.pendingReceipts('cli_test')).toEqual([]);
  });

  it('keeps delimiter-colliding sessions and receipt versus expiry ACKs independent', async () => {
    let accept = false;
    const f = fixture({ send: async () => accept ? { status: 'accepted', messageId: 'om_ok' } : { status: 'unknown' } });
    f.enable(true);
    const one = input('c', { sessionKey: 'a:b', resources: [] });
    const two = input('b:c', { sessionKey: 'a', resources: [] });
    f.runtime.queue().enqueue(one); f.runtime.queue().enqueue(two);
    await Promise.all([f.runtime.receipt(one), f.runtime.receipt(two)]);
    expect(new Set(f.sent.map(call => call[2])).size).toBe(2);
    f.clock.now += TTL;
    f.enable(false);
    await f.runtime.maintain('cli_test');
    const receipts = f.store.pendingReceipts('cli_test');
    const notices = f.store.pendingExpiryNotices('cli_test');
    expect(receipts).toHaveLength(2); expect(notices).toHaveLength(2);
    expect(new Set([...receipts.map(row => row.receiptId), ...notices.map(row => row.noticeId)]).size).toBe(4);
    accept = true;
    await f.runtime.maintain('cli_test');
    expect(f.store.pendingReceipts('cli_test')).toEqual([]);
    expect(f.store.pendingExpiryNotices('cli_test')).toEqual([]);
    expect(f.store.snapshot('cli_test', one.sessionKey).depth).toBe(0);
    expect(readFileSync(f.dbPath).includes(Buffer.from('private request'))).toBe(false);
  });

  it('pages persisted attachments fairly while off, retries failures and expires isolated real bytes', async () => {
    let fail = true;
    const downloaded: string[] = [];
    const f = fixture({ batchSize: 2, download: async (_input, resource, path) => {
      downloaded.push(resource.key);
      if (resource.key === 'file_0' && fail) throw Error('private download error');
      writeFileSync(path, resource.key);
    } });
    f.enable(true);
    for (let n = 0; n < 5; n++) f.runtime.queue().enqueue(input(`om_${n}`, {
      sessionKey: `session_${n}`, resources: [{ type: 'file', key: `file_${n}`, name: 'private' }],
    }));
    f.enable(false);
    await f.runtime.maintain('cli_test');
    expect(downloaded).toEqual(['file_0', 'file_1']);
    await f.runtime.maintain('cli_test');
    expect(downloaded).toEqual(['file_0', 'file_1', 'file_2', 'file_3']);
    await f.runtime.maintain('cli_test');
    expect(downloaded.at(-1)).toBe('file_4');
    fail = false;
    await f.runtime.maintain('cli_test');
    expect(downloaded.filter(key => key === 'file_0')).toHaveLength(2);
    expect(readdirSync(f.attachmentRoot)).toHaveLength(5);
    f.clock.now += TTL;
    await f.runtime.maintain('cli_test');
    expect(readdirSync(f.attachmentRoot)).toEqual([]);
    expect(JSON.stringify(f.events)).not.toContain('private download error');
  });

  it.each([
    { result: 'UNKNOWN' }, { result: '' }, { result: '  ' },
    { result: { status: 'unknown' as const } },
    { result: { status: 'accepted' as const, messageId: 'UNKNOWN' } },
  ])('never treats an ambiguous provider result as an ACK: $result', async ({ result }) => {
    const f = fixture({ send: async () => result });
    f.enable(true);
    await f.admission.tryHandle('cli_test', () => input('ambiguous', { resources: [] }));
    expect(f.store.pendingReceipt(input('ambiguous'))).toBeDefined();
    expect(f.events.at(-1)).toMatchObject({ phase: 'completed', outcome: 'unknown' });
  });

  it('retains a receipt after a real SQLite ACK write failure and accepts a confirmed string ID on retry', async () => {
    const f = fixture({ send: async () => 'om_accepted' });
    f.enable(true);
    f.runtime.queue().enqueue(input('write-fault', { resources: [] }));
    const before = f.store.pendingReceipt(input('write-fault'));
    const db = openDatabaseSyncOrThrow(f.dbPath);
    handles.push(db);
    db.exec("CREATE TRIGGER reject_ack BEFORE UPDATE ON takeover_queue WHEN NEW.receipt_status='sent' BEGIN SELECT RAISE(ABORT,'private disk fault'); END;");
    await f.runtime.receipt(input('write-fault'));
    expect(f.events.at(-1)).toMatchObject({ phase: 'completed', outcome: 'ack-failed' });
    expect(f.store.pendingReceipt(input('write-fault'))).toEqual(before);
    db.exec('DROP TRIGGER reject_ack');
    f.enable(false);
    await f.runtime.maintain('cli_test');
    expect(f.store.pendingReceipt(input('write-fault'))).toBeUndefined();
    expect(f.sent.map(call => call[2])).toEqual([before!.receiptId, before!.receiptId]);
    expect(JSON.stringify(f.events)).not.toContain('private disk fault');
  });

  it('retains independent expiry duty after a real SQLite ACK failure and retries its original UUID', async () => {
    const f = fixture();
    const value = input('expiry-fault', { resources: [] });
    f.runtime.queue().enqueue(value);
    await f.runtime.receipt(value);
    f.clock.now += TTL;
    f.store.expire();
    const before = f.store.pendingExpiryNotices('cli_test');
    const db = openDatabaseSyncOrThrow(f.dbPath); handles.push(db);
    db.exec("CREATE TRIGGER reject_expiry_ack BEFORE UPDATE ON takeover_queue WHEN NEW.expiry_notified_at_ms IS NOT NULL BEGIN SELECT RAISE(ABORT,'private expiry fault'); END;");
    await f.runtime.maintain('cli_test');
    expect(f.events.at(-1)).toMatchObject({ duty: 'expiry', outcome: 'ack-failed' });
    expect(f.store.pendingExpiryNotices('cli_test')).toEqual(before);
    expect(f.store.pendingReceipts('cli_test')).toEqual([]);
    db.exec('DROP TRIGGER reject_expiry_ack');
    await f.runtime.maintain('cli_test');
    expect(f.store.pendingExpiryNotices('cli_test')).toEqual([]);
    expect(f.sent.slice(1).map(call => call[2])).toEqual([before[0].noticeId, before[0].noticeId]);
    expect(JSON.stringify(f.events)).not.toContain('private expiry fault');
  });

  it('does not ACK or overlap an expiry call whose success arrives after timeout', async () => {
    const reply = deferred<TakeoverSendResult>();
    let expire = false;
    const f = fixture({ sendTimeoutMs: 20, send: async () => expire ? reply.promise : 'om_receipt' });
    const value = input('expiry-timeout', { resources: [] });
    f.runtime.queue().enqueue(value); await f.runtime.receipt(value);
    f.clock.now += TTL; expire = true;
    await f.runtime.maintain('cli_test');
    const before = f.store.pendingExpiryNotices('cli_test');
    expect(before).toHaveLength(1);
    expect(f.sent[1][3].aborted).toBe(true);
    await f.runtime.maintain('cli_test');
    expect(f.sent).toHaveLength(2);
    reply.resolve('om_late');
    await new Promise(resolve => setImmediate(resolve));
    expect(f.events.at(-1)).toMatchObject({ duty: 'expiry', outcome: 'unknown' });
    expect(f.store.pendingExpiryNotices('cli_test')).toEqual(before);
    await f.runtime.maintain('cli_test');
    expect(f.store.pendingExpiryNotices('cli_test')).toEqual([]);
    expect(f.sent[2][2]).toBe(before[0].noticeId);
  });

  it('does not skip attachment rows when earlier failures saturate a smaller concurrency limit', async () => {
    const downloaded = new Set<string>();
    const f = fixture({ batchSize: 2, maxInFlightAttachments: 1, download: async value => {
      downloaded.add(value.messageId); throw Error('download unavailable');
    } });
    for (let n = 0; n < 4; n++) f.runtime.queue().enqueue(input(`a${n}`, { sessionKey: `s${n}` }));
    for (let n = 0; n < 8; n++) await f.runtime.maintain('cli_test');
    expect([...downloaded].sort()).toEqual(['a0', 'a1', 'a2', 'a3']);
  });

  it('does not let successful ephemeral status replies ACK durable input or expose the original to the sender', async () => {
    const f = fixture({ send: async () => 'om_status' });
    f.enable(true);
    const value = input();
    f.runtime.queue().enqueue(value);
    const receipt = f.store.pendingReceipt(value);
    await f.runtime.acknowledge(value, 'safe numeric status', 'stable-status-uuid');
    expect(f.store.pendingReceipt(value)).toEqual(receipt);
    expect(f.sent[0][0]).toEqual({ appId: value.appId, sessionKey: value.sessionKey, messageId: value.messageId,
      chatId: value.chatId, senderId: value.senderId, replyInThread: value.replyInThread });
    expect(f.sent[0].slice(1, 3)).toEqual(['safe numeric status', 'stable-status-uuid']);
    expect(JSON.stringify(f.events)).not.toContain('private request');
  });

  it('starts an exact new receipt beyond the bounded first outbox page without a maintenance scan', async () => {
    const f = fixture();
    f.enable(true);
    for (let n = 0; n < 270; n++) f.runtime.queue().enqueue(input(`old-${n}`, { sessionKey: `old-${n}`, resources: [] }));
    const value = input('newest', { receivedAtMs: received + 10, resources: [] });
    f.clock.now += 10;
    const wallStart = performance.now();
    const handling = f.admission.tryHandle('cli_test', () => value);
    expect(performance.now() - wallStart).toBeLessThanOrEqual(5000);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0][0].messageId).toBe('newest');
    expect(f.events[0].startDelayMs).toBeLessThanOrEqual(5000);
    await handling;
    expect(f.store.pendingReceipt(value)).toBeUndefined();
    expect(f.store.pendingReceipts('cli_test')).toHaveLength(256);
  });

  it('bounds overlapping attachment work and only downloads first-persisted resources under their authenticated target', async () => {
    const bytes = deferred<void>();
    const downloaded: Parameters<TakeoverRuntimeDownload>[] = [];
    const f = fixture({ maxInFlightAttachments: 1, attachmentTimeoutMs: 20,
      download: async (...args) => { downloaded.push(args); await bytes.promise; writeFileSync(args[2], 'late bytes'); } });
    f.enable(true);
    const value = input();
    f.runtime.queue().enqueue(value);
    const changed = input('om_input', { senderId: 'ou_changed', chatId: 'oc_changed', resources: [{ type: 'file', key: 'new-key', name: 'new' }] });
    f.runtime.queue().enqueue(changed);
    f.runtime.retain(changed, received + TTL * 2);
    const first = f.runtime.maintain('cli_test');
    expect(f.runtime.maintain('cli_test')).toBe(first);
    await first;
    expect(downloaded).toHaveLength(1);
    expect(downloaded[0][0]).toMatchObject({ appId: value.appId, senderId: value.senderId, chatId: value.chatId, messageId: value.messageId });
    expect(downloaded[0][1]).toEqual(value.resources[0]);
    expect(downloaded[0][3].aborted).toBe(true);
    await f.runtime.maintain('cli_test');
    expect(downloaded).toHaveLength(1);
    bytes.resolve();
    await new Promise(resolve => setImmediate(resolve));
    const retained = { ...value, expiresAtMs: received + TTL };
    expect(f.attachments.complete(retained)).toBe(false);
    await f.runtime.maintain('cli_test');
    expect(downloaded).toHaveLength(2);
    expect(f.attachments.complete(retained)).toBe(true);
  });

  it('fences late successful callbacks on close without closing caller-owned SQLite or consuming backlog', async () => {
    const reply = deferred<TakeoverSendResult>();
    const f = fixture({ sendTimeoutMs: 20, send: () => reply.promise });
    f.enable(true);
    const handling = f.admission.tryHandle('cli_test', () => input('closing', { resources: [] }));
    f.runtime.close();
    await handling;
    expect(f.sent[0][3].aborted).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(f.events.some(event => event.phase === 'timeout')).toBe(false);
    reply.resolve('om_late');
    await new Promise(resolve => setImmediate(resolve));
    expect(f.store.pendingReceipt(input('closing'))).toBeDefined();
    expect(f.store.snapshot('cli_test', input().sessionKey).depth).toBe(1);
    await f.runtime.maintain('cli_test');
    expect(f.sent).toHaveLength(1);
  });

  it.each(['receipt', 'expiry'] as const)('eventually visits every persisted %s duty beyond 256 even when earlier results stay UNKNOWN', async duty => {
    let unknown = duty === 'receipt';
    const seen = new Set<string>();
    const f = fixture({ send: async target => {
      if (unknown) { seen.add(target.messageId); return 'UNKNOWN'; }
      return 'om_accepted';
    } });
    f.enable(true);
    for (let n = 0; n < 270; n++) {
      const value = input(`message-${n}`, { sessionKey: `session-${n}`, resources: [] });
      f.runtime.queue().enqueue(value);
      if (duty === 'expiry') await f.runtime.receipt(value);
    }
    if (duty === 'expiry') { f.clock.now += TTL; unknown = true; }
    f.enable(false);
    for (let n = 0; n < 12; n++) await f.runtime.maintain('cli_test');
    expect(seen.size).toBe(270);
    expect(f.sent.length).toBeLessThanOrEqual(duty === 'receipt' ? 12 * 32 : 270 + 12 * 32);
  });

  it.each(['foreground', 'maintenance'] as const)('reports an expired queued receipt truthfully via %s without changing its duty', async path => {
    const f = fixture({ send: async () => 'UNKNOWN' });
    const value = input('delayed', { resources: [] });
    f.runtime.queue().enqueue(value);
    const before = f.store.pendingReceipt(value)!;
    f.clock.now += TTL - 1;
    await f.runtime.receipt(value);
    expect(f.sent.at(-1)![1]).toBe(takeoverReceipt('queued', f.clock.now));
    f.clock.now++;
    if (path === 'foreground') await f.runtime.receipt(value);
    else await f.runtime.maintain('cli_test');
    const retry = f.sent.filter(call => call[2] === before.receiptId).at(-1)!;
    expect(retry[1]).toBe(takeoverReceipt('expired', f.clock.now));
    expect(retry[0]).toEqual(f.sent[0][0]);
    expect(f.store.pendingReceipt(value)).toEqual(before);
    f.store.expire();
    expect(f.store.pendingExpiryNotices('cli_test')[0].noticeId).not.toBe(before.receiptId);
  });

  it('advances only attempted keys and shares a single send slot fairly between both outboxes', async () => {
    const f = fixture({ batchSize: 2, maxInFlightSends: 1, send: async () => 'UNKNOWN' });
    for (let n = 0; n < 4; n++) f.runtime.queue().enqueue(input(`m${n}`, { resources: [] }));
    f.clock.now += TTL;
    f.store.expire();
    const duties = [...f.store.pendingReceipts('cli_test').map(row => row.receiptId),
      ...f.store.pendingExpiryNotices('cli_test').map(row => row.noticeId)];
    for (let n = 0; n < 12; n++) await f.runtime.maintain('cli_test');
    expect([...new Set(f.sent.map(call => call[2]))].sort()).toEqual(duties.sort());
    expect(f.sent.length).toBeLessThanOrEqual(12);
  });

  it('does not let a raw provider error leak or lose a receipt, and bounds concurrent sends across distinct keys', async () => {
    const reply = deferred<TakeoverSendResult>();
    let rejected = true;
    const f = fixture({ maxInFlightSends: 1, send: () => {
      if (rejected) throw Error('private provider request token');
      return reply.promise;
    } });
    f.enable(true);
    const one = input('one', { resources: [] });
    const two = input('two', { resources: [] });
    f.runtime.queue().enqueue(one); f.runtime.queue().enqueue(two);
    await f.runtime.receipt(one);
    expect(f.events.at(-1)).toMatchObject({ phase: 'completed', outcome: 'error', sendCompletedAtMs: received });
    expect(f.store.pendingReceipt(one)).toBeDefined();
    expect(JSON.stringify(f.events)).not.toContain('private provider request token');
    rejected = false;
    const sending = f.runtime.receipt(one);
    await f.runtime.receipt(two);
    expect(f.sent).toHaveLength(2);
    expect(f.store.pendingReceipt(two)).toBeDefined();
    reply.resolve('om_accepted');
    await sending;
    await f.runtime.maintain('cli_test');
    expect(f.store.pendingReceipts('cli_test')).toEqual([]);
  });

  it('recovers stable receipt and expiry UUIDs after a real process exits inside each external send', async () => {
    const f = fixture();
    f.enable(true);
    const child = (body: string) => spawnSyncTsEvalWithRepoImports(`
      import { writeFileSync } from 'node:fs';
      import { TakeoverRuntime } from './src/services/takeover-runtime.js';
      import { TakeoverQueueStore } from './src/services/takeover-queue-store.js';
      import { TakeoverAttachments } from './src/services/takeover-attachments.js';
      import { TakeoverConfig } from './src/services/takeover-config.js';
      ${body}
    `, { cwd: process.cwd(), encoding: 'utf8', timeout: 20_000 });
    const makeRuntime = (now: number, receiptPath: string) => `
      const store = new TakeoverQueueStore(${JSON.stringify(f.dbPath)}, () => ${now});
      const runtime = new TakeoverRuntime({ store,
        attachments: new TakeoverAttachments(${JSON.stringify(f.attachmentRoot)}, () => ${now}),
        now: () => ${now}, download: async () => {},
        send: async (target, text, uuid) => { writeFileSync(${JSON.stringify(receiptPath)}, JSON.stringify({ target, uuid })); process.exit(86); }
      });`;
    const firstPath = join(f.root, 'receipt.json');
    const seeded = child(`${makeRuntime(received, firstPath)}
      runtime.queue().enqueue(${JSON.stringify(input('om_input', { resources: [] }))});
      await runtime.receipt(${JSON.stringify(input())});`);
    expect(seeded.status, String(seeded.stderr)).toBe(86);
    const first = JSON.parse(readFileSync(firstPath, 'utf8'));
    expect(f.store.pendingReceipts('cli_test')[0].receiptId).toBe(first.uuid);
    f.enable(false);
    await f.runtime.maintain('cli_test');
    expect(f.sent[0][2]).toBe(first.uuid);
    f.clock.now += TTL;
    const expiryPath = join(f.root, 'expiry.json');
    const expired = child(`${makeRuntime(f.clock.now, expiryPath)} await runtime.maintain('cli_test');`);
    expect(expired.status, String(expired.stderr)).toBe(86);
    const expiry = JSON.parse(readFileSync(expiryPath, 'utf8'));
    expect(f.store.pendingExpiryNotices('cli_test')[0].noticeId).toBe(expiry.uuid);
    expect(expiry.uuid).not.toBe(first.uuid);
    await f.runtime.maintain('cli_test');
    expect(f.sent.at(-1)![2]).toBe(expiry.uuid);
    expect(f.store.pendingExpiryNotices('cli_test')).toEqual([]);
    expect(f.store.pendingReceipts('cli_test')).toEqual([]);
  });
});