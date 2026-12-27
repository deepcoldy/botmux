import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeWebSocket,
  createWebSocketStream,
  netConnect,
  applyClientDefaults,
  setPlatformTeams,
  removePlatformBinding,
} from './helpers/tunnel-client-ip-family-mocks.js';

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, createWebSocketStream }));
vi.mock('../src/platform/client-defaults.js', () => ({ applyPlatformClientDefaults: applyClientDefaults }));
vi.mock('node:net', () => ({ default: { connect: netConnect } }));
vi.mock('../src/platform/binding.js', () => ({
  setPlatformTeams: (...args: unknown[]) => setPlatformTeams(...args),
  removePlatformBinding: (...args: unknown[]) => removePlatformBinding(...args),
}));

import {
  bridgeDataChannel,
  startPlatformTunnelClient,
  type TunnelClientHandle,
  type TunnelClientOptions,
} from '../src/platform/tunnel-client.js';
import type { WebSocket } from 'ws';
import type { HostedTunnelStateSnapshot } from '../src/im/lark/hosted/tunnel-state.js';

const T0 = Date.parse('2026-12-19T00:00:00.000Z');
const handles: TunnelClientHandle[] = [];

function setup(input: Partial<TunnelClientOptions> = {}) {
  const states: HostedTunnelStateSnapshot[] = [];
  const log = vi.fn();
  const handle = startPlatformTunnelClient({
    binding: {
      platformUrl: 'https://platform.test',
      machineId: 'm-1',
      machineToken: 'machine-token-never-log',
    },
    getDashboardPort: () => 7891,
    getDashboardToken: () => 'dashboard-token-never-log',
    getVersion: () => '0.0.0-test',
    onConnectionStateChange: state => states.push(state),
    log,
    ...input,
  });
  handles.push(handle);
  return { handle, states, log };
}

function controlSocket(): FakeWebSocket {
  return FakeWebSocket.instances.find(socket => socket.url.includes('/tunnel/control'))!;
}

function registerControl(): FakeWebSocket {
  const socket = controlSocket();
  socket.readyState = FakeWebSocket.OPEN;
  socket.emit('open');
  socket.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
  return socket;
}

function dataSockets(): FakeWebSocket[] {
  return FakeWebSocket.instances.filter(socket => socket.url.includes('/tunnel/data'));
}

function openStream(control: FakeWebSocket, streamId: string): FakeWebSocket[] {
  const before = dataSockets().length;
  control.emit('message', JSON.stringify({ type: 'open-stream', streamId }));
  return dataSockets().slice(before);
}

/** The fake local TCP socket created by the most recent winning data bridge. */
function latestLocalTcp(): any {
  return netConnect.mock.results.at(-1)!.value;
}
function connectLocalTcp(): void {
  latestLocalTcp().emit('connect');
}
function failLocalTcp(code = 'ECONNREFUSED'): void {
  latestLocalTcp().emit('error', Object.assign(new Error(`connect ${code}`), { code }));
}

async function exhaustCurrentStream(dials: FakeWebSocket[], code = 'ECONNREFUSED'): Promise<FakeWebSocket[]> {
  for (const socket of dials) socket.emit('error', Object.assign(new Error('sensitive error body'), { code }));
  await vi.advanceTimersByTimeAsync(150);
  const secondWave = dataSockets().slice(-3);
  for (const socket of secondWave) socket.emit('error', Object.assign(new Error('sensitive error body'), { code }));
  return secondWave;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  FakeWebSocket.instances.length = 0;
  createWebSocketStream.mockClear();
  netConnect.mockClear();
  applyClientDefaults.mockClear();
  setPlatformTeams.mockClear();
  removePlatformBinding.mockClear();
});

afterEach(() => {
  for (const handle of handles.splice(0)) handle.stop();
  vi.useRealTimers();
});

