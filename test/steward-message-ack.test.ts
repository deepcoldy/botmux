import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MESSAGE_ACK_MAX_ENTRIES,
  MESSAGE_ACK_TTL_MS,
  MessageAckRegistry,
  sameAckOwnerIdentity,
  type AckOwnerIdentity,
} from '../src/core/steward/message-ack.js';
import {
  STEWARD_ACK_DEFAULT_TIMEOUT_MS,
  STEWARD_ACK_MAX_TIMEOUT_MS,
  STEWARD_ACK_MIN_TIMEOUT_MS,
  StewardHostService,
  StewardRequestError,
  type StewardLocalDaemon,
} from '../src/core/steward/service.js';

const OM = (n: number) => `om_test_${n}`;

describe('MessageAckRegistry', () => {
  it('records only whitelisted metadata and strips free-text/token fields', () => {
    const registry = new MessageAckRegistry();
    const view = registry.record({
      messageId: OM(1),
      status: 'buffered',
      reason: 'queued_activation_ack',
      botAppId: 'cli_target',
      chatId: 'oc_chat',
      sessionId: 'sess_1',
      // @ts-expect-error unexpected fields must not be stored
      content: 'secret message body',
      // @ts-expect-error unexpected fields must not be stored
      token: 't-abc',
      // @ts-expect-error unexpected fields must not be stored
      senderName: 'Alice',
    });
    expect(view).toMatchObject({
      messageId: OM(1), status: 'buffered', reason: 'queued_activation_ack',
      botAppId: 'cli_target', chatId: 'oc_chat', sessionId: 'sess_1',
    });
    expect(JSON.stringify(view)).not.toContain('secret message body');
    expect(JSON.stringify(view)).not.toContain('t-abc');
    expect(JSON.stringify(view)).not.toContain('Alice');
    const stored = registry.get(OM(1));
    expect(stored?.stage).toBeUndefined();
  });

  it('rejects malformed ids and unsafe reason/stage codes without throwing', () => {
    const registry = new MessageAckRegistry();
    expect(registry.record({ messageId: 'not-an-om', status: 'consumed' })).toBeUndefined();
    expect(registry.record({ messageId: 'om_bad id!', status: 'consumed' })).toBeUndefined();
    const view = registry.record({
      messageId: OM(2), status: 'consumed', stage: 'enqueued_to_worker; DROP TABLE',
      reason: 'free text reason with spaces',
    });
    // Unsafe stage/reason codes are dropped; consumed gets the safe canonical stage.
    expect(view?.stage).toBe('enqueued_to_worker');
    expect(view?.reason).toBeUndefined();
    expect(registry.get('om_does_not_exist')).toBeUndefined();
    expect(registry.get('om_x')).toBeUndefined();
  });

  it('evicts oldest entries beyond capacity', () => {
    const registry = new MessageAckRegistry({ maxEntries: 4, ttlMs: MESSAGE_ACK_TTL_MS });
    for (let i = 0; i < 4; i++) registry.record({ messageId: OM(i), status: 'consumed' });
    expect(registry.size(1000)).toBe(4);
    registry.record({ messageId: OM(4), status: 'consumed', now: 2000 });
    expect(registry.size(2000)).toBe(4);
    expect(registry.get(OM(0), 2000)).toBeUndefined();
    expect(registry.get(OM(4), 2000)).toBeDefined();
  });

  it('refreshes LRU position on read so an actively polled key survives eviction', () => {
    const registry = new MessageAckRegistry({ maxEntries: 4, ttlMs: MESSAGE_ACK_TTL_MS });
    registry.record({ messageId: OM(0), status: 'buffered', reason: 'pending_repo' });
    for (let i = 1; i <= 3; i++) registry.record({ messageId: OM(i), status: 'consumed' });
    // Repeated polling (get) keeps om_0 newest-ish; inserting four more must
    // evict the other oldest keys, not the one being observed.
    for (let i = 4; i <= 7; i++) {
      registry.get(OM(0));
      registry.record({ messageId: OM(i), status: 'consumed' });
    }
    expect(registry.get(OM(0))).toBeDefined();
  });

  it('rejects reason/stage codes outside the enum allowlist even when charset-safe', () => {
    const registry = new MessageAckRegistry();
    const view = registry.record({
      messageId: OM(3), status: 'buffered', reason: 'future_internal_code',
    });
    expect(view?.reason).toBeUndefined();
  });

  it('expires entries after the TTL measured from last update', () => {
    const registry = new MessageAckRegistry({ ttlMs: 1000 });
    registry.record({ messageId: OM(1), status: 'buffered', now: 0 });
    registry.record({ messageId: OM(1), status: 'buffered', reason: 'pending_repo', now: 900 });
    expect(registry.get(OM(1), 1900)).toBeDefined();
    expect(registry.get(OM(1), 1901)).toBeUndefined();
    expect(registry.sweep(5000)).toBe(0);
  });

  it('keeps buffered state stable against a later duplicate ignored observation but allows consumed release', () => {
    const registry = new MessageAckRegistry();
    registry.record({ messageId: OM(1), status: 'buffered', reason: 'queued_activation_ack' });
    registry.record({ messageId: OM(1), status: 'ignored', reason: 'duplicate_delivery' });
    expect(registry.get(OM(1))).toMatchObject({ status: 'buffered', reason: 'queued_activation_ack' });
    registry.record({
      messageId: OM(1), status: 'consumed', stage: 'enqueued_to_worker', sessionId: 'sess_9',
    });
    const view = registry.get(OM(1));
    expect(view).toMatchObject({ status: 'consumed', stage: 'enqueued_to_worker', sessionId: 'sess_9' });
    expect(view?.reason).toBeUndefined();
    // A late duplicate cannot downgrade consumed.
    registry.record({ messageId: OM(1), status: 'ignored', reason: 'duplicate_delivery' });
    expect(registry.get(OM(1))?.status).toBe('consumed');
  });

  it('does not let duplicate delivery erase a real ignored terminal, but allows the reverse upgrade', () => {
    const registry = new MessageAckRegistry();
    registry.record({ messageId: OM(1), status: 'ignored', reason: 'assistant_unclaimed', now: 1 });
    registry.record({ messageId: OM(1), status: 'ignored', reason: 'duplicate_delivery', now: 2 });
    expect(registry.get(OM(1), 3)).toMatchObject({
      status: 'ignored', reason: 'assistant_unclaimed', updatedAt: 1,
    });

    registry.record({ messageId: OM(2), status: 'ignored', reason: 'duplicate_delivery', now: 4 });
    registry.record({ messageId: OM(2), status: 'ignored', reason: 'assistant_unclaimed', now: 5 });
    expect(registry.get(OM(2), 6)).toMatchObject({
      status: 'ignored', reason: 'assistant_unclaimed', updatedAt: 5,
    });
  });

  it('allows only an admission wait state to advance to its terminal rejection', () => {
    const registry = new MessageAckRegistry();
    for (const reason of ['worker_admission_pending', 'worker_admission_deferred'] as const) {
      const messageId = reason === 'worker_admission_pending' ? OM(1) : OM(2);
      registry.record({ messageId, status: 'buffered', reason, now: 1 });
      registry.record({ messageId, status: 'rejected', reason: 'worker_admission_rejected', now: 2 });
      expect(registry.get(messageId, 3)).toMatchObject({ status: 'rejected', reason: 'worker_admission_rejected' });
    }
    registry.record({ messageId: OM(3), status: 'buffered', reason: 'capacity_waiting', now: 4 });
    registry.record({ messageId: OM(3), status: 'rejected', reason: 'worker_admission_rejected', now: 5 });
    expect(registry.get(OM(3), 6)).toMatchObject({ status: 'buffered', reason: 'capacity_waiting' });
  });

  it('allows an ignored/rejected message to advance after grant replay', () => {
    const registry = new MessageAckRegistry();
    registry.record({ messageId: OM(2), status: 'rejected', reason: 'sender_not_allowed' });
    registry.record({ messageId: OM(2), status: 'buffered', reason: 'pending_repo' });
    expect(registry.get(OM(2))).toMatchObject({ status: 'buffered', reason: 'pending_repo' });
  });

  it('uses union_id across apps but never compares app-scoped open_id across apps', () => {
    const local: AckOwnerIdentity = { appId: 'cli_local', openId: 'ou_local', unionId: 'on_owner' };
    expect(sameAckOwnerIdentity(local, { appId: 'cli_steward', unionId: 'on_owner' })).toBe(true);
    expect(sameAckOwnerIdentity(local, { appId: 'cli_steward', openId: 'ou_steward' })).toBe(false);
    expect(sameAckOwnerIdentity(local, { appId: 'cli_local', openId: 'ou_local' })).toBe(true);
    expect(sameAckOwnerIdentity(local, { unionId: 'on_other' })).toBe(false);
    expect(sameAckOwnerIdentity(local, {})).toBe(false);
  });

  it('exports the documented bounds', () => {
    expect(MESSAGE_ACK_MAX_ENTRIES).toBe(512);
    expect(MESSAGE_ACK_TTL_MS).toBe(10 * 60_000);
    expect(STEWARD_ACK_DEFAULT_TIMEOUT_MS).toBe(10_000);
    expect(STEWARD_ACK_MIN_TIMEOUT_MS).toBe(500);
    expect(STEWARD_ACK_MAX_TIMEOUT_MS).toBe(30_000);
  });
});

