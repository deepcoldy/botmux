import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalAuthorizationCoordinator } from '../src/core/external-authorization-coordinator.js';
import { makeExternalAuthorizationState } from './helpers/external-authorization-state.js';
import type { DaemonSession } from '../src/core/types.js';
import type { ExternalActor } from '../src/services/external-actor-authorizer.js';

function runnerSession(sessionId: string, turnId: string): DaemonSession {
  return {
    session: {
      sessionId, larkAppId: 'cli_app', status: 'active', rootMessageId: `om_root_${sessionId}`,
      replyTargets: {
        [turnId]: {
          rootMessageId: `om_root_${sessionId}`, senderOpenId: 'ou_actor',
          participants: [{ openId: 'ou_actor', isBot: false }],
        },
      },
    },
    larkAppId: 'cli_app', chatId: `oc_${sessionId}`, scope: 'thread',
    initConfig: { backendType: 'remote-runner' },
  } as DaemonSession;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.useRealTimers();
});

function harness(check: (person: ExternalActor) => Promise<'valid' | 'missing' | undefined>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let now = 1_000_000;
  const backend = makeExternalAuthorizationState(() => now);
  const settlements: Array<{ sessionId: string; result: string }> = [];
  let sendCount = 0;
  const coordinator = new ExternalAuthorizationCoordinator({
    larkAppId: 'cli_app',
    authorizer: {
      begin: async () => ({ kind: 'unavailable', reason: 'unavailable' }),
      check,
    },
    config: { enabled: true, command: '/unused', pollIntervalMs: 60_000, waitTimeoutMs: 60_000 },
    state: backend.state,
    transport: {
      render: record => JSON.stringify(record),
      send: async () => `om_card_${++sendCount}`,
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
    settleWait: async (ds, _wait, _turnIds, result) => {
      settlements.push({ sessionId: ds.session.sessionId, result });
    },
    now: () => now,
  });
  cleanups.push(backend.close, () => coordinator.close());
  return {
    coordinator, settlements, person: { larkAppId: 'cli_app', openId: 'ou_actor' },
    advance: (ms: number) => { now += ms; },
    async saved(sessionId: string) {
      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await coordinator.waits.read('cli_app', sessionId)).length === 1) return;
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(await coordinator.waits.read('cli_app', sessionId)).toHaveLength(1);
    },
  };
}

describe('external authorization generation completion history', () => {
  it('settles an old wait from its own completed generation after another session opens a new one', async () => {
    const h = harness(async () => 'valid');
    const first = runnerSession('session-first', 'turn-first');
    expect(await h.coordinator.requestTurnAuthorization(first, 'turn-first')).toBe('sent');
    await h.saved('session-first');
    const firstGeneration = (await h.coordinator.cards.read(h.person))!.generation;
    expect(await h.coordinator.checkNow(h.person)).toBe(true);

    const second = runnerSession('session-second', 'turn-second');
    expect(await h.coordinator.requestTurnAuthorization(second, 'turn-second')).toBe('sent');
    await h.saved('session-second');
    const current = await h.coordinator.cards.read(h.person);
    expect(current!.generation).not.toBe(firstGeneration);
    expect(current!.completedGenerations).toContain(firstGeneration);
    expect(current!.completedGenerations).not.toContain(current!.generation);

    h.advance(60_001);
    await h.coordinator.tickSessionForTest(first);
    expect(h.settlements).toEqual([{ sessionId: 'session-first', result: 'authorized_without_continuation' }]);
  });

  it('never lets an old completed generation authorize the current unfinished generation', async () => {
    const check = vi.fn()
      .mockResolvedValueOnce('valid')
      .mockResolvedValue('missing');
    const h = harness(check);
    const first = runnerSession('session-first', 'turn-first');
    expect(await h.coordinator.requestTurnAuthorization(first, 'turn-first')).toBe('sent');
    await h.saved('session-first');
    const firstGeneration = (await h.coordinator.cards.read(h.person))!.generation;
    expect(await h.coordinator.checkNow(h.person)).toBe(true);

    const second = runnerSession('session-second', 'turn-second');
    expect(await h.coordinator.requestTurnAuthorization(second, 'turn-second')).toBe('sent');
    await h.saved('session-second');
    const secondGeneration = (await h.coordinator.cards.read(h.person))!.generation;
    expect(secondGeneration).not.toBe(firstGeneration);

    h.advance(60_001);
    await h.coordinator.tickSessionForTest(second);
    expect(h.settlements).toEqual([{ sessionId: 'session-second', result: 'expired' }]);
    const current = await h.coordinator.cards.read(h.person);
    expect(current!.state).toBe('needed');
    expect(current!.completedGenerations).toContain(firstGeneration);
    expect(current!.completedGenerations).not.toContain(secondGeneration);
  });
});
