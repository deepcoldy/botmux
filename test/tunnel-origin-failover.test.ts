import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { HostedTunnelStateSnapshot } from '../src/im/lark/hosted/tunnel-state.js';
import {
  startHostedLarkConnection,
  updateHostedLarkTunnelState,
  type HostedConnection,
} from '../src/im/lark/transport/hosted-connection.js';
import {
  clearPlatformBinding,
  readPlatformBindingByUrl,
  upsertPlatformBinding,
  type PlatformBinding,
} from '../src/platform/binding.js';
import { hostedLarkIdentityKeysFor, hostedTurnProofKeysFor } from '../src/platform/hosted-lark-identity.js';
import { platformTunnelIdentityForPeer } from '../src/platform/tunnel-peers.js';
import { PlatformOriginFailover } from '../src/platform/origin-failover.js';
import {
  startPlatformTunnelClient,
  type TunnelClientHandle,
  type TunnelClientOptions,
} from '../src/platform/tunnel-client.js';

const WEB = 'https://web.example.test';
const TUNNEL = 'https://tunnel.example.test';
const THIRD = 'https://third.example.test';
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
const hostedConnections: HostedConnection[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances.length = 0;
  vi.stubEnv('no_proxy', '*'); // a developer's own proxy would add proxied dial rounds
  clearPlatformBinding();
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const handle of handles.splice(0)) handle.stop();
  for (const connection of hostedConnections.splice(0)) connection.close();
  clearPlatformBinding();
  vi.useRealTimers();
});

