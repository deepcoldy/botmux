// test/tunnel-client-proxy.test.ts
// 只有代理能出网的机器：直连一整轮没响应后，立刻经环境变量里的代理补一轮；直连能通的机器不留在代理上。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeWebSocket, createWebSocketStream, netConnect } from './helpers/tunnel-client-ip-family-mocks.js';

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, createWebSocketStream }));
vi.mock('../src/platform/client-defaults.js', () => ({ applyPlatformClientDefaults: vi.fn() }));
vi.mock('node:net', async (original) => {
  const net = await original<typeof import('node:net')>();
  return { ...net, default: { ...net, connect: netConnect } };
});
vi.mock('../src/platform/binding.js', () => ({ setPlatformTeams: vi.fn(), removePlatformBinding: vi.fn() }));

import { PlatformOriginFailover } from '../src/platform/origin-failover.js';
import { startPlatformTunnelClient } from '../src/platform/tunnel-client.js';

const DIALS = 3;
const PROXY = 'http://127.0.0.1:7890';
const sockets = FakeWebSocket.instances;
/** Proxy each dial of one round was given (undefined = direct). */
const routes = (dials: FakeWebSocket[]) =>
  dials.map(({ opts }) => (opts as { agent?: { proxy?: URL } }).agent?.proxy?.origin);
const all = (route: string | undefined) => Array(DIALS).fill(route);

function start(log = vi.fn(), originFailover?: PlatformOriginFailover) {
  return startPlatformTunnelClient({
    binding: { platformUrl: 'https://platform.test', machineId: 'm-1', machineToken: 'secret-token' },
    getDashboardPort: () => 7891,
    getDashboardToken: () => 'dt',
    getVersion: () => '0.0.0-test',
    originFailover,
    log,
  });
}
/** Fail the newest round and return the next one with how long it took to be dialled. */
async function failRound(fail: (socket: FakeWebSocket) => void) {
  const before = sockets.length;
  const startedAt = Date.now();
  for (const socket of sockets.slice(-DIALS)) fail(socket);
  for (let i = 0; i < 600 && sockets.length === before; i++) await vi.advanceTimersByTimeAsync(100);
  const dials = sockets.slice(before, before + DIALS);
  return { dials, routes: routes(dials), waited: Date.now() - startedAt };
}
const noResponse = (socket: FakeWebSocket) => socket.emit('close', 1006);
const http = (statusCode: number) => (socket: FakeWebSocket) => socket.emit('unexpected-response', {}, { statusCode });
const open = (socket: FakeWebSocket) => { socket.readyState = FakeWebSocket.OPEN; socket.emit('open'); };

