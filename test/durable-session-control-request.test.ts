import { describe, expect, it, vi } from 'vitest';
import type {
  DurableCoordinationStore,
  DurableSessionRecord,
} from '../src/services/durable-coordination.js';
import { requestDurableSessionControl } from '../src/services/durable-session-control-request.js';
import { sessionKey } from '../src/core/types.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';

function record(status: 'active' | 'closed', revision: number, withControl = false): DurableSessionRecord {
  const operationId = 'trusted-host.session-control:cli_test:session-1:7:close';
  return {
    sessionKey: 'om_root::cli_test',
    revision,
    updatedAt: revision,
    value: {
      version: 1,
      type: 'botmux.session.primary',
      session: {
        sessionId: 'session-1',
        chatId: 'oc_chat',
        rootMessageId: 'om_root',
        scope: 'thread',
        title: 'fixture',
        status,
        createdAt: '2026-10-18T00:00:00.000Z',
        larkAppId: 'cli_test',
        streamCardId: 'om_card',
      },
      admission: {
        version: 1,
        type: 'botmux.lark.session-admission',
        eventId: 'im.message.receive_v1:cli_test:om_seed',
        partitionKey: 'lark-message-routing:cli_test:oc_chat',
        larkAppId: 'cli_test',
        messageId: 'om_seed',
      },
      admissions: [{
        version: 1,
        type: 'botmux.lark.session-admission',
        eventId: 'im.message.receive_v1:cli_test:om_seed',
        partitionKey: 'lark-message-routing:cli_test:oc_chat',
        larkAppId: 'cli_test',
        messageId: 'om_seed',
      }],
      ...(withControl ? {
        control: {
          version: 1,
          type: 'botmux.lark.session-control-commit',
          operationId,
          larkAppId: 'cli_test',
          action: 'close',
          sessionId: 'session-1',
          operatorOpenId: 'trusted-host',
          cardMessageId: 'om_card',
          source: 'trusted-host',
          result: { status: 'closed' },
        },
        controls: [{
          version: 1,
          type: 'botmux.lark.session-control-commit',
          operationId,
          larkAppId: 'cli_test',
          action: 'close',
          sessionId: 'session-1',
          operatorOpenId: 'trusted-host',
          cardMessageId: 'om_card',
          source: 'trusted-host',
          result: { status: 'closed' },
        }],
      } : {}),
    },
  };
}