describe('platform tunnel health snapshots', () => {
  it('reports registered, disconnect, reconnect and stop without late callbacks', async () => {
    const bot = setup();
    expect(bot.states).toHaveLength(1);
    expect(bot.states[0]).toMatchObject({ state: 'connecting', dataState: 'connected', revision: 1 });

    const first = controlSocket();
    first.readyState = FakeWebSocket.OPEN;
    first.emit('open');
    expect(bot.states).toHaveLength(1); // TCP/WS open is not registered yet.
    first.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    expect(bot.states.at(-1)).toMatchObject({ state: 'connected', revision: 2 });

    first.emit('close', 1006);
    expect(bot.states.at(-1)).toMatchObject({ state: 'reconnecting', revision: 3 });
    await vi.advanceTimersByTimeAsync(1_000);
    const second = FakeWebSocket.instances.filter(socket => socket.url.includes('/tunnel/control'))[3]!;
    second.readyState = FakeWebSocket.OPEN;
    second.emit('open');
    second.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    expect(bot.states.at(-1)).toMatchObject({ state: 'connected', revision: 4 });

    bot.handle.stop();
    expect(bot.states.at(-1)).toMatchObject({ state: 'disconnected', revision: 5 });
    const count = bot.states.length;
    second.emit('close', 1006);
    second.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    expect(bot.states).toHaveLength(count);
  });

  it('records controlOutageSince at disconnect and carries it on the recovery snapshot', async () => {
    const bot = setup();
    const first = controlSocket();
    first.readyState = FakeWebSocket.OPEN;
    first.emit('open');
    first.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));

    first.emit('close', 1006);
    // Reconnecting snapshot carries the Dashboard-recorded disconnect instant.
    expect(bot.states.at(-1)).toMatchObject({
      state: 'reconnecting', revision: 3, controlOutageSince: T0,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    const second = FakeWebSocket.instances.filter(socket => socket.url.includes('/tunnel/control'))[3]!;
    second.readyState = FakeWebSocket.OPEN;
    second.emit('open');
    second.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    // The recovery snapshot still bounds the just-closed control episode.
    expect(bot.states.at(-1)).toMatchObject({
      state: 'connected', revision: 4, controlOutageSince: T0,
    });

    // A later unrelated snapshot (stop -> disconnected) must not resurrect the
    // old control timestamp now that the episode closed.
    bot.handle.stop();
    expect(bot.states.at(-1)).toMatchObject({ state: 'disconnected', revision: 5 });
    expect(bot.states.at(-1)?.controlOutageSince).toBeUndefined();
  });

  it('reports remote unbound once and never reconnects afterwards', () => {
    const onUnbound = vi.fn();
    const bot = setup({ onUnbound });
    const control = registerControl();
    control.emit('message', JSON.stringify({ type: 'unbound' }));
    expect(onUnbound).toHaveBeenCalledTimes(1);
    expect(bot.states.at(-1)?.state).toBe('disconnected');
    const count = bot.states.length;
    bot.handle.stop();
    control.emit('close', 1006);
    expect(bot.states).toHaveLength(count);
  });

  it('ignores an isolated full data-stream failure for connection health', async () => {
    const bot = setup();
    const control = registerControl();
    const baseline = bot.states.length;
    const dials = openStream(control, 'isolated-stream');
    await exhaustCurrentStream(dials);
    expect(bot.states).toHaveLength(baseline);

    const recovery = openStream(control, 'next-stream')[0]!;
    recovery.readyState = FakeWebSocket.OPEN;
    recovery.emit('open');
    connectLocalTcp();
    expect(bot.states).toHaveLength(baseline);
  });

  it('reports sustained data failure and recovery with the original outage start', async () => {
    const bot = setup();
    const control = registerControl();
    const baseline = bot.states.length;
    await exhaustCurrentStream(openStream(control, 'data-outage-first'));
    const outageSince = Date.now();

    vi.setSystemTime(outageSince + 5 * 60_000);
    await exhaustCurrentStream(openStream(control, 'data-outage-second'), 'ETIMEDOUT');
    expect(bot.states).toHaveLength(baseline + 1);
    expect(bot.states.at(-1)).toMatchObject({
      state: 'connected', dataState: 'reconnecting', dataOutageSince: outageSince,
    });

    const recovery = openStream(control, 'data-recovered')[0]!;
    recovery.readyState = FakeWebSocket.OPEN;
    recovery.emit('open');
    // Platform WS open is not enough: the local Dashboard TCP must connect.
    expect(bot.states.at(-1)?.dataState).toBe('reconnecting');
    connectLocalTcp();
    expect(bot.states.at(-1)).toMatchObject({
      state: 'connected', dataState: 'connected', dataOutageSince: outageSince,
    });
  });

  it('does not carry an old data outage into a replacement control generation', async () => {
    const bot = setup();
    const control = registerControl();
    await exhaustCurrentStream(openStream(control, 'data-before-control-loss'));
    const outageSince = Date.now();
    vi.setSystemTime(outageSince + 5 * 60_000);
    await exhaustCurrentStream(openStream(control, 'data-before-control-recovery'));
    expect(bot.states.at(-1)?.dataState).toBe('reconnecting');

    control.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = FakeWebSocket.instances.filter(socket => socket.url.includes('/tunnel/control'))[3]!;
    replacement.readyState = FakeWebSocket.OPEN;
    replacement.emit('open');
    replacement.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    expect(bot.states.at(-1)).toMatchObject({ state: 'connected', dataState: 'connected' });
    expect(bot.states.at(-1)?.dataOutageSince).toBeUndefined();
  });

  it('reconstructs a sustained data edge when success is the first event beyond the window', async () => {
    const bot = setup();
    const control = registerControl();
    const baseline = bot.states.length;
    await exhaustCurrentStream(openStream(control, 'data-before-window'));
    const outageSince = Date.now();
    vi.setSystemTime(outageSince + 4 * 60_000);
    await exhaustCurrentStream(openStream(control, 'data-before-recovery'));
    expect(bot.states).toHaveLength(baseline);

    vi.setSystemTime(outageSince + 5 * 60_000);
    const recovery = openStream(control, 'data-success-after-window')[0]!;
    recovery.readyState = FakeWebSocket.OPEN;
    recovery.emit('open');
    connectLocalTcp();
    expect(bot.states.slice(baseline).map(state => state.dataState)).toEqual(['reconnecting', 'connected']);
    expect(bot.states.slice(baseline).every(state => state.dataOutageSince === outageSince)).toBe(true);
  });

  it('does not clear a sustained outage when only the platform WS opens and local TCP fails pre-connect', async () => {
    const bot = setup();
    const control = registerControl();
    await exhaustCurrentStream(openStream(control, 'local-outage-first'));
    const outageSince = Date.now();
    vi.setSystemTime(outageSince + 5 * 60_000);
    await exhaustCurrentStream(openStream(control, 'local-outage-second'), 'ETIMEDOUT');
    expect(bot.states.at(-1)?.dataState).toBe('reconnecting');

    // Platform dial wins, but the local Dashboard TCP never connects.
    const winner = openStream(control, 'local-tcp-refused')[0]!;
    winner.readyState = FakeWebSocket.OPEN;
    winner.emit('open');
    expect(bot.states.at(-1)?.dataState).toBe('reconnecting');
    failLocalTcp('ECONNREFUSED');
    // A pre-connect local failure must not emit a false recovery.
    expect(bot.states.at(-1)?.dataState).toBe('reconnecting');
  });

  it('counts a pre-connect local TCP failure as the second rectification failure across the window', async () => {
    const bot = setup();
    const control = registerControl();
    await exhaustCurrentStream(openStream(control, 'local-count-first'));
    const since = Date.now();
    vi.setSystemTime(since + 5 * 60_000);

    const winner = openStream(control, 'local-count-second')[0]!;
    winner.readyState = FakeWebSocket.OPEN;
    winner.emit('open');
    failLocalTcp('ECONNREFUSED');

    expect(bot.states.at(-1)).toMatchObject({
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: since,
    });
  });

  it('counts a platform WS close before local TCP connect as a stream failure', async () => {
    const bot = setup();
    const control = registerControl();
    // First stream: platform WS opens then closes 1006 before the local TCP connects.
    const first = openStream(control, 'ws-close-first')[0]!;
    first.readyState = FakeWebSocket.OPEN;
    first.emit('open');
    first.emit('close', 1006);
    const since = Date.now();

    // Second stream at the far end of the 5-minute window behaves the same way.
    vi.setSystemTime(since + 5 * 60_000);
    const second = openStream(control, 'ws-close-second')[0]!;
    second.readyState = FakeWebSocket.OPEN;
    second.emit('open');
    second.emit('close', 1006);

    expect(bot.states.at(-1)).toMatchObject({
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: since,
    });
  });
});

