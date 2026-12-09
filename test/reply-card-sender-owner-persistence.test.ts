/**
 * Durable sender-owner persistence for the unified reply-card crash-recovery
 * path (Kimi review 6252471190 P2-2). The authoritative final event carries
 * `senderPluginId`; the TurnReplyCardStore persists it with finalCard /
 * finalDelivered. A later same-text/different-card retry from another plugin
 * hits the finalDelivered early-return with ZERO transport calls and must see
 * the ORIGINAL owner, so cli crash-recovery attribution never binds the
 * still-visible old card to the retry party.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TurnReplyCardStore, type TurnReplyCardKey } from '../src/services/turn-reply-card.js';
import {
  getPersistedCardSenderPluginId,
  hasPersistedFinalDeliveryEvidence,
} from '../src/core/plugins/card-action-provenance.js';

describe('TurnReplyCardStore durable senderPluginId', () => {
  let dir: string;
  const key: TurnReplyCardKey = { larkAppId: 'cli_a', sessionId: 'sess_owner', turnId: 'turn_owner' };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pr4872-owner-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const ioFor = (send: ReturnType<typeof vi.fn>) => ({
    render: () => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'div' }] } }),
    beforeEffect: vi.fn(async () => undefined),
    isWithdrawn: () => false,
    send,
    patch: vi.fn(async () => undefined),
  });

  const preparedStore = () => {
    const store = new TurnReplyCardStore(dir);
    store.prepareSync(key, { mode: 'unified', chatId: 'oc_1', rootId: 'om_root' });
    return store;
  };

  it('persists the authoritative final owner and returns it on the finalDelivered early-return', async () => {
    const store = preparedStore();
    const sendA = vi.fn(async () => 'om_card_a');

    const first = await store.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
      ioFor(sendA),
    );
    expect(first.record.finalDelivered).toBe(true);
    expect(first.record.finalCard).toBe('card-A');
    expect(first.record.senderPluginId).toBe('plugin-a');
    expect(hasPersistedFinalDeliveryEvidence(first)).toBe(true);
    expect(getPersistedCardSenderPluginId(first)).toBe('plugin-a');
    expect(sendA).toHaveBeenCalledOnce();

    // Simulate the crash window: a retry from plugin-B with the SAME text but
    // a different requested card. The store early-returns on finalDelivered
    // without any create/PATCH; the returned record keeps card-A and owner A.
    const sendB = vi.fn(async () => 'om_card_b');
    const retry = await store.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-B', source: 'explicit', senderPluginId: 'plugin-b' },
      ioFor(sendB),
    );
    expect(sendB).not.toHaveBeenCalled();
    expect(retry.messageId).toBe('om_card_a');
    expect(retry.record.finalCard).toBe('card-A');
    expect(retry.record.senderPluginId).toBe('plugin-a');
    expect(getPersistedCardSenderPluginId(retry)).toBe('plugin-a');
  });

  it('does not persist an owner for plain (non-plugin) finals and fails closed', async () => {
    const store = preparedStore();
    const result = await store.update(
      key,
      { kind: 'final', text: 'plain answer', card: 'card-plain', source: 'explicit' },
      ioFor(vi.fn(async () => 'om_plain')),
    );
    expect(result.record.finalDelivered).toBe(true);
    expect(result.record.senderPluginId).toBeUndefined();
    expect(getPersistedCardSenderPluginId(result)).toBeUndefined();
  });
});
