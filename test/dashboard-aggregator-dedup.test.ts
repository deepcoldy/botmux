import { describe, it, expect } from 'vitest';
import { Aggregator, subscribeDaemon } from '../src/dashboard/aggregator.js';
import { reconcileDaemonSchedules, reconcileDaemonSessions, reconcileDaemonSnapshot } from '../src/dashboard/daemon-reconcile.js';
import { previewTeardownForDaemonEvent, seedSessionPreviewFingerprintFromRow } from '../src/dashboard/preview-contract.js';
import { createDurableTerminalRoutePublisher } from '../src/services/durable-terminal-route.js';

const daemon = { larkAppId: 'appA', ipcPort: 19999, botName: 'A' } as any;

function openSSE(frames: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f));
      // Keep open until aborted.
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function eofSSE(frames: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function spawnedFrame(session: Record<string, unknown>): string {
  return `event: session.spawned\ndata: ${JSON.stringify({ session })}\n\n`;
}

describe('Aggregator session.spawned dedup', () => {
  it('suppresses duplicate session.spawned when row is unchanged and broadcasts real additions or field changes', () => {
    const agg = new Aggregator();
    const emitted: any[] = [];
    agg.on(e => emitted.push(e));

    // 1. Brand-new session broadcasts once.
    agg.applyEvent('appA', {
      type: 'session.spawned',
      body: {
        session: {
          sessionId: 's1',
          status: 'working',
          workingDir: '/repo/a',
          tokenUsage: { in: 100, out: 50 },
          previewTarget: { host: '127.0.0.1', port: 3000, owner: { pid: 10 } },
        } as any,
      },
    });
    expect(emitted).toHaveLength(1);

    // 2. Identical replay (even with different key order) is suppressed.
    agg.applyEvent('appA', {
      type: 'session.spawned',
      body: {
        session: {
          previewTarget: { owner: { pid: 10 }, port: 3000, host: '127.0.0.1' },
          tokenUsage: { out: 50, in: 100 },
          workingDir: '/repo/a',
          status: 'working',
          sessionId: 's1',
        } as any,
      },
    });
    expect(emitted).toHaveLength(1);

    // 3. Status change broadcasts.
    agg.applyEvent('appA', {
      type: 'session.spawned',
      body: {
        session: {
          sessionId: 's1',
          status: 'idle',
          workingDir: '/repo/a',
          tokenUsage: { in: 100, out: 50 },
          previewTarget: { host: '127.0.0.1', port: 3000, owner: { pid: 10 } },
        } as any,
      },
    });
    expect(emitted).toHaveLength(2);
    expect(emitted[1].body.session.status).toBe('idle');

    // 4. Nested field change (previewTarget cleared to null) broadcasts.
    agg.applyEvent('appA', {
      type: 'session.spawned',
      body: {
        session: {
          sessionId: 's1',
          status: 'idle',
          workingDir: '/repo/a',
          tokenUsage: { in: 100, out: 50 },
          previewTarget: null,
        } as any,
      },
    });
    expect(emitted).toHaveLength(3);
    expect(emitted[2].body.session.previewTarget).toBeNull();

    // 5. Identical replay after previewTarget cleared is suppressed again.
    agg.applyEvent('appA', {
      type: 'session.spawned',
      body: {
        session: {
          sessionId: 's1',
          status: 'idle',
          workingDir: '/repo/a',
          tokenUsage: { in: 100, out: 50 },
          previewTarget: null,
        } as any,
      },
    });
    expect(emitted).toHaveLength(3);
  });

  it('suppresses unchanged replay when presentation fields are preserved by mergeSpawnedRow', () => {
    const agg = new Aggregator();
    agg.hydrateSessions('appA', [{
      sessionId: 's1',
      larkAppId: 'appA',
      status: 'idle',
      workingDir: '/repo/a',
      botAvatarUrl: 'https://img.example/a.png',
      repoName: 'a',
      gitBranch: 'main',
    }]);
    const emitted: any[] = [];
    agg.on(e => emitted.push(e));

    // Daemon SSE replay omits presentation fields; mergeSpawnedRow preserves them,
    // making the resulting row identical to what is already cached.
    agg.applyEvent('appA', {
      type: 'session.spawned',
      body: { session: { sessionId: 's1', status: 'idle', workingDir: '/repo/a' } as any },
    });
    expect(emitted).toHaveLength(0);
    expect(agg.getSession('s1')).toMatchObject({ repoName: 'a', gitBranch: 'main', status: 'idle' });
  });

  it('still advances observation sequence on suppressed session.spawned so stale snapshots cannot roll back', () => {
    const agg = new Aggregator();
    agg.hydrateSessions('appA', [{ sessionId: 's1', larkAppId: 'appA', status: 'idle' }]);
    const staleSnapshotSeq = agg.sessionObservationSnapshot();

    // Suppressed live confirmation advances the row's observation watermark past staleSnapshotSeq.
    agg.applyEvent('appA', {
      type: 'session.spawned',
      body: { session: { sessionId: 's1', status: 'idle' } as any },
    });

    agg.hydrateSessions('appA', [{ sessionId: 's1', larkAppId: 'appA', status: 'working' }], staleSnapshotSeq);
    expect(agg.getSession('s1')?.status).toBe('idle');
  });
});

describe('subscribeDaemon initial reconcile & broadcast dedup', () => {
  it('skips only the redundant sessions fetch and reconciles initial schedule create/update/delete', async () => {
    const agg = new Aggregator();
    // Simulate attachDaemon step 1 pre-subscribe hydration.
    agg.hydrateSessions('appA', [
      { sessionId: 's1', larkAppId: 'appA', status: 'idle', workingDir: '/repo/a' },
      { sessionId: 's2', larkAppId: 'appA', status: 'working', workingDir: '/repo/b' },
    ]);
    agg.hydrateSchedules('appA', [
      { id: 'deleted-in-window', name: 'stale' },
      { id: 'updated-in-window', name: 'old name' },
    ]);

    const emitted: any[] = [];
    agg.on(e => emitted.push(e));

    let fullReconciles = 0;
    let scheduleReconciles = 0;
    const latestSchedules = [
      { id: 'created-in-window', name: 'new row' },
      { id: 'updated-in-window', name: 'new name' },
    ];
    const abort = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        // Sessions have replay; schedules deliberately do not.
        spawnedFrame({ sessionId: 's1', status: 'idle', workingDir: '/repo/a' }),
        spawnedFrame({ sessionId: 's2', status: 'working', workingDir: '/repo/b' }),
        spawnedFrame({ sessionId: 's3', status: 'starting', workingDir: '/repo/c' }),
        spawnedFrame({ sessionId: 's2', status: 'idle', workingDir: '/repo/b' }),
      ])),
      async (signal, context) => {
        if (context.skipSessionFetch) {
          scheduleReconciles++;
          await reconcileDaemonSchedules(daemon, agg, signal, async () => ({ schedules: latestSchedules }));
          return;
        }
        fullReconciles++;
        await reconcileDaemonSnapshot(daemon, agg, signal, async () => ({ sessions: [], schedules: latestSchedules }));
      },
    );

    await new Promise(r => setTimeout(r, 80));
    abort();

    expect(fullReconciles).toBe(0);
    expect(scheduleReconciles).toBe(1);
    expect(agg.getSchedules().map(s => ({ id: s.id, name: s.name })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(latestSchedules);
    expect(emitted).toHaveLength(2);
    expect(emitted.map(e => [e.type, e.body.session.sessionId, e.body.session.status])).toEqual([
      ['session.spawned', 's3', 'starting'],
      ['session.spawned', 's2', 'idle'],
    ]);
    expect(agg.getSessions()).toHaveLength(3);
  });

  it('retains the schedules barrier when a session-only primary refresh supplies the initial marker', async () => {
    const agg = new Aggregator();
    agg.hydrateSchedules('appA', [{ id: 'stale', name: 'old' }]);
    // This refresh never fetches schedules. It must not authorize skipping the
    // initial schedules barrier, even though it is a valid sessions pre-hydrate.
    await reconcileDaemonSessions(daemon, agg, new AbortController().signal, async () => ({
      sessions: [{ sessionId: 's1', status: 'idle' }],
    }));

    let fullReconciles = 0;
    let scheduleReconciles = 0;
    const abort = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([spawnedFrame({ sessionId: 's1', status: 'idle' })])),
      async (signal, context) => {
        if (context.skipSessionFetch) {
          scheduleReconciles++;
          await reconcileDaemonSchedules(daemon, agg, signal, async () => ({
            schedules: [{ id: 'fresh', name: 'new' }],
          }));
          return;
        }
        fullReconciles++;
      },
    );

    await new Promise(r => setTimeout(r, 80));
    abort();

    expect(fullReconciles).toBe(0);
    expect(scheduleReconciles).toBe(1);
    expect(agg.getSchedules().map(s => s.id)).toEqual(['fresh']);
  });

  it('runs onConnected reconcile on initial connect when pre-subscribe hydrate did not happen, and broadcasts newly hydrated rows once', async () => {
    const agg = new Aggregator();
    const emitted: any[] = [];
    agg.on(e => emitted.push(e));

    let reconcileCalls = 0;
    const abort = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        spawnedFrame({ sessionId: 's1', status: 'idle' }),
        // A second identical replay must be suppressed.
        spawnedFrame({ sessionId: 's1', status: 'idle' }),
      ])),
      signal => {
        reconcileCalls++;
        return reconcileDaemonSnapshot(daemon, agg, signal, async () => ({
          sessions: [{ sessionId: 's1', status: 'idle' }],
          schedules: [],
        }));
      },
    );

    await new Promise(r => setTimeout(r, 80));
    abort();

    expect(reconcileCalls).toBe(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].body.session).toMatchObject({ sessionId: 's1', status: 'idle' });
  });

  it('runs onConnected reconcile on retry when initial SSE connect fails even after pre-subscribe hydrate', async () => {
    const agg = new Aggregator();
    agg.hydrateSessions('appA', [{ sessionId: 's1', larkAppId: 'appA', status: 'working' }]);

    let fetchCalls = 0;
    let reconcileCalls = 0;
    const abort = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => {
        fetchCalls++;
        if (fetchCalls === 1) return Promise.reject(new Error('ECONNREFUSED'));
        return Promise.resolve(openSSE([spawnedFrame({ sessionId: 's1', status: 'idle' })]));
      },
      signal => {
        reconcileCalls++;
        return reconcileDaemonSnapshot(daemon, agg, signal, async () => ({
          sessions: [{ sessionId: 's1', status: 'idle' }],
          schedules: [],
        }));
      },
    );

    await new Promise(r => setTimeout(r, 1_300));
    abort();

    expect(fetchCalls).toBe(2);
    expect(reconcileCalls).toBe(1);
    expect(agg.getSession('s1')?.status).toBe('idle');
  });

  it('runs onConnected reconcile on reconnect (attempt > 0) and notifies offline additions, status changes, and exits while suppressing unchanged rows', async () => {
    const agg = new Aggregator();
    agg.hydrateSessions('appA', [
      { sessionId: 's1', larkAppId: 'appA', status: 'idle' },
      { sessionId: 's2', larkAppId: 'appA', status: 'working' },
      { sessionId: 's3', larkAppId: 'appA', status: 'working' },
    ]);

    const emitted: any[] = [];
    agg.on(e => emitted.push(e));

    let fetchCalls = 0;
    let fullReconciles = 0;
    let scheduleReconciles = 0;
    const abort = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => {
        fetchCalls++;
        if (fetchCalls === 1) {
          // Initial connect: replay unchanged rows then disconnect (clean EOF).
          return Promise.resolve(eofSSE([
            spawnedFrame({ sessionId: 's1', status: 'idle' }),
            spawnedFrame({ sessionId: 's2', status: 'working' }),
            spawnedFrame({ sessionId: 's3', status: 'working' }),
          ]));
        }
        // Reconnect: s1 unchanged, s2 moved to idle, s3 closed, s4 spawned offline.
        return Promise.resolve(openSSE([
          spawnedFrame({ sessionId: 's1', status: 'idle' }),
          spawnedFrame({ sessionId: 's2', status: 'idle' }),
          spawnedFrame({ sessionId: 's3', status: 'closed' }),
          spawnedFrame({ sessionId: 's4', status: 'working' }),
        ]));
      },
      async (signal, context) => {
        if (context.skipSessionFetch) {
          scheduleReconciles++;
          await reconcileDaemonSchedules(daemon, agg, signal, async () => ({ schedules: [] }));
          return;
        }
        fullReconciles++;
        await reconcileDaemonSnapshot(daemon, agg, signal, async () => ({
          sessions: [
            { sessionId: 's1', status: 'idle' },
            { sessionId: 's2', status: 'idle' },
            { sessionId: 's3', status: 'closed' },
            { sessionId: 's4', status: 'working' },
          ],
          schedules: [{ id: 'sched-offline', larkAppId: 'appA' }],
        }));
      },
    );

    // Wait for initial connect -> EOF -> 1s backoff -> reconnect + barrier + replay.
    await new Promise(r => setTimeout(r, 1_350));
    abort();

    expect(fetchCalls).toBe(2);
    expect(fullReconciles).toBe(1);
    expect(scheduleReconciles).toBe(1);
    expect(agg.getSchedules().map(s => s.id)).toEqual(['sched-offline']);
    expect(agg.getSession('s2')?.status).toBe('idle');
    expect(agg.getSession('s3')?.status).toBe('closed');
    expect(agg.getSession('s4')?.status).toBe('working');

    // Unchanged s1 was suppressed on both connect and reconnect; s2, s3, s4 all notified.
    expect(emitted.map(e => [e.body.session.sessionId, e.body.session.status])).toEqual([
      ['s2', 'idle'],
      ['s3', 'closed'],
      ['s4', 'working'],
    ]);
  });

  it('requires onConnected on re-attach if restart pre-subscribe hydrate failed, and notifies offline changes if it succeeded', async () => {
    const agg = new Aggregator();
    agg.hydrateSessions('appA', [
      { sessionId: 's1', larkAppId: 'appA', status: 'idle' },
      { sessionId: 's2', larkAppId: 'appA', status: 'working' },
    ]);

    // Generation 1 attaches after successful hydrate.
    const gen1Barriers: boolean[] = [];
    const abort1 = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        spawnedFrame({ sessionId: 's1', status: 'idle' }),
        spawnedFrame({ sessionId: 's2', status: 'working' }),
      ])),
      (_signal, context) => { gen1Barriers.push(context.skipSessionFetch); },
    );
    await new Promise(r => setTimeout(r, 50));
    expect(gen1Barriers).toEqual([true]);
    abort1();

    // Generation 2: daemon restarted, pre-subscribe hydrate FAILED (no hydrateSessions call).
    // Must NOT reuse stale hydration state; onConnected must run on attempt 0.
    let gen2Reconciles = 0;
    const gen2Barriers: boolean[] = [];
    const abort2 = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([spawnedFrame({ sessionId: 's1', status: 'idle' })])),
      (_signal, context) => { gen2Reconciles++; gen2Barriers.push(context.skipSessionFetch); },
    );
    await new Promise(r => setTimeout(r, 50));
    abort2();
    expect(gen2Reconciles).toBe(1);
    expect(gen2Barriers).toEqual([false]);

    // Generation 3: daemon restarted, pre-subscribe hydrate SUCCEEDED with s1 unchanged, s2 idle, s5 new.
    const emitted: any[] = [];
    agg.on(e => emitted.push(e));
    agg.hydrateSessions('appA', [
      { sessionId: 's1', larkAppId: 'appA', status: 'idle' },
      { sessionId: 's2', larkAppId: 'appA', status: 'idle' },
      { sessionId: 's5', larkAppId: 'appA', status: 'working' },
    ]);
    let gen3Reconciles = 0;
    const gen3Barriers: boolean[] = [];
    const abort3 = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        spawnedFrame({ sessionId: 's1', status: 'idle' }),
        spawnedFrame({ sessionId: 's2', status: 'idle' }),
        spawnedFrame({ sessionId: 's5', status: 'working' }),
      ])),
      (_signal, context) => { gen3Reconciles++; gen3Barriers.push(context.skipSessionFetch); },
    );
    await new Promise(r => setTimeout(r, 80));
    abort3();

    expect(gen3Reconciles).toBe(1);
    expect(gen3Barriers).toEqual([true]);
    expect(emitted.map(e => [e.body.session.sessionId, e.body.session.status])).toEqual([
      ['s2', 'idle'],
      ['s5', 'working'],
    ]);
  });
});

