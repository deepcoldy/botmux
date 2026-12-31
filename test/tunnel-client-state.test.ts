import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeWebSocket,
  createWebSocketStream,
  netConnect,
  applyClientDefaults,
  setPlatformTeams,
  removePlatformBinding,
  setPlatformSubdomainSeparator,
} from './helpers/tunnel-client-ip-family-mocks.js';

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, createWebSocketStream }));
vi.mock('../src/platform/client-defaults.js', () => ({ applyPlatformClientDefaults: applyClientDefaults }));
vi.mock('node:net', () => ({ default: { connect: netConnect } }));
vi.mock('../src/platform/binding.js', () => ({
  setPlatformTeams: (...args: unknown[]) => setPlatformTeams(...args),
  removePlatformBinding: (...args: unknown[]) => removePlatformBinding(...args),
  setPlatformSubdomainSeparator: (...args: unknown[]) => setPlatformSubdomainSeparator(...args),
}));

import {
  startPlatformTunnelClient,
  type TunnelClientHandle,
  type TunnelClientOptions,
} from '../src/platform/tunnel-client.js';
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
  setPlatformSubdomainSeparator.mockReset();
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

  it('reconciles subdomainSeparator on every registered ACK; absence means default "."', () => {
    setup();
    const sock = controlSocket();
    sock.readyState = FakeWebSocket.OPEN;
    sock.emit('open');
    sock.emit('message', JSON.stringify({
      type: 'registered', machineId: 'm-1', subdomainSeparator: '-',
    }));
    expect(setPlatformSubdomainSeparator).toHaveBeenLastCalledWith(
      '-',
      'https://platform.test',
      expect.objectContaining({ machineId: 'm-1', machineToken: 'machine-token-never-log' }),
      [expect.objectContaining({ platformUrl: 'https://platform.test', machineId: 'm-1' })],
    );
    // Server omits the field in "." mode; the client must clear a stale "-".
    sock.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    expect(setPlatformSubdomainSeparator).toHaveBeenLastCalledWith(
      undefined,
      'https://platform.test',
      expect.objectContaining({ machineId: 'm-1' }),
    );
  });

  it('schedules durable OAuth repair after changes and again while a prior repair remains pending', async () => {
    const onOAuthRedirectRepairRequired = vi.fn();
    setup({ onOAuthRedirectRepairRequired });
    const sock = controlSocket();
    sock.readyState = FakeWebSocket.OPEN;
    sock.emit('open');

    setPlatformSubdomainSeparator.mockReturnValueOnce({ separator: '-', changed: true, repairRevision: 7, updatedPlatformUrls: [] });
    sock.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1', subdomainSeparator: '-' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onOAuthRedirectRepairRequired).toHaveBeenCalledExactlyOnceWith(7);

    // A process restart or failed remote batch leaves the durable revision in
    // place; an otherwise idempotent ACK must still re-arm the reconciliation.
    setPlatformSubdomainSeparator.mockReturnValueOnce({ separator: '-', changed: false, repairRevision: 7, updatedPlatformUrls: [] });
    sock.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1', subdomainSeparator: '-' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onOAuthRedirectRepairRequired).toHaveBeenCalledTimes(2);

    setPlatformSubdomainSeparator.mockReturnValueOnce({ separator: '-', changed: false, repairRevision: 0, updatedPlatformUrls: [] });
    sock.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1', subdomainSeparator: '-' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onOAuthRedirectRepairRequired).toHaveBeenCalledTimes(2);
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
