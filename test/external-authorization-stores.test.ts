import { afterEach, describe, expect, it } from 'vitest';
import { ExternalAuthorizationCardStore } from '../src/services/external-authorization-card-store.js';
import { ExternalActorHeldStore, HELD_ACTOR_MESSAGE_TTL_MS } from '../src/services/external-actor-held-store.js';
import { ExternalAuthorizationWaitStore } from '../src/services/external-authorization-wait-store.js';
import { externalActorMessage, makeExternalAuthorizationState } from './helpers/external-authorization-state.js';

const cleanups: Array<() => Promise<void>> = [];
function state(now: () => number = Date.now) {
  const value = makeExternalAuthorizationState(now);
  cleanups.push(value.close);
  return value;
}
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('external authorization card generations', () => {
  it('merges topic copies but rejects late completion from an older generation', async () => {
    const { state: options, store } = state();
    const cards = new ExternalAuthorizationCardStore(options);
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    const first = await cards.addCard(person, { messageId: 'om_one', anchor: 'topic-one' });
    const withCopy = await cards.addCard(person, { messageId: 'om_two', anchor: 'topic-two' });
    expect(withCopy.generation).toBe(first.generation);
    expect(withCopy.cards.map(card => card.messageId)).toEqual(['om_one', 'om_two']);

    const done = await cards.settleDone(person, first.generation);
    expect(done?.state).toBe('done');
    const next = await cards.addCard(person, { messageId: 'om_three', anchor: 'topic-three' }, true);
    expect(next.generation).not.toBe(first.generation);
    expect(next.state).toBe('needed');

    expect(await cards.completeBegin(person, first.generation, { kind: 'url', url: 'https://example.com/old', expiresAt: new Date(Date.now() + 60_000).toISOString() })).toBeUndefined();
    expect(await cards.settleDone(person, first.generation)).toBeUndefined();
    expect(await cards.attachDelivered(person, first.generation, 'pending-old', { messageId: 'om_late', anchor: 'topic-three' })).toBeUndefined();
    expect((await cards.read(person))?.cards.map(card => card.messageId)).toEqual(['om_three']);
    const restarted = new ExternalAuthorizationCardStore(options);
    expect((await restarted.read(person))?.state).toBe('needed');
    expect((await restarted.read(person))?.completedGenerations).toEqual([first.generation]);
    await store.readAuxiliaryState(cards.key(person));
  });
});

describe('held actor messages', () => {
  it('retains payloads through claim/restart and only a matching claim can ACK', async () => {
    const { state: options } = state();
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    const held = new ExternalActorHeldStore(options);
    await held.put(person, 'generation', externalActorMessage('om_one'));
    await held.put(person, 'generation', externalActorMessage('om_two'));
    const claimed = await held.claim(person, 'generation', 'claim-one');
    expect(claimed).toHaveLength(2);
    expect((await held.read(person))?.messages).toHaveLength(2);

    const restarted = new ExternalActorHeldStore(options);
    expect(await restarted.ack(person, 'wrong-claim', 'om_one')).toBe(false);
    expect(await restarted.ack(person, 'claim-one', 'om_one')).toBe(true);
    expect((await restarted.read(person))?.messages.map(message => message.messageId)).toEqual(['om_two']);
  });

  it('re-holding a replay invalidates its old ACK and expiry removes only expired rows', async () => {
    let now = 1_000_000;
    const { state: options } = state(() => now);
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    const held = new ExternalActorHeldStore(options, () => now);
    const original = externalActorMessage('om_one');
    await held.put(person, 'old-generation', original);
    await held.claim(person, 'old-generation', 'claim-one');
    expect(await held.put(person, 'new-generation', original)).toBe('duplicate');
    expect(await held.ack(person, 'claim-one', 'om_one')).toBe(false);

    now += 1_000;
    await held.put(person, 'new-generation', externalActorMessage('om_two'));
    now += HELD_ACTOR_MESSAGE_TTL_MS - 500;
    const current = await held.read(person);
    const expired = current!.messages.find(message => message.messageId === 'om_one')!;
    expect(await held.ackExpired(person, expired.messageId, expired.heldAt + 1)).toBe(false);
    expect(await held.ackExpired(person, expired.messageId, expired.heldAt)).toBe(true);
    await held.put(person, 'new-generation', externalActorMessage('om_three'));
    expect((await held.read(person))?.messages.map(message => message.messageId)).toEqual(['om_two', 'om_three']);
  });
});

describe('external authorization waits', () => {
  it('merges only the same actor and fences confirmation/dispatch/removal by generation', async () => {
    let now = 100_000;
    const { state: options } = state(() => now);
    const waits = new ExternalAuthorizationWaitStore(options, () => now);
    const first = ExternalAuthorizationWaitStore.newWait('ou_actor', 'card-one', 'turn-one', now + 10_000);
    await waits.put('cli_app', 'session', first);
    const merged = await waits.put('cli_app', 'session', ExternalAuthorizationWaitStore.newWait('ou_actor', 'card-one', 'turn-two', now + 10_000));
    expect(merged.turnIds).toEqual(['turn-one', 'turn-two']);
    await waits.put('cli_app', 'session', ExternalAuthorizationWaitStore.newWait('ou_other', 'card-other', 'turn-three', now + 10_000));
    expect(await waits.read('cli_app', 'session')).toHaveLength(2);

    expect(await waits.confirm('cli_app', 'session', merged)).toBe(true);
    const reservation = { turnId: 'continuation', status: 'reserved' as const };
    expect(await waits.changeDispatch('cli_app', 'session', merged, undefined, reservation)).toBe(true);
    expect(await waits.changeDispatch('cli_app', 'session', merged, undefined, { turnId: 'other', status: 'reserved' })).toBe(false);
    const reserved = { ...merged, confirmed: true as const, dispatch: reservation };
    expect(await waits.remove('cli_app', 'session', merged)).toBe(false);
    expect(await waits.changeDispatch('cli_app', 'session', reserved, reservation, { ...reservation, status: 'submitted' })).toBe(true);

    const restarted = new ExternalAuthorizationWaitStore(options, () => now);
    const restored = (await restarted.read('cli_app', 'session')).find(wait => wait.openId === 'ou_actor')!;
    expect(restored.dispatch?.status).toBe('submitted');
    expect(await restarted.remove('cli_app', 'session', restored)).toBe(true);
    expect((await restarted.read('cli_app', 'session')).map(wait => wait.openId)).toEqual(['ou_other']);
  });
});
