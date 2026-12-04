import { describe, expect, it } from 'vitest';

import { Aggregator } from '../src/dashboard/aggregator.js';
import { createSessionPresentationCoordinator } from '../src/dashboard/session-presentation.js';

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('dashboard session presentation coordinator', () => {
  it('adds repository metadata to a newly spawned row through session.update', async () => {
    const aggregator = new Aggregator();
    const coordinator = createSessionPresentationCoordinator(
      aggregator,
      async () => ({ repoName: 'botmux', branch: 'feat/dashboard' }),
    );
    aggregator.on(coordinator.onEvent);

    aggregator.applyEvent('appA', {
      type: 'session.spawned',
      body: { session: { sessionId: 's1', workingDir: '/repo/botmux' } as any },
    });
    await settle();

    expect(aggregator.getSession('s1')).toMatchObject({
      repoName: 'botmux',
      gitBranch: 'feat/dashboard',
    });
  });

  it('drops a stale probe result after the working directory changes', async () => {
    const aggregator = new Aggregator();
    let resolveFirst!: (value: { repoName: string; branch: string } | null) => void;
    const first = new Promise<{ repoName: string; branch: string } | null>(
      resolve => { resolveFirst = resolve; },
    );
    const coordinator = createSessionPresentationCoordinator(
      aggregator,
      workingDir => workingDir === '/repo/a'
        ? first
        : Promise.resolve({ repoName: 'b', branch: 'main' }),
    );
    aggregator.on(coordinator.onEvent);

    aggregator.applyEvent('appA', {
      type: 'session.spawned',
      body: { session: { sessionId: 's1', workingDir: '/repo/a' } as any },
    });
    aggregator.applyEvent('appA', {
      type: 'session.update',
      body: { sessionId: 's1', patch: { workingDir: '/repo/b' } },
    });
    resolveFirst({ repoName: 'a', branch: 'old' });
    await settle();

    expect(aggregator.getSession('s1')).toMatchObject({
      workingDir: '/repo/b',
      repoName: 'b',
      gitBranch: 'main',
    });
  });

  it('clears stale repository metadata when the directory is not a Git repo', async () => {
    const aggregator = new Aggregator();
    const coordinator = createSessionPresentationCoordinator(aggregator, async () => null);
    aggregator.on(coordinator.onEvent);
    aggregator.hydrateSessions('appA', [{
      sessionId: 's1',
      larkAppId: 'appA',
      workingDir: '/plain',
      repoName: 'old',
      gitBranch: 'old',
    }]);

    coordinator.schedule('appA', aggregator.getSession('s1')!);
    await settle();

    expect(aggregator.getSession('s1')).toMatchObject({
      repoName: null,
      gitBranch: null,
    });
  });

  it('force-refreshes the branch at the idle turn boundary', async () => {
    const aggregator = new Aggregator();
    let branch = 'main';
    let cached: { repoName: string; branch: string } | null = null;
    const coordinator = createSessionPresentationCoordinator(
      aggregator,
      async (_workingDir, options) => {
        if (!options?.force && cached) return cached;
        cached = { repoName: 'botmux', branch };
        return cached;
      },
    );
    aggregator.on(coordinator.onEvent);

    aggregator.applyEvent('appA', {
      type: 'session.spawned',
      body: {
        session: {
          sessionId: 's1',
          workingDir: '/repo/botmux',
          status: 'working',
        } as any,
      },
    });
    await settle();
    expect(aggregator.getSession('s1')?.gitBranch).toBe('main');

    branch = 'feat/new-branch';
    aggregator.applyEvent('appA', {
      type: 'session.update',
      body: { sessionId: 's1', patch: { lastMessageAt: Date.now() } },
    });
    await settle();
    expect(aggregator.getSession('s1')?.gitBranch).toBe('main');

    aggregator.applyEvent('appA', {
      type: 'session.update',
      body: { sessionId: 's1', patch: { status: 'idle', lastMessageAt: Date.now() } },
    });
    await settle();
    expect(aggregator.getSession('s1')?.gitBranch).toBe('feat/new-branch');
  });

  it('does not let an older same-directory probe overwrite an idle refresh', async () => {
    const aggregator = new Aggregator();
    let resolveOld!: (value: { repoName: string; branch: string }) => void;
    const old = new Promise<{ repoName: string; branch: string }>(
      resolve => { resolveOld = resolve; },
    );
    const coordinator = createSessionPresentationCoordinator(
      aggregator,
      async (_workingDir, options) => options?.force
        ? { repoName: 'botmux', branch: 'feat/new-branch' }
        : old,
    );
    aggregator.on(coordinator.onEvent);

    aggregator.applyEvent('appA', {
      type: 'session.spawned',
      body: {
        session: {
          sessionId: 's1',
          workingDir: '/repo/botmux',
          status: 'working',
        } as any,
      },
    });
    aggregator.applyEvent('appA', {
      type: 'session.update',
      body: { sessionId: 's1', patch: { status: 'idle' } },
    });
    await settle();
    resolveOld({ repoName: 'botmux', branch: 'main' });
    await settle();

    expect(aggregator.getSession('s1')?.gitBranch).toBe('feat/new-branch');
  });
});