describe('hydration observers across deduped replay', () => {
  async function replayRowUntilHeartbeat(agg: Aggregator, row: Record<string, unknown>): Promise<void> {
    let heartbeat!: () => void;
    const sawHeartbeat = new Promise<void>(resolve => { heartbeat = resolve; });
    const off = agg.on(event => { if (event.type === 'heartbeat') heartbeat(); });
    const abort = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        spawnedFrame(row),
        'event: heartbeat\ndata: {}\n\n',
      ])),
    );
    try {
      await Promise.race([
        sawHeartbeat,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('heartbeat timeout')), 2_000)),
      ]);
    } finally {
      off();
      abort();
    }
  }

  const targetA = {
    host: '127.0.0.1',
    port: 3210,
    registeredAt: '2026-12-27T00:00:00.000Z',
    workerGeneration: 1,
    owner: { pid: 123, procStart: '456', inode: '789' },
  };
  const targetB = { ...targetA, port: 3211, registeredAt: '2026-12-27T00:00:01.000Z' };
  const previewRow = {
    sessionId: 's1',
    larkAppId: 'appA',
    status: 'idle',
    workingDir: '/repo',
    backendType: 'tmux',
    previewTarget: targetA,
  };

  it.each([
    { name: 'target disappears', nextTarget: null },
    { name: 'target changes', nextTarget: targetB },
  ])('seeds preview fingerprints on hydration and tears down once when $name on reattach', async ({ nextTarget }) => {
    const agg = new Aggregator();
    const fingerprints = new Map<string, string>();
    const teardowns: string[] = [];
    const handlePreviewEvent = (event: { type: string; body: unknown }) => {
      const sessionId = previewTeardownForDaemonEvent(event, fingerprints);
      if (sessionId) teardowns.push(sessionId);
    };
    agg.onSessionHydrated(rows => {
      for (const row of rows) seedSessionPreviewFingerprintFromRow(row, fingerprints);
    });
    agg.on(handlePreviewEvent);

    // The snapshot itself seeds the old target. The unchanged first replay is
    // deduped, but must no longer leave the consumer without a baseline.
    agg.hydrateSessions('appA', [previewRow]);
    expect(fingerprints.has('s1')).toBe(true);
    const initialFingerprint = fingerprints.get('s1');
    await replayRowUntilHeartbeat(agg, previewRow);
    expect(teardowns).toEqual([]);

    // Reattach hydration must not overwrite the baseline or close the stream
    // before the ordered replay. The pending replay then closes it exactly once.
    agg.hydrateSessions('appA', [{ ...previewRow, previewTarget: nextTarget }]);
    expect(fingerprints.get('s1')).toBe(initialFingerprint);
    expect(teardowns).toEqual([]);
    await replayRowUntilHeartbeat(agg, { ...previewRow, previewTarget: nextTarget });
    expect(teardowns).toEqual(['s1']);
  });

  it('publishes restored live routes on hydration and trails rows observed during an in-flight publish', async () => {
    const agg = new Aggregator();
    const published: string[] = [];
    let releaseFirst!: () => void;
    const firstPublishBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    let firstStarted = false;
    const publisher = createDurableTerminalRoutePublisher({
      registry: {
        async publish(route: any) {
          if (route.sessionId === 's1' && !firstStarted) {
            firstStarted = true;
            await firstPublishBlocked;
          }
          published.push(route.sessionId);
          return { kind: 'published', route, record: {} } as any;
        },
      },
      listRows: () => agg.getSessions(),
      ownerInstanceId: 'dashboard-a',
      host: '127.0.0.1',
      port: 8080,
      now: () => 0,
    });
    agg.onSessionHydrated(() => { void publisher.schedule(); });
    agg.on(event => {
      if (event.type === 'session.spawned' || event.type === 'session.update') {
        void publisher.schedule();
      }
    });

    const liveRow = {
      sessionId: 's1',
      larkAppId: 'appA',
      status: 'idle',
      workingDir: '/repo',
      backendType: 'tmux',
      botAvatarUrl: 'avatar',
      repoName: 'repo',
      gitBranch: 'main',
      workspace: { normalized: true },
      webPort: 4100,
      proxyPort: 5100,
    };
    agg.hydrateSessions('appA', [liveRow]);
    expect(firstStarted).toBe(true);
    // A second restore batch arrives while the first route write is blocked.
    // It must trigger a trailing pass rather than being dropped until heartbeat.
    agg.hydrateSessions('appA', [{
      ...liveRow,
      sessionId: 's2',
      webPort: 4101,
      proxyPort: 5101,
    }]);
    releaseFirst();
    await publisher.schedule();
    expect(published).toEqual(['s1', 's2']);

    await replayRowUntilHeartbeat(agg, liveRow);
    await replayRowUntilHeartbeat(agg, { ...liveRow, sessionId: 's2' });
    await publisher.schedule();
    expect(published).toEqual(['s1', 's2']);
  });
});
