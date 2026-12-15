import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { TakeoverQueueStore, type TakeoverQueueInput } from '../src/services/takeover-queue-store.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { spawnSyncTsEvalWithRepoImports, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const TTL = 72 * 60 * 60 * 1000;
const received = 1_800_000_000_000;
const roots: string[] = [];
const handles: { close(): void }[] = [];
function path() {
  const root = mkdtempSync(join(tmpdir(), 'takeover-queue-'));
  roots.push(root);
  return join(root, 'private', 'queue.sqlite');
}
function open(file: string, now = () => received) {
  const store = new TakeoverQueueStore(file, now);
  handles.push(store);
  return store;
}
function inspect(file: string): DatabaseSyncLike {
  const db = openDatabaseSyncOrThrow(file);
  handles.push(db);
  return db;
}
function input(messageId = 'om_one', overrides: Partial<TakeoverQueueInput> = {}): TakeoverQueueInput {
  return {
    appId: 'cli_one', sessionKey: 'oc_chat:om_topic', messageId,
    chatId: 'oc_chat', senderId: 'ou_authenticated', replyInThread: true, receivedAtMs: received,
    rawEventJson: JSON.stringify({ message: { message_id: messageId, content: '{"text":"original"}', create_time: '1' }, sender: { sender_id: { open_id: 'ou_authenticated' } }, forwardSeed: { messageId: 'om_forward' } }),
    attachments: [{ resourceKey: 'file_original', messageId, type: 'file', name: 'original.txt' }],
    ...overrides,
  };
}
afterEach(() => {
  for (const handle of handles.splice(0)) { try { handle.close(); } catch {} }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('TakeoverQueueStore real SQLite', () => {
  it('does no filesystem work until enqueue and creates private durable storage', () => {
    const file = path();
    const store = open(file);
    expect(store.pending('cli_one', 'session')).toEqual([]);
    expect(store.snapshot('cli_one', 'session')).toEqual({ depth: 0, oldestReceivedAtMs: null });
    expect(store.expire()).toBe(0);
    expect(store.pendingExpiryNotices('cli_one')).toEqual([]);
    expect(store.pendingReceipts('cli_one')).toEqual([]);
    expect(store.appPending('cli_one')).toEqual([]);
    expect(store.markReceiptSent(input(), 'om_receipt')).toBe(false);
    expect(store.markExpiryNotified(input())).toBe(false);
    expect(existsSync(dirname(file))).toBe(false);
    expect(store.enqueue(input()).kind).toBe('queued');
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    store.close();
    expect(readFileSync(file).subarray(0, 16).toString()).toBe('SQLite format 3\0');
    expect(open(file).pending('cli_one', 'oc_chat:om_topic')).toHaveLength(1);
  });

  it('finds exact pending receipts beyond a maintenance page and retains off-mode tombstones', () => {
    let now = received;
    const file = path();
    let store = open(file, () => now);
    const last = input('om_last', { sessionKey: 'session-last' });
    expect(store.has(last)).toBe(false);
    expect(store.pendingReceipt(last)).toBeUndefined();
    expect(existsSync(dirname(file))).toBe(false);
    for (let n = 0; n < 260; n++) store.enqueue(input(`om_${n}`, { sessionKey: `session-${n}` }));
    store.enqueue(last);
    expect(store.pendingReceipts(last.appId)).toHaveLength(256);
    const receipt = store.pendingReceipt(last);
    expect(receipt).toMatchObject({ appId: last.appId, sessionKey: last.sessionKey,
      messageId: last.messageId, senderId: last.senderId, kind: 'queued' });
    expect(receipt).not.toHaveProperty('rawEventJson');
    expect(receipt).not.toHaveProperty('attachments');
    expect(store.has({ ...last, appId: 'cli_other' })).toBe(false);
    expect(store.has({ ...last, sessionKey: 'other' })).toBe(false);
    expect(store.markReceiptSent(last, 'om_ack')).toBe(true);
    expect(store.pendingReceipt(last)).toBeUndefined();
    now += TTL;
    store.expire();
    store.expire();
    store.close();
    store = open(file, () => now);
    expect(store.has(last)).toBe(true);
    expect(store.pendingReceipt(last)).toBeUndefined();
    expect(store.pending(last.appId, last.sessionKey)).toEqual([]);
  });

  it('preserves the first original, target, expiry and FIFO sequence across duplicate delivery and reopen', () => {
    const file = path();
    const store = open(file);
    const first = input();
    expect(store.enqueue(first)).toEqual({ kind: 'queued', sequence: 1, expiresAtMs: received + TTL });
    expect(store.enqueue(input('om_two', { receivedAtMs: received - 10 }))).toMatchObject({ kind: 'queued', sequence: 2 });
    first.attachments[0]!.name = 'caller mutation';
    store.close();
    const next = open(file);
    expect(next.enqueue(input('om_one', { chatId: 'oc_other', senderId: 'ou_attacker', replyInThread: false, receivedAtMs: received + 100, rawEventJson: '{"changed":true}', attachments: [] })))
      .toEqual({ kind: 'duplicate', sequence: 1, expiresAtMs: received + TTL });
    const originals = next.pending('cli_one', 'oc_chat:om_topic');
    expect(originals.map(row => row.messageId)).toEqual(['om_one', 'om_two']);
    expect(originals[0]).toEqual({ ...input(), sequence: 1, expiresAtMs: received + TTL });
    originals[0]!.attachments[0]!.name = 'reader mutation';
    expect(next.pending('cli_one', 'oc_chat:om_topic')[0]!.attachments).toEqual(input().attachments);
    expect(next.snapshot('cli_one', 'oc_chat:om_topic')).toEqual({ depth: 2, oldestReceivedAtMs: received - 10 });
  });

  it('accepts exactly 50 pending, permanently dedupes a full rejection and never resets sequence', () => {
    let now = received;
    const file = path();
    let store = open(file, () => now);
    for (let n = 1; n <= 50; n++) expect(store.enqueue(input(`om_${n}`))).toMatchObject({ kind: 'queued', sequence: n });
    expect(store.enqueue(input('om_51'))).toEqual({ kind: 'full', expiresAtMs: received + TTL });
    expect(store.enqueue(input('om_1')).kind).toBe('duplicate');
    expect(store.snapshot('cli_one', 'oc_chat:om_topic').depth).toBe(50);
    now += TTL;
    expect(store.expire()).toBe(50);
    store.close();
    store = open(file, () => now);
    expect(store.enqueue(input('om_51', { receivedAtMs: now })).kind).toBe('duplicate');
    expect(store.enqueue(input('om_1', { receivedAtMs: now })).kind).toBe('duplicate');
    expect(store.enqueue(input('om_52', { receivedAtMs: now }))).toEqual({ kind: 'queued', sequence: 51, expiresAtMs: now + TTL });
    const rejected = inspect(file).prepare("SELECT status, raw_event_json, attachments_json FROM takeover_queue WHERE message_id='om_51'").get();
    expect(rejected).toEqual({ status: 'full', raw_event_json: null, attachments_json: null });
  });

  it('separates all three key components without delimiter collisions', () => {
    const store = open(path());
    const records = [input(), input('om_one', { appId: 'cli_two' }), input('om_one', { sessionKey: 'other' }), input('om_two'),
      input('c', { appId: 'a:b', sessionKey: 'a' }), input('c', { appId: 'a', sessionKey: 'b:a' })];
    for (const record of records) expect(store.enqueue(record).kind).toBe('queued');
    for (const record of records) expect(store.enqueue(record).kind).toBe('duplicate');
    expect(store.pending('cli_one', 'oc_chat:om_topic').map(row => row.messageId)).toEqual(['om_one', 'om_two']);
    expect(store.pending('cli_two', 'oc_chat:om_topic')).toHaveLength(1);
    expect(store.pending('a:b', 'a')).toHaveLength(1);
    expect(store.pending('a', 'b:a')).toHaveLength(1);
  });

  it('expires exactly at host receipt plus 72h, atomically removes originals and retains durable exact-key notice duty', () => {
    let now = received + TTL - 1;
    const file = path();
    let store = open(file, () => now);
    const one = input();
    const two = input('om_one', { sessionKey: 'other', replyInThread: false });
    const otherApp = input('om_one', { appId: 'cli_two' });
    for (const record of [one, two, otherApp]) store.enqueue(record);
    expect(store.expire()).toBe(0);
    expect(store.pendingExpiryNotices('cli_one')).toEqual([]);
    expect(store.markExpiryNotified(one)).toBe(false);
    now++;
    expect(store.expire()).toBe(3);
    expect(store.expire()).toBe(0);
    expect(store.pending(one.appId, one.sessionKey)).toEqual([]);
    expect(store.snapshot(one.appId, one.sessionKey)).toEqual({ depth: 0, oldestReceivedAtMs: null });
    const notices = store.pendingExpiryNotices('cli_one');
    expect(notices).toHaveLength(2);
    expect(new Set(notices.map(row => row.noticeId)).size).toBe(2);
    expect(notices.find(row => row.sessionKey === one.sessionKey)).toEqual({ appId: one.appId, sessionKey: one.sessionKey, messageId: one.messageId, chatId: one.chatId, senderId: one.senderId, replyInThread: true, noticeId: expect.any(String) });
    expect(inspect(file).prepare('SELECT status, raw_event_json, attachments_json, received_at_ms, expires_at_ms FROM takeover_queue').all())
      .toEqual(Array.from({ length: 3 }, () => ({ status: 'expired', raw_event_json: null, attachments_json: null, received_at_ms: received, expires_at_ms: received + TTL })));
    store.close();
    store = open(file, () => now);
    // A provider duplicate/unknown result is NOT a success receipt: leave the duty alone.
    expect(store.pendingExpiryNotices('cli_one')).toEqual(notices);
    expect(store.markExpiryNotified({ ...one, messageId: 'wrong' })).toBe(false);
    expect(store.markExpiryNotified(one)).toBe(true);
    expect(store.markExpiryNotified(one)).toBe(false);
    store.close();
    store = open(file, () => now);
    expect(store.pendingExpiryNotices('cli_one')).toEqual(notices.filter(row => row.sessionKey === 'other'));
    expect(store.pendingExpiryNotices('cli_two')).toHaveLength(1);
    expect(store.enqueue(input('om_one', { receivedAtMs: now, senderId: 'ou_new' })).kind).toBe('duplicate');
  });

  it('keeps an already-expired inbound tombstone without ever storing its original', () => {
    const file = path();
    const store = open(file, () => received + TTL);
    expect(store.enqueue(input())).toEqual({ kind: 'expired', expiresAtMs: received + TTL });
    expect(store.enqueue(input()).kind).toBe('duplicate');
    expect(store.pendingExpiryNotices('cli_one')).toHaveLength(1);
    expect(inspect(file).prepare('SELECT raw_event_json, attachments_json FROM takeover_queue').get()).toEqual({ raw_event_json: null, attachments_json: null });
  });

  it('never returns expired payloads and retires that session before capacity admission', () => {
    let now = received;
    const file = path();
    const store = open(file, () => now);
    for (let n = 0; n < 50; n++) store.enqueue(input(`om_${n}`));
    now += TTL;
    expect(store.enqueue(input('om_new', { receivedAtMs: now })).kind).toBe('queued');
    expect(store.pending('cli_one', 'oc_chat:om_topic').map(row => row.messageId)).toEqual(['om_new']);
    expect(store.pendingExpiryNotices('cli_one')).toHaveLength(50);
    now += TTL;
    expect(store.pending('cli_one', 'oc_chat:om_topic')).toEqual([]);
    expect(inspect(file).prepare('SELECT COUNT(*) AS n FROM takeover_queue WHERE raw_event_json IS NOT NULL OR attachments_json IS NOT NULL').get()).toEqual({ n: 0 });
  });

  it('bounds expiry and notification batches and can drain a backlog without admission enabled', () => {
    let now = received;
    const file = path();
    let store = open(file, () => now);
    for (let n = 0; n < 270; n++) store.enqueue(input(`om_${n}`, { sessionKey: `session_${n}` }));
    store.close();
    now += TTL;
    store = open(file, () => now); // No feature flag or new enqueue is required for old obligations.
    expect(store.expire()).toBe(256);
    expect(store.expire()).toBe(14);
    expect(store.expire()).toBe(0);
    const first = store.pendingExpiryNotices('cli_one');
    expect(first).toHaveLength(256);
    for (const notice of first) expect(store.markExpiryNotified(notice)).toBe(true);
    const second = store.pendingExpiryNotices('cli_one');
    expect(second).toHaveLength(14);
    expect(new Set([...first, ...second].map(row => row.messageId)).size).toBe(270);
    const receipts = store.pendingReceipts('cli_one');
    expect(receipts).toHaveLength(256);
    for (const receipt of receipts) expect(store.markReceiptSent(receipt, `sent_${receipt.messageId}`)).toBe(true);
    expect(store.pendingReceipts('cli_one')).toHaveLength(14);
  });

  it.each(['receipt', 'expiry'] as const)('keyset-pages every %s duty across ACKed cursor rows without crossing apps', duty => {
    let now = received;
    const store = open(path(), () => now);
    for (let n = 0; n < 270; n++) store.enqueue(input(`m${String(n).padStart(3, '0')}`, {
      sessionKey: `s${Math.floor(n / 30)}`, receivedAtMs: received + n % 3,
    }));
    store.enqueue(input('foreign', { appId: 'cli_two' }));
    now += TTL + 3;
    store.expire(); store.expire();
    const page = (after?: { sessionKey: string; messageId: string }) => duty === 'receipt'
      ? store.pendingReceipts('cli_one', 17, after) : store.pendingExpiryNotices('cli_one', 17, after);
    const first = page();
    expect(first).toHaveLength(17);
    const cursor = first.at(-1)!;
    if (duty === 'receipt') store.markReceiptSent(cursor, 'om_ack');
    else store.markExpiryNotified(cursor);
    let after = cursor;
    const seen = [...first];
    for (let n = 0; n < 20; n++) {
      const next = page(after);
      if (!next.length) break;
      expect(next.length).toBeLessThanOrEqual(17);
      seen.push(...next); after = next.at(-1)!;
    }
    expect(seen).toHaveLength(270);
    expect(new Set(seen.map(row => row.messageId)).size).toBe(270);
    expect(seen.every(row => row.appId === 'cli_one')).toBe(true);
    expect(page(after)).toEqual([]);
    expect(page()[0].messageId).toBe(first[0].messageId); // UNKNOWN predecessors survive.
  });

  it('rolls back a failed enqueue and failed expiry with no partial payload or notice transition', () => {
    let now = received;
    const file = path();
    const store = open(file, () => now);
    store.enqueue(input('om_one'));
    const db = inspect(file);
    db.exec("CREATE TRIGGER reject_insert BEFORE INSERT ON takeover_queue WHEN NEW.message_id='om_two' BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END;");
    expect(() => store.enqueue(input('om_two'))).toThrow('injected insert failure');
    db.exec('DROP TRIGGER reject_insert');
    expect(store.enqueue(input('om_two'))).toMatchObject({ kind: 'queued', sequence: 2 });
    db.exec("CREATE TRIGGER reject_expiry BEFORE UPDATE ON takeover_queue WHEN NEW.status='expired' AND NEW.message_id='om_two' BEGIN SELECT RAISE(ABORT, 'injected expiry failure'); END;");
    now += TTL;
    expect(() => store.expire()).toThrow('injected expiry failure');
    expect(db.prepare("SELECT COUNT(*) AS n FROM takeover_queue WHERE status='pending' AND raw_event_json IS NOT NULL AND attachments_json IS NOT NULL").get()).toEqual({ n: 2 });
    expect(store.pendingExpiryNotices('cli_one')).toEqual([]);
    db.exec('DROP TRIGGER reject_expiry');
    expect(store.expire()).toBe(2);
    expect(store.pendingExpiryNotices('cli_one')).toHaveLength(2);
  });

  it('persists stable admission receipt duty, immutable targets and exact-key successful send ACKs', () => {
    const file = path();
    let store = open(file);
    const one = input();
    const other = input('om_one', { sessionKey: 'other' });
    store.enqueue(one); store.enqueue(other);
    const receipts = store.pendingReceipts('cli_one');
    expect(receipts).toHaveLength(2);
    expect(new Set(receipts.map(row => row.receiptId)).size).toBe(2);
    expect(receipts.find(row => row.sessionKey === one.sessionKey)).toEqual({
      appId: one.appId, sessionKey: one.sessionKey, messageId: one.messageId,
      chatId: one.chatId, senderId: one.senderId, replyInThread: true,
      kind: 'queued', sequence: 1, receivedAtMs: received, expiresAtMs: received + TTL, receiptId: expect.any(String),
    });
    store.close(); store = open(file);
    expect(store.enqueue({ ...one, senderId: 'ou_changed', chatId: 'oc_changed' }).kind).toBe('duplicate');
    // Lost/unknown send results leave the same durable UUID and target for retry.
    expect(store.pendingReceipts('cli_one')).toEqual(receipts);
    expect(store.pendingReceipts('cli_two')).toEqual([]);
    expect(store.markReceiptSent({ ...one, appId: 'cli_two' }, 'om_receipt')).toBe(false);
    expect(() => store.markReceiptSent(one, '')).toThrow();
    expect(store.markReceiptSent(one, 'om_receipt')).toBe(true);
    expect(store.markReceiptSent(one, 'om_late_receipt')).toBe(false);
    store.close(); store = open(file);
    expect(store.pendingReceipts('cli_one')).toEqual(receipts.filter(row => row.sessionKey === 'other'));
    expect(store.pending(one.appId, one.sessionKey)).toHaveLength(1); // Sending a receipt cannot consume input.
    expect(inspect(file).prepare('SELECT receipt_status,receipt_message_id FROM takeover_queue WHERE app_id=? AND session_key=? AND message_id=?')
      .get(one.appId, one.sessionKey, one.messageId)).toEqual({ receipt_status: 'sent', receipt_message_id: 'om_receipt' });
  });

  it('retains full and expired admission receipts without original payloads', () => {
    const file = path();
    const store = open(file, () => received);
    for (let n = 0; n < 50; n++) store.enqueue(input(`om_${n}`));
    store.enqueue(input('full'));
    store.enqueue(input('expired', { receivedAtMs: received - TTL }));
    expect(store.pendingReceipts('cli_one').filter(row => row.kind !== 'queued').map(row => [row.messageId, row.kind]).sort())
      .toEqual([['expired', 'expired'], ['full', 'full']]);
    expect(store.enqueue(input('full')).kind).toBe('duplicate');
    expect(store.pendingReceipts('cli_one')).toHaveLength(52);
    expect(inspect(file).prepare("SELECT COUNT(*) AS n FROM takeover_queue WHERE status<>'pending' AND (raw_event_json IS NOT NULL OR attachments_json IS NOT NULL)").get()).toEqual({ n: 0 });
  });

  it('enumerates original attachment references by app in bounded resumable pages until TTL', () => {
    let now = received;
    const store = open(path(), () => now);
    for (let n = 0; n < 65; n++) store.enqueue(input(`om_${n}`, { sessionKey: `session_${n}` }));
    store.enqueue(input('foreign', { appId: 'cli_two' }));
    const first = store.appPending('cli_one');
    expect(first).toHaveLength(50);
    const second = store.appPending('cli_one', 50, first.at(-1));
    expect(second).toHaveLength(15);
    expect(new Set([...first, ...second].map(row => row.messageId)).size).toBe(65);
    expect([...first, ...second].every(row => row.appId === 'cli_one' && row.attachments[0]!.resourceKey === 'file_original')).toBe(true);
    expect(store.appPending('cli_two')).toHaveLength(1);
    expect(() => store.appPending('cli_one', 0)).toThrow();
    expect(() => store.appPending('cli_one', Number.NaN)).toThrow();
    now += TTL;
    expect(store.appPending('cli_one')).toEqual([]);
    expect(store.pendingExpiryNotices('cli_one')).toHaveLength(65);
  });

  it('recovers committed original and expiry duty across independent process exits without close', () => {
    const file = path();
    const run = (body: string) => spawnSyncTsEvalWithRepoImports(`
      import { TakeoverQueueStore } from './src/services/takeover-queue-store.js';
      ${body}
      process.exit(86);
    `, { cwd: process.cwd(), encoding: 'utf8', timeout: 20_000 });
    const seeded = run(`const store = new TakeoverQueueStore(${JSON.stringify(file)}, () => ${received}); store.enqueue(${JSON.stringify(input())});`);
    expect(seeded.status, String(seeded.stderr)).toBe(86);
    const reopened = open(file);
    expect(reopened.pending('cli_one', 'oc_chat:om_topic')[0]).toEqual({ ...input(), sequence: 1, expiresAtMs: received + TTL });
    reopened.close();
    const expired = run(`const store = new TakeoverQueueStore(${JSON.stringify(file)}, () => ${received + TTL}); if (store.expire() !== 1) throw Error('expiry missing');`);
    expect(expired.status, String(expired.stderr)).toBe(86);
    const recovered = open(file, () => received + TTL);
    expect(recovered.pending('cli_one', 'oc_chat:om_topic')).toEqual([]);
    expect(recovered.pendingExpiryNotices('cli_one')).toHaveLength(1);
    expect(recovered.enqueue(input()).kind).toBe('duplicate');
  });

  it('recovers the pre-transaction state after process death between expiry and insert', () => {
    const file = path();
    const seed = open(file);
    seed.enqueue(input());
    const receipts = seed.pendingReceipts('cli_one');
    seed.close();
    const child = spawnSyncTsEvalWithRepoImports(`
      import { TakeoverQueueStore } from './src/services/takeover-queue-store.js';
      const store = new TakeoverQueueStore(${JSON.stringify(file)}, () => ${received + TTL});
      const value = ${JSON.stringify(input('om_new', { receivedAtMs: received + TTL }))};
      // Serialization is inside the real enqueue transaction, after old-row expiry.
      value.attachments = [{ toJSON() { process.exit(86); } }];
      store.enqueue(value);
      throw Error('crash boundary not reached');
    `, { cwd: process.cwd(), encoding: 'utf8', timeout: 20_000 });
    expect(child.status, String(child.stderr)).toBe(86);
    const recovered = open(file, () => received + TTL);
    expect(recovered.pendingReceipts('cli_one')).toEqual(receipts);
    expect(recovered.pendingExpiryNotices('cli_one')).toEqual([]);
    expect(inspect(file).prepare('SELECT message_id,status,raw_event_json,attachments_json FROM takeover_queue').all())
      .toEqual([{ message_id: 'om_one', status: 'pending', raw_event_json: input().rawEventJson, attachments_json: JSON.stringify(input().attachments) }]);
    expect(recovered.expire()).toBe(1);
    expect(recovered.enqueue(input('om_new', { receivedAtMs: received + TTL }))).toMatchObject({ kind: 'queued', sequence: 2 });
  });

  it('clears expired original bytes from the database and leaves no rollback journal', () => {
    let now = received;
    const file = path();
    const store = open(file, () => now);
    const marker = 'takeover-private-original-7fd8b301';
    store.enqueue(input('om_private', { rawEventJson: JSON.stringify({ message: marker.repeat(1_000) }), attachments: [{ resourceKey: marker }] }));
    expect(readFileSync(file).includes(Buffer.from(marker))).toBe(true);
    now += TTL;
    expect(store.expire()).toBe(1);
    store.close();
    expect(readFileSync(file).includes(Buffer.from(marker))).toBe(false);
    expect(existsSync(`${file}-journal`)).toBe(false);
    expect(existsSync(`${file}-wal`)).toBe(false);
  });

  it('serializes competing processes at the shared capacity and dedupe boundary', async () => {
    const file = path();
    const store = open(file);
    store.enqueue(input('seed'));
    const children = ['a', 'b'].map(prefix => spawnTsEvalWithRepoImports(`
      import { TakeoverQueueStore } from './src/services/takeover-queue-store.js';
      const store = new TakeoverQueueStore(${JSON.stringify(file)}, () => ${received});
      process.stdout.write('ready\\n');
      await new Promise(resolve => process.stdin.once('data', resolve));
      const base = ${JSON.stringify(input('shared'))};
      const outcomes = [store.enqueue(base).kind];
      for (let n=0;n<40;n++) outcomes.push(store.enqueue({...base,messageId:${JSON.stringify(prefix)}+n}).kind);
      store.close();
      console.log(JSON.stringify(outcomes));
      process.stdin.destroy();
    `, { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] }));
    const completions = children.map(child => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = ''; let stderr = '';
      child.stdout!.on('data', chunk => { stdout += String(chunk); });
      child.stderr!.on('data', chunk => { stderr += String(chunk); });
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    }));
    const deadline = setTimeout(() => { for (const child of children) child.kill('SIGKILL'); }, 15_000);
    try {
      await Promise.all(children.map(child => new Promise<void>((resolve, reject) => {
        child.stdout!.once('data', chunk => String(chunk).includes('ready') ? resolve() : reject(Error('missing readiness')));
        child.once('error', reject);
        child.once('exit', () => reject(Error('child exited before readiness')));
      })));
      for (const child of children) child.stdin!.end('go');
      const results = await Promise.all(completions);
      for (const result of results) expect(result.code, result.stderr).toBe(0);
      const kinds = results.flatMap(result => JSON.parse(result.stdout.trim().split('\n').at(-1)!) as string[]);
      expect(kinds.filter(kind => kind === 'queued')).toHaveLength(49);
      expect(kinds.filter(kind => kind === 'duplicate')).toHaveLength(1);
      expect(kinds.filter(kind => kind === 'full')).toHaveLength(32);
      const rows = store.pending('cli_one', 'oc_chat:om_topic');
      expect(rows.map(row => row.sequence)).toEqual(Array.from({ length: 50 }, (_, n) => n + 1));
      expect(new Set(rows.map(row => row.messageId)).size).toBe(50);
    } finally {
      clearTimeout(deadline);
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(completions);
    }
  });
});