describe('data dial failure diagnostics', () => {
  it('aggregates timeout, error code, HTTP status and close code without sensitive values', async () => {
    const bot = setup();
    const control = registerControl();
    const first = openStream(control, 'stream-id-never-log');
    first[0]!.emit('error', Object.assign(new Error('machine-token-never-log in message'), { code: 'ECONNREFUSED' }));
    first[1]!.emit('unexpected-response', {}, { statusCode: 503 });
    await vi.advanceTimersByTimeAsync(3_000); // first[2] timeout
    await vi.advanceTimersByTimeAsync(150); // wave backoff

    const second = dataSockets().slice(-3);
    second[0]!.emit('error', Object.assign(new Error('another secret message'), { code: 'ETIMEDOUT' }));
    second[1]!.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(3_000); // second[2] timeout

    const failure = bot.log.mock.calls.find(([message]) => message === '数据连接失败');
    expect(failure?.[1]).toEqual({
      waves: 2,
      parallel: 3,
      reasons: {
        close_1006: 1,
        code_ECONNREFUSED: 1,
        code_ETIMEDOUT: 1,
        http_503: 1,
        timeout: 2,
      },
    });
    const serialized = JSON.stringify(bot.log.mock.calls);
    expect(serialized).not.toContain('machine-token-never-log');
    expect(serialized).not.toContain('dashboard-token-never-log');
    expect(serialized).not.toContain('stream-id-never-log');
    expect(serialized).not.toContain('https://platform.test');
  });
});

