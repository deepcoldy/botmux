import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  durableInboxCanonicalInputCommitEvidence,
  durableInboxExhaustedNotice,
  durableInboxLocalInputCommitEvidence,
  durableInboxRetryNotice,
  enqueueDurableInboxExhaustedNotice,
  enqueueDurableInboxRetryNotice,
  MESSAGE_DELIVERY_UNCONFIRMED_NOTICE_ZH,
  MESSAGE_DROPPED_NOTICE_ZH,
  MESSAGE_EXECUTION_STATE_UNKNOWN_NOTICE_ZH,
  MESSAGE_QUOTA_INFRASTRUCTURE_RETRY,
  MESSAGE_QUOTA_RETRY_NOTICE_ZH,
} from '../src/services/durable-inbox-retry-notice.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { admitDurableLarkSession } from '../src/services/durable-session-primary.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function claim(eventType: DurableLarkMessageClaim['eventType'] = 'lark.im.message.receive_v1'):
DurableLarkMessageClaim {
  return {
    eventType,
    eventId: 'im.message.receive_v1:cli_demo:om_demo',
    partitionKey: 'lark-message-routing:cli_demo:oc_demo',
    larkAppId: 'cli_demo',
    messageId: 'om_demo',
    attempts: 1,
    data: {},
  };
}

describe('durable Inbox retry notice', () => {
  it('uses one stable provider UUID for quota infrastructure retries', () => {
    const first = durableInboxRetryNotice(claim(), {
      kind: 'retry',
      reason: MESSAGE_QUOTA_INFRASTRUCTURE_RETRY,
    });
    const second = durableInboxRetryNotice(claim(), {
      kind: 'retry',
      reason: MESSAGE_QUOTA_INFRASTRUCTURE_RETRY,
    });
    expect(first).toEqual(second);
    expect(first?.anchor).toBe('om_demo');
    expect(first?.providerUuid).toMatch(/^retry_[0-9a-f]{40}$/);
    expect(first?.content).toBe(MESSAGE_QUOTA_RETRY_NOTICE_ZH);
  });

  it('does not warn for unrelated retries or edited-message events', () => {
    expect(durableInboxRetryNotice(claim(), { kind: 'retry', reason: 'owner_busy' }))
      .toBeUndefined();
    expect(durableInboxRetryNotice(claim('lark.im.message.updated_v1'), {
      kind: 'retry',
      reason: MESSAGE_QUOTA_INFRASTRUCTURE_RETRY,
    })).toBeUndefined();
  });

  it('enqueues exactly one durable Outbox row across repeated Inbox retries', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-retry-notice-'));
    tempDirs.push(directory);
    const store = new SqliteDurableCoordinationStore(join(directory, 'coordination.db'), {
      now: () => 10,
    });
    const message = claim();
    const result = { kind: 'retry' as const, reason: MESSAGE_QUOTA_INFRASTRUCTURE_RETRY };
    expect(await enqueueDurableInboxRetryNotice({
      store, message, result, ownerId: 'notice-owner', now: 10,
    })).toBe('accepted');
    expect(await enqueueDurableInboxRetryNotice({
      store, message, result, ownerId: 'notice-owner', now: 20,
    })).toBe('accepted');
    const notice = durableInboxRetryNotice(message, result)!;
    const row = await store.readOutbox(`out_${notice.providerUuid}`);
    expect(row).toMatchObject({
      messageId: `out_${notice.providerUuid}`,
      state: 'pending',
      attempts: 0,
      sessionKey: `retry-notice:${notice.providerUuid}`,
    });
    await store.close();
  });

  it('enqueues one exhausted notice and distinguishes executed and dropped states', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-dropped-notice-'));
    tempDirs.push(directory);
    const store = new SqliteDurableCoordinationStore(join(directory, 'coordination.db'), {
      now: () => 10,
    });
    const message = claim();
    for (const now of [10, 20]) {
      expect(await enqueueDurableInboxExhaustedNotice({
        store, message, ownerId: 'notice-owner', now,
      })).toBe('accepted');
    }
    const dropped = durableInboxExhaustedNotice(message)!;
    const delivered = durableInboxExhaustedNotice(message, { inputReachedWorker: true })!;
    expect(dropped.providerUuid).toMatch(/^drop_[0-9a-f]{40}$/);
    expect(dropped.content).toBe(MESSAGE_DROPPED_NOTICE_ZH);
    expect(delivered.content).toBe(MESSAGE_DELIVERY_UNCONFIRMED_NOTICE_ZH);
    expect(durableInboxExhaustedNotice(message, { inputEvidenceUnknown: true })!.content)
      .toBe(MESSAGE_EXECUTION_STATE_UNKNOWN_NOTICE_ZH);
    expect(delivered.providerUuid).toBe(dropped.providerUuid);
    expect(durableInboxExhaustedNotice(claim('lark.im.message.updated_v1'))).toBeUndefined();
    await store.close();
  });

  it('recovers worker-acceptance evidence from local commits and canonical admission', async () => {
    const message = claim();
    expect(durableInboxLocalInputCommitEvidence(message, [{
      larkAppId: 'cli_demo',
      durablePrimaryInputCommits: [{ turnId: 'om_demo', committedAt: 'now', workerGeneration: 1, version: 1 }],
    }])).toBe(true);
    expect(durableInboxLocalInputCommitEvidence(message, [{
      larkAppId: 'cli_demo',
      durablePrimaryInputCommits: [{ turnId: 'om_other', committedAt: 'now', workerGeneration: 1, version: 1 }],
    }])).toBe(false);

    const directory = mkdtempSync(join(tmpdir(), 'botmux-canonical-input-evidence-'));
    tempDirs.push(directory);
    const store = new SqliteDurableCoordinationStore(join(directory, 'coordination.db'));
    const facade = createDurableSessionFacade({ store, ownerId: 'canonical-evidence' });
    await admitDurableLarkSession({
      facade,
      message,
      session: {
        sessionId: 'session-demo', chatId: 'oc_demo', chatType: 'group', rootMessageId: 'om_demo',
        scope: 'thread', title: 'demo', status: 'active', createdAt: '2026-10-01T00:00:00.000Z',
        larkAppId: 'cli_demo',
      },
    });
    await expect(durableInboxCanonicalInputCommitEvidence(message, store)).resolves.toBe('present');
    await expect(durableInboxCanonicalInputCommitEvidence({ ...message, messageId: 'om_missing' }, store))
      .resolves.toBe('absent');
    vi.spyOn(store, 'readSession').mockRejectedValueOnce(new Error('temporary canonical read failure'));
    await expect(durableInboxCanonicalInputCommitEvidence(message, store)).resolves.toBe('unknown');
    await facade.stop();
    await store.close();
  });

  it('finds canonical admission evidence in a personal-substitute lane', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-canonical-lane-evidence-'));
    tempDirs.push(directory);
    const store = new SqliteDurableCoordinationStore(join(directory, 'coordination.db'));
    const facade = createDurableSessionFacade({ store, ownerId: 'canonical-lane-evidence' });
    const message = claim();
    await admitDurableLarkSession({
      facade,
      message,
      session: {
        sessionId: 'session-owner-lane', chatId: 'oc_demo', chatType: 'group', rootMessageId: 'om_demo',
        scope: 'thread', title: 'owner lane', status: 'active', createdAt: '2026-10-01T00:00:00.000Z',
        larkAppId: 'cli_demo', personalSubstituteSessionLane: 'unrestricted',
      },
    });

    await expect(durableInboxCanonicalInputCommitEvidence(message, store)).resolves.toBe('present');
    await facade.stop();
    await store.close();
  });
});