describe('workspace IPC scheduling', () => {
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const workspace = (sourceId: string) => ({
    sourceId, kind: 'git' as const, state: 'resolved' as const, displayName: sourceId,
  });

  it('shares a snapshot and an overlapping reconnect by directory, with a separate limit per daemon', async () => {
    const aggregator = new Aggregator();
    const calls: string[] = [];
    const releases: Array<() => void> = [];
    const coordinator = createSessionPresentationCoordinator(aggregator, async () => null, async (app, row) => {
      const key = [app, row.backendType, row.workingDir].join(':');
      calls.push(key);
      await new Promise<void>(resolve => releases.push(resolve));
      return workspace(key);
    });
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      sessionId: String(i), larkAppId: 'A', backendType: 'tmux', workingDir: '/repo/' + (i % 12),
    }));
    const otherBackend = { ...rows[0], sessionId: 'remote', backendType: 'riff' };
    const otherBot = { ...rows[0], sessionId: 'another-bot', larkAppId: 'B' };
    aggregator.hydrateSessions('A', [...rows, otherBackend]);
    aggregator.hydrateSessions('B', [otherBot]);
    for (const row of [...rows, otherBackend, otherBot]) coordinator.schedule(row.larkAppId, row);
    await flush();
    for (const row of rows) coordinator.schedule('A', row);
    await flush();
    expect(calls).toHaveLength(5);
    expect(calls).toContain('B:tmux:/repo/0');
    while (releases.length) {
      const batch = releases.splice(0);
      batch.forEach(done => done());
      await flush();
      expect(releases.length).toBeLessThanOrEqual(4);
    }
    expect(calls).toHaveLength(14);
    expect(new Set(calls).size).toBe(14);
    for (const row of [...rows, otherBackend, otherBot]) {
      expect(aggregator.getSession(row.sessionId)?.repoName)
        .toBe([row.larkAppId, row.backendType, row.workingDir].join(':'));
    }
  });

  it('runs a fresh turn-boundary probe after an older lookup and retries after failure', async () => {
    const aggregator = new Aggregator();
    const row = { larkAppId: 'A', sessionId: 'session', backendType: 'pty', workingDir: '/dir' };
    aggregator.hydrateSessions('A', [row]);
    const calls: boolean[] = [];
    let finish!: () => void;
    const coordinator = createSessionPresentationCoordinator(aggregator, async () => null, async (_app, _row, options) => {
      calls.push(!!options.force);
      if (calls.length === 1) {
        await new Promise<void>(resolve => { finish = resolve; });
        throw new Error('daemon disconnected');
      }
      return workspace('fresh');
    });
    coordinator.schedule('A', row);
    await flush();
    coordinator.schedule('A', row, { force: true });
    coordinator.schedule('A', row);
    await flush();
    expect(calls).toEqual([false]);
    finish();
    await flush();
    expect(calls).toEqual([false, true]);
    expect(aggregator.getSession('session')?.repoName).toBe('fresh');
    coordinator.schedule('A', row);
    await flush();
    expect(calls).toEqual([false, true, false]);
  });

  it('caps concurrent workspace lookups at four per bot through handoff waves and late arrivals', async () => {
    const aggregator = new Aggregator();
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const gates: Array<() => void> = [];
    const coordinator = createSessionPresentationCoordinator(aggregator, async () => null, async (_app, row) => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>(resolve => gates.push(resolve));
      active -= 1;
      return workspace(String(row.workingDir));
    });
    const scheduleKey = (k: number) => {
      const row = { sessionId: `cap-${k}`, larkAppId: 'A', backendType: 'pty', workingDir: `/repo/cap-${k}` };
      aggregator.hydrateSessions('A', [row]);
      coordinator.schedule('A', row);
    };

    // Fill the four slots, then queue eight more behind the waiter queue.
    for (let k = 0; k < 4; k++) scheduleKey(k);
    await flush();
    expect(calls).toBe(4);
    expect(maxActive).toBe(4);
    for (let k = 4; k < 12; k++) scheduleKey(k);
    await flush();
    expect(calls).toBe(4);
    expect(maxActive).toBe(4);

    // Completing the first wave hands the slots to the queued jobs.
    gates.splice(0, 4).forEach(release => release());
    await flush();
    expect(maxActive).toBe(4);

    // Arrivals while a wave drains must still queue instead of over-admitting.
    for (let k = 12; k < 20; k++) scheduleKey(k);
    await flush();
    expect(maxActive).toBeLessThanOrEqual(4);

    // Drain every remaining gate in waves; all twenty distinct keys are served.
    while (gates.length > 0) {
      const batch = gates.splice(0);
      batch.forEach(release => release());
      await flush();
    }
    await flush();
    expect(calls).toBe(20);
    expect(maxActive).toBeLessThanOrEqual(4);
    for (let k = 0; k < 20; k++) {
      expect(aggregator.getSession(`cap-${k}`)?.workspace?.displayName).toBe(`/repo/cap-${k}`);
    }
  });
});