function controlSockets(): FakeWebSocket[] {
  return FakeWebSocket.instances.filter(socket => socket.url.includes('/tunnel/control'));
}

describe('platform tunnel reconnect backoff and short-lived disconnects', () => {
  it('preserves exponential backoff across repeated short-lived disconnects on a single origin', async () => {
    setup();
    expect(controlSockets()).toHaveLength(3);

    // Round 1: opens and immediately drops with 1006 -> 1s backoff.
    const first = controlSockets()[0]!;
    first.readyState = FakeWebSocket.OPEN;
    first.emit('open');
    first.emit('close', 1006);

    await vi.advanceTimersByTimeAsync(999);
    expect(controlSockets()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(controlSockets()).toHaveLength(6);

    // Round 2: opens, survives 5s (< 30s stability window), then drops -> 2s backoff (NOT reset to 1s).
    const second = controlSockets()[3]!;
    second.readyState = FakeWebSocket.OPEN;
    second.emit('open');
    await vi.advanceTimersByTimeAsync(5_000);
    second.emit('close', 1006);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(controlSockets()).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(controlSockets()).toHaveLength(9);

    // Round 3: opens and drops immediately -> 4s backoff.
    const third = controlSockets()[6]!;
    third.readyState = FakeWebSocket.OPEN;
    third.emit('open');
    third.emit('close', 1006);

    await vi.advanceTimersByTimeAsync(3_999);
    expect(controlSockets()).toHaveLength(9);
    await vi.advanceTimersByTimeAsync(1);
    expect(controlSockets()).toHaveLength(12);

    // Round 4 -> 8s, Round 5 -> 16s, Round 6 -> capped at 30s.
    for (const expectedDelay of [8_000, 16_000, 30_000, 30_000]) {
      const before = controlSockets().length;
      const sock = controlSockets()[before - 3]!;
      sock.readyState = FakeWebSocket.OPEN;
      sock.emit('open');
      sock.emit('close', 1006);

      await vi.advanceTimersByTimeAsync(expectedDelay - 1);
      expect(controlSockets()).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(controlSockets()).toHaveLength(before + 3);
    }
  });

  it('resets reconnect backoff to minimum only after surviving a full stability window', async () => {
    setup();

    // Escalate backoff: 1s -> 2s -> 4s (next would be 8s unless reset).
    for (const delay of [1_000, 2_000, 4_000]) {
      const sock = controlSockets().at(-3)!;
      sock.readyState = FakeWebSocket.OPEN;
      sock.emit('open');
      sock.emit('close', 1006);
      await vi.advanceTimersByTimeAsync(delay);
    }

    const stable = controlSockets().at(-3)!;
    stable.readyState = FakeWebSocket.OPEN;
    stable.emit('open');
    // Survive the full 30s control stability window.
    await vi.advanceTimersByTimeAsync(30_000);

    const beforeClose = controlSockets().length;
    stable.emit('close', 1006);

    await vi.advanceTimersByTimeAsync(999);
    expect(controlSockets()).toHaveLength(beforeClose);
    await vi.advanceTimersByTimeAsync(1);
    expect(controlSockets()).toHaveLength(beforeClose + 3);
  });

  it('jumps reconnect backoff directly to max on HTTP 401 handshake rejection', async () => {
    setup();
    const initialDials = controlSockets();
    expect(initialDials).toHaveLength(3);

    // Even a single 401 in a failed dial round immediately raises backoff to 30s.
    initialDials[0]!.emit('unexpected-response', {}, { statusCode: 401 });
    initialDials[1]!.emit('error', Object.assign(new Error('rejected'), { code: 'ECONNRESET' }));
    initialDials[2]!.emit('unexpected-response', {}, { statusCode: 401 });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(controlSockets()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(controlSockets()).toHaveLength(6);
  });

  it('ignores a stale close from a replaced control socket without disrupting the active connection', async () => {
    const bot = setup();
    const first = registerControl();
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);

    const second = controlSockets()[3]!;
    second.readyState = FakeWebSocket.OPEN;
    second.emit('open');
    second.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    expect(bot.states.at(-1)).toMatchObject({ state: 'connected' });

    const timersBefore = vi.getTimerCount();
    const stateCountBefore = bot.states.length;
    const controlsBefore = controlSockets().length;

    // Duplicate/late close on the replaced socket must be ignored.
    first.emit('close', 1006);

    expect(bot.states).toHaveLength(stateCountBefore);
    expect(vi.getTimerCount()).toBe(timersBefore);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controlSockets()).toHaveLength(controlsBefore);
  });
});

