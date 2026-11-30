import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DurableOutboxRecord, OutboxAttempt } from '../src/services/durable-coordination.js';
import {
  classifyDeterministicLarkOutboxRefusal,
  deliverDurableLarkOutbox,
  discardedLarkOutboxError,
  durableLarkOutboxMessage, durableReplyFileContent,
  isDiscardedLarkOutboxReceipt,
  LARK_OUTBOX_IDEMPOTENCY_TTL_MS,
  parseDurableLarkOutboxRecord,
  reconcileAmbiguousLarkOutbox,
} from '../src/services/durable-lark-outbox.js';
import { LarkApiError, LARK_CODE_BOT_NOT_IN_CHAT, LARK_CODE_CHAT_SEND_RESTRICTED } from '../src/im/lark/lark-errors.js';
import { startDurableOutboxPump } from '../src/services/durable-outbox-pump.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { MessageUpdateExpiredError, MessageWithdrawnError } from '../src/im/lark/client.js';
import { TopicSendError } from '../src/cli/topic-send-guard.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function row(overrides: Partial<Parameters<typeof durableLarkOutboxMessage>[0]> = {}): DurableOutboxRecord {
  const message = durableLarkOutboxMessage({
    messageId: 'outbox-1',
    sessionKey: 'om_root::cli_test',
    larkAppId: 'cli_test',
    target: { kind: 'send', chatId: 'oc_chat' },
    content: 'hello',
    msgType: 'text',
    providerUuid: 'bts_0123456789abcdef0123456789abcdef',
    hookContext: { sessionId: 'session-1' },
    createdAt: 1_000,
    visibleAt: 1_000,
    ...overrides,
  });
  return {
    ...message,
    state: 'attempting',
    originEpoch: 1,
    attempts: 1,
    updatedAt: 1_000,
  };
}

function context(record: DurableOutboxRecord, attempt = 1, signal = new AbortController().signal) {
  const outboxAttempt: OutboxAttempt = {
    record: { ...record, state: 'attempting', attempts: attempt },
    workerId: 'outbox-worker',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempt,
  };
  return { attempt: outboxAttempt, signal };
}

function deps() {
  return {
    sendMessage: vi.fn(async () => 'om_sent'),
    replyMessage: vi.fn(async () => 'om_replied'),
    updateMessage: vi.fn(async () => true),
  };
}

