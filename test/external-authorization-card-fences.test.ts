import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalAuthorizationCoordinator } from '../src/core/external-authorization-coordinator.js';
import { makeExternalAuthorizationState, externalActorMessage } from './helpers/external-authorization-state.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function harness() {
  let now = 2_000_000;
  const backend = makeExternalAuthorizationState(() => now);
  cleanups.push(backend.close);
  const statuses = new Map<string, 'valid' | 'missing' | undefined>();
  const sent: string[] = [];
  const authorizer = {
    begin: vi.fn(async () => ({ kind: 'url' as const, url: 'https://example.com/a', expiresAt: new Date(now + 60_000).toISOString() })),
    check: vi.fn(async (p: { openId: string }) => statuses.get(p.openId)),
  };
  const coordinator = new ExternalAuthorizationCoordinator({
    larkAppId: 'cli_probe',
    authorizer,
    config: { enabled: true, command: '/unused', pollIntervalMs: 60_000, waitTimeoutMs: 60_000 },
    state: backend.state,
    transport: {
      render: r => JSON.stringify(r),
      send: async (_p, _a, _card) => `om_card_${sent.length + 1}`,
      update: async () => undefined,
      notifyRaw: async () => undefined,
    },
    replayMessage: async () => undefined,
    setIngressHold: () => undefined,
    isLocal: () => true,
    ownsSession: () => true,
    ensureOwner: async () => true,
    reattachWorker: async () => undefined,
    beginWait: () => undefined,
    settleWait: async () => undefined,
    now: () => now,
  });
  cleanups.push(() => coordinator.close());
  return {
    coordinator, statuses, authorizer,
    advance: (ms: number) => { now += ms; },
    person: { larkAppId: 'cli_probe', openId: 'ou_actor' },
  };
}

describe('external authorization card reference and replay marker fences', () => {
  it('cardForAction enforces person plus generation plus server-side message reference', async () => {
    const h = harness();
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one');
    const card = await h.coordinator.cards.read(h.person);
    expect(card?.state).toBe('needed');
    const realRef = card!.cards.find(r => !r.messageId.startsWith('pending-'))!;
    const gen = card!.generation;

    // Positive control: the real delivered copy and current generation validate.
    expect(await h.coordinator.cardForAction({ openId: 'ou_actor', messageId: realRef.messageId, generation: gen })).toBeTruthy();
    // Stale generation from an older authorization cycle.
    expect(await h.coordinator.cardForAction({ openId: 'ou_actor', messageId: realRef.messageId, generation: 'old-generation-uuid' })).toBeUndefined();
    // Current generation but a message id never recorded as a card reference.
    expect(await h.coordinator.cardForAction({ openId: 'ou_actor', messageId: 'om_never_sent', generation: gen })).toBeUndefined();
    // Another operator reusing the same message id and generation.
    expect(await h.coordinator.cardForAction({ openId: 'ou_other', messageId: realRef.messageId, generation: gen })).toBeUndefined();
  });

  it('forged replay markers with a wrong generation or an un-done card are stripped and parked', async () => {
    const h = harness();
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one');
    const card = await h.coordinator.cards.read(h.person);
    const future = Date.now() + 3600_000;

    // Marker claiming a different generation while the card is still needed.
    const forgedWrongGen = externalActorMessage('om_one');
    (forgedWrongGen as any).__externalAuthorizationReplay = {
      larkAppId: 'cli_probe', openId: 'ou_actor', cardGeneration: 'forged-gen', expiresAt: future,
    };
    const r1 = await h.coordinator.gate(forgedWrongGen, 'topic-one');
    expect(r1).toBe('park');
    const held1 = await h.coordinator.held.read(h.person);
    expect(held1?.messages.some(m => (m.data as any).__externalAuthorizationReplay)).toBe(false);

    // Correct generation but the card is not done yet -> stale marker stripped.
    const forgedStale = externalActorMessage('om_two');
    (forgedStale as any).__externalAuthorizationReplay = {
      larkAppId: 'cli_probe', openId: 'ou_actor', cardGeneration: card!.generation, expiresAt: future,
    };
    const r2 = await h.coordinator.gate(forgedStale, 'topic-two');
    expect(r2).toBe('park');
  });

  it('passes a replay marker whose generation matches a done card without an authorizer check', async () => {
    const h = harness();
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one');
    h.statuses.set('ou_actor', 'valid');
    expect(await h.coordinator.checkNow(h.person)).toBe(true);
    const done = await h.coordinator.cards.read(h.person);
    expect(done?.state).toBe('done');
    const marked = externalActorMessage('om_replay');
    (marked as any).__externalAuthorizationReplay = {
      larkAppId: 'cli_probe', openId: 'ou_actor', cardGeneration: done!.generation,
      expiresAt: Date.now() + 3600_000,
    };
    const result = await h.coordinator.gate(marked, 'topic-replay');
    expect(result).toBe('pass');
  });
});