describe('trusted-host durable Session control request', () => {
  it('waits for the exact control commit instead of treating enqueue as close', async () => {
    let current = record('active', 7);
    let clock = 100;
    const enqueueInbox = vi.fn(async event => {
      expect(event).toMatchObject({
        eventId: 'trusted-host.session-control:cli_test:session-1:7:close',
        lane: 'session-control',
        partitionKey: 'lark-session-control:cli_test:interactive:session-1',
        payload: {
          type: 'botmux.session.control',
          source: 'trusted-host',
          action: 'close',
          sessionId: 'session-1',
        },
      });
      return { kind: 'inserted' as const };
    });
    const store = {
      readSession: vi.fn(async () => current),
      enqueueInbox,
    } as unknown as DurableCoordinationStore;

    const result = await requestDurableSessionControl({
      store,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
      now: () => clock,
      wait: async () => {
        current = record('closed', 8, true);
        clock += 1;
      },
      timeoutMs: 10,
      pollIntervalMs: 1,
    });

    expect(result).toEqual({ ok: true, outcome: 'closed' });
    expect(enqueueInbox).toHaveBeenCalledOnce();
  });

  it('returns idempotent success without enqueueing an already closed canonical Session', async () => {
    const enqueueInbox = vi.fn();
    const store = {
      readSession: vi.fn(async () => record('closed', 9)),
      enqueueInbox,
    } as unknown as DurableCoordinationStore;

    await expect(requestDurableSessionControl({
      store,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
    })).resolves.toEqual({ ok: true, outcome: 'closed', alreadyClosed: true });
    expect(enqueueInbox).not.toHaveBeenCalled();
  });

  it('finds a canonical Session by id when the replica has no local routing row', async () => {
    const closed = record('closed', 9);
    const listSessions = vi.fn(async () => ({ records: [closed] }));
    const readSession = vi.fn(async () => closed);
    const store = {
      readSession,
      listSessions,
      enqueueInbox: vi.fn(),
    } as unknown as DurableCoordinationStore;

    await expect(requestDurableSessionControl({
      store,
      request: {
        larkAppId: 'cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
    })).resolves.toEqual({ ok: true, outcome: 'closed', alreadyClosed: true });
    expect(listSessions).toHaveBeenCalledWith({
      limit: 256,
      larkAppId: 'cli_test',
      sessionId: 'session-1',
      omitHistory: true,
    });
    expect(readSession).toHaveBeenCalledWith('om_root::cli_test');
  });

  it('continues the exact sessionId lookup when the visible key belongs to a legacy sibling lane', async () => {
    const visibleKey = sessionKey('om_root', 'cli_test');
    const laneKey = sessionKey(
      personalSubstituteSessionRoutingAnchor('om_root', 'unrestricted'),
      'cli_test',
    );
    const legacy = record('active', 4);
    (legacy.value as any).session.sessionId = 'session-legacy';
    const laneClosed = record('closed', 9);
    laneClosed.sessionKey = laneKey;
    (laneClosed.value as any).session.personalSubstituteSessionLane = 'unrestricted';
    const readSession = vi.fn(async (key: string) => key === visibleKey ? legacy : laneClosed);
    const listSessions = vi.fn(async () => ({ records: [laneClosed], nextSessionKey: undefined }));
    const enqueueInbox = vi.fn();
    const store = { readSession, listSessions, enqueueInbox } as unknown as DurableCoordinationStore;

    await expect(requestDurableSessionControl({
      store,
      request: {
        larkAppId: 'cli_test',
        sessionKey: visibleKey,
        sessionId: 'session-1',
        action: 'close',
      },
    })).resolves.toEqual({ ok: true, outcome: 'closed', alreadyClosed: true });
    expect(listSessions).toHaveBeenCalledOnce();
    expect(readSession).toHaveBeenCalledWith(laneKey);
    expect(enqueueInbox).not.toHaveBeenCalled();
  });

  it('returns closing instead of timeout when a close control is queued past the wait window, while resume still times out', async () => {
    let clock = 100;
    const store = {
      readSession: vi.fn(async () => record('active', 5)),
      enqueueInbox: vi.fn(async () => ({ kind: 'inserted' as const })),
    } as unknown as DurableCoordinationStore;

    await expect(requestDurableSessionControl({
      store,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
      timeoutMs: 100,
      pollIntervalMs: 50,
      now: () => clock,
      wait: async ms => { clock += ms; },
    })).resolves.toEqual({
      ok: true,
      outcome: 'closing',
      pending: true,
      operationId: 'trusted-host.session-control:cli_test:session-1:5:close',
    });

    clock = 100;
    const closedStore = {
      readSession: vi.fn(async () => record('closed', 5)),
      enqueueInbox: vi.fn(async () => ({ kind: 'inserted' as const })),
    } as unknown as DurableCoordinationStore;
    await expect(requestDurableSessionControl({
      store: closedStore,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'resume',
      },
      timeoutMs: 100,
      pollIntervalMs: 50,
      now: () => clock,
      wait: async ms => { clock += ms; },
    })).resolves.toEqual({ ok: false, error: 'durable_control_timeout' });
  });

  it('treats residual shadow rows as durable_session_not_found/disappeared while still failing closed on corrupt primary envelopes (#3095)', async () => {
    const shadowRecord: DurableSessionRecord = {
      sessionKey: 'om_root::cli_test',
      revision: 2,
      updatedAt: 50,
      value: {
        version: 1,
        type: 'botmux.session.shadow',
        session: {
          sessionId: 'session-1',
          larkAppId: 'cli_test',
          status: 'active',
        },
      },
    };

    // 1) Explicit sessionKey hitting residual shadow row -> structured durable_session_not_found (never 503 throw).
    const enqueueOnShadow = vi.fn();
    const shadowOnlyStore = {
      readSession: vi.fn(async () => shadowRecord),
      enqueueInbox: enqueueOnShadow,
    } as unknown as DurableCoordinationStore;
    await expect(requestDurableSessionControl({
      store: shadowOnlyStore,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
    })).resolves.toEqual({ ok: false, error: 'durable_session_not_found' });
    expect(enqueueOnShadow).not.toHaveBeenCalled();

    // 2) Polling loop encountering a residual shadow row -> durable_session_disappeared (never throws).
    let reads = 0;
    const pollShadowStore = {
      readSession: vi.fn(async () => {
        reads += 1;
        return reads === 1 ? record('active', 7) : shadowRecord;
      }),
      enqueueInbox: vi.fn(async () => ({ kind: 'inserted' as const })),
    } as unknown as DurableCoordinationStore;
    await expect(requestDurableSessionControl({
      store: pollShadowStore,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
      timeoutMs: 10,
      pollIntervalMs: 1,
      wait: async () => undefined,
    })).resolves.toEqual({ ok: false, error: 'durable_session_disappeared' });

    // 3) Malformed primary envelope still throws fail-closed on both initial read and poll read.
    const corruptPrimary: DurableSessionRecord = {
      sessionKey: 'om_root::cli_test',
      revision: 3,
      updatedAt: 60,
      value: {
        version: 1,
        type: 'botmux.session.primary',
        session: { sessionId: 'session-1' },
      },
    };
    const corruptInitialStore = {
      readSession: vi.fn(async () => corruptPrimary),
      enqueueInbox: vi.fn(),
    } as unknown as DurableCoordinationStore;
    await expect(requestDurableSessionControl({
      store: corruptInitialStore,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
    })).rejects.toThrow();

    let corruptPollReads = 0;
    const corruptPollStore = {
      readSession: vi.fn(async () => {
        corruptPollReads += 1;
        return corruptPollReads === 1 ? record('active', 7) : corruptPrimary;
      }),
      enqueueInbox: vi.fn(async () => ({ kind: 'inserted' as const })),
    } as unknown as DurableCoordinationStore;
    await expect(requestDurableSessionControl({
      store: corruptPollStore,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
      timeoutMs: 10,
      pollIntervalMs: 1,
      wait: async () => undefined,
    })).rejects.toThrow();
  });

  it('scans pages and rescues a canonical primary when the explicit key holds a residual shadow', async () => {
    const shadowRecord: DurableSessionRecord = {
      sessionKey: 'om_root::cli_test',
      revision: 2,
      updatedAt: 50,
      value: {
        version: 1,
        type: 'botmux.session.shadow',
        sessionId: 'session-1',
        larkAppId: 'cli_test',
        anchorId: 'om_root',
        scope: 'thread',
        status: 'active',
      },
    };
    const canonicalClosed = record('closed', 9);
    let reads = 0;
    const listSessions = vi.fn(async () => ({
      records: [canonicalClosed],
      nextSessionKey: undefined,
    }));
    const enqueueInbox = vi.fn();
    const store = {
      readSession: vi.fn(async () => {
        reads += 1;
        return reads === 1 ? shadowRecord : canonicalClosed;
      }),
      listSessions,
      enqueueInbox,
    } as unknown as DurableCoordinationStore;

    await expect(requestDurableSessionControl({
      store,
      request: {
        larkAppId: 'cli_test',
        sessionKey: 'om_root::cli_test',
        sessionId: 'session-1',
        action: 'close',
      },
    })).resolves.toEqual({ ok: true, outcome: 'closed', alreadyClosed: true });
    expect(listSessions).toHaveBeenCalledOnce();
    expect(enqueueInbox).not.toHaveBeenCalled();
  });
});
