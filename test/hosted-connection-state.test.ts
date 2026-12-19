import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventDispatcher } from '@larksuiteoapi/node-sdk';
import {
  startHostedLarkConnection,
  updateHostedLarkTunnelState,
  type HostedConnection,
} from '../src/im/lark/transport/hosted-connection.js';
import { getLarkConnectionHealth } from '../src/im/lark/transport/connection-health.js';
import type { HostedTunnelStateSnapshot } from '../src/im/lark/hosted/tunnel-state.js';

const PLATFORM = 'https://platform.test';
let sequence = 0;
const connections: HostedConnection[] = [];

function snapshot(input: Partial<HostedTunnelStateSnapshot> = {}): HostedTunnelStateSnapshot {
  return {
    v: 1,
    platformUrl: PLATFORM,
    tunnelId: 'tunnel-one',
    revision: 1,
    state: 'connected',
    dataState: 'connected',
    ...input,
  };
}

function setup(platformUrl = PLATFORM) {
  const appId = `cli_hosted_state_${++sequence}`;
  let now = 1_000;
  const lifecycle = {
    onReady: vi.fn(),
    onReconnecting: vi.fn(),
    onReconnected: vi.fn(),
  };
  const connection = startHostedLarkConnection({
    appId,
    platformUrl,
    eventDispatcher: new EventDispatcher({}),
    lifecycle,
    now: () => now,
  });
  connections.push(connection);
  return {
    appId,
    connection,
    lifecycle,
    now: () => now,
    setNow(value: number) { now = value; },
  };
}

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
});

describe('HostedConnection tunnel health', () => {
  it('starts pending, uses the first snapshot only as a baseline, then handles repeated reconnects', async () => {
    const bot = setup();
    await Promise.resolve();
    expect(bot.lifecycle.onReady).not.toHaveBeenCalled();
    expect(bot.lifecycle.onReconnected).not.toHaveBeenCalled();
    expect(getLarkConnectionHealth(bot.appId)).toMatchObject({ state: 'connecting', attempts: 0 });
    expect(bot.connection.getConnectionStatus().state).toBe('connecting');

    expect(updateHostedLarkTunnelState(bot.appId, snapshot())).toBe('applied');
    expect(updateHostedLarkTunnelState(bot.appId, snapshot())).toBe('stale');
    expect(bot.lifecycle.onReady).toHaveBeenCalledTimes(1);
    expect(getLarkConnectionHealth(bot.appId)).toMatchObject({ state: 'connected', attempts: 1 });
    expect(bot.lifecycle.onReconnected).not.toHaveBeenCalled();

    bot.setNow(2_000);
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 2, state: 'reconnecting' }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(getLarkConnectionHealth(bot.appId)).toMatchObject({ state: 'reconnecting', since: 2_000 });
    expect(bot.connection.getConnectionStatus().state).toBe('reconnecting');

    bot.setNow(3_000);
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 3 }))).toBe('applied');
    expect(bot.lifecycle.onReconnected).toHaveBeenCalledTimes(1);
    expect(getLarkConnectionHealth(bot.appId)).toMatchObject({ state: 'connected', since: 3_000 });

    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 4, state: 'disconnected' }))).toBe('applied');
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 5 }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledTimes(2);
    expect(bot.lifecycle.onReconnected).toHaveBeenCalledTimes(2);
  });

  it('arms an initially offline startup window and completes it on the first real ready edge', async () => {
    const bot = setup();
    await Promise.resolve();
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ state: 'reconnecting' }))).toBe('applied');
    expect(getLarkConnectionHealth(bot.appId)?.state).toBe('reconnecting');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_000);
    expect(bot.lifecycle.onReady).not.toHaveBeenCalled();
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 2 }))).toBe('applied');
    expect(getLarkConnectionHealth(bot.appId)?.state).toBe('connected');
    expect(bot.lifecycle.onReady).toHaveBeenCalledTimes(1);
    expect(bot.lifecycle.onReconnected).not.toHaveBeenCalled();
  });

  it('falls back to the persistent boundary on an ambiguous revision gap instead of trusting a later data T', async () => {
    const bot = setup();
    await Promise.resolve();
    updateHostedLarkTunnelState(bot.appId, snapshot());
    // rev2/3 are missing: the later data outage T may post-date a hidden control
    // disconnect. The interrupt must therefore carry no T so the dispatcher uses
    // the real-frame/checkpoint boundary (wider is safe; a later T would miss).
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      revision: 3,
      dataOutageSince: 1_500,
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(bot.lifecycle.onReconnected).toHaveBeenCalledTimes(1);
    expect(getLarkConnectionHealth(bot.appId)?.state).toBe('connected');
  });

  it('preserves the data outage start on a contiguous observed transition', async () => {
    const bot = setup();
    await Promise.resolve();
    updateHostedLarkTunnelState(bot.appId, snapshot());
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      revision: 2,
      dataState: 'reconnecting',
      dataOutageSince: 1_500,
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_500);
  });

  it('treats a replacement tunnel as an interruption and ignores other platform origins', async () => {
    const bot = setup();
    await Promise.resolve();
    updateHostedLarkTunnelState(bot.appId, snapshot());
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ platformUrl: 'https://other.test' })))
      .toBe('wrong_platform');
    expect(bot.lifecycle.onReconnecting).not.toHaveBeenCalled();

    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      tunnelId: 'tunnel-two',
      revision: 1,
      state: 'connecting',
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledTimes(1);
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ tunnelId: 'tunnel-two', revision: 2 }))).toBe('applied');
    expect(bot.lifecycle.onReconnected).toHaveBeenCalledTimes(1);
  });

  it('never emits lifecycle callbacks after close', async () => {
    const bot = setup();
    await Promise.resolve();
    updateHostedLarkTunnelState(bot.appId, snapshot());
    bot.connection.close();
    const reconnecting = bot.lifecycle.onReconnecting.mock.calls.length;
    const reconnected = bot.lifecycle.onReconnected.mock.calls.length;
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 2, state: 'reconnecting' }))).toBe('not_found');
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 3 }))).toBe('not_found');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledTimes(reconnecting);
    expect(bot.lifecycle.onReconnected).toHaveBeenCalledTimes(reconnected);
    expect(bot.connection.getConnectionStatus().state).toBe('idle');
    expect(getLarkConnectionHealth(bot.appId)).toBeUndefined();
  });
});
