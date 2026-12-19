import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('ws', () => {
  class FakeWebSocket {
    static OPEN = 1;
    static instances: FakeWebSocket[] = [];
    readyState = 0;
    send = vi.fn();
    close = vi.fn();
    terminate = vi.fn();
    ping = vi.fn();
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(readonly url: string) {
      FakeWebSocket.instances.push(this);
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      const listeners = this.listeners.get(event) ?? [];
      listeners.push(listener);
      this.listeners.set(event, listeners);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
    }
  }
  return { WebSocket: FakeWebSocket };
});

vi.mock('node:net', () => ({ default: { connect: vi.fn() } }));
vi.mock('../src/platform/binding.js', () => ({
  setPlatformTeams: vi.fn(),
  removePlatformBinding: vi.fn(),
}));
vi.mock('../src/platform/client-defaults.js', () => ({ applyPlatformClientDefaults: vi.fn() }));

import net from 'node:net';
import { WebSocket } from 'ws';
import { startPlatformTunnelClient } from '../src/platform/tunnel-client.js';
import { hostedLarkIdentityKeysFor, hostedTurnProofKeysFor } from '../src/platform/hosted-lark-identity.js';
import { hostedTestIdentity } from './helpers/hosted-lark-delivery.js';

type FakeSocket = {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  emit(event: string, ...args: unknown[]): void;
};

function socketAt(index: number): FakeSocket {
  return (WebSocket as unknown as { instances: FakeSocket[] }).instances[index]!;
}

describe('hosted Lark tunnel capability and key lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (WebSocket as unknown as { instances: FakeSocket[] }).instances.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('advertises hostedLarkV1 and turnProofV1, retains webhook fields, and clears hosted keys on replacement and stop', () => {
    const handle = startPlatformTunnelClient({
      binding: { platformUrl: 'https://platform.example.com', machineId: 'machine_hosted_test', machineToken: 'token' },
      getDashboardPort: () => 7891,
      getDashboardToken: () => 'dashboard-token',
      getVersion: () => 'test-version',
      log: vi.fn(),
    });
    const socket = socketAt(0);
    socket.readyState = WebSocket.OPEN;
    socket.emit('open');
    const register = JSON.parse(socket.send.mock.calls[0]![0] as string);
    expect(register).toMatchObject({
      type: 'register',
      hostedLarkV1: true,
      turnProofV1: true,
      webhookIdentityV1: true,
      webhookToolCredentialV1: true,
    });

    const identity = hostedTestIdentity();
    const turnIdentity = hostedTestIdentity(Buffer.alloc(32, 0x4b));
    const binding = { machineId: 'machine_hosted_test', platformUrl: 'https://platform.example.com' };
    socket.emit('message', JSON.stringify({
      type: 'registered', machineId: binding.machineId, hostedLarkIdentityKey: identity.publicKey,
      hostedTurnProofKey: turnIdentity.publicKey,
    }));
    expect(hostedLarkIdentityKeysFor(binding)).toEqual([identity.publicKey]);
    expect(hostedTurnProofKeysFor(binding)).toEqual([turnIdentity.publicKey]);

    // A newer ACK without the optional keys is an explicit untrusted state, not a stale-key reuse.
    socket.emit('message', JSON.stringify({ type: 'registered', machineId: binding.machineId }));
    expect(hostedLarkIdentityKeysFor(binding)).toEqual([]);
    expect(hostedTurnProofKeysFor(binding)).toEqual([]);
    socket.emit('message', JSON.stringify({
      type: 'registered', machineId: binding.machineId, hostedLarkIdentityKey: identity.publicKey,
      hostedTurnProofKey: turnIdentity.publicKey,
    }));
    expect(hostedLarkIdentityKeysFor(binding)).toEqual([identity.publicKey]);
    expect(hostedTurnProofKeysFor(binding)).toEqual([turnIdentity.publicKey]);
    handle.stop();
    expect(hostedLarkIdentityKeysFor(binding)).toEqual([]);
    expect(hostedTurnProofKeysFor(binding)).toEqual([]);

    socket.emit('message', JSON.stringify({
      type: 'registered', machineId: binding.machineId, hostedLarkIdentityKey: identity.publicKey,
    }));
    expect(hostedLarkIdentityKeysFor(binding)).toEqual([]);
  });

  it('does not bridge to the local dashboard when a pending data WS opens after stop', () => {
    const handle = startPlatformTunnelClient({
      binding: { platformUrl: 'https://platform.example.com', machineId: 'machine_late_open', machineToken: 'token' },
      getDashboardPort: () => 7891,
      getDashboardToken: () => 'dashboard-token',
      getVersion: () => 'test-version',
      log: vi.fn(),
    });
    const control = socketAt(0);
    control.readyState = WebSocket.OPEN;
    control.emit('open');
    control.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'late-stream' }));
    const instances = (WebSocket as unknown as { instances: Array<FakeSocket & { url: string; terminate: ReturnType<typeof vi.fn> }> }).instances;
    const dials = instances.filter((w) => w.url.includes('/tunnel/data'));
    expect(dials.length).toBeGreaterThan(0);

    handle.stop();
    vi.mocked(net.connect).mockClear();
    for (const d of dials) d.emit('open');

    expect(net.connect).not.toHaveBeenCalled();
    expect(dials[0]!.terminate).toHaveBeenCalled();
  });
});
