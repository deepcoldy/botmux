import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BUFFERED_SSE_EVENTS,
  MAX_CONTENT_SEARCH_OWNERS,
  MAX_TOMBSTONE_ROW_OBSERVATIONS,
  MAX_TOMBSTONE_SCHEDULE_OBSERVATIONS,
  SSE_HIDDEN_SUSPEND_MS,
  SSE_STALE_MS,
  Store,
  bootstrap,
  contentSearchForQuery,
  disposeBootstrap,
  mergeSessionUpdatePatch,
} from '../src/dashboard/web/store.js';

type Listener = (event: { data: string }) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly listeners = new Map<string, Listener[]>();
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;
  readyState = 0;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, body: unknown): void {
    const payload = JSON.stringify({ body });
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: payload });
    }
  }

  emitRaw(type: string, rawData: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: rawData });
    }
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  fail(): void {
    this.readyState = 0;
    this.onerror?.();
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

class FakeDocument {
  hidden = false;
  readonly visibilityListeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === 'visibilitychange') this.visibilityListeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === 'visibilitychange') this.visibilityListeners.delete(listener);
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    for (const listener of [...this.visibilityListeners]) listener();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function okFetch() {
  return vi.fn((path: string) => Promise.resolve(
    path === '/api/sessions?view=board'
      ? jsonResponse({ sessions: [] })
      : jsonResponse({ schedules: [] }),
  ));
}

function boardFetchCount(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter(([path]) => path === '/api/sessions?view=board').length;
}

const activeStores: Store[] = [];