describe('platform tunnel resource and timer teardown', () => {
  it('clears all in-flight control dial sockets and timers on stop before connect finishes', async () => {
    const bot = setup();
    const dials = controlSockets();
    expect(dials).toHaveLength(3);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    bot.handle.stop();

    expect(vi.getTimerCount()).toBe(0);
    expect(dials.every(sock => sock.terminate.mock.calls.length === 1)).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(controlSockets()).toHaveLength(3);
  });

  it('tears down active bridges, in-flight data dials, wave backoff timers and control timers on stop', async () => {
    const bot = setup();
    const control = registerControl();

    // Stream A: established data bridge.
    const streamAWinner = openStream(control, 'stop-bridge')[0]!;
    streamAWinner.readyState = FakeWebSocket.OPEN;
    streamAWinner.emit('open');
    const streamATcp = latestLocalTcp();
    connectLocalTcp();

    // Stream B: wave 1 still dialing (3 sockets + 3 timeout timers).
    const streamBDials = openStream(control, 'stop-inflight-wave1');

    // Stream C: wave 1 failed, waiting on wave backoff timer before wave 2.
    const streamCDials = openStream(control, 'stop-wave-backoff');
    for (const sock of streamCDials) sock.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));

    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const totalSocketsBeforeStop = FakeWebSocket.instances.length;

    bot.handle.stop();

    expect(vi.getTimerCount()).toBe(0);
    expect(streamAWinner.terminate).toHaveBeenCalled();
    expect(streamATcp.destroy).toHaveBeenCalled();
    expect(streamBDials.every(sock => sock.terminate.mock.calls.length >= 1)).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(totalSocketsBeforeStop);
  });

  it('tears down active bridges, in-flight data dials and all pending timers on remote unbound', async () => {
    const bot = setup();
    const control = registerControl();
    const closeSpy = vi.spyOn(control, 'close');

    // Stream A: established data bridge.
    const streamAWinner = openStream(control, 'unbound-bridge')[0]!;
    streamAWinner.readyState = FakeWebSocket.OPEN;
    streamAWinner.emit('open');
    const streamATcp = latestLocalTcp();
    connectLocalTcp();

    // Stream B: wave 1 still dialing.
    const streamBDials = openStream(control, 'unbound-inflight-wave1');

    // Stream C: wave 1 failed, waiting on wave backoff timer.
    const streamCDials = openStream(control, 'unbound-wave-backoff');
    for (const sock of streamCDials) sock.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));

    const totalSocketsBeforeUnbound = FakeWebSocket.instances.length;

    // Trigger remote unbound WITHOUT an onUnbound callback calling handle.stop().
    control.emit('message', JSON.stringify({ type: 'unbound' }));

    expect(removePlatformBinding).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith(4005, 'unbound');
    expect(bot.states.at(-1)?.state).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
    expect(streamAWinner.terminate).toHaveBeenCalled();
    expect(streamATcp.destroy).toHaveBeenCalled();
    expect(streamBDials.every(sock => sock.terminate.mock.calls.length >= 1)).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(totalSocketsBeforeUnbound);
  });

  it('clears bridge close-flush and drain-probe timers on normal close and forced teardown', async () => {
    const createBridgeWs = () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const sock = {
        OPEN: 1,
        readyState: 1,
        send: vi.fn(),
        ping: vi.fn(),
        close: vi.fn(),
        terminate: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        on(event: string, fn: (...args: unknown[]) => void) {
          const arr = listeners.get(event) ?? [];
          arr.push(fn);
          listeners.set(event, arr);
          return sock;
        },
        emit(event: string, ...args: unknown[]) {
          for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
        },
      };
      return sock;
    };

    // Case 1: FIN -> drain probe + 30s flush timeout -> peer acks & closes -> 0 timers left.
    const ws1 = createBridgeWs();
    bridgeDataChannel(ws1 as unknown as WebSocket, 7891);
    const tcp1 = latestLocalTcp();
    tcp1.emit('connect');
    tcp1.emit('data', Buffer.alloc(1024, 0x61));
    tcp1.emit('end');
    expect(vi.getTimerCount()).toBe(2); // closeDrainTimer + 30s closeFlushTimer
    expect(ws1.ping).toHaveBeenCalledTimes(1);

    ws1.emit('pong', Buffer.from('1024'));
    await vi.advanceTimersByTimeAsync(20);
    expect(ws1.close).toHaveBeenCalledTimes(1);
    // 30s flush timeout is still armed until the peer confirms close.
    expect(vi.getTimerCount()).toBe(1);

    ws1.emit('close', 1000);
    expect(vi.getTimerCount()).toBe(0);

    // Case 2: Forced handle.close() during backpressure probing leaves 0 timers.
    const ws2 = createBridgeWs();
    const bridge2 = bridgeDataChannel(ws2 as unknown as WebSocket, 7891);
    const tcp2 = latestLocalTcp();
    tcp2.emit('connect');
    tcp2.emit('data', Buffer.alloc(5 * 1024 * 1024, 0x62)); // exceeds 4 MiB watermark -> arms probeTimer
    expect(vi.getTimerCount()).toBe(1);

    bridge2.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(ws2.terminate).toHaveBeenCalledTimes(1);
    expect(tcp2.destroy).toHaveBeenCalledTimes(1);

    // Case 3: Forced handle.close() during FIN drain leaves 0 timers.
    const ws3 = createBridgeWs();
    const bridge3 = bridgeDataChannel(ws3 as unknown as WebSocket, 7891);
    const tcp3 = latestLocalTcp();
    tcp3.emit('connect');
    tcp3.emit('data', Buffer.alloc(2048, 0x63));
    tcp3.emit('end');
    expect(vi.getTimerCount()).toBe(2);

    bridge3.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(ws3.terminate).toHaveBeenCalledTimes(1);
  });
});
