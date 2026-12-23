import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { daemonIpcReadCache } from '../src/core/daemon-read-cache.js';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';

const port = 41991;
const path = '/api/bot-default-oncall';
const secret = 'fixture-dashboard-secret';

beforeEach(() => { daemonIpcReadCache.invalidatePort(port); });
afterEach(() => {
  daemonIpcReadCache.invalidatePort(port);
  __setLoopbackTransportForTests(undefined);
});

function harness(failMutation = false) {
  let version = 0;
  let calls = 0;
  __setLoopbackTransportForTests(async (_url, init) => {
    calls++;
    if (init.method === 'PUT') {
      if (failMutation) throw new Error('commit outcome unknown');
      version++;
      return Response.json({ ok: true });
    }
    return Response.json({ version });
  });
  const read = () => daemonIpcReadCache.read(port, path, 'boot-a', async () => {
    const response = await fetchDaemonIpc(port, path, {}, secret);
    return response.json();
  });
  return {
    read,
    mutate: () => fetchDaemonIpc(port, '/api/bot-agent', { method: 'PUT' }, secret),
    calls: () => calls,
    version: () => version,
  };
}

describe('fetchDaemonIpc mutation invalidation', () => {
  it('reloads a cached oncall response after a successful mutation', async () => {
    const h = harness();
    expect(await h.read()).toEqual({ version: 0 });
    expect(await h.read()).toEqual({ version: 0 });
    expect(h.calls()).toBe(1);
    await h.mutate();
    expect(await h.read()).toEqual({ version: 1 });
    expect(h.calls()).toBe(3);
  });

  it('also invalidates when the mutation outcome is unknown', async () => {
    const h = harness(true);
    expect(await h.read()).toEqual({ version: 0 });
    await expect(h.mutate()).rejects.toThrow('commit outcome unknown');
    // Make the next origin response distinguishable even though the fake write
    // threw before its own counter increment.
    __setLoopbackTransportForTests(async () => Response.json({ version: 'after-uncertain-write' }));
    expect(await h.read()).toEqual({ version: 'after-uncertain-write' });
  });
});