function trackStore(s: Store): Store {
  activeStores.push(s);
  return s;
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  for (const s of activeStores.splice(0)) {
    disposeBootstrap(s);
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe('SSE bootstrap lifecycle takeover, disposal, and hidden-tab watchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('tears down the previous bootstrap instance when re-bootstrapping the same store', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);

    const firstBoard = deferred<Response>();
    const secondBoard = deferred<Response>();
    let boardCall = 0;
    const fetchMock = vi.fn((path: string) => {
      if (path === '/api/sessions?view=board') {
        boardCall += 1;
        if (boardCall === 1) return firstBoard.promise;
        if (boardCall === 2) return secondBoard.promise;
        return Promise.resolve(jsonResponse({ sessions: [{ sessionId: 'from-reconcile', status: 'idle' }] }));
      }
      return Promise.resolve(jsonResponse({ schedules: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const s = trackStore(new Store());
    const boot1 = bootstrap({}, s);
    const stream1 = FakeEventSource.instances[0]!;
    stream1.open();
    // Prove stream1 realtime so its watchdog would fire if leaked.
    stream1.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
    await vi.advanceTimersByTimeAsync(15_000);
    stream1.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
    expect(doc.visibilityListeners.size).toBe(1);

    // Re-bootstrap the same store before boot1 even settles.
    const boot2 = bootstrap({}, s);
    const stream2 = FakeEventSource.instances[1]!;

    // Previous stream and visibility listener must be disposed immediately.
    expect(stream1.closed).toBe(true);
    expect(doc.visibilityListeners.size).toBe(1);

    secondBoard.resolve(jsonResponse({ sessions: [{ sessionId: 'fresh-boot', status: 'working' }] }));
    await boot2;

    // Late resolution of boot1's stale board snapshot must not overwrite boot2's state.
    firstBoard.resolve(jsonResponse({ sessions: [{ sessionId: 'stale-boot', status: 'closed' }] }));
    await boot1;
    expect(s.sessions.has('fresh-boot')).toBe(true);
    expect(s.sessions.has('stale-boot')).toBe(false);

    // Late callbacks on stream1 must not flip online or deliver events.
    stream2.open();
    expect(s.getSnapshot().online).toBe(true);
    stream1.fail();
    stream1.emit('session.spawned', { session: { sessionId: 'ghost-from-boot1', status: 'idle' } });
    expect(s.getSnapshot().online).toBe(true);
    expect(s.sessions.has('ghost-from-boot1')).toBe(false);

    // Advancing past SSE_STALE_MS must not trigger stream1's old watchdog.
    const instancesBeforeWait = FakeEventSource.instances.length;
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + 10_000);
    expect(FakeEventSource.instances.length).toBe(instancesBeforeWait);

    // Suspending and returning from background must open exactly ONE new stream (not two).
    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS);
    expect(stream2.closed).toBe(true);
    const fetchesBeforeReturn = boardFetchCount(fetchMock);
    doc.setHidden(false);
    expect(FakeEventSource.instances.length).toBe(instancesBeforeWait + 1);
    await vi.waitFor(() => expect(boardFetchCount(fetchMock)).toBe(fetchesBeforeReturn + 1));
  });

  it('disposeBootstrap cleans up stream, timers, and works even when document lacks removeEventListener', async () => {
    const minimalListeners: Array<() => void> = [];
    const minimalDoc = {
      hidden: false,
      addEventListener(type: string, fn: () => void) {
        if (type === 'visibilitychange') minimalListeners.push(fn);
      },
    };
    vi.stubGlobal('document', minimalDoc);
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    const s = trackStore(new Store());
    await bootstrap({}, s);
    const stream = FakeEventSource.instances[0]!;
    stream.open();
    stream.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
    await vi.advanceTimersByTimeAsync(15_000);
    stream.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });

    const fetchesBeforeDispose = boardFetchCount(fetchMock);
    disposeBootstrap(s);
    expect(stream.closed).toBe(true);

    // Triggering the retained minimal visibility listener after disposal must be a no-op.
    minimalDoc.hidden = true;
    for (const fn of minimalListeners) fn();
    minimalDoc.hidden = false;
    for (const fn of minimalListeners) fn();
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + SSE_HIDDEN_SUSPEND_MS);

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(boardFetchCount(fetchMock)).toBe(fetchesBeforeDispose);
  });

  it('does not trigger the watchdog reconnect while the tab is hidden between SSE_STALE_MS and SSE_HIDDEN_SUSPEND_MS', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    const s = trackStore(new Store());
    await bootstrap({}, s);
    const stream = FakeEventSource.instances[0]!;
    stream.open();

    // Prove realtime delivery while visible.
    stream.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
    await vi.advanceTimersByTimeAsync(15_000);
    stream.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
    await vi.advanceTimersByTimeAsync(1_000);

    const fetchesBeforeHide = boardFetchCount(fetchMock);
    doc.setHidden(true);

    // Advance past SSE_STALE_MS (45s) but before SSE_HIDDEN_SUSPEND_MS (60s):
    // watchdog must stay quiet while hidden — no reconnect, no online flicker, no fetch.
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + 5_000);
    expect(stream.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(s.getSnapshot().online).toBe(true);
    expect(boardFetchCount(fetchMock)).toBe(fetchesBeforeHide);

    // Reach SSE_HIDDEN_SUSPEND_MS (60s): suspend timer cleanly disconnects without flipping online.
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS - (SSE_STALE_MS + 5_000));
    expect(stream.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(s.getSnapshot().online).toBe(true);

    // Returning to foreground reconnects and fetches a fresh snapshot immediately.
    doc.setHidden(false);
    expect(FakeEventSource.instances).toHaveLength(2);
    await vi.waitFor(() => expect(boardFetchCount(fetchMock)).toBe(fetchesBeforeHide + 1));
  });

  it('resumes watchdog protection once a hidden tab returns to foreground before suspend', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('fetch', okFetch());

    const s = trackStore(new Store());
    await bootstrap({}, s);
    const stream = FakeEventSource.instances[0]!;
    stream.open();

    stream.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
    await vi.advanceTimersByTimeAsync(15_000);
    stream.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });

    // Hide for 50s (past SSE_STALE_MS=45s, before SSE_HIDDEN_SUSPEND_MS=60s).
    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + 5_000);
    expect(stream.closed).toBe(false);

    // Return to foreground: next watchdog tick detects the stale stream and replaces it.
    doc.setHidden(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stream.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
  });
});

