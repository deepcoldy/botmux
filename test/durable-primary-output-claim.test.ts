import { describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { ScheduleAuthorityRecord } from '../src/services/schedule-authority-store.js';
import type { DurableSessionRecord } from '../src/services/durable-coordination.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import {
  DurablePrimaryOutputForeignSessionError,
  DurablePrimaryOutputUncommittedError,
  DurableScheduledOutputUnauthorizedError,
  resolveDurablePrimaryOutputClaim,
} from '../src/services/durable-primary-output-claim.js';
import {
  durablePrimarySessionProjection,
  parseDurablePrimarySessionRecord,
} from '../src/services/durable-session-primary.js';
import type { ScheduledTask, Session } from '../src/types.js';

const scheduledTurn = 'schedule:a1b2c3d4:00000000-0000-4000-8000-000000000000';

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    chatId: 'oc_chat',
    chatType: 'group',
    rootMessageId: 'om_root',
    scope: 'thread',
    title: 'scheduled output',
    status: 'active',
    createdAt: '2026-10-24T00:00:00.000Z',
    lastMessageAt: '2026-10-24T00:01:00.000Z',
    larkAppId: 'cli_test',
    ...overrides,
  };
}

function message(messageId = 'om_input'): DurableLarkMessageClaim {
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: `im.message.receive_v1:cli_test:${messageId}`,
    partitionKey: 'lark-message-routing:cli_test:oc_chat',
    larkAppId: 'cli_test',
    messageId,
    attempts: 1,
    data: {},
  };
}

function current(
  messageId = 'om_input',
  sessionOverrides: Partial<Session> = {},
): DurableSessionRecord {
  const projection = durablePrimarySessionProjection(
    session(sessionOverrides),
    message(messageId),
  );
  return {
    sessionKey: projection.sessionKey,
    revision: 1,
    value: projection.value,
    updatedAt: 1,
  };
}

function daemonSession(turnId = scheduledTurn): Pick<
  DaemonSession,
  'larkAppId' | 'chatId' | 'managedTurnOrigin' | 'session'
> {
  return {
    larkAppId: 'cli_test',
    chatId: 'oc_chat',
    session: session(),
    managedTurnOrigin: {
      turnId,
      capability: 'capability',
      preexistingProcessIdentities: [],
    },
  };
}

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'a1b2c3d4',
    name: 'scheduled output',
    schedule: '2m',
    parsed: { kind: 'once', runAt: '2026-10-24T00:02:00.000Z', display: 'once in 2m' },
    prompt: 'send final',
    workingDir: '/repo',
    chatId: 'oc_chat',
    larkAppId: 'cli_test',
    enabled: true,
    createdAt: '2026-10-24T00:00:00.000Z',
    ...overrides,
  };
}

function authority(overrides: Partial<ScheduleAuthorityRecord> = {}): ScheduleAuthorityRecord {
  return {
    kind: 'direct',
    state: 'active',
    task: task(),
    runScopes: [],
    selfManage: false,
    ...overrides,
  };
}

