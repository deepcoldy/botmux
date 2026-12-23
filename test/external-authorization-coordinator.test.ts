import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalAuthorizationCoordinator, type ExternalAuthorizationCoordinatorDeps } from '../src/core/external-authorization-coordinator.js';
import { HELD_ACTOR_MESSAGE_TTL_MS } from '../src/services/external-actor-held-store.js';
import { handleExternalAuthorizationCardAction, EXTERNAL_AUTHORIZATION_BEGIN_ACTION } from '../src/im/lark/external-authorization-card.js';
import type { DaemonSession } from '../src/core/types.js';
import type { ExternalActor } from '../src/services/external-actor-authorizer.js';
import { externalActorMessage, makeExternalAuthorizationState } from './helpers/external-authorization-state.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function harness(options: { replay?: (data: Record<string, unknown>) => Promise<void>; send?: () => Promise<string>; notify?: () => Promise<void> } = {}) {
  let now = 1_000_000;
  const backend = makeExternalAuthorizationState(() => now);
  cleanups.push(backend.close);
  const statuses = new Map<string, 'valid' | 'missing' | undefined>();
  const sent: Array<{ person: ExternalActor; anchor: string; card: string }> = [];
  const updated: string[] = [];
  const replayed: Array<Record<string, unknown>> = [];
  const notices: Array<{ openId: string; kind: string }> = [];
  const checks: string[] = [];
  const ingressHolds = new Map<string, number>();
  let sendCount = 0;
  const authorizer = {
    begin: vi.fn(async () => ({ kind: 'url' as const, url: 'https://example.com/authorize', expiresAt: new Date(now + 60_000).toISOString() })),
    check: vi.fn(async (person: ExternalActor) => { checks.push(person.openId); return statuses.get(person.openId); }),
  };
  const deps: ExternalAuthorizationCoordinatorDeps = {
    larkAppId: 'cli_app',
    authorizer,
    config: { enabled: true, command: '/unused', pollIntervalMs: 60_000, waitTimeoutMs: 60_000 },
    state: backend.state,
    transport: {
      render: record => JSON.stringify(record),
      send: async (person, anchor, card) => {
        sent.push({ person, anchor, card });
        if (options.send) return options.send();
        return `om_card_${++sendCount}`;
      },
      update: async (_person, messageId) => { updated.push(messageId); },
      notifyRaw: async (person, _data, kind) => {
        notices.push({ openId: person.openId, kind });
        await options.notify?.();
      },
    },
    replayMessage: async data => {
      if (options.replay) return options.replay(data);
      replayed.push(data);
    },
    setIngressHold: (person, anchor, until) => {
      const key = `${person.openId}:${anchor}`;
      if (until === undefined) ingressHolds.delete(key);
      else ingressHolds.set(key, until);
    },
    isLocal: () => false,
    ownsSession: () => false,
    ensureOwner: async () => false,
    reattachWorker: async () => {},
    beginWait: () => {},
    settleWait: async () => {},
    now: () => now,
  };
  const coordinator = new ExternalAuthorizationCoordinator(deps);
  cleanups.push(() => coordinator.close());
  return { coordinator, statuses, sent, updated, replayed, notices, checks, ingressHolds, authorizer, advance: (ms: number) => { now += ms; } };
}

function runnerSession(turnId: string): DaemonSession {
  return {
    session: {
      sessionId: 'runner-session', larkAppId: 'cli_app', status: 'active', rootMessageId: 'om_root',
      replyTargets: {
        [turnId]: {
          rootMessageId: 'om_root', senderOpenId: 'ou_actor',
          participants: [{ openId: 'ou_actor', isBot: false }],
        },
      },
    },
    larkAppId: 'cli_app', chatId: 'oc_chat', scope: 'thread',
    initConfig: { backendType: 'remote-runner' },
  } as DaemonSession;
}

