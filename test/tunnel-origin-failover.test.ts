import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { HostedTunnelStateSnapshot } from '../src/im/lark/hosted/tunnel-state.js';
import {
  clearPlatformBinding,
  readPlatformBindingByUrl,
  upsertPlatformBinding,
} from '../src/platform/binding.js';
import { PlatformOriginFailover } from '../src/platform/origin-failover.js';
import {
  startPlatformTunnelClient,
  type TunnelClientHandle,
  type TunnelClientOptions,
} from '../src/platform/tunnel-client.js';

const WEB = 'https://web.example.test';
const TUNNEL = 'https://tunnel.example.test';
const MACHINE = 'machine-dual-origin';

class FakeSocket extends EventEmitter {
  static instances: FakeSocket[] = [];
  readyState = 0;
  constructor(readonly url: string) {
    super();
    FakeSocket.instances.push(this);
  }
  terminate(): void { this.readyState = 3; }
  close(): void { this.readyState = 3; }
  ping(): void {}
  send(): void {}
}

const handles: TunnelClientHandle[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances.length = 0;
  clearPlatformBinding();
});

afterEach(() => {
  for (const handle of handles.splice(0)) handle.stop();
  clearPlatformBinding();
  vi.useRealTimers();
});

function startTunnel(originFailover: PlatformOriginFailover, log = vi.fn()) {
  const states: HostedTunnelStateSnapshot[] = [];
  const options: TunnelClientOptions = {
    binding: {
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-never-log',
      companionOrigins: [WEB],
    },
    getDashboardPort: () => 7891,
    getDashboardToken: () => null,
    getVersion: () => '0.0.0-test',
    applyClientDefaults: false,
    onConnectionStateChange: state => states.push(state),
    createWebSocket: url => new FakeSocket(url) as unknown as WebSocket,
    originFailover,
    log,
  };
  const handle = startPlatformTunnelClient(options);
  handles.push(handle);
  return { handle, log, states };
}

describe('platform tunnel companion failover', () => {
  it('reconnects control dials to the verified companion after consecutive TLS failures', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 3,
      probe,
      log: () => {},
    });
    const { log } = startTunnel(selector);
    expect(FakeSocket.instances).toHaveLength(3);
    for (const socket of FakeSocket.instances) {
      socket.emit('error', Object.assign(new Error('TLS timeout'), { code: 'ETIMEDOUT' }));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(WEB);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(6);
    expect(FakeSocket.instances.slice(3).map(socket => new URL(socket.url).origin)).toEqual([
      'wss://web.example.test', 'wss://web.example.test', 'wss://web.example.test',
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('machine-token-never-log');
  });

  it('counts abnormal closes of established control connections until stable recovery', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 2,
      probe,
      log: () => {},
    });
    startTunnel(selector);
    const first = FakeSocket.instances[0]!;
    first.readyState = 1;
    first.emit('open');
    first.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = FakeSocket.instances[3]!;
    second.readyState = 1;
    second.emit('open');
    second.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
    second.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(WEB);
    expect(probe).toHaveBeenCalledOnce();
  });

  it('resets earlier control failures only after a stable connection window', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 2,
      probe,
      log: () => {},
    });
    startTunnel(selector);
    const first = FakeSocket.instances[0]!;
    first.readyState = 1;
    first.emit('open');
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = FakeSocket.instances[3]!;
    second.readyState = 1;
    second.emit('open');
    await vi.advanceTimersByTimeAsync(30_000);
    second.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(probe).not.toHaveBeenCalled();
  });

  it('dials new data streams through the companion after data-plane TLS failures', async () => {
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 3,
      probe: async () => ({ ok: true, reason: 'verified' }),
      log: () => {},
    });
    startTunnel(selector);
    const control = FakeSocket.instances[0]!;
    control.readyState = 1;
    control.emit('open');
    control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
    control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'stream-before' }));
    const firstWave = FakeSocket.instances.slice(3, 6);
    expect(firstWave).toHaveLength(3);
    expect(firstWave.every(socket => socket.url.includes('/tunnel/data'))).toBe(true);
    for (const socket of firstWave) {
      socket.emit('error', Object.assign(new Error('TLS reset'), { code: 'ECONNRESET' }));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(WEB);

    // Exhaust the original stream's bounded second wave; it must not move the
    // selector back to the old origin after the verified switch.
    await vi.advanceTimersByTimeAsync(150);
    const secondWave = FakeSocket.instances.slice(-3);
    for (const socket of secondWave) {
      socket.emit('error', Object.assign(new Error('TLS reset'), { code: 'ECONNRESET' }));
    }
    control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'stream-after' }));
    const companionDials = FakeSocket.instances.slice(-3);
    expect(companionDials.map(socket => new URL(socket.url).origin)).toEqual([
      'wss://web.example.test', 'wss://web.example.test', 'wss://web.example.test',
    ]);
  });

  it('does not fail over on an HTTP 401 handshake response', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    startTunnel(selector);
    FakeSocket.instances[0]!.emit('unexpected-response', {}, { statusCode: 401 });
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not probe after the tunnel has stopped', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    const { handle } = startTunnel(selector);
    handle.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probe).not.toHaveBeenCalled();
  });

  it('persists and activates a valid registered pair while keeping health snapshots on the binding origin', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-never-log',
    });
    const selector = new PlatformOriginFailover(TUNNEL, [], { log: () => {} });
    const { states } = startTunnel(selector);
    const socket = FakeSocket.instances[0]!;
    socket.readyState = 1;
    socket.emit('open');
    socket.emit('message', JSON.stringify({
      type: 'registered',
      machineId: MACHINE,
      viewerBaseUrl: WEB,
      tunnelBaseUrl: TUNNEL,
    }));
    expect(readPlatformBindingByUrl(TUNNEL)?.companionOrigins).toEqual([WEB]);
    expect(selector.enabled()).toBe(true);
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(states.every(state => state.platformUrl === TUNNEL)).toBe(true);
  });
});
