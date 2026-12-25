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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TurnReplyCardStore, type TurnReplyCardKey } from '../src/services/turn-reply-card.js';
import {
  getPersistedCardSenderPluginId,
  hasPersistedFinalDeliveryEvidence,
  selectUnifiedTransportProvenanceOwner,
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

  it('keeps the authoritative final owner when a duplicate final only repaints absorbed progress', async () => {
    const store = preparedStore();
    const patches: string[] = [];
    const io = {
      render: (record: { finalCard?: string; tools: Array<{ subject: string }> }) => JSON.stringify({
        final: record.finalCard,
        tools: record.tools.map(tool => tool.subject),
      }),
      beforeEffect: vi.fn(async () => undefined),
      isWithdrawn: () => false,
      send: vi.fn(async () => 'om_card_a'),
      patch: vi.fn(async (_id: string, body: string) => { patches.push(body); }),
    };
    await store.update(key, {
      kind: 'final', text: 'same answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a',
    }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    expect(store.read(key)?.senderPluginId).toBe('plugin-a');

    await store.absorbPendingTools(key, {
      tools: [{ id: 'bg-owner', name: 'Bash', subject: 'ABSORBED_PROGRESS_ONLY' }],
      activity: [{ kind: 'tool', id: 'bg-owner' }], allowWhileTerminal: true,
    });
    const retry = await store.update(key, {
      kind: 'final', text: 'same answer', card: 'card-B', source: 'explicit', senderPluginId: 'plugin-b',
    }, io);

    expect(patches.at(-1)).toContain('card-A');
    expect(patches.at(-1)).toContain('ABSORBED_PROGRESS_ONLY');
    expect(patches.at(-1)).not.toContain('card-B');
    expect(retry.record.finalCard).toBe('card-A');
    expect(retry.record.senderPluginId).toBe('plugin-a');
    expect(retry.delivery.senderPluginId).toBe('plugin-a');
    expect(selectUnifiedTransportProvenanceOwner(retry, 'plugin-b')).toBe('plugin-a');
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

  it('fails closed when an ownerless duplicate final force-republishes absorbed progress', async () => {
    const store = preparedStore();
    const patch = vi.fn(async () => undefined);
    const io = {
      render: () => '{"body":"unchanged"}',
      beforeEffect: vi.fn(async () => undefined),
      isWithdrawn: () => false,
      send: vi.fn(async () => 'om_plain'),
      patch,
    };
    await store.update(key, {
      kind: 'final', text: 'plain answer', card: 'card-plain', source: 'explicit',
    }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);

    await expect(store.update(key, {
      kind: 'tools', tools: [], activity: [], allowWhileTerminal: true,
    }, {
      ...io,
      forcePatch: true,
      patch: vi.fn(async () => { throw new Error('force PATCH response lost'); }),
    })).rejects.toThrow('force PATCH response lost');
    expect(store.read(key)?.pendingPatch?.content).toBe(store.read(key)?.lastCard);
    await store.absorbPendingTools(key, {
      tools: [], activity: [], allowWhileTerminal: true,
    });

    const retry = await store.update(key, {
      kind: 'final', text: 'plain answer', card: 'card-B', source: 'explicit', senderPluginId: 'plugin-b',
    }, io);
    expect(patch).toHaveBeenCalledOnce();
    expect(retry.record.senderPluginId).toBeUndefined();
    expect(retry.delivery.legacyReplayWithoutOwner).toBe(true);
    expect(selectUnifiedTransportProvenanceOwner(retry, 'plugin-b')).toBeUndefined();
  });

  it('keeps the original owner when an accepted-create response is lost and the pendingCreate is replayed by another plugin', async () => {
    // Kimi 6252876691 P2-2 deeper window: phase 1 (plugin-a) create is
    // accepted by Lark (om_A) but the response is lost, leaving an unresolved
    // pendingCreate; phase 2 is a NEW store instance retrying as plugin-b with
    // the same text. The store must replay the STORED create body/owner and
    // never attribute the replayed A card to B.
    const storeA = preparedStore();
    const lostSend = vi.fn(async () => {
      throw new Error('response lost after Lark accepted the create');
    });
    await expect(storeA.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
      ioFor(lostSend),
    )).rejects.toThrow(/response lost/);

    // The durable record retains the pending create and its original owner.
    const reopened = new TurnReplyCardStore(dir).read(key);
    expect(reopened?.pendingCreate).toBeTruthy();
    expect(reopened?.pendingCreate?.senderPluginId).toBe('plugin-a');
    expect(reopened?.senderPluginId).toBe('plugin-a');

    // Retry from plugin-b in a fresh store instance; the replay send returns
    // the original accepted message id om_A.
    const storeB = new TurnReplyCardStore(dir);
    const replaySend = vi.fn(async () => 'om_A');
    const result = await storeB.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-B', source: 'explicit', senderPluginId: 'plugin-b' },
      ioFor(replaySend),
    );
    expect(replaySend).toHaveBeenCalledOnce();
    expect(result.messageId).toBe('om_A');
    expect(result.record.pendingCreate).toBeUndefined();
    expect(result.record.senderPluginId).toBe('plugin-a');
    expect(getPersistedCardSenderPluginId(result)).toBe('plugin-a');
  });

  it('switches owner to B when the pendingCreate replay is followed by a real replacement PATCH of card-B (P2-A)', async () => {
    // Kimi 6253011519 P2-A: A's create is lost after acceptance (pending
    // create body = card-A). B retries with a DIFFERENT rendered card; the
    // store first replays A's create (om_A), then PATCHes the new card-B.
    // Ownership must follow the successfully published replacement (B), not
    // stay pinned to the pending-create owner A for the whole update.
    const cardABody = '{"marker":"card-A"}';
    const cardBBody = '{"marker":"card-B"}';

    const storeA = preparedStore();
    const lostSendA = vi.fn(async () => { throw new Error('response lost'); });
    await expect(storeA.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
      {
        render: () => cardABody,
        beforeEffect: vi.fn(async () => undefined),
        isWithdrawn: () => false,
        send: lostSendA,
        patch: vi.fn(async () => undefined),
      },
    )).rejects.toThrow(/response lost/);
    expect(new TurnReplyCardStore(dir).read(key)?.pendingCreate?.content).toBe(cardABody);

    const storeB = new TurnReplyCardStore(dir);
    const sendB = vi.fn(async () => 'om_A');
    const patchB = vi.fn(async () => undefined);
    const result = await storeB.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-B', source: 'explicit', senderPluginId: 'plugin-b' },
      {
        render: () => cardBBody,
        beforeEffect: vi.fn(async () => undefined),
        isWithdrawn: () => false,
        send: sendB,
        patch: patchB,
      },
    );

    expect(sendB).toHaveBeenCalledOnce(); // replays A's pending create
    expect(patchB).toHaveBeenCalledOnce(); // then publishes B's replacement
    expect(String(patchB.mock.calls[0]![1])).toContain('card-B');
    expect(result.messageId).toBe('om_A');
    expect(result.delivery.action).toBe('patched');
    expect(result.delivery.senderPluginId).toBe('plugin-b');
    expect(result.record.senderPluginId).toBe('plugin-b');
    expect(selectUnifiedTransportProvenanceOwner(result, 'plugin-b')).toBe('plugin-b');
  });

  it('fails closed for a legacy ownerless pendingCreate replayed by retry party B (P2-B)', async () => {
    // Kimi 6253011519 P2-B: a pre-owner-field record has no
    // senderPluginId on either the record or pendingCreate. Replaying its
    // create under plugin-b must NOT let B claim the old card; the selector
    // returns undefined and the cli skips the provenance write.
    const legacyBody = '{"marker":"legacy"}';
    const storeA = preparedStore();
    const lostSend = vi.fn(async () => { throw new Error('response lost'); });
    await expect(storeA.update(
      key,
      { kind: 'final', text: 'legacy answer', card: 'legacy-card', source: 'explicit' },
      {
        render: () => legacyBody,
        beforeEffect: vi.fn(async () => undefined),
        isWithdrawn: () => false,
        send: lostSend,
        patch: vi.fn(async () => undefined),
      },
    )).rejects.toThrow(/response lost/);
    const seeded = new TurnReplyCardStore(dir).read(key);
    expect(seeded?.senderPluginId).toBeUndefined();
    expect(seeded?.pendingCreate?.senderPluginId).toBeUndefined();

    const storeB = new TurnReplyCardStore(dir);
    const replaySend = vi.fn(async () => 'om_legacy');
    const result = await storeB.update(
      key,
      { kind: 'final', text: 'legacy answer', card: 'legacy-card', source: 'explicit', senderPluginId: 'plugin-b' },
      {
        render: () => legacyBody, // same content -> create replay only, no replacement PATCH
        beforeEffect: vi.fn(async () => undefined),
        isWithdrawn: () => false,
        send: replaySend,
        patch: vi.fn(async () => undefined),
      },
    );

    expect(replaySend).toHaveBeenCalledOnce();
    expect(result.delivery.action).toBe('create-replayed');
    expect(result.delivery.legacyReplayWithoutOwner).toBe(true);
    expect(result.delivery.senderPluginId).toBeUndefined();
    expect(result.record.senderPluginId).toBeUndefined();
    expect(selectUnifiedTransportProvenanceOwner(result, 'plugin-b')).toBeUndefined();
  });

  it('commits the snapshotted owner when a lost pendingPatch is replayed by the recover sweep', async () => {
    // Kimi 6253156567 new P2: B's replacement PATCH (card-B, owner B) is
    // accepted but its response is lost, leaving pendingPatch with the target
    // owner; the daemon recover sweep later replays it. The recovery must
    // commit owner B (matching the now-visible card-B) and return patched
    // delivery evidence.
    const cardA = '{"marker":"card-A"}';
    const cardB = '{"marker":"card-B"}';

    // U1: A's create is accepted but the response is lost -> pendingCreate A.
    const storeA = preparedStore();
    await expect(storeA.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
      {
        render: () => cardA,
        beforeEffect: vi.fn(async () => undefined),
        isWithdrawn: () => false,
        send: vi.fn(async () => { throw new Error('create response lost'); }),
        patch: vi.fn(async () => undefined),
      },
    )).rejects.toThrow(/create response lost/);

    // U2 (new store instance, retry as B): create replay ok, then the card-B
    // PATCH is accepted but its response is lost -> pendingPatch card-B/owner B.
    const storeB = new TurnReplyCardStore(dir);
    const patchLost = vi.fn(async () => { throw new Error('patch response lost'); });
    await expect(storeB.update(
      key,
      { kind: 'final', text: 'same answer', card: 'card-B', source: 'explicit', senderPluginId: 'plugin-b' },
      {
        render: () => cardB,
        beforeEffect: vi.fn(async () => undefined),
        isWithdrawn: () => false,
        send: vi.fn(async () => 'om_A'),
        patch: patchLost,
      },
    )).rejects.toThrow(/patch response lost/);

    const stuck = new TurnReplyCardStore(dir).read(key)!;
    expect(stuck.pendingPatch?.content).toBe(cardB);
    expect(stuck.pendingPatch?.senderPluginId).toBe('plugin-b');
    expect(stuck.lastCard).toBe(cardA);

    // The daemon recovery sweep sees a terminal record and replays the patch.
    const storeC = new TurnReplyCardStore(dir);
    const terminal = storeC.read(key)!;
    terminal.phase = 'completed';
    writeFileSync(join(storeC.directory, `${storeC.id(key)}.json`), JSON.stringify(terminal));
    const patchRecovered = vi.fn(async () => undefined);
    const recovered = await storeC.update(
      key,
      { kind: 'recover' },
      {
        beforeEffect: vi.fn(async () => undefined),
        isWithdrawn: () => false,
        patch: patchRecovered,
      } as any,
    );

    expect(patchRecovered).toHaveBeenCalledOnce();
    expect(String(patchRecovered.mock.calls[0]![1])).toContain('card-B');
    expect(recovered.delivery?.action).toBe('patched');
    expect(recovered.delivery?.senderPluginId).toBe('plugin-b');
    expect(recovered.record.senderPluginId).toBe('plugin-b');
    expect(recovered.record.pendingPatch).toBeUndefined();
    expect(recovered.record.finalDelivered).toBe(true);
    expect(selectUnifiedTransportProvenanceOwner(recovered, 'plugin-b')).toBe('plugin-b');
  });

  it('fails closed when a legacy ownerless pendingPatch is replayed', async () => {
    // Symmetric legacy case: pendingPatch without a target owner and a record
    // without senderPluginId -> recovery marks legacyReplayWithoutOwner and
    // leaves the durable owner absent (later provenance recovery skips).
    const legacyCard = '{"marker":"legacy-patch"}';
    const store = preparedStore();
    const record = store.read(key)!;
    record.phase = 'completed';
    record.messageId = 'om_legacy';
    record.lastCard = '{"marker":"old"}';
    record.finalCard = legacyCard;
    record.finalDelivered = true;
    record.pendingPatch = { content: legacyCard, final: true };
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));

    const patch = vi.fn(async () => undefined);
    const recovered = await store.update(
      key,
      { kind: 'recover' },
      { beforeEffect: vi.fn(async () => undefined), isWithdrawn: () => false, patch } as any,
    );
    expect(patch).toHaveBeenCalledOnce();
    expect(recovered.delivery?.action).toBe('patched');
    expect(recovered.delivery?.legacyReplayWithoutOwner).toBe(true);
    expect(recovered.record.senderPluginId).toBeUndefined();
    expect(selectUnifiedTransportProvenanceOwner(recovered, 'plugin-b')).toBeUndefined();
  });
});
