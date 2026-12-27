import { describe, it, expect } from 'vitest';
import { Aggregator, subscribeDaemon } from '../src/dashboard/aggregator.js';
import { reconcileDaemonSnapshot } from '../src/dashboard/daemon-reconcile.js';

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
  it('skips redundant onConnected reconcile and suppresses duplicate session.spawned on initial connect after attachDaemon hydrate', async () => {
    const agg = new Aggregator();
    // Simulate attachDaemon step 1 pre-subscribe hydration.
    agg.hydrateSessions('appA', [
      { sessionId: 's1', larkAppId: 'appA', status: 'idle', workingDir: '/repo/a' },
      { sessionId: 's2', larkAppId: 'appA', status: 'working', workingDir: '/repo/b' },
    ]);
    agg.hydrateSchedules('appA', [{ id: 't1', larkAppId: 'appA' }]);

    const emitted: any[] = [];
    agg.on(e => emitted.push(e));

    let reconcileCalls = 0;
    const abort = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        // Daemon replays existing unchanged sessions on SSE connect...
        spawnedFrame({ sessionId: 's1', status: 'idle', workingDir: '/repo/a' }),
        spawnedFrame({ sessionId: 's2', status: 'working', workingDir: '/repo/b' }),
        // ...plus one genuinely new session and one status transition.
        spawnedFrame({ sessionId: 's3', status: 'starting', workingDir: '/repo/c' }),
        spawnedFrame({ sessionId: 's2', status: 'idle', workingDir: '/repo/b' }),
      ])),
      () => { reconcileCalls++; },
    );

    await new Promise(r => setTimeout(r, 80));
    abort();

    expect(reconcileCalls).toBe(0);
    expect(emitted).toHaveLength(2);
    expect(emitted.map(e => [e.type, e.body.session.sessionId, e.body.session.status])).toEqual([
      ['session.spawned', 's3', 'starting'],
      ['session.spawned', 's2', 'idle'],
    ]);
    expect(agg.getSessions()).toHaveLength(3);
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
    let reconcileCalls = 0;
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
      signal => {
        reconcileCalls++;
        return reconcileDaemonSnapshot(daemon, agg, signal, async () => ({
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
    expect(reconcileCalls).toBe(1);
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
    let gen1Reconciles = 0;
    const abort1 = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        spawnedFrame({ sessionId: 's1', status: 'idle' }),
        spawnedFrame({ sessionId: 's2', status: 'working' }),
      ])),
      () => { gen1Reconciles++; },
    );
    await new Promise(r => setTimeout(r, 50));
    expect(gen1Reconciles).toBe(0);
    abort1();

    // Generation 2: daemon restarted, pre-subscribe hydrate FAILED (no hydrateSessions call).
    // Must NOT reuse stale hydration state; onConnected must run on attempt 0.
    let gen2Reconciles = 0;
    const abort2 = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([spawnedFrame({ sessionId: 's1', status: 'idle' })])),
      () => { gen2Reconciles++; },
    );
    await new Promise(r => setTimeout(r, 50));
    abort2();
    expect(gen2Reconciles).toBe(1);

    // Generation 3: daemon restarted, pre-subscribe hydrate SUCCEEDED with s1 unchanged, s2 idle, s5 new.
    const emitted: any[] = [];
    agg.on(e => emitted.push(e));
    agg.hydrateSessions('appA', [
      { sessionId: 's1', larkAppId: 'appA', status: 'idle' },
      { sessionId: 's2', larkAppId: 'appA', status: 'idle' },
      { sessionId: 's5', larkAppId: 'appA', status: 'working' },
    ]);
    let gen3Reconciles = 0;
    const abort3 = subscribeDaemon(
      daemon,
      agg,
      () => {},
      () => Promise.resolve(openSSE([
        spawnedFrame({ sessionId: 's1', status: 'idle' }),
        spawnedFrame({ sessionId: 's2', status: 'idle' }),
        spawnedFrame({ sessionId: 's5', status: 'working' }),
      ])),
      () => { gen3Reconciles++; },
    );
    await new Promise(r => setTimeout(r, 80));
    abort3();

    expect(gen3Reconciles).toBe(0);
    expect(emitted.map(e => [e.body.session.sessionId, e.body.session.status])).toEqual([
      ['s2', 'idle'],
      ['s5', 'working'],
    ]);
  });
});