describe('durable primary output claim', () => {
  it('keeps an exact committed IM admission authoritative', () => {
    expect(resolveDurablePrimaryOutputClaim({
      current: current('om_input'),
      turnId: 'om_input',
      daemonSession: daemonSession('om_input'),
    })).toMatchObject({
      eventId: 'im.message.receive_v1:cli_test:om_input',
      messageId: 'om_input',
    });
  });

  it('rejects an uncommitted ordinary IM turn with a typed error', () => {
    try {
      resolveDurablePrimaryOutputClaim({
        current: undefined,
        turnId: 'om_missing',
        daemonSession: daemonSession('om_missing'),
      });
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(DurablePrimaryOutputUncommittedError);
      expect((error as DurablePrimaryOutputUncommittedError).reason).toBe('unavailable');
    }

    try {
      resolveDurablePrimaryOutputClaim({
        current: current('om_other'),
        turnId: 'om_unadmitted',
        daemonSession: daemonSession('om_unadmitted'),
      });
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(DurablePrimaryOutputUncommittedError);
      expect((error as DurablePrimaryOutputUncommittedError).reason).toBe('not_admitted');
    }
  });

  it('mints an exact host-only scheduled claim and initializes a fresh scheduled Session', () => {
    const claim = resolveDurablePrimaryOutputClaim({
      current: undefined,
      turnId: scheduledTurn,
      daemonSession: daemonSession(),
      authority: authority(),
    });
    const projection = durablePrimarySessionProjection(session(), claim);
    expect(parseDurablePrimarySessionRecord({
      sessionKey: projection.sessionKey,
      revision: 1,
      value: projection.value,
      updatedAt: 1,
    })).toMatchObject({
      admission: {
        eventId: `im.message.receive_v1:cli_test:${scheduledTurn}`,
        messageId: scheduledTurn,
      },
    });
  });

  it('accepts the exact scheduled authority frozen before terminal revoked the live origin', () => {
    const revoked = daemonSession();
    revoked.managedTurnOrigin = undefined;
    expect(() => resolveDurablePrimaryOutputClaim({
      current: current(), turnId: scheduledTurn, daemonSession: revoked, authority: authority(),
    })).toThrow(DurableScheduledOutputUnauthorizedError);
    expect(resolveDurablePrimaryOutputClaim({
      current: current(),
      turnId: scheduledTurn,
      daemonSession: revoked,
      authority: authority(),
      frozenScheduledTurnId: scheduledTurn,
    })).toMatchObject({ messageId: scheduledTurn });
  });

  it.each(['top-level', 'new-topic', 'task'] as const)('admits personal %s output only for its exact task and turn', position => {
    const chatId = position === 'new-topic'
      ? 'schedule-private:a1b2c3d4:00000000-0000-4000-8000-000000000000'
      : 'schedule-private:a1b2c3d4';
    const ds = daemonSession();
    ds.chatId = chatId;
    ds.session.chatId = chatId;
    const record = authority({ task: task({ chatId: 'schedule-private', executionPosition: position,
      resultDelivery: { users: ['ou_recipient'], chats: [] } }) });
    const input = { current: undefined, turnId: scheduledTurn, daemonSession: ds, authority: record };
    expect(resolveDurablePrimaryOutputClaim(input)).toMatchObject({
      messageId: scheduledTurn, partitionKey: `lark-message-routing:cli_test:${chatId}`,
    });
    ds.managedTurnOrigin = undefined;
    expect(() => resolveDurablePrimaryOutputClaim(input)).toThrow(DurableScheduledOutputUnauthorizedError);
    expect(resolveDurablePrimaryOutputClaim({ ...input, frozenScheduledTurnId: scheduledTurn }))
      .toMatchObject({ messageId: scheduledTurn });
    for (const invalidChat of ['schedule-private', 'schedule-private:other',
      'schedule-private:a1b2c3d4:00000000-0000-4000-8000-000000000001']) {
      ds.chatId = invalidChat;
      expect(() => resolveDurablePrimaryOutputClaim({ ...input, frozenScheduledTurnId: scheduledTurn }))
        .toThrow(DurableScheduledOutputUnauthorizedError);
    }
    ds.chatId = chatId;
    record.state = 'paused';
    expect(() => resolveDurablePrimaryOutputClaim({ ...input, frozenScheduledTurnId: scheduledTurn }))
      .toThrow(DurableScheduledOutputUnauthorizedError);
  });

  it('requires exact predecessor proof before replacing a foreign closed Session', () => {
    const closed = current('om_input', { sessionId: 'closed-session', status: 'closed' });
    expect(() => resolveDurablePrimaryOutputClaim({
      current: closed,
      turnId: scheduledTurn,
      daemonSession: daemonSession(),
      authority: authority({
        state: 'completed',
        task: task({ enabled: false, disabledReason: 'once_completed' }),
      }),
    })).toThrow(DurablePrimaryOutputForeignSessionError);

    const proven = daemonSession();
    proven.session.durablePrimaryPredecessor = { sessionId: 'closed-session', contractRevision: 0 };
    expect(resolveDurablePrimaryOutputClaim({
      current: closed,
      turnId: scheduledTurn,
      daemonSession: proven,
      authority: authority({
        state: 'completed',
        task: task({ enabled: false, disabledReason: 'once_completed' }),
      }),
    })).toMatchObject({ messageId: scheduledTurn });

    expect(() => resolveDurablePrimaryOutputClaim({
      current: current('om_input', { sessionId: 'active-session' }),
      turnId: scheduledTurn,
      daemonSession: daemonSession(),
      authority: authority(),
    })).toThrow(DurablePrimaryOutputForeignSessionError);
  });

  it.each([
    ['changed managed turn', { managedTurnOrigin: { turnId: 'om_other', capability: 'cap', preexistingProcessIdentities: [] } }, authority()],
    ['paused authority without manual run', {}, authority({ state: 'paused' })],
    ['wrong app', {}, authority({ task: task({ larkAppId: 'cli_other' }) })],
    ['wrong chat', {}, authority({ task: task({ chatId: 'oc_other' }) })],
  ])('rejects scheduled fallback with %s', (_label, sessionPatch, record) => {
    expect(() => resolveDurablePrimaryOutputClaim({
      current: current(),
      turnId: scheduledTurn,
      daemonSession: { ...daemonSession(), ...sessionPatch },
      authority: record,
    })).toThrow(DurableScheduledOutputUnauthorizedError);
  });
});