interface AckHarness {
  service: StewardHostService;
  send: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  ctx: Record<string, unknown> & { signal: AbortSignal };
  abort: () => void;
  clock: () => number;
}

function createService(options: {
  daemons?: StewardLocalDaemon[];
  owners?: Map<string, AckOwnerIdentity>;
  query?: (daemon: StewardLocalDaemon, messageId: string, claim: AckOwnerIdentity) => Promise<unknown>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
} = {}): AckHarness {
  let now = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const clock = () => now;
  const sleep = options.sleep ?? (async (ms: number) => { now += ms; });
  const daemons = options.daemons ?? [{
    botAppId: 'cli_target', ipcPort: 4321, botName: 'Worker', chatIds: ['oc_target'],
  }];
  const owners = options.owners ?? new Map<string, AckOwnerIdentity>([
    ['cli_steward', { appId: 'cli_steward', openId: 'ou_owner', unionId: 'on_owner' }],
    ['cli_target', { appId: 'cli_target', openId: 'ou_target', unionId: 'on_owner' }],
  ]);
  const send = vi.fn(async () => ({ ok: true as const, messageId: 'om_owner_sent' }));
  const query = vi.fn(options.query ?? (async () => ({ found: false })));
  const list = vi.fn(async () => daemons);
  const controller = new AbortController();
  const service = new StewardHostService({
    bot: () => ({
      larkAppId: 'cli_steward', larkAppSecret: '',
      steward: { enabled: true, chatId: 'oc_steward' },
    }),
    owner: () => ({ openId: 'ou_owner', unionId: 'on_owner' }),
    localMachineId: () => 'machine_local',
    listLocalSessions: async () => [],
    readLocalSessionMessages: async () => ({ status: 404, body: { ok: false } }),
    platformCredentialsUrl: () => null,
    send,
    listLocalDaemons: list,
    readDaemonOwner: appId => owners.get(appId),
    queryDaemonAck: query as never,
    ackSleep: sleep,
  });
  const ctx = {
    sessionId: 'sess_steward', chatId: 'oc_steward', assertCurrent: vi.fn(),
    sessionOwner: { openId: 'ou_owner', unionId: 'on_owner' },
    signal: controller.signal,
  };
  return { service, send, query, list, ctx, abort: () => controller.abort(), clock };
}