describe('SSE buffer ordering, heartbeat filtering, overflow recovery, and concurrent page reads', () => {
  it('excludes heartbeats from the reconcile buffer so they never evict real events or trigger overflow', async () => {
    const board = deferred<Response>();
    const fetchMock = vi.fn((path: string) => (
      path === '/api/sessions?view=board'
        ? board.promise
        : Promise.resolve(jsonResponse({ schedules: [] }))
    ));
    vi.stubGlobal('fetch', fetchMock);

    const s = trackStore(new Store());
    const boot = bootstrap({ canReadSchedules: () => false }, s);
    const stream = FakeEventSource.instances[0]!;

    stream.emit('session.spawned', { session: { sessionId: 'kept-before-hb', status: 'working' } });
    // Flood more heartbeats than MAX_BUFFERED_SSE_EVENTS while the snapshot is pending.
    for (let i = 0; i < MAX_BUFFERED_SSE_EVENTS + 200; i += 1) {
      stream.emit('heartbeat', { ts: 1_000 + i * 1_000, source: 'dashboard' });
    }
    stream.emit('session.update', { sessionId: 'kept-before-hb', patch: { title: 'survived-heartbeats' } });

    board.resolve(jsonResponse({ sessions: [] }));
    await boot;

    expect(s.sessions.get('kept-before-hb')).toMatchObject({
      status: 'working',
      title: 'survived-heartbeats',
    });
    // No overflow follow-up reconcile should have been triggered.
    expect(boardFetchCount(fetchMock)).toBe(1);
  });

  it('bounds the reconcile buffer on event floods and schedules one follow-up convergence reconcile', async () => {
    const firstBoard = deferred<Response>();
    const followUpBoard = deferred<Response>();
    let boardCall = 0;
    const fetchMock = vi.fn((path: string) => {
      if (path === '/api/sessions?view=board') {
        boardCall += 1;
        return boardCall === 1 ? firstBoard.promise : followUpBoard.promise;
      }
      return Promise.resolve(jsonResponse({ schedules: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const s = trackStore(new Store());
    const boot = bootstrap({ canReadSchedules: () => false }, s);
    const stream = FakeEventSource.instances[0]!;

    // Emit more than MAX_BUFFERED_SSE_EVENTS real events while board fetch hangs.
    const total = MAX_BUFFERED_SSE_EVENTS + 50;
    for (let i = 0; i < total; i += 1) {
      stream.emit('session.spawned', { session: { sessionId: `flood-${i}`, status: 'idle' } });
    }

    firstBoard.resolve(jsonResponse({ sessions: [] }));
    await boot;

    // Oldest overflowed frames were dropped, newest survived.
    expect(s.sessions.has('flood-0')).toBe(false);
    expect(s.sessions.has(`flood-${total - 1}`)).toBe(true);
    expect(s.sessions.size).toBe(MAX_BUFFERED_SSE_EVENTS);

    // A follow-up convergence reconcile must have started automatically.
    await vi.waitFor(() => expect(boardFetchCount(fetchMock)).toBe(2));
    followUpBoard.resolve(jsonResponse({
      sessions: [{ sessionId: 'converged-after-overflow', status: 'working' }],
    }));
    await vi.waitFor(() => expect(s.sessions.has('converged-after-overflow')).toBe(true));
    // Converged cleanly with no further loop.
    expect(boardFetchCount(fetchMock)).toBe(2);
  });

  it('preserves causal order for buffered schedule events when a subscriber re-entrantly triggers schedule SSE and isolates subscriber errors', async () => {
    const schedulesDeferred = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn((path: string) => (
      path === '/api/sessions?view=board'
        ? Promise.resolve(jsonResponse({ sessions: [{ sessionId: 's1', status: 'working' }] }))
        : schedulesDeferred.promise
    )));

    const s = trackStore(new Store());
    const boot = bootstrap({}, s);
    const stream = FakeEventSource.instances[0]!;

    // Buffer an earlier schedule update, followed by two session updates.
    stream.emit('schedule.updated', { id: 'job-1', patch: { name: 'v1-older' } });
    stream.emit('session.update', { sessionId: 's1', patch: { status: 'idle', title: 'step-1' } });
    stream.emit('session.update', { sessionId: 's1', patch: { title: 'step-2-after-throw' } });

    // A subscriber fires a NEWER schedule update synchronously while step-1 replays,
    // and then throws an error to verify neither causal order nor remaining events break.
    let reentered = false;
    s.on(() => {
      if (!reentered && s.sessions.get('s1')?.title === 'step-1') {
        reentered = true;
        stream.emit('schedule.updated', { id: 'job-1', patch: { name: 'v2-newer' } });
        throw new Error('subscriber boom');
      }
    });

    await vi.waitFor(() => expect(s.getSnapshot().bootstrapped).toBe(true));
    // Even after the subscriber threw during step-1, step-2 still replayed!
    expect(s.sessions.get('s1')?.title).toBe('step-2-after-throw');

    schedulesDeferred.resolve(jsonResponse({ schedules: [{ id: 'job-1', name: 'v0-snapshot' }] }));
    await boot;

    // Causal order must be v0-snapshot -> v1-older -> v2-newer (NEVER reversed to v1-older).
    expect(s.schedules.get('job-1')?.name).toBe('v2-newer');
  });

  it('prevents concurrent readSessionPage replays from amplifying events into other in-flight reads or spamming emit()', async () => {
    const pageA = deferred<Response>();
    const pageB = deferred<Response>();
    const request = vi.fn((path: string) => {
      if (path.includes('q=alpha')) return pageA.promise;
      return pageB.promise;
    });
    const s = new Store(request);
    s.replaceSessionsSnapshot([], { closedCursor: 'has-more' });

    const readA = s.searchClosedSessions('alpha');
    const readB = s.searchClosedSessions('beta');

    // Emit 600 session.update events for s-alpha while both page reads are in flight.
    // With event amplification, pageA's replay would inject 600 more events into pageB's
    // tracker (total 1200 > 1000), overflowing pageB and forcing an extra retry fetch.
    for (let i = 0; i < 600; i += 1) {
      s.applySse('session.update', { sessionId: 's-alpha', patch: { title: `alpha-${i}` } });
    }
    s.applySse('session.update', { sessionId: 's-beta', patch: { title: 'beta-live' } });

    const listener = vi.fn();
    s.on(listener);

    pageA.resolve(jsonResponse({
      sessions: [{ sessionId: 's-alpha', status: 'closed', title: 'alpha-stale' }],
    }));
    await readA;

    // Page A replayed 600 updates internally and emitted ONCE at the end.
    expect(listener).toHaveBeenCalledTimes(1);
    expect(s.sessions.get('s-alpha')?.title).toBe('alpha-599');

    pageB.resolve(jsonResponse({
      sessions: [{ sessionId: 's-beta', status: 'closed', title: 'beta-stale' }],
    }));
    await readB;

    // Page B did NOT overflow and did NOT trigger any spurious retry fetch.
    expect(request).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(s.sessions.get('s-beta')?.title).toBe('beta-live');
  });

  it('discards an overflowed page-read event tracker as stale and retries once to converge', async () => {
    const first = deferred<Response>();
    const retry = deferred<Response>();
    let calls = 0;
    const request = vi.fn(() => {
      calls += 1;
      return calls === 1 ? first.promise : retry.promise;
    });
    const s = new Store(request);
    s.replaceSessionsSnapshot([], { closedCursor: 'more' });

    const search = s.searchClosedSessions('overflow');
    // Exceed MAX_PAGE_READ_EVENTS (1000) while first response is pending.
    for (let i = 0; i < 1_050; i += 1) {
      s.applySse('session.update', { sessionId: 'other', patch: { title: `t-${i}` } });
    }

    first.resolve(jsonResponse({
      sessions: [{ sessionId: 'from-overflowed-page', status: 'closed' }],
    }));
    await vi.waitFor(() => expect(calls).toBe(2));
    // Overflowed response was discarded before merging.
    expect(s.sessions.has('from-overflowed-page')).toBe(false);

    retry.resolve(jsonResponse({
      sessions: [{ sessionId: 'from-fresh-retry', status: 'closed' }],
    }));
    await search;
    expect(s.sessions.has('from-fresh-retry')).toBe(true);
  });
});

describe('Malformed SSE frame guards and patch sanitization', () => {
  it('ignores malformed SSE payloads without throwing, polluting Maps with undefined keys, or bumping version', () => {
    const s = new Store();
    s.replaceSnapshot(
      [{ sessionId: 's1', status: 'working', title: 'initial' }],
      [{ id: 'sch1', name: 'initial-schedule' }],
    );
    const versionBefore = s.getSnapshot().version;

    const malformedFrames: Array<[string, unknown]> = [
      ['session.spawned', null],
      ['session.spawned', undefined],
      ['session.spawned', {}],
      ['session.spawned', { session: null }],
      ['session.spawned', { session: {} }],
      ['session.spawned', { session: { sessionId: '' } }],
      ['session.spawned', { session: { sessionId: 42 } }],
      ['session.update', null],
      ['session.update', {}],
      ['session.update', { sessionId: 's1' }],
      ['session.update', { sessionId: 's1', patch: null }],
      ['session.update', { sessionId: 's1', patch: ['not-an-object'] }],
      ['session.update', { sessionId: '', patch: { title: 'bad' } }],
      ['session.exited', null],
      ['session.exited', {}],
      ['session.exited', { sessionId: '' }],
      ['session.exited', { sessionId: 99 }],
      ['schedule.created', null],
      ['schedule.created', {}],
      ['schedule.created', { schedule: null }],
      ['schedule.created', { schedule: {} }],
      ['schedule.created', { schedule: { id: '' } }],
      ['schedule.updated', null],
      ['schedule.updated', {}],
      ['schedule.updated', { id: 'sch1', patch: null }],
      ['schedule.updated', { id: 'sch1', patch: ['not-an-object'] }],
      ['schedule.updated', { id: '', patch: { name: 'bad' } }],
      ['schedule.deleted', null],
      ['schedule.deleted', {}],
      ['schedule.deleted', { id: '' }],
      ['schedule.deleted', { id: 123 }],
      ['schedule.timezone', null],
      ['schedule.timezone', {}],
      ['schedule.timezone', { timezone: '' }],
      ['schedule.fired', null],
      ['dashboard.sessionTitleMode', null],
    ];

    for (const [type, body] of malformedFrames) {
      expect(() => s.applySse(type, body)).not.toThrow();
    }

    expect(s.sessions.size).toBe(1);
    expect(s.sessions.has(undefined as unknown as string)).toBe(false);
    expect(s.sessions.has('')).toBe(false);
    expect(s.sessions.get('s1')?.title).toBe('initial');

    expect(s.schedules.size).toBe(1);
    expect(s.schedules.has(undefined as unknown as string)).toBe(false);
    expect(s.schedules.has('')).toBe(false);
    expect(s.schedules.get('sch1')?.name).toBe('initial-schedule');

    expect(s.getSnapshot().version).toBe(versionBefore);
  });

  it('continues replaying valid buffered events after malformed frames during reconcileSnapshot', async () => {
    const board = deferred<Response>();
    const schedules = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn((path: string) => (
      path === '/api/sessions?view=board' ? board.promise : schedules.promise
    )));

    const s = trackStore(new Store());
    const boot = bootstrap({}, s);
    const stream = FakeEventSource.instances[0]!;

    // Mix raw invalid JSON, malformed session/schedule frames, and valid frames.
    stream.emitRaw('session.spawned', '{broken json');
    stream.emit('session.spawned', { session: null });
    stream.emit('session.spawned', { session: { sessionId: 'valid-session', status: 'working' } });
    stream.emit('schedule.created', { schedule: null });
    stream.emit('schedule.created', { schedule: { id: 'valid-schedule', name: 'healthy' } });

    board.resolve(jsonResponse({ sessions: [] }));
    schedules.resolve(jsonResponse({ schedules: [] }));
    await boot;

    expect([...s.sessions.keys()]).toEqual(['valid-session']);
    expect([...s.schedules.keys()]).toEqual(['valid-schedule']);
  });

  it('strips prototype-sensitive keys and locks primary keys in session and schedule patches', () => {
    const s = new Store();
    s.replaceSnapshot(
      [{ sessionId: 's-keep', status: 'working', title: 'before' }],
      [{ id: 'sch-keep', name: 'before' }],
    );

    const maliciousSessionPatch = JSON.parse(
      '{"sessionId":"hijacked","__proto__":{"polluted":"session"},"constructor":{"evil":1},"prototype":{"evil":2},"title":"after"}',
    );
    const merged = mergeSessionUpdatePatch(s.sessions.get('s-keep')!, maliciousSessionPatch);
    expect(merged.sessionId).toBe('s-keep');
    expect(merged.title).toBe('after');
    expect(Object.prototype.hasOwnProperty.call(merged, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(merged, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(merged, 'prototype')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    s.applySse('session.update', { sessionId: 's-keep', patch: maliciousSessionPatch });
    expect(s.sessions.get('s-keep')?.sessionId).toBe('s-keep');
    expect(s.sessions.get('s-keep')?.title).toBe('after');

    const maliciousSchedulePatch = JSON.parse(
      '{"id":"hijacked","__proto__":{"polluted":"schedule"},"constructor":{"evil":1},"prototype":{"evil":2},"name":"after"}',
    );
    s.applySse('schedule.updated', { id: 'sch-keep', patch: maliciousSchedulePatch });
    const updatedSchedule = s.schedules.get('sch-keep')!;
    expect(updatedSchedule.id).toBe('sch-keep');
    expect(updatedSchedule.name).toBe('after');
    expect(Object.prototype.hasOwnProperty.call(updatedSchedule, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(updatedSchedule, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(updatedSchedule, 'prototype')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('Bounded internal tracking maps and preserved concurrency invariants', () => {
  it('bounds scheduleObservations across churn while keeping version arbitration and brand-new create (expectedVersion=0) intact', () => {
    const s = new Store();
    s.replaceSchedulesSnapshot([{ id: 'active-1', name: 'alive' }]);
    const activeVersion = s.scheduleVersion('active-1');

    // Churn well past MAX_TOMBSTONE_SCHEDULE_OBSERVATIONS.
    const churnCount = MAX_TOMBSTONE_SCHEDULE_OBSERVATIONS + 500;
    for (let i = 0; i < churnCount; i += 1) {
      const id = `churn-${i}`;
      s.applySse('schedule.created', { schedule: { id, name: 'temp' } });
      s.applySse('schedule.deleted', { id });
    }

    const recentDeletedId = `churn-${churnCount - 1}`;
    const recentDeletedVersion = s.scheduleVersion(recentDeletedId);

    // Snapshot replacement advances active and retained tombstones in O(active) without retaining unbounded keys.
    s.replaceSchedulesSnapshot([{ id: 'active-1', name: 'alive-v2' }]);

    const observations = (s as unknown as { scheduleObservations: Map<string, number> }).scheduleObservations;
    expect(observations.size).toBeLessThanOrEqual(s.schedules.size + MAX_TOMBSTONE_SCHEDULE_OBSERVATIONS);

    // Stale edit on active-1 or recent tombstone must still be rejected.
    expect(s.scheduleVersion('active-1')).toBeGreaterThan(activeVersion);
    expect(s.upsertSchedule({ id: 'active-1', name: 'stale' }, activeVersion)).toBe(false);
    expect(s.scheduleVersion(recentDeletedId)).toBeGreaterThan(recentDeletedVersion);
    expect(s.upsertSchedule({ id: recentDeletedId, name: 'resurrected' }, recentDeletedVersion)).toBe(false);

    // Brand-new never-seen schedule IDs stay at version 0 so create mutations succeed after snapshots.
    expect(s.scheduleVersion('brand-new-task')).toBe(0);
    expect(s.upsertSchedule({ id: 'brand-new-task', name: 'created' }, 0)).toBe(true);
    expect(s.schedules.get('brand-new-task')?.name).toBe('created');
  });

  it('bounds rowObservations tombstones while preventing delayed snapshots from resurrecting evicted rows', () => {
    const s = new Store();
    s.replaceSessionsSnapshot([{ sessionId: 'early-victim', status: 'idle' }]);
    // Capture a stale snapshot request sequence while early-victim is still alive.
    const staleSeq = s.sessionObservationSnapshot();

    // Remove early-victim and churn past MAX_TOMBSTONE_ROW_OBSERVATIONS so early-victim is evicted.
    const churnCount = MAX_TOMBSTONE_ROW_OBSERVATIONS + 400;
    const batch = Array.from({ length: churnCount }, (_, i) => ({
      sessionId: `ephemeral-${i}`,
      status: 'idle',
    }));
    s.replaceSessionsSnapshot(batch);
    s.replaceSessionsSnapshot([{ sessionId: 'survivor', status: 'working' }]);

    const rowObs = (s as unknown as { rowObservations: Map<string, number> }).rowObservations;
    expect(rowObs.size).toBeLessThanOrEqual(s.sessions.size + MAX_TOMBSTONE_ROW_OBSERVATIONS);
    expect(rowObs.has('early-victim')).toBe(false);

    // Delayed snapshot from staleSeq must NOT resurrect the evicted early-victim row.
    s.replaceSessionsSnapshot([{ sessionId: 'early-victim', status: 'idle' }], undefined, staleSeq);
    expect(s.sessions.has('early-victim')).toBe(false);
    expect(s.sessions.has('survivor')).toBe(true);

    // A fresh snapshot started AFTER eviction can still install brand-new rows normally.
    const freshSeq = s.sessionObservationSnapshot();
    s.replaceSessionsSnapshot([
      { sessionId: 'survivor', status: 'working' },
      { sessionId: 'brand-new-session', status: 'idle' },
    ], undefined, freshSeq);
    expect(s.sessions.has('brand-new-session')).toBe(true);
  });

  it('settles cleared content searches without leaving loading zombies and bounds dynamic content-search owners', async () => {
    const pendingByOwner = new Map<string, ReturnType<typeof deferred<Response>>>();
    const request = vi.fn((path: string) => {
      const q = new URL(path, 'http://localhost').searchParams.get('q') ?? '';
      const d = deferred<Response>();
      pendingByOwner.set(q, d);
      return d.promise;
    });
    const s = new Store(request);

    // Clearing a query must settle to status 'ok' (not 'loading') with 0 matches.
    await s.searchContent('   \u0000  ', 'workbench');
    const cleared = s.getSnapshot().contentSearch.get('workbench');
    expect(cleared).toBeDefined();
    expect(cleared?.status).toBe('ok');
    expect(cleared?.matches.size).toBe(0);
    expect(contentSearchForQuery(s.getSnapshot().contentSearch, '', 'workbench')).toBeUndefined();

    // Create more dynamic owners than MAX_CONTENT_SEARCH_OWNERS.
    const totalOwners = MAX_CONTENT_SEARCH_OWNERS + 20;
    const promises: Promise<void>[] = [];
    for (let i = 0; i < totalOwners; i += 1) {
      promises.push(s.searchContent(`q-${i}`, `owner-${i}`));
    }

    expect(s.getSnapshot().contentSearch.size).toBeLessThanOrEqual(MAX_CONTENT_SEARCH_OWNERS);
    expect(s.getSnapshot().contentSearch.has('owner-0')).toBe(false);
    expect(s.getSnapshot().contentSearch.has(`owner-${totalOwners - 1}`)).toBe(true);

    // Late resolution for an evicted owner must be ignored and must not re-grow the map.
    pendingByOwner.get('q-0')?.resolve(jsonResponse({
      sessions: [],
      contentSearch: 'ok',
      contentMatches: [{ sessionId: 'stale-evicted', snippet: 'old', time: 1 }],
    }));
    for (let i = 1; i < totalOwners; i += 1) {
      pendingByOwner.get(`q-${i}`)?.resolve(jsonResponse({
        sessions: [],
        contentSearch: 'ok',
        contentMatches: [{ sessionId: `hit-${i}`, snippet: `match-${i}`, time: i }],
      }));
    }
    await Promise.all(promises);

    expect(s.getSnapshot().contentSearch.size).toBeLessThanOrEqual(MAX_CONTENT_SEARCH_OWNERS);
    expect(s.getSnapshot().contentSearch.has('owner-0')).toBe(false);
    expect(
      contentSearchForQuery(
        s.getSnapshot().contentSearch,
        `q-${totalOwners - 1}`,
        `owner-${totalOwners - 1}`,
      )?.matches.has(`hit-${totalOwners - 1}`),
    ).toBe(true);
  });
});