describe('durable Lark outbox adapter', () => {
  it('builds and revalidates a frozen provider identity', () => {
    const record = row({
      target: { kind: 'reply', messageId: 'om_parent', replyInThread: true },
    });
    expect(parseDurableLarkOutboxRecord(record)).toEqual({
      version: 1,
      type: 'botmux.lark.outbound',
      messageId: 'outbox-1',
      larkAppId: 'cli_test',
      target: { kind: 'reply', messageId: 'om_parent', replyInThread: true },
      content: 'hello',
      msgType: 'text',
      providerUuid: 'bts_0123456789abcdef0123456789abcdef',
      hookContext: { sessionId: 'session-1' },
    });

    expect(() => row({ providerUuid: 'x'.repeat(51) })).toThrow(/1\.\.50/);
    expect(() => parseDurableLarkOutboxRecord({ ...record, messageId: 'outbox-other' }))
      .toThrow(/identity/);
  });

  it('sends with the stable UUID and a revalidated first-attempt hook fence', async () => {
    const record = row();
    const transport = deps();
    const beforeEffect = vi.fn();
    const beforeHook = vi.fn();
    const hookOrigin = {
      ipcPort: 9999,
      sessionId: 'session-1',
      capability: 'frozen-capability',
      turnId: 'turn-1',
      dispatchAttempt: 1,
    };
    const result = await deliverDurableLarkOutbox(
      record,
      context(record),
      transport,
      {
        now: () => 2_000,
        beforeEffect,
        hookAuthority: async () => ({ beforeHook, hookOrigin }),
      },
    );

    expect(result).toEqual({
      kind: 'delivered',
      receipt: {
        provider: 'lark',
        providerMessageId: 'om_sent',
        providerUuid: 'bts_0123456789abcdef0123456789abcdef',
        operation: 'send',
        targetId: 'oc_chat',
      },
    });
    expect(beforeEffect).toHaveBeenCalledOnce();
    expect(transport.sendMessage).toHaveBeenCalledWith(
      'cli_test',
      'oc_chat',
      'hello',
      'text',
      'bts_0123456789abcdef0123456789abcdef',
      { sessionId: 'session-1' },
      { beforeHook, hookOrigin },
    );
    expect(transport.replyMessage).not.toHaveBeenCalled();
  });

  it('replies to the frozen parent and suppresses hooks during UUID reconciliation', async () => {
    const record = row({
      target: { kind: 'reply', messageId: 'om_parent', replyInThread: true },
    });
    const transport = deps();
    const hookAuthority = vi.fn();
    const result = await deliverDurableLarkOutbox(
      record,
      context(record, 2),
      transport,
      { now: () => 2_000, hookAuthority },
    );

    expect(result.kind).toBe('delivered');
    expect(hookAuthority).not.toHaveBeenCalled();
    expect(transport.replyMessage).toHaveBeenCalledWith(
      'cli_test',
      'om_parent',
      'hello',
      'text',
      true,
      'bts_0123456789abcdef0123456789abcdef',
      { sessionId: 'session-1' },
      { suppressHook: true },
    );
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('updates one stable card target idempotently through the durable outbox', async () => {
    const record = row({ target: { kind: 'update', messageId: 'om_card' }, msgType: 'interactive' });
    const transport = deps();
    const result = await deliverDurableLarkOutbox(
      record,
      context(record),
      transport,
      { now: () => 2_000 },
    );

    expect(result).toEqual({
      kind: 'delivered',
      receipt: {
        provider: 'lark',
        providerMessageId: 'om_card',
        providerUuid: 'bts_0123456789abcdef0123456789abcdef',
        operation: 'update',
        targetId: 'om_card',
      },
    });
    expect(transport.updateMessage).toHaveBeenCalledWith('cli_test', 'om_card', 'hello');
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(transport.replyMessage).not.toHaveBeenCalled();
  });

  it('uses the provider UUID window for bounded safe retry', async () => {
    const record = row();
    const transport = deps();
    const error = Object.assign(new Error('gateway unavailable'), { status: 503 });
    transport.sendMessage.mockRejectedValue(error);
    const result = await deliverDurableLarkOutbox(
      record,
      context(record),
      transport,
      { now: () => 2_000, retryDelaysMs: [5_000] },
    );

    expect(result).toEqual({
      kind: 'retry',
      visibleAt: 7_000,
      error: 'gateway unavailable',
      proof: 'stable_target_idempotency',
    });
  });

  it('stops retrying before the provider UUID window expires', async () => {
    const record = row();
    const transport = deps();
    transport.sendMessage.mockRejectedValue(Object.assign(new Error('timeout'), { status: 503 }));
    const result = await deliverDurableLarkOutbox(
      record,
      context(record, 3),
      transport,
      {
        now: () => record.createdAt + LARK_OUTBOX_IDEMPOTENCY_TTL_MS - 30_000,
        retryDelaysMs: [1_000],
      },
    );

    expect(result).toMatchObject({ kind: 'ambiguous' });
    if (result.kind === 'ambiguous') expect(result.error).toContain('dedupe window is exhausted');
  });

  it('never retargets a withdrawn reply under the same UUID and discards it terminally', async () => {
    const record = row({
      target: { kind: 'reply', messageId: 'om_parent', replyInThread: true },
    });
    const transport = deps();
    transport.replyMessage.mockRejectedValue(new MessageWithdrawnError('om_parent'));
    const result = await deliverDurableLarkOutbox(
      record,
      context(record),
      transport,
      { now: () => 2_000 },
    );

    expect(result).toMatchObject({
      kind: 'delivered',
      receipt: {
        provider: 'lark',
        operation: 'reply',
        targetId: 'om_parent',
        disposition: 'discarded',
        reason: 'message_withdrawn',
      },
    });
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['withdrawn', new MessageWithdrawnError('om_card'), 'message_withdrawn'],
    ['expired', new MessageUpdateExpiredError('om_card'), 'message_update_expired'],
    ['unavailable topic', new TopicSendError('TOPIC_SEND_BLOCKED', 'withdrawn'), 'topic_unavailable'],
  ] as const)('terminally discards a %s card update and unblocks the next SQLite outbox row', async (
    _case,
    terminalError,
    reason,
  ) => {
    let now = 10;
    const dir = mkdtempSync(join(tmpdir(), 'botmux-lark-outbox-terminal-update-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const acquired = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'session-owner',
      leaseDurationMs: 1_000,
    });
    if (acquired.kind !== 'acquired') throw new Error('expected Session lease');
    await store.enqueueOutbox({
      lease: acquired.lease,
      message: durableLarkOutboxMessage({
        messageId: `control-update-${reason}`,
        sessionKey: 'om_root::cli_test',
        larkAppId: 'cli_test',
        target: { kind: 'update', messageId: 'om_card' },
        content: '{"card":"settled"}',
        msgType: 'interactive',
        providerUuid: `update_${reason}`,
        createdAt: 1,
        visibleAt: 1,
      }),
    });
    await store.enqueueOutbox({
      lease: acquired.lease,
      message: durableLarkOutboxMessage({
        messageId: `notice-${reason}`,
        sessionKey: 'om_root::cli_test',
        larkAppId: 'cli_test',
        target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
        content: 'follow-up',
        providerUuid: `notice_${reason}`,
        createdAt: 2,
        visibleAt: 2,
      }),
    });
    const transport = deps();
    transport.updateMessage.mockRejectedValueOnce(terminalError);
    const pump = startDurableOutboxPump({
      store,
      workerId: `outbox-${reason}`,
      concurrency: 1,
      batchSize: 2,
      intervalMs: 60_000,
      now: () => now,
      deliver: (record, deliveryContext) => deliverDurableLarkOutbox(
        record,
        deliveryContext,
        transport,
        { now: () => now },
      ),
    });
    await pump.ready;

    expect(await store.readOutbox(`control-update-${reason}`)).toMatchObject({
      state: 'delivered',
      receipt: { disposition: 'discarded', reason },
    });
    expect(await store.readOutbox(`notice-${reason}`)).toMatchObject({ state: 'delivered' });
    expect(transport.replyMessage).toHaveBeenCalledWith(
      'cli_test',
      'om_root',
      'follow-up',
      'text',
      true,
      `notice_${reason}`,
      undefined,
      { suppressHook: true },
    );
    await pump.stop();
    await store.close();
    now++;
  });

  it('safely retries an update whose topic availability check failed before PATCH', async () => {
    const record = row({ target: { kind: 'update', messageId: 'om_card' }, msgType: 'interactive' });
    const transport = deps();
    transport.updateMessage.mockRejectedValueOnce(
      new TopicSendError('TOPIC_SEND_CHECK_FAILED', 'lookup unavailable'),
    );
    const result = await deliverDurableLarkOutbox(
      record,
      context(record),
      transport,
      { now: () => 2_000, retryDelaysMs: [500] },
    );

    expect(result).toMatchObject({
      kind: 'retry',
      visibleAt: 2_500,
      proof: 'no_side_effect',
    });
  });

  it('retries safely when authority fails before the provider call', async () => {
    const record = row();
    const transport = deps();
    const result = await deliverDurableLarkOutbox(
      record,
      context(record),
      transport,
      {
        now: () => 2_000,
        retryDelaysMs: [500],
        beforeEffect: async () => { throw new Error('stale Session epoch'); },
      },
    );

    expect(result).toMatchObject({
      kind: 'retry',
      visibleAt: 2_500,
      proof: 'no_side_effect',
    });
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('retries an already-aborted attempt without invoking the provider', async () => {
    const record = row();
    const transport = deps();
    const controller = new AbortController();
    controller.abort();
    const result = await deliverDurableLarkOutbox(
      record,
      context(record, 1, controller.signal),
      transport,
      { now: () => 2_000, retryDelaysMs: [500] },
    );

    expect(result).toMatchObject({ kind: 'retry', proof: 'no_side_effect' });
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('rechecks abort after an awaited authority fence', async () => {
    const record = row();
    const transport = deps();
    const controller = new AbortController();
    const authorityStarted = deferred<void>();
    const authorityRelease = deferred<void>();
    const delivery = deliverDurableLarkOutbox(
      record,
      context(record, 1, controller.signal),
      transport,
      {
        now: () => 2_000,
        retryDelaysMs: [500],
        beforeEffect: async () => {
          authorityStarted.resolve();
          await authorityRelease.promise;
        },
      },
    );
    await authorityStarted.promise;
    controller.abort();
    authorityRelease.resolve();

    await expect(delivery).resolves.toMatchObject({ kind: 'retry', proof: 'no_side_effect' });
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('contains corrupt durable payloads as ambiguous', async () => {
    const record = row();
    const transport = deps();
    const result = await deliverDurableLarkOutbox(
      { ...record, payload: { version: 2 } },
      context(record),
      transport,
    );

    expect(result).toMatchObject({ kind: 'ambiguous' });
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(transport.replyMessage).not.toHaveBeenCalled();
    expect(transport.updateMessage).not.toHaveBeenCalled();
  });
});

it('reuses the first enqueued file key only for identical answer bytes on takeover', async () => {
  const first = JSON.stringify({ file_key: 'file_first' });
  const retry = JSON.stringify({ file_key: 'file_reupload' });
  const prior = row({ msgType: 'file', content: first, hookContext: { replyFileDigest: 'original' } });
  const store = { readOutbox: vi.fn().mockResolvedValue(prior) };
  expect(await durableReplyFileContent(store, prior.messageId, 'original', retry)).toBe(first);
  expect(await durableReplyFileContent(store, prior.messageId, 'changed', retry)).toBe(retry);
  store.readOutbox.mockResolvedValue(undefined);
  expect(await durableReplyFileContent(store, prior.messageId, 'original', retry)).toBe(retry);
});

describe('ambiguous outbox reconciliation and terminal update fallback', () => {
  it('requeues ambiguous sends inside the UUID dedupe window and abandons expired ones', () => {
    const sendRow = row({ createdAt: 1_000 });
    expect(reconcileAmbiguousLarkOutbox(sendRow, 1_000 + 60_000)).toEqual({ kind: 'retry' });
    expect(reconcileAmbiguousLarkOutbox(sendRow, 1_000 + LARK_OUTBOX_IDEMPOTENCY_TTL_MS)).toMatchObject({
      kind: 'abandon',
    });

    const plainUpdate = row({
      target: { kind: 'update', messageId: 'om_card' },
      createdAt: 1_000,
    });
    expect(reconcileAmbiguousLarkOutbox(plainUpdate, 1_000 + 60_000)).toEqual({ kind: 'retry' });
    expect(reconcileAmbiguousLarkOutbox(plainUpdate, 1_000 + LARK_OUTBOX_IDEMPOTENCY_TTL_MS))
      .toMatchObject({ kind: 'abandon' });
  });

  it('falls back from a withdrawn/expired terminal update to a reply with its own provider UUID', async () => {
    const updateRow = row({
      target: { kind: 'update', messageId: 'om_old_card' },
      terminalUpdateFallback: {
        target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
        providerUuid: 'fallback_uuid_1',
      },
    });
    const transport = deps();
    transport.updateMessage.mockRejectedValueOnce(new MessageUpdateExpiredError('om_old_card'));
    transport.replyMessage.mockResolvedValueOnce('om_fallback_sent');
    const result = await deliverDurableLarkOutbox(updateRow, context(updateRow), transport);
    expect(result).toEqual({
      kind: 'delivered',
      receipt: {
        provider: 'lark',
        providerMessageId: 'om_fallback_sent',
        providerUuid: 'fallback_uuid_1',
        operation: 'reply',
        targetId: 'om_root',
        disposition: 'fallback',
        reason: 'message_update_expired',
        replacedTargetId: 'om_old_card',
      },
    });
  });

  it('classifies deterministic side-effect-free refusals and formats discarded receipts', () => {
    const outOfChat = new LarkApiError('bot not in chat (code: 230002)', LARK_CODE_BOT_NOT_IN_CHAT);
    const restricted = new LarkApiError('restricted (code: 230018)', LARK_CODE_CHAT_SEND_RESTRICTED);
    expect(classifyDeterministicLarkOutboxRefusal(outOfChat, 'send')).toEqual({
      reason: 'chat_unavailable',
      larkCode: LARK_CODE_BOT_NOT_IN_CHAT,
    });
    expect(classifyDeterministicLarkOutboxRefusal(restricted, 'reply')).toEqual({
      reason: 'chat_send_restricted',
      larkCode: LARK_CODE_CHAT_SEND_RESTRICTED,
    });
    const receipt = { disposition: 'discarded', reason: 'chat_unavailable', larkCode: 230002 };
    expect(isDiscardedLarkOutboxReceipt(receipt)).toBe(true);
    expect(discardedLarkOutboxError(receipt)).toContain('no longer in this chat');
  });
});