describe('platform tunnel on a proxy-only host', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    for (const key of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'npm_config_https_proxy', 'npm_config_proxy', 'npm_config_no_proxy']) {
      vi.stubEnv(key, '');
      vi.stubEnv(key.toUpperCase(), '');
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('follows a silent direct round with a proxied one at once, and backs off only when both fail', async () => {
    vi.stubEnv('https_proxy', 'http://user:pass@127.0.0.1:7890');
    const log = vi.fn();
    const handle = start(log);
    expect(routes(sockets.slice(0, DIALS))).toEqual(all(undefined));
    expect(await failRound(noResponse)).toMatchObject({ routes: all(PROXY), waited: 0 });
    expect(await failRound(noResponse)).toMatchObject({ routes: all(undefined), waited: 1_000 });
    expect(log).toHaveBeenCalledWith('隧道直连没有响应，改走代理', { proxy: PROXY });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/user|pass|secret-token/);
    handle.stop();
  });

  it('dials directly again after a proxied connection drops', async () => {
    vi.stubEnv('https_proxy', PROXY);
    const handle = start();
    const { dials } = await failRound(noResponse);
    open(dials[0]!);
    const before = sockets.length;
    dials[0]!.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(routes(sockets.slice(before))).toEqual(all(undefined));
    handle.stop();
  });

  it('carries data streams over the route the control connection won on', async () => {
    vi.stubEnv('https_proxy', PROXY);
    const handle = start();
    const { dials } = await failRound(noResponse);
    open(dials[0]!);
    const before = sockets.length;
    dials[0]!.emit('message', JSON.stringify({ type: 'open-stream', streamId: 's-1' }));
    expect(routes(sockets.slice(before))).toEqual(all(PROXY));
    handle.stop();
  });

  it('stays direct when the platform answered the handshake', async () => {
    vi.stubEnv('https_proxy', PROXY);
    const handle = start();
    expect(await failRound(http(502))).toMatchObject({ routes: all(undefined), waited: 1_000 });
    handle.stop();
  });

  it.each([
    ['a refusal', http(403)],
    ['silence', noResponse],
  ])('does not judge the platform domain by %s from the proxy', async (_, fail) => {
    vi.stubEnv('https_proxy', PROXY);
    const failover = new PlatformOriginFailover('https://platform.test', ['https://companion.test'], {
      probe: () => new Promise(() => {}), log: vi.fn(),
    });
    const success = vi.spyOn(failover, 'noteSuccess');
    const failure = vi.spyOn(failover, 'noteTransportFailure');
    const handle = start(vi.fn(), failover);
    await failRound(noResponse);
    expect(failure).toHaveBeenCalledTimes(DIALS);
    await failRound(fail);
    expect(success).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledTimes(DIALS);
    handle.stop();
  });

  it('does not judge the platform domain by a proxied control connection or its data streams', async () => {
    vi.stubEnv('https_proxy', PROXY);
    let origin = 'https://platform.test';
    const failover = new PlatformOriginFailover(origin, ['https://companion.test'], { probe: () => new Promise(() => {}), log: vi.fn() });
    vi.spyOn(failover, 'activeOrigin').mockImplementation(() => origin);
    const handle = start(vi.fn(), failover);
    const { dials: [control] } = await failRound(noResponse);
    const verdicts = [vi.spyOn(failover, 'noteSuccess'), vi.spyOn(failover, 'noteTransportFailure'), vi.spyOn(failover, 'noteTransportError')];
    open(control!);
    // The proxy is known to reach the control connection's domain, not the one just switched to.
    origin = 'https://companion.test';
    const before = sockets.length;
    control!.emit('message', JSON.stringify({ type: 'open-stream', streamId: 's-1' }));
    const streams = sockets.slice(before);
    expect(streams.map(({ url }) => new URL(url).host)).toEqual(all('platform.test'));
    http(403)(streams[0]!);
    noResponse(streams[1]!);
    streams[2]!.emit('error', new Error('refused'));
    await vi.advanceTimersByTimeAsync(31_000); // long enough to count as stable
    control!.emit('close', 1006);
    for (const verdict of verdicts) expect(verdict).not.toHaveBeenCalled();
    handle.stop();
  });

  it('releases the connections to a proxy that never answers, but not the one that won', async () => {
    vi.stubEnv('https_proxy', PROXY);
    const handle = start();
    const aborted = (dials: FakeWebSocket[]) =>
      dials.map(({ opts }) => (opts as unknown as { agent: { connectOpts: { signal: AbortSignal } } }).agent.connectOpts.signal.aborted);
    const silent = (await failRound(noResponse)).dials;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(aborted(silent)).toEqual([true, true, true]);
    await vi.advanceTimersByTimeAsync(1_000);
    const answered = (await failRound(noResponse)).dials;
    open(answered[0]!);
    expect(aborted(answered)).toEqual([false, true, true]);
    handle.stop();
  });

  it('does not try the proxy when a domain switch discarded a direct connection that opened', async () => {
    vi.stubEnv('https_proxy', PROXY);
    let origin = 'https://platform.test';
    const failover = new PlatformOriginFailover(origin, ['https://companion.test'], { probe: () => new Promise(() => {}), log: vi.fn() });
    vi.spyOn(failover, 'activeOrigin').mockImplementation(() => origin);
    const handle = start(vi.fn(), failover);
    origin = 'https://companion.test';
    const next = await failRound(open);
    expect(next.routes).toEqual(all(undefined));
    expect(next.dials[0]!.url).toContain('companion.test');
    handle.stop();
  });

  it('starts a direct round for the active origin after failover switches mid-round', async () => {
    vi.stubEnv('https_proxy', PROXY);
    vi.stubEnv('no_proxy', 'companion.test');
    let resolveProbe: ((result: { ok: boolean; reason: string }) => void) | undefined;
    const probe = vi.fn(() => new Promise<{ ok: boolean; reason: string }>((resolve) => {
      resolveProbe = resolve;
    }));
    const failover = new PlatformOriginFailover('https://platform.test', ['https://companion.test'], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    const handle = start(vi.fn(), failover);

    sockets[0]!.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledOnce();

    resolveProbe?.({ ok: true, reason: 'verified' });
    await vi.advanceTimersByTimeAsync(0);
    expect(failover.activeOrigin()).toBe('https://companion.test');

    sockets[1]!.emit('close', 1006);
    sockets[2]!.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(0);

    const next = sockets.slice(3, 6);
    expect(next).toHaveLength(DIALS);
    expect(next.every(socket => new URL(socket.url).host === 'companion.test')).toBe(true);
    expect(next.every(socket =>
      (socket.opts as { agent?: unknown }).agent === undefined)).toBe(true);
    handle.stop();
  });

  it.each([
    ['no proxy is configured', {}],
    ['no_proxy covers the platform', { https_proxy: PROXY, no_proxy: 'platform.test' }],
  ])('always dials directly when %s', async (_, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const handle = start();
    expect(await failRound(noResponse)).toMatchObject({ routes: all(undefined), waited: 1_000 });
    expect((await failRound(noResponse)).routes).toEqual(all(undefined));
    handle.stop();
  });

  it('does not use non-HTTP proxies whose pending dial cannot be aborted', async () => {
    vi.stubEnv('all_proxy', 'socks5://127.0.0.1:1080');
    const log = vi.fn();
    const handle = start(log);

    expect(await failRound(noResponse)).toMatchObject({ routes: all(undefined), waited: 1_000 });
    expect(log).toHaveBeenCalledWith(
      '隧道代理仅支持 HTTP CONNECT，跳过该代理并保持直连',
      { proxy: 'socks5://127.0.0.1:1080' },
    );
    handle.stop();
  });
});