function sendBody(patch: Record<string, unknown> = {}) {
  return {
    action: 'send-as-owner', text: 'body', chatId: 'oc_target', replyInThread: false,
    mentions: [], clientRequestId: 'req-1', waitAck: true,
    waitAckTimeoutMs: 10_000, ...patch,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('StewardHostService wait-ack', () => {
  it('returns consumed immediately and keeps ok:true with the messageId', async () => {
    const h = createService({
      query: async () => ({
        found: true,
        record: {
          messageId: 'om_owner_sent', status: 'consumed', botAppId: 'cli_target',
          sessionId: 'sess_target', stage: 'enqueued_to_worker',
          observedAt: 1, updatedAt: 2,
        },
      }),
    });
    const result = await h.service.handle(sendBody(), h.ctx as never) as Record<string, unknown>;
    expect(result.ok).toBeUndefined(); // handle() returns the payload without ok wrapper
    expect(result.messageId).toBe('om_owner_sent');
    expect(result.ack).toMatchObject({
      status: 'consumed', botAppId: 'cli_target', sessionId: 'sess_target',
      stage: 'enqueued_to_worker', checkedDaemons: 1,
    });
    expect((result.ack as any).waitedMs).toBeGreaterThanOrEqual(0);
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('rechecks a buffered receipt and returns consumed when it releases', async () => {
    let calls = 0;
    const h = createService({
      query: async () => {
        calls += 1;
        return {
          found: true,
          record: calls === 1
            ? { messageId: 'om_owner_sent', status: 'buffered', reason: 'queued_activation_ack', botAppId: 'cli_target', sessionId: 'sess_target', observedAt: 1, updatedAt: 1 }
            : { messageId: 'om_owner_sent', status: 'consumed', stage: 'enqueued_to_worker', botAppId: 'cli_target', sessionId: 'sess_target', observedAt: 1, updatedAt: 2 },
        };
      },
    });
    const result = await h.service.handle(sendBody({ waitAckTimeoutMs: 10_000 }), h.ctx as never) as any;
    expect(result.ack.status).toBe('consumed');
    expect(calls).toBe(2);
  });

  it('returns buffered with the precise reason after the recheck window', async () => {
    const h = createService({
      query: async () => ({
        found: true,
        record: {
          messageId: 'om_owner_sent', status: 'buffered', reason: 'queued_activation_ack',
          botAppId: 'cli_target', sessionId: 'sess_target', observedAt: 1, updatedAt: 1,
        },
      }),
    });
    const result = await h.service.handle(sendBody({ waitAckTimeoutMs: 10_000 }), h.ctx as never) as any;
    expect(result.ack).toMatchObject({
      status: 'buffered', reason: 'queued_activation_ack', botAppId: 'cli_target',
      sessionId: 'sess_target', checkedDaemons: 1,
    });
    // Recheck window is ~1.5s of injected clock; more than one poll happened.
    expect(h.query.mock.calls.length).toBeGreaterThan(1);
  });

  it('maps non-duplicate ignored and rejected receipts immediately for a single target', async () => {
    for (const [status, reason] of [
      ['rejected', 'sender_not_allowed'],
      ['ignored', 'assistant_unclaimed'],
    ] as const) {
      const h = createService({
        query: async () => ({
          found: true,
          record: {
            messageId: 'om_owner_sent', status, reason,
            botAppId: 'cli_target', observedAt: 1, updatedAt: 1,
          },
        }),
      });
      const result = await h.service.handle(sendBody({ clientRequestId: `req-${status}` }), h.ctx as never) as any;
      expect(result.ack.status).toBe(status);
      expect(result.ack.reason).toBe(reason);
    }
  });

  it('treats duplicate_delivery ignored as non-terminal and keeps polling', async () => {
    let calls = 0;
    const h = createService({
      query: async () => {
        calls += 1;
        return {
          found: true,
          record: calls === 1
            ? { messageId: 'om_owner_sent', status: 'ignored', reason: 'duplicate_delivery', botAppId: 'cli_target', observedAt: 1, updatedAt: 1 }
            : { messageId: 'om_owner_sent', status: 'consumed', stage: 'enqueued_to_worker', botAppId: 'cli_target', observedAt: 1, updatedAt: 2 },
        };
      },
    });
    const result = await h.service.handle(sendBody({ waitAckTimeoutMs: 10_000 }), h.ctx as never) as any;
    expect(result.ack.status).toBe('consumed');
    expect(calls).toBe(2);
  });

  it('keeps a real ignored terminal visible through service aggregation after a duplicate', async () => {
    const registry = new MessageAckRegistry();
    registry.record({
      messageId: 'om_owner_sent', status: 'ignored', reason: 'assistant_unclaimed', botAppId: 'cli_target', now: 1,
    });
    registry.record({
      messageId: 'om_owner_sent', status: 'ignored', reason: 'duplicate_delivery', botAppId: 'cli_target', now: 2,
    });
    const h = createService({
      query: async () => ({ found: true, record: registry.get('om_owner_sent', 3) }),
    });
    const result = await h.service.handle(sendBody({ waitAckTimeoutMs: 500 }), h.ctx as never) as any;
    expect(result.ack).toMatchObject({ status: 'ignored', reason: 'assistant_unclaimed' });
    expect(h.query).toHaveBeenCalledTimes(1);
  });

  it('does not let one daemon rejected mask another buffered in fan-out', async () => {
    const a: StewardLocalDaemon = { botAppId: 'cli_a', ipcPort: 1, chatIds: ['oc_target'] };
    const b: StewardLocalDaemon = { botAppId: 'cli_b', ipcPort: 2, chatIds: ['oc_target'] };
    const owners = new Map<string, AckOwnerIdentity>([
      ['cli_steward', { appId: 'cli_steward', unionId: 'on_owner' }],
      ['cli_a', { appId: 'cli_a', unionId: 'on_owner' }],
      ['cli_b', { appId: 'cli_b', unionId: 'on_owner' }],
    ]);
    const h = createService({
      daemons: [a, b],
      owners,
      query: async daemon => ({
        found: true,
        record: daemon.botAppId === 'cli_a'
          ? { messageId: 'om_owner_sent', status: 'rejected', reason: 'sender_not_allowed', botAppId: 'cli_a', observedAt: 1, updatedAt: 1 }
          : { messageId: 'om_owner_sent', status: 'buffered', reason: 'queued_activation_ack', botAppId: 'cli_b', sessionId: 'sess_b', observedAt: 1, updatedAt: 1 },
      }),
    });
    const result = await h.service.handle(sendBody({ waitAckTimeoutMs: 10_000 }), h.ctx as never) as any;
    expect(result.ack.status).toBe('buffered');
    expect(result.ack.botAppId).toBe('cli_b');
  });

  it('returns unconfirmed_timeout when no daemon reports within budget but still reports the send', async () => {
    const h = createService({ query: async () => ({ found: false }) });
    const result = await h.service.handle(sendBody({ waitAckTimeoutMs: 1_000 }), h.ctx as never) as any;
    expect(result.messageId).toBe('om_owner_sent');
    expect(result.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 1 });
    expect(result.ack.waitedMs).toBeLessThanOrEqual(1_000);
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('returns no_local_daemon when no same-owner daemon exists', async () => {
    const h = createService({ daemons: [] });
    const result = await h.service.handle(sendBody(), h.ctx as never) as any;
    expect(result.ack).toMatchObject({ status: 'no_local_daemon', checkedDaemons: 0 });
    expect(h.query).not.toHaveBeenCalled();
  });

  it('filters daemons owned by a different owner (cross-owner isolation)', async () => {
    const h = createService({
      owners: new Map([
        ['cli_steward', { appId: 'cli_steward', unionId: 'on_owner' }],
        ['cli_target', { appId: 'cli_target', unionId: 'on_other' }],
      ]),
    });
    const result = await h.service.handle(sendBody(), h.ctx as never) as any;
    expect(result.ack.status).toBe('no_local_daemon');
    expect(h.query).not.toHaveBeenCalled();
  });

  it('prefers the named bot daemon and does not guess others', async () => {
    const other: StewardLocalDaemon = { botAppId: 'cli_other', ipcPort: 4322, botName: 'Other', chatIds: ['oc_target'] };
    const h = createService({ daemons: [{ botAppId: 'cli_target', ipcPort: 4321, botName: 'Worker', chatIds: ['oc_target'] }, other] });
    const body = sendBody({
      mentions: [{ botName: 'Worker', name: 'Worker' }],
      clientRequestId: 'req-bot',
    });
    await h.service.handle(body, h.ctx as never);
    expect(h.query.mock.calls.length).toBeGreaterThan(0);
    expect(h.query.mock.calls.every(call => call[0].botAppId === 'cli_target')).toBe(true);

    const missing = createService({
      daemons: [{ botAppId: 'cli_target', ipcPort: 4321, botName: 'Worker' }],
    });
    const result = await missing.service.handle(
      sendBody({ mentions: [{ botName: 'Ghost', name: 'Ghost' }], clientRequestId: 'req-ghost' }),
      missing.ctx as never,
    ) as any;
    expect(result.ack.status).toBe('no_local_daemon');
  });

  it('falls back to chat-matched daemons and then all daemons for reply-only sends', async () => {
    const a: StewardLocalDaemon = { botAppId: 'cli_a', ipcPort: 1, chatIds: ['oc_other'] };
    const b: StewardLocalDaemon = { botAppId: 'cli_b', ipcPort: 2, chatIds: ['oc_target'] };
    const owners = new Map<string, AckOwnerIdentity>([
      ['cli_steward', { appId: 'cli_steward', unionId: 'on_owner' }],
      ['cli_a', { appId: 'cli_a', unionId: 'on_owner' }],
      ['cli_b', { appId: 'cli_b', unionId: 'on_owner' }],
    ]);
    const h = createService({ daemons: [a, b], owners });
    await h.service.handle(sendBody({ clientRequestId: 'req-chat' }), h.ctx as never);
    expect([...new Set(h.query.mock.calls.map(call => call[0].botAppId))].sort()).toEqual(['cli_b']);

    const replyOnly = createService({ daemons: [a, b], owners });
    await replyOnly.service.handle(
      sendBody({ chatId: undefined, replyToMessageId: 'om_root', clientRequestId: 'req-reply' }),
      replyOnly.ctx as never,
    );
    expect([...new Set(replyOnly.query.mock.calls.map(call => call[0].botAppId))].sort()).toEqual(['cli_a', 'cli_b']);
  });

  it('never resends on a clientRequestId replay and only reads current ack state', async () => {
    const h = createService({ query: async () => ({ found: false }) });
    const first = await h.service.handle(sendBody(), h.ctx as never) as any;
    expect(first.ack.status).toBe('unconfirmed_timeout');
    expect(h.send).toHaveBeenCalledOnce();

    h.query.mockResolvedValueOnce({
      found: true,
      record: {
        messageId: 'om_owner_sent', status: 'consumed', botAppId: 'cli_target',
        stage: 'enqueued_to_worker', observedAt: 1, updatedAt: 2,
      },
    });
    const replay = await h.service.handle(
      sendBody({ clientRequestId: 'req-1' }),
      h.ctx as never,
    ) as any;
    expect(replay.replayed).toBe(true);
    expect(replay.messageId).toBe('om_owner_sent');
    expect(replay.ack.status).toBe('consumed');
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('does not fail the send when ack IPC errors', async () => {
    const h = createService({
      query: vi.fn(async () => { throw new Error('loopback down'); }),
    });
    const result = await h.service.handle(sendBody({ waitAckTimeoutMs: 500 }), h.ctx as never) as any;
    expect(result.messageId).toBe('om_owner_sent');
    expect(result.ack.status).toBe('unconfirmed_timeout');
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('validates waitAck flags and timeout bounds', async () => {
    const h = createService();
    await expect(h.service.handle(sendBody({ waitAck: 'yes' }), h.ctx as never)).rejects.toMatchObject({
      code: 'invalid_wait_ack_flag',
    });
    for (const bad of [0, STEWARD_ACK_MIN_TIMEOUT_MS - 1, STEWARD_ACK_MAX_TIMEOUT_MS + 1, 1.5, NaN]) {
      await expect(
        h.service.handle(sendBody({ waitAckTimeoutMs: bad }), h.ctx as never),
      ).rejects.toBeInstanceOf(StewardRequestError);
    }
    for (const good of [STEWARD_ACK_MIN_TIMEOUT_MS, STEWARD_ACK_MAX_TIMEOUT_MS, undefined]) {
      const result = await h.service.handle(
        sendBody({ clientRequestId: `req-ok-${String(good)}`, waitAckTimeoutMs: good }),
        h.ctx as never,
      ) as any;
      expect(result.messageId).toBe('om_owner_sent');
    }
  });

  it('honors cancellation from the request signal', async () => {
    const h = createService({
      query: vi.fn(async () => ({ found: false })),
      sleep: (_ms, signal) => new Promise<void>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('cancelled'), { code: 'steward_request_cancelled' })),
          { once: true },
        );
      }),
    });
    const pending = h.service.handle(sendBody({ waitAckTimeoutMs: 30_000 }), h.ctx as never);
    // Give the first probe a tick, then abort; the injected sleep honors the signal.
    await vi.waitFor(() => expect(h.query).toHaveBeenCalled());
    h.abort();
    await expect(pending).rejects.toMatchObject({ code: 'steward_request_cancelled' });
  });
});