function startTunnel(
  originFailover: PlatformOriginFailover,
  log = vi.fn(),
  representedBindings?: readonly PlatformBinding[],
  onRepresentedBindingsChanged?: () => void,
  dashboardPort = 7891,
) {
  const states: HostedTunnelStateSnapshot[] = [];
  const options: TunnelClientOptions = {
    binding: representedBindings?.[0] ?? {
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-never-log',
      bindingGeneration: readPlatformBindingByUrl(TUNNEL)?.bindingGeneration ?? 1,
      companionOrigins: [WEB],
    },
    getDashboardPort: () => dashboardPort,
    getDashboardToken: () => null,
    getVersion: () => '0.0.0-test',
    applyClientDefaults: false,
    representedBindings,
    onRepresentedBindingsChanged,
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

  it.each([404, 502, 503, 504])('fails over after a gateway HTTP %i control handshake response', async status => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    startTunnel(selector);
    FakeSocket.instances[0]!.emit('unexpected-response', {}, { statusCode: status });
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(WEB);
    expect(probe).toHaveBeenCalledOnce();
  });

  it('applies gateway status failover to data handshakes without replaying the failed stream dial', async () => {
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe: async () => ({ ok: true, reason: 'verified' }),
      log: () => {},
    });
    startTunnel(selector);
    const control = FakeSocket.instances[0]!;
    control.readyState = 1;
    control.emit('open');
    control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
    control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'stream-gateway-down' }));
    const failedWave = FakeSocket.instances.slice(3, 6);
    failedWave[0]!.emit('unexpected-response', {}, { statusCode: 503 });
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(WEB);
    expect(failedWave.every(socket => new URL(socket.url).origin === 'wss://tunnel.example.test')).toBe(true);

    control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'stream-after-gateway-down' }));
    expect(FakeSocket.instances.slice(-3).map(socket => new URL(socket.url).origin)).toEqual([
      'wss://web.example.test', 'wss://web.example.test', 'wss://web.example.test',
    ]);
  });

  it('does not treat an expired DATA stream 404 as origin failure', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      probe,
      log: () => {},
    });
    startTunnel(selector);
    const control = FakeSocket.instances[0]!;
    control.readyState = 1;
    control.emit('open');
    control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
    control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'expired-stream' }));
    for (const socket of FakeSocket.instances.slice(-3)) {
      socket.emit('unexpected-response', {}, { statusCode: 404 });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(probe).not.toHaveBeenCalled();
  });

  it('attributes a shared data bridge to the actual stream origin', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('missing loopback port');
    const owner: PlatformBinding = {
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'token-owner',
      bindingGeneration: 1,
      companionOrigins: [WEB],
    };
    const alias: PlatformBinding = {
      platformUrl: WEB,
      machineId: MACHINE,
      machineToken: 'token-alias',
      bindingGeneration: 2,
      companionOrigins: [TUNNEL],
    };
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe: async () => ({ ok: true, reason: 'verified' }),
      log: () => {},
    });
    await selector.noteTransportFailure(TUNNEL, 'ECONNRESET');
    const { handle } = startTunnel(selector, vi.fn(), [owner, alias], undefined, address.port);
    try {
      const control = FakeSocket.instances[0]!;
      control.readyState = 1;
      control.emit('open');
      control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
      control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'viewer-origin' }));
      const data = FakeSocket.instances.at(-1)!;
      data.readyState = 1;
      data.emit('open');
      const [socket] = await once(server, 'connection');
      await vi.waitFor(() => expect(platformTunnelIdentityForPeer(socket)).not.toBeNull());
      expect(platformTunnelIdentityForPeer(socket)).toEqual({
        machineId: MACHINE,
        platformUrl: WEB,
        platformUrls: [WEB, TUNNEL],
        bindingGeneration: 2,
        platformGenerations: { [TUNNEL]: 1, [WEB]: 2 },
      });
    } finally {
      handle.stop();
      server.close();
    }
  });

  it('propagates an explicit separator through the reciprocal group on the shared control', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'token-owner', companionOrigins: [WEB],
    });
    upsertPlatformBinding({
      platformUrl: WEB, machineId: MACHINE, machineToken: 'token-alias', companionOrigins: [TUNNEL],
    });
    const owner = readPlatformBindingByUrl(TUNNEL)!;
    const alias = readPlatformBindingByUrl(WEB)!;
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], { log: () => {} });
    const { handle } = startTunnel(selector, vi.fn(), [owner, alias]);
    try {
      const control = FakeSocket.instances[0]!;
      control.readyState = 1;
      control.emit('open');
      control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE, subdomainSeparator: '-' }));
      expect(readPlatformBindingByUrl(TUNNEL)?.subdomainSeparator).toBe('-');
      expect(readPlatformBindingByUrl(WEB)?.subdomainSeparator).toBe('-');
    } finally {
      handle.stop();
    }
  });

  it('clears only the active legacy alias when its ACK omits the separator', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'token-owner', companionOrigins: [WEB], subdomainSeparator: '-',
    });
    upsertPlatformBinding({
      platformUrl: WEB, machineId: MACHINE, machineToken: 'token-alias', companionOrigins: [TUNNEL], subdomainSeparator: '-',
    });
    const owner = readPlatformBindingByUrl(TUNNEL)!;
    const alias = readPlatformBindingByUrl(WEB)!;
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe: async () => ({ ok: true, reason: 'verified' }),
      log: () => {},
    });
    await selector.noteTransportFailure(TUNNEL, 'ECONNRESET');
    const { handle } = startTunnel(selector, vi.fn(), [owner, alias]);
    try {
      const control = FakeSocket.instances[0]!;
      expect(new URL(control.url).origin).toBe(WEB.replace('https://', 'wss://'));
      control.readyState = 1;
      control.emit('open');
      control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
      expect(readPlatformBindingByUrl(TUNNEL)?.subdomainSeparator).toBe('-');
      expect(readPlatformBindingByUrl(WEB)?.subdomainSeparator).toBeUndefined();
    } finally {
      handle.stop();
    }
  });

  it('attributes a delayed legacy ACK to its socket origin after a selector failover', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'token-owner', companionOrigins: [WEB], subdomainSeparator: '-',
    });
    upsertPlatformBinding({
      platformUrl: WEB, machineId: MACHINE, machineToken: 'token-alias', companionOrigins: [TUNNEL], subdomainSeparator: '-',
    });
    const owner = readPlatformBindingByUrl(TUNNEL)!;
    const alias = readPlatformBindingByUrl(WEB)!;
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe: async () => ({ ok: true, reason: 'verified' }),
      log: () => {},
    });
    const { handle } = startTunnel(selector, vi.fn(), [owner, alias]);
    try {
      const control = FakeSocket.instances[0]!;
      control.readyState = 1;
      control.emit('open');
      await selector.noteTransportFailure(TUNNEL, 'WS_DATA_HANDSHAKE_HTTP_503');
      expect(selector.activeOrigin()).toBe(WEB);

      // The old TUNNEL socket is still live. Its delayed ACK must not clear WEB.
      control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
      expect(readPlatformBindingByUrl(TUNNEL)?.subdomainSeparator).toBeUndefined();
      expect(readPlatformBindingByUrl(WEB)?.subdomainSeparator).toBe('-');
    } finally {
      handle.stop();
    }
  });

  it('ignores local bridge teardown for failover but still counts a remote 1006', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('missing loopback port');
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    const { handle } = startTunnel(selector, vi.fn(), undefined, undefined, address.port);
    try {
      const control = FakeSocket.instances[0]!;
      control.readyState = 1;
      control.emit('open');
      control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
      control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'local-close' }));
      const local = FakeSocket.instances.at(-1)!;
      local.readyState = 1;
      local.emit('open');
      const [socket] = await once(server, 'connection');
      await vi.waitFor(() => expect(platformTunnelIdentityForPeer(socket)).not.toBeNull());
      socket.destroy();
      await vi.waitFor(() => expect(platformTunnelIdentityForPeer(socket)).toBeNull());
      local.emit('close', 1006);
      await vi.advanceTimersByTimeAsync(0);
      expect(selector.activeOrigin()).toBe(TUNNEL);
      expect(probe).not.toHaveBeenCalled();

      control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'remote-close' }));
      const remote = FakeSocket.instances.at(-1)!;
      remote.readyState = 1;
      remote.emit('open');
      remote.emit('close', 1006);
      await vi.advanceTimersByTimeAsync(0);
      expect(selector.activeOrigin()).toBe(WEB);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      handle.stop();
      server.close();
    }
  });

  it('marks graceful local FIN before any WebSocket close can trigger failover', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('missing loopback port');
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    const { handle } = startTunnel(selector, vi.fn(), undefined, undefined, address.port);
    try {
      const control = FakeSocket.instances[0]!;
      control.readyState = 1;
      control.emit('open');
      control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
      control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'graceful-fin' }));
      const data = FakeSocket.instances.at(-1)!;
      data.readyState = 1;
      data.emit('open');
      const [socket] = await once(server, 'connection');
      await vi.waitFor(() => expect(platformTunnelIdentityForPeer(socket)).not.toBeNull());
      socket.end();
      await vi.waitFor(() => expect(data.readyState).toBe(3));
      // FakeSocket.close does not emit close itself, so this models the WS close
      // arriving before bridgeDataChannel's own close listener runs.
      data.emit('close', 1006);
      await vi.advanceTimersByTimeAsync(0);
      expect(selector.activeOrigin()).toBe(TUNNEL);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      handle.stop();
      server.close();
    }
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

  it.each([404, 502, 503, 504])('ignores a late DATA HTTP %i handshake after stop', async status => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    const { handle } = startTunnel(selector);
    const control = FakeSocket.instances[0]!;
    control.readyState = 1;
    control.emit('open');
    control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
    control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'late-data-after-stop' }));
    const data = FakeSocket.instances.at(-1)!;
    handle.stop();
    data.emit('unexpected-response', {}, { statusCode: status });
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).not.toHaveBeenCalled();
    expect(selector.activeOrigin()).toBe(TUNNEL);
  });

  it('registers hosted identity and health for every authenticated alias on one control', () => {
    const owner: PlatformBinding = {
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'token-owner',
      companionOrigins: [WEB],
    };
    const alias: PlatformBinding = {
      platformUrl: WEB,
      machineId: MACHINE,
      machineToken: 'token-alias',
      companionOrigins: [TUNNEL],
    };
    const identityKey = 'a'.repeat(43);
    const turnProofKey = 'b'.repeat(43);
    const { handle, states } = startTunnel(
      new PlatformOriginFailover(TUNNEL, [WEB], { log: () => {} }),
      vi.fn(),
      [owner, alias],
    );
    const control = FakeSocket.instances[0]!;
    control.readyState = 1;
    control.emit('open');
    control.emit('message', JSON.stringify({
      type: 'registered', machineId: MACHINE, hostedLarkIdentityKey: identityKey, hostedTurnProofKey: turnProofKey,
    }));

    for (const platformUrl of [TUNNEL, WEB]) {
      expect(hostedLarkIdentityKeysFor({ machineId: MACHINE, platformUrl })).toEqual([identityKey]);
      expect(hostedTurnProofKeysFor({ machineId: MACHINE, platformUrl })).toEqual([turnProofKey]);
    }
    expect(states.filter(state => state.state === 'connected').map(state => state.platformUrl)).toEqual([TUNNEL, WEB]);
    handle.stop();
    expect(hostedLarkIdentityKeysFor({ machineId: MACHINE, platformUrl: WEB })).toEqual([]);
    expect(hostedTurnProofKeysFor({ machineId: MACHINE, platformUrl: WEB })).toEqual([]);
  });

  it('shares one revision per snapshot round and preserves the precise data outage boundary', async () => {
    vi.setSystemTime(1_000);
    const owner: PlatformBinding = {
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'token-owner',
      companionOrigins: [WEB],
    };
    const alias: PlatformBinding = {
      platformUrl: WEB,
      machineId: MACHINE,
      machineToken: 'token-alias',
      companionOrigins: [TUNNEL],
    };
    const { states } = startTunnel(
      new PlatformOriginFailover(TUNNEL, [WEB], { log: () => {} }),
      vi.fn(),
      [owner, alias],
    );
    const lifecycle = { onReady: vi.fn(), onReconnecting: vi.fn(), onReconnected: vi.fn() };
    const appId = 'cli_dual_snapshot_revision';
    hostedConnections.push(startHostedLarkConnection({
      appId,
      platformUrl: TUNNEL,
      eventDispatcher: new EventDispatcher({}),
      lifecycle,
      now: () => Date.now(),
    }));
    await Promise.resolve();

    const control = FakeSocket.instances[0]!;
    control.readyState = 1;
    control.emit('open');
    control.emit('message', JSON.stringify({ type: 'registered', machineId: MACHINE }));
    const connected = states.filter(state => state.state === 'connected');
    expect(connected.map(state => state.revision)).toEqual([2, 2]);
    expect(updateHostedLarkTunnelState(appId, connected[0]!)).toBe('applied');

    const failCurrentWave = (): void => {
      for (const socket of FakeSocket.instances.slice(-3)) {
        socket.emit('unexpected-response', {}, { statusCode: 400 });
      }
    };
    const openStream = (streamId: string): void => {
      control.emit('message', JSON.stringify({ type: 'open-stream', streamId }));
      failCurrentWave();
    };
    vi.setSystemTime(5_000);
    openStream('data-outage-first');
    await vi.advanceTimersByTimeAsync(150);
    failCurrentWave();

    vi.setSystemTime(305_000);
    openStream('data-outage-second');
    await vi.advanceTimersByTimeAsync(150);
    failCurrentWave();

    const dataOutage = states.filter(state => state.dataState === 'reconnecting');
    expect(dataOutage.map(state => state.revision)).toEqual([3, 3]);
    expect(dataOutage.map(state => state.dataOutageSince)).toEqual([5_150, 5_150]);
    expect(updateHostedLarkTunnelState(appId, dataOutage[0]!)).toBe('applied');
    expect(lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(5_150, 1_000);
  });

  it('notifies represented membership changes immediately after an authenticated pair update', async () => {
    const owner: PlatformBinding = {
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-never-log',
      companionOrigins: [WEB],
    };
    const alias: PlatformBinding = {
      platformUrl: WEB,
      machineId: MACHINE,
      machineToken: 'token-alias',
      companionOrigins: [TUNNEL],
    };
    upsertPlatformBinding(owner);
    const currentOwner = readPlatformBindingByUrl(TUNNEL)!;
    const onRepresentedBindingsChanged = vi.fn();
    startTunnel(
      new PlatformOriginFailover(TUNNEL, [WEB], { log: () => {} }),
      vi.fn(),
      [currentOwner, alias],
      onRepresentedBindingsChanged,
    );
    const control = FakeSocket.instances[0]!;
    control.readyState = 1;
    control.emit('open');
    control.emit('message', JSON.stringify({
      type: 'registered', machineId: MACHINE, viewerBaseUrl: TUNNEL, tunnelBaseUrl: THIRD,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(readPlatformBindingByUrl(TUNNEL)?.companionOrigins).toEqual([THIRD]);
    expect(onRepresentedBindingsChanged).toHaveBeenCalledTimes(1);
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