describe('external actor ingress authorization', () => {
  it('parks multiple topics for one actor, refreshes every card, and replays them once', async () => {
    const h = harness();
    h.statuses.set('ou_actor', 'missing');
    expect(await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one')).toBe('park');
    expect(await h.coordinator.gate(externalActorMessage('om_two'), 'topic-two')).toBe('park');
    expect(h.replayed).toHaveLength(0);
    expect(h.sent).toHaveLength(2);
    expect([...h.ingressHolds.keys()].sort()).toEqual(['ou_actor:topic-one', 'ou_actor:topic-two']);
    expect(h.checks.length).toBeLessThanOrEqual(2); // preflight + post-storage race check
    expect(new Set(h.checks)).toEqual(new Set(['ou_actor']));

    h.statuses.set('ou_actor', 'valid');
    expect(await h.coordinator.checkNow({ larkAppId: 'cli_app', openId: 'ou_actor' })).toBe(true);
    expect(h.replayed.map(data => (data.message as any).message_id)).toEqual(['om_one', 'om_two']);
    expect(new Set(h.updated)).toEqual(new Set(['om_card_1', 'om_card_2']));
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    expect((await h.coordinator.held.read(person))?.messages).toEqual([]);
    expect((await h.coordinator.cards.read(person))?.state).toBe('done');
    expect(h.ingressHolds.size).toBe(0);
    expect(h.replayed.every(data => !!(data as any).__externalAuthorizationReplay)).toBe(true);
  });

  it('does not release another actor or execute after a replay failure until recovery', async () => {
    let fail = true;
    const h = harness({ replay: async data => {
      if (fail) throw new Error('routing unavailable');
      h.replayed.push(data);
    } });
    h.statuses.set('ou_actor', 'missing');
    h.statuses.set('ou_other', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one', 'ou_actor'), 'topic-one');
    await h.coordinator.gate(externalActorMessage('om_other', 'ou_other'), 'topic-other');
    h.statuses.set('ou_actor', 'valid');

    await h.coordinator.checkNow({ larkAppId: 'cli_app', openId: 'ou_actor' });
    const actor = { larkAppId: 'cli_app', openId: 'ou_actor' };
    const other = { larkAppId: 'cli_app', openId: 'ou_other' };
    expect((await h.coordinator.held.read(actor))?.messages).toHaveLength(1);
    expect((await h.coordinator.held.read(actor))?.messages[0].claimId).toBeTruthy();
    expect((await h.coordinator.held.read(other))?.messages).toHaveLength(1);
    expect(h.replayed).toHaveLength(0);

    fail = false;
    await h.coordinator.checkNow(actor);
    expect(h.replayed.map(data => (data.message as any).message_id)).toEqual(['om_one']);
    expect((await h.coordinator.held.read(actor))?.messages).toEqual([]);
    expect((await h.coordinator.held.read(other))?.messages).toHaveLength(1);
  });

  it('expires uncompleted waits with a resend notice instead of executing them', async () => {
    const h = harness();
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one');
    h.advance(HELD_ACTOR_MESSAGE_TTL_MS);
    await h.coordinator.checkNow({ larkAppId: 'cli_app', openId: 'ou_actor' });
    expect(h.replayed).toHaveLength(0);
    expect(h.notices).toEqual([{ openId: 'ou_actor', kind: 'expired' }]);
    expect((await h.coordinator.held.read({ larkAppId: 'cli_app', openId: 'ou_actor' }))?.messages).toEqual([]);
  });

  it('does not treat a failed private-card placeholder as delivered and never holds before delivery', async () => {
    let attempts = 0;
    const h = harness({ send: async () => {
      attempts++;
      if (attempts === 1) throw new Error('DM failed');
      return 'om_real_card';
    } });
    h.statuses.set('ou_actor', 'missing');
    expect(await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one')).toBe('retry');
    expect((await h.coordinator.held.read({ larkAppId: 'cli_app', openId: 'ou_actor' }))?.messages ?? []).toEqual([]);
    expect(await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one')).toBe('park');
    expect(h.sent).toHaveLength(2);
    expect((await h.coordinator.cards.read({ larkAppId: 'cli_app', openId: 'ou_actor' }))?.cards.some(ref => ref.messageId === 'om_real_card')).toBe(true);
  });
});

describe('external authorization adversarial regressions', () => {
  it('rejects a replay whose queue wait crossed its original expiry deadline', async () => {
    let replayGate: string | undefined;
    const h = harness({ replay: async data => {
      h.advance(HELD_ACTOR_MESSAGE_TTL_MS);
      replayGate = await h.coordinator.gate(data, 'topic-one');
    } });
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one');
    h.statuses.set('ou_actor', 'valid');
    await h.coordinator.checkNow({ larkAppId: 'cli_app', openId: 'ou_actor' });
    expect(replayGate).toBe('park');
    expect(h.notices).toEqual([{ openId: 'ou_actor', kind: 'expired' }]);
    expect(h.replayed).toHaveLength(0);
  });

  it('re-homes a failed old-generation claim when a newer generation completes', async () => {
    let fail = true;
    const h = harness({ replay: async data => {
      if (fail) throw new Error('not accepted');
      h.replayed.push(data);
    } });
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_old'), 'topic-one');
    h.statuses.set('ou_actor', 'valid');
    await h.coordinator.checkNow(person);
    const firstGeneration = (await h.coordinator.held.read(person))!.cardGeneration;
    expect((await h.coordinator.held.read(person))!.messages[0].claimId).toBeTruthy();

    expect(await h.coordinator.requestTurnAuthorization(runnerSession('turn_remote'), 'turn_remote')).toBe('sent');
    const newer = (await h.coordinator.cards.read(person))!;
    expect(newer.generation).not.toBe(firstGeneration);
    fail = false;
    await h.coordinator.checkNow(person);
    expect(h.replayed.map(data => (data.message as any).message_id)).toEqual(['om_old']);
    expect((await h.coordinator.held.read(person))?.messages).toEqual([]);
    expect((await h.coordinator.cards.read(person))?.generation).toBe(newer.generation);
  });

  it('does not let a late old-generation send corrupt newer card references', async () => {
    let releaseOld!: (messageId: string) => void;
    const oldDelivery = new Promise<string>(resolve => { releaseOld = resolve; });
    let sends = 0;
    const h = harness({ send: async () => ++sends === 1 ? oldDelivery : 'om_new_card' });
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    h.statuses.set('ou_actor', 'missing');
    const pending = h.coordinator.gate(externalActorMessage('om_old'), 'topic-one');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.statuses.set('ou_actor', 'valid');
    await h.coordinator.checkNow(person);
    expect(await h.coordinator.requestTurnAuthorization(runnerSession('turn_remote'), 'turn_remote')).toBe('sent');
    const current = (await h.coordinator.cards.read(person))!;
    releaseOld('om_old_card');
    expect(await pending).toBe('park');

    const persisted = (await h.coordinator.cards.read(person))!;
    expect(persisted.generation).toBe(current.generation);
    expect(persisted.cards.map(ref => ref.messageId)).toEqual(['om_new_card', 'om_old_card']);
    expect(await h.coordinator.cardForAction({ openId: person.openId, messageId: 'om_new_card', generation: current.generation })).toBeTruthy();
    expect(await h.coordinator.cardForAction({ openId: person.openId, messageId: 'om_old_card', generation: current.generation })).toBeTruthy();
  });

  it('retains an expired payload until its resend notice is actually accepted', async () => {
    let attempts = 0;
    const h = harness({ notify: async () => {
      if (++attempts === 1) throw new Error('notice unavailable');
    } });
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one');
    h.advance(HELD_ACTOR_MESSAGE_TTL_MS);
    await h.coordinator.checkNow(person);
    expect((await h.coordinator.held.read(person))?.messages).toHaveLength(1);
    expect(h.ingressHolds.size).toBe(1);
    await h.coordinator.checkNow(person);
    expect(h.notices).toHaveLength(2);
    expect((await h.coordinator.held.read(person))?.messages).toEqual([]);
    expect(h.ingressHolds.size).toBe(0);
    expect(h.replayed).toHaveLength(0);
  });

  it('single-flights concurrent completion processing and enforces real card ownership', async () => {
    const h = harness();
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    h.statuses.set('ou_actor', 'missing');
    await h.coordinator.gate(externalActorMessage('om_one'), 'topic-one');
    h.statuses.set('ou_actor', 'valid');
    await Promise.all([h.coordinator.checkNow(person), h.coordinator.checkNow(person)]);
    expect(h.replayed).toHaveLength(1);

    const other = harness();
    other.statuses.set('ou_actor', 'missing');
    await other.coordinator.gate(externalActorMessage('om_two'), 'topic-two');
    const card = (await other.coordinator.cards.read(person))!;
    const messageId = card.cards.find(ref => !ref.messageId.startsWith('pending-'))!.messageId;
    const action = { action: EXTERNAL_AUTHORIZATION_BEGIN_ACTION, generation: card.generation };
    const wrong = await handleExternalAuthorizationCardAction({
      operator: { open_id: 'ou_other' }, open_message_id: messageId, action: { value: action },
    }, other.coordinator);
    expect(wrong.toast.type).toBe('error');
    expect(other.authorizer.begin).not.toHaveBeenCalled();
    const accepted = await handleExternalAuthorizationCardAction({
      operator: { open_id: 'ou_actor' }, open_message_id: messageId, action: { value: action },
    }, other.coordinator);
    await accepted.afterAck();
    expect(other.authorizer.begin).toHaveBeenCalledOnce();
  });
});
