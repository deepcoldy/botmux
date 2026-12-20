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
    // Control-only edge has no precise data T; the health/delivery IPCs are not
    // ordered, so the ordering-immune connected anchor (1000) is the boundary.
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_000, 1_000);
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
    // First frame offline has no connected anchor yet.
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_000, undefined);
    expect(bot.lifecycle.onReady).not.toHaveBeenCalled();
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ revision: 2 }))).toBe('applied');
    expect(getLarkConnectionHealth(bot.appId)?.state).toBe('connected');
    expect(bot.lifecycle.onReady).toHaveBeenCalledTimes(1);
    expect(bot.lifecycle.onReconnected).not.toHaveBeenCalled();
  });

  it('anchors an ambiguous revision gap to the last connected state start, not a later data T', async () => {
    const bot = setup();
    await Promise.resolve();
    updateHostedLarkTunnelState(bot.appId, snapshot());
    // Advance the clock well past the connected anchor; the gap frame's data T is
    // later and must NOT become the boundary.
    bot.setNow(5_000);
    // rev2/3 are missing: the later data outage T may post-date a hidden control
    // disconnect. The interrupt carries the prior connected health.since (1000).
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      revision: 4,
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: 4_000,
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_000, 1_000);
    expect(bot.lifecycle.onReconnected).not.toHaveBeenCalled();
  });

  it('anchors a gap reconstructed at recovery to the last connected state start', async () => {
    const bot = setup();
    await Promise.resolve();
    updateHostedLarkTunnelState(bot.appId, snapshot());
    bot.setNow(5_000);
    // Only the final connected recovery frame arrives across the gap.
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      revision: 5,
      dataOutageSince: 4_000,
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_000, 1_000);
    expect(bot.lifecycle.onReconnected).toHaveBeenCalledTimes(1);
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
    // Precise contiguous T is primary; connected anchor rides along as fallback.
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_500, 1_000);
  });

  it('uses the Dashboard controlOutageSince for a precise short-blip boundary over an old anchor', async () => {
    const bot = setup();
    await Promise.resolve();
    // Long connected episode anchored at 1000.
    updateHostedLarkTunnelState(bot.appId, snapshot());
    bot.setNow(9_000);
    // A 1-second control blip at 9000 carries the authoritative disconnect time.
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      revision: 2,
      state: 'reconnecting',
      controlOutageSince: 9_000,
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(9_000, 1_000);
  });

  it('merges an earlier dataOutageSince revealed by a later offline snapshot', async () => {
    const bot = setup();
    await Promise.resolve();
    // Daemon starts into an offline episode with no T; boundary is start time.
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({ state: 'reconnecting' }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledExactlyOnceWith(1_000, undefined);

    bot.setNow(2_000);
    // A later offline frame reveals an EARLIER data failure start.
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      revision: 2,
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: 500,
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledTimes(2);
    expect(bot.lifecycle.onReconnecting.mock.calls[1]).toEqual([500, undefined]);

    // A redundant later-or-equal T must not re-notify (avoids aborting a scan).
    bot.setNow(3_000);
    expect(updateHostedLarkTunnelState(bot.appId, snapshot({
      revision: 3,
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: 500,
    }))).toBe('applied');
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledTimes(2);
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
