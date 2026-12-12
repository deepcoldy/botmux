/**
 * The messages a native gateway session's model sends with `botmux send`, as
 * its dedicated core holds them (core/native-gateway-sends.ts) and as the core
 * serves them: to the session's CLI (its rotating turn capability, the live turn
 * only) and to the gateway (its credential, the live turn only).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import * as registry from '../src/bot-registry.js';
import * as pool from '../src/core/worker-pool.js';
import { WecomHttpCore } from '../src/im/wecom/gateway/core-client.js';
import { nativeGatewayCliSendPath } from '../src/core/native-gateway-contract.js';
import {
  __resetNativeGatewaySendsForTest,
  awaitNativeGatewaySend,
  enqueueNativeGatewaySend,
  isValidNativeGatewaySendOutcome,
  NATIVE_GATEWAY_SEND_TEXT_MAX,
  pendingNativeGatewaySends,
  settleNativeGatewaySend,
} from '../src/core/native-gateway-sends.js';

afterEach(() => {
  __resetNativeGatewaySendsForTest();
  vi.useRealTimers();
});

const turn = { sessionId: 's', turnId: 't' };
const send = (kind: 'progress' | 'final' | 'auxiliary', text = `${kind} text`) => enqueueNativeGatewaySend({ ...turn, kind, text });

describe('the rules of --response-kind, as in Feishu', () => {
  // Mutation: dropping the final check (finalHeld) turns this red.
  it('takes one final per turn; after it no progress, only auxiliary', () => {
    expect(send('progress').ok).toBe(true);
    expect(send('final').ok).toBe(true);
    expect(send('final')).toEqual({ ok: false, error: 'final_already_sent' });
    expect(send('progress')).toEqual({ ok: false, error: 'progress_after_final' });
    expect(send('auxiliary').ok).toBe(true);
  });

  it('lets a final that was refused or failed be sent again, but not one that may have been sent', () => {
    const first = send('final');
    if (!first.ok) throw new Error('queued');
    settleNativeGatewaySend('s', 't', first.id, { status: 'rejected', reason: 'send_failed' });
    const second = send('final');
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('queued');
    settleNativeGatewaySend('s', 't', second.id, { status: 'uncertain' });
    expect(send('final')).toEqual({ ok: false, error: 'final_already_sent' });
  });

  it('keeps each turn apart', () => {
    expect(send('final').ok).toBe(true);
    expect(enqueueNativeGatewaySend({ sessionId: 's', turnId: 'next', kind: 'final', text: 'x' }).ok).toBe(true);
  });

  it('refuses an empty or oversized message', () => {
    expect(send('progress', '  \n ')).toEqual({ ok: false, error: 'empty' });
    expect(send('progress', 'x'.repeat(NATIVE_GATEWAY_SEND_TEXT_MAX + 1))).toEqual({ ok: false, error: 'too_long' });
  });
});

describe('settling', () => {
  it('lists unsettled messages in order, settles each once, and wakes the sender', async () => {
    const a = send('progress', 'a');
    const b = send('progress', 'b');
    if (!a.ok || !b.ok) throw new Error('queued');
    expect(pendingNativeGatewaySends('s', 't').map(item => item.text)).toEqual(['a', 'b']);
    const waiting = awaitNativeGatewaySend('s', 't', a.id, 10_000);
    expect(settleNativeGatewaySend('s', 't', a.id, { status: 'delivered', via: 'card' })).toBe(true);
    await expect(waiting).resolves.toEqual({ status: 'delivered', via: 'card' });
    // A repeat keeps the first outcome.
    expect(settleNativeGatewaySend('s', 't', a.id, { status: 'uncertain' })).toBe(true);
    await expect(awaitNativeGatewaySend('s', 't', a.id, 10)).resolves.toEqual({ status: 'delivered', via: 'card' });
    expect(pendingNativeGatewaySends('s', 't').map(item => item.text)).toEqual(['b']);
    // A message of another turn is not found under this one.
    expect(settleNativeGatewaySend('s', 'other', b.id, { status: 'uncertain' })).toBe(false);
  });

  it('answers timeout when nobody settles in time', async () => {
    vi.useFakeTimers();
    const a = send('progress');
    if (!a.ok) throw new Error('queued');
    const waiting = awaitNativeGatewaySend('s', 't', a.id, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(waiting).resolves.toEqual({ status: 'timeout' });
  });

  it('accepts topic_post delivery only with a non-empty postId and topic_unavailable rejection', () => {
    expect(isValidNativeGatewaySendOutcome({ status: 'delivered', via: 'topic_post', postId: 'p1' })).toBe(true);
    expect(isValidNativeGatewaySendOutcome({ status: 'delivered', via: 'topic_post' })).toBe(false);
    expect(isValidNativeGatewaySendOutcome({ status: 'delivered', via: 'topic_post', postId: '' })).toBe(false);
    expect(isValidNativeGatewaySendOutcome({ status: 'delivered', via: 'message' })).toBe(true);
    expect(isValidNativeGatewaySendOutcome({ status: 'rejected', reason: 'topic_unavailable' })).toBe(true);
    expect(isValidNativeGatewaySendOutcome({ status: 'rejected', reason: 'bogus' })).toBe(false);
    expect(isValidNativeGatewaySendOutcome({ status: 'uncertain' })).toBe(true);
    expect(isValidNativeGatewaySendOutcome(null)).toBe(false);
  });
});

// ── Through the core's IPC server ─────────────────────────────────────────

describe('the core routes', () => {
  const secret = 'native-gateway-sends-secret';
  let server: IpcServerHandle | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
    setIpcAuthSecret(null);
    setLarkAppId('');
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function signedFetch(port: number): typeof fetch {
    return ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = daemonIpcAuthHeaders({ secret, port, method: init?.method ?? 'GET', path: url.pathname + url.search, headers: init?.headers });
      return fetch(url, { ...init, headers });
    }) as typeof fetch;
  }

  async function start(nativeGateway = true) {
    vi.stubEnv('BOTMUX_CORE_ONLY', '1');
    if (nativeGateway) vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
    registry.__testOnly_resetBotRegistry();
    registry.registerBot(registry.parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'local_send', apiOnly: true, cliId: 'codex' }]))[0]!);
    setLarkAppId('local_send');
    setIpcAuthSecret(secret);
    // As a gateway session is live: ownerless, so its HTTP turn carries no
    // trusted caller and the core records no active interactive turn for it —
    // only the turn the gateway dispatched (latestAsyncTriggerId, pending).
    const ds: any = {
      larkAppId: 'local_send', chatId: 'http_async_fixture', workerGeneration: 2,
      session: { sessionId: 'session', larkAppId: 'local_send' },
      asyncTriggerResults: new Map([['turn', { status: 'pending' }]]),
      latestAsyncTriggerId: 'turn',
      turnDispatchAttemptHighWater: { turnId: 'turn', dispatchAttempt: 4 },
      managedTurnOrigin: { capability: 'cap' },
    };
    vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(id => id === 'session' ? ds : undefined);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    const gateway = new WecomHttpCore(`http://127.0.0.1:${server.port}`, signedFetch(server.port));
    /** The session's CLI: unsigned, with the capability in the body (as in a read-isolated session). */
    const cli = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${server!.port}${nativeGatewayCliSendPath('session')}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { ds, gateway, cli, port: server.port };
  }

  // Mutation: resolving the live turn from the interactive-turn record (currentNativeGatewayAskOrigin) turns this red.
  it('hands the CLI\'s message to the gateway and answers the CLI how it was settled', async () => {
    const { gateway, cli } = await start();
    const pending = cli({ text: '进度一', originCapability: 'cap', originTurnId: 'turn', originDispatchAttempt: 4 });
    await vi.waitFor(async () => expect(await gateway.sends!('session', 'turn')).toHaveLength(1));
    const [message] = await gateway.sends!('session', 'turn');
    expect(message).toMatchObject({ kind: 'progress', text: '进度一' });
    expect(await gateway.settleSend!('session', { triggerId: 'turn', id: message.id, outcome: { status: 'delivered', via: 'message' } })).toBe(true);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, id: message.id, outcome: { status: 'delivered', via: 'message' } });
  });

  // Mutation: dropping sessionCliIpcAuth from the CLI route turns the first case red; dropping the claim check the others.
  it('refuses a CLI without the session\'s live capability, or naming another turn or attempt', async () => {
    const { gateway, cli } = await start();
    expect((await cli({ text: 'x', originCapability: 'wrong', originTurnId: 'turn', originDispatchAttempt: 4 })).status).toBe(403);
    expect((await cli({ text: 'x', originCapability: 'cap', originTurnId: 'old-turn', originDispatchAttempt: 4 })).status).toBe(409);
    expect((await cli({ text: 'x', originCapability: 'cap', originTurnId: 'turn', originDispatchAttempt: 3 })).status).toBe(409);
    expect(await gateway.sends!('session', 'turn')).toEqual([]);
  });

  it('refuses a second final through the route, as the queue does', async () => {
    const { gateway, cli } = await start();
    const first = cli({ text: '答复', responseKind: 'final', originCapability: 'cap', originTurnId: 'turn', originDispatchAttempt: 4 });
    await vi.waitFor(async () => expect(await gateway.sends!('session', 'turn')).toHaveLength(1));
    const second = await cli({ text: '再答一次', responseKind: 'final', originCapability: 'cap', originTurnId: 'turn', originDispatchAttempt: 4 });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: 'final_already_sent' });
    const [message] = await gateway.sends!('session', 'turn');
    await gateway.settleSend!('session', { triggerId: 'turn', id: message.id, outcome: { status: 'delivered', via: 'card' } });
    expect((await first).status).toBe(200);
  });

  it('serves the gateway only the live turn\'s messages, and only with its signature', async () => {
    const { ds, gateway, cli, port } = await start();
    const pending = cli({ text: '进度', originCapability: 'cap', originTurnId: 'turn', originDispatchAttempt: 4 });
    await vi.waitFor(async () => expect(await gateway.sends!('session', 'turn')).toHaveLength(1));
    expect((await fetch(`http://127.0.0.1:${port}/api/sessions/session/native-gateway-sends?triggerId=turn`)).status).toBe(401);
    // Once another turn is live, this turn's messages are no longer served.
    ds.asyncTriggerResults.set('turn-next', { status: 'pending' });
    ds.latestAsyncTriggerId = 'turn-next';
    expect(await gateway.sends!('session', 'turn')).toEqual([]);
    ds.latestAsyncTriggerId = 'turn';
    const [message] = await gateway.sends!('session', 'turn');
    await gateway.settleSend!('session', { triggerId: 'turn', id: message.id, outcome: { status: 'uncertain' } });
    expect(await (await pending).json()).toMatchObject({ outcome: { status: 'uncertain' } });
  });

  it('still serves an earlier pending turn that owns the managed origin after a later trigger is latest', async () => {
    const { ds, gateway, cli } = await start();
    // t1 is the real executing origin; t2 became latest (queued/steered) but is not the origin.
    ds.managedTurnOrigin = { turnId: 'turn', capability: 'cap', dispatchAttempt: 4 };
    ds.asyncTriggerResults.set('turn-next', { status: 'pending' });
    ds.latestAsyncTriggerId = 'turn-next';
    ds.turnDispatchAttemptHighWater = { turnId: 'turn', dispatchAttempt: 4 };
    const pending = cli({ text: 't1 进度', originCapability: 'cap', originTurnId: 'turn', originDispatchAttempt: 4 });
    await vi.waitFor(async () => expect(await gateway.sends!('session', 'turn')).toHaveLength(1));
    const [message] = await gateway.sends!('session', 'turn');
    expect(message.text).toBe('t1 进度');
    // The merely-latest non-origin turn has no sends either way.
    expect(await gateway.sends!('session', 'turn-next')).toEqual([]);
    await gateway.settleSend!('session', { triggerId: 'turn', id: message.id, outcome: { status: 'delivered', via: 'message' } });
    expect((await pending).status).toBe(200);
  });

  it('refuses once the turn\'s result is in', async () => {
    const { ds, cli } = await start();
    ds.asyncTriggerResults.set('turn', { status: 'completed' });
    const response = await cli({ text: 'x', originCapability: 'cap' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'turn_not_live' });
  });

  it('is not a route of a core that serves no native gateway', async () => {
    const { cli } = await start(false);
    expect((await cli({ text: 'x', originCapability: 'cap', originTurnId: 'turn', originDispatchAttempt: 4 })).status).toBe(404);
  });
});
