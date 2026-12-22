import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { packSessionRows, projectSessionRowsForList } from '../src/dashboard/session-list-transport.js';

type Listener = (event: { data: string }) => void;

class FakeEventSource {
  static instance: FakeEventSource | null = null;
  static instances: FakeEventSource[] = [];
  readonly listeners = new Map<string, Listener>();
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;
  /** 0 CONNECTING / 1 OPEN / 2 CLOSED，与浏览器 EventSource 同值。 */
  readyState = 0;

  constructor(readonly url: string) {
    FakeEventSource.instance = this;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }

  emit(type: string, body: unknown): void {
    this.listeners.get(type)?.({
      data: JSON.stringify({ body }),
    });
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

/** 只实现 store 用到的那一点 Page Visibility API。 */
class FakeDocument {
  hidden = false;
  private readonly visibilityListeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === 'visibilitychange') this.visibilityListeners.add(listener);
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    for (const listener of this.visibilityListeners) listener();
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>(done => { resolve = done; }),
    resolve,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body));
}

async function freshStore() {
  const mod = await import('../src/dashboard/web/store.js');
  const store = new mod.Store();
  return {
    ...mod,
    store,
    bootstrap: (options: Parameters<typeof mod.bootstrap>[0] = {}) => mod.bootstrap(options, store),
  };
}

/** 服务端对 Workbench-only 身份的真实答复：401 + HTML 登录页（不是 JSON）。 */
function authWallResponse(): Response {
  return new Response(
    '<h1>Token expired</h1><p>Run <code>botmux dashboard</code> to get a fresh URL.</p>',
    {
      status: 401,
      headers: { 'content-type': 'text/html; charset=utf-8', 'x-botmux-auth-scope': 'workbench' },
    },
  );
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
  FakeEventSource.instance = null;
  FakeEventSource.instances = [];
});

describe('dashboard store bootstrap', () => {
  it('syncs the title mode without management access and protects newer events against delayed responses', async () => {
    const board = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => board.promise));
    const { bootstrap, store } = await import('../src/dashboard/web/store.js');
    const boot = bootstrap({ canReadSchedules: () => false });
    const events = FakeEventSource.instance!;
    events.emit('dashboard.sessionTitleMode', { mode: 'summary' });
    board.resolve(jsonResponse({ sessions: [], sessionTitleMode: 'original' }));
    await boot;
    expect(store.getSnapshot().sessionTitleMode).toBe('summary');
    const revision = store.sessionTitleModeRevision;
    events.emit('dashboard.sessionTitleMode', { mode: 'original' });
    events.emit('dashboard.sessionTitleMode', { mode: 'unknown' });
    store.acceptTitleMode('task', revision);
    expect(store.getSnapshot().sessionTitleMode).toBe('original');
    const beforeReconnect = store.sessionTitleModeRevision;
    store.replaceSessionsSnapshot([], { sessionTitleMode: 'task' });
    store.acceptTitleMode('summary', beforeReconnect);
    expect(store.getSnapshot().sessionTitleMode).toBe('task');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('shows and updates sessions while optional schedules hang, then replays schedule races over their snapshot', async () => {
    const schedules = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn((path: string) => path === '/api/sessions?view=board'
      ? Promise.resolve(jsonResponse({ sessions: [{ sessionId: 'ready', status: 'working' }] }))
      : schedules.promise));
    const { bootstrap, store } = await freshStore();
    const boot = bootstrap();
    const events = FakeEventSource.instance!;
    events.emit('schedule.updated', { id: 'job', patch: { name: 'newer' } });
    await vi.waitFor(() => expect(store.getSnapshot().bootstrapped).toBe(true));
    expect(store.getSnapshot().schedulesReady).toBe(false);
    expect(store.sessions.get('ready')?.status).toBe('working');
    events.emit('session.update', { sessionId: 'ready', patch: { status: 'idle' } });
    expect(store.sessions.get('ready')?.status).toBe('idle');
    events.emit('schedule.deleted', { id: 'deleted' });
    schedules.resolve(jsonResponse({ schedules: [{ id: 'job', name: 'old' }, { id: 'deleted' }] }));
    await boot;
    expect(store.getSnapshot().schedulesReady).toBe(true);
    expect(store.schedules.get('job')?.name).toBe('newer');
    expect(store.schedules.has('deleted')).toBe(false);
  });

  it('fetches the snapshot without waiting for SSE open, then buffers races and reconciles on open', async () => {
    const initialSessions = deferred<Response>();
    const initialSchedules = deferred<Response>();
    const reconnectSessions = deferred<Response>();
    const reconnectSchedules = deferred<Response>();
    const sessionResponses = [initialSessions.promise, reconnectSessions.promise];
    const scheduleResponses = [initialSchedules.promise, reconnectSchedules.promise];
    const fetchMock = vi.fn((path: string) => (
      path === '/api/sessions?view=board'
        ? sessionResponses.shift()!
        : scheduleResponses.shift()!
    ));
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store } = await freshStore();

    // A buffering reverse proxy can hold `onopen` back indefinitely. The board
    // must still load, so the snapshot request goes out immediately.
    const boot = bootstrap();
    const events = FakeEventSource.instance;
    expect(events?.url).toBe('/events');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Events that land while the snapshot is in flight are newer than it, so
    // they must be replayed on top instead of being lost to `replaceSnapshot`.
    events?.emit('session.spawned', {
      session: {
        sessionId: 'race-session',
        status: 'idle',
        repoName: 'botmux',
        gitBranch: 'feat/live',
      },
    });

    initialSessions.resolve(jsonResponse({
      sessions: [{
        sessionId: 'race-session',
        status: 'working',
        repoName: 'botmux',
        gitBranch: 'main',
      }, {
        sessionId: 'removed-while-offline',
        status: 'idle',
      }],
    }));
    initialSchedules.resolve(jsonResponse({ schedules: [{ id: 'deleted-schedule' }] }));
    await boot;

    expect(store.sessions.get('race-session')).toMatchObject({
      status: 'idle',
      gitBranch: 'feat/live',
    });
    expect(store.sessions.has('removed-while-offline')).toBe(true);
    expect(store.schedules.has('deleted-schedule')).toBe(true);

    // The first open counts too: the snapshot above may predate the server-side
    // subscription, so only a fresh snapshot converges deletes either way.
    events?.open();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    events?.emit('session.update', {
      sessionId: 'race-session',
      patch: { status: 'idle', gitBranch: 'feat/reconnected' },
    });
    reconnectSessions.resolve(jsonResponse({
      sessions: [{
        sessionId: 'race-session',
        status: 'working',
        repoName: 'botmux',
        gitBranch: 'main',
      }],
    }));
    reconnectSchedules.resolve(jsonResponse({ schedules: [] }));

    await vi.waitFor(() => {
      expect(store.sessions.get('race-session')).toMatchObject({
        status: 'idle',
        gitBranch: 'feat/reconnected',
      });
      expect(store.sessions.has('removed-while-offline')).toBe(false);
      expect(store.schedules.has('deleted-schedule')).toBe(false);
    });
  });

  it('keeps the stream open when the first snapshot fails so a later open recovers', async () => {
    let sessionCalls = 0;
    const fetchMock = vi.fn((path: string) => {
      if (path === '/api/sessions?view=board') {
        sessionCalls += 1;
        return sessionCalls === 1
          ? Promise.reject(new Error('snapshot unavailable'))
          : Promise.resolve(jsonResponse({
            sessions: [{ sessionId: 'recovered-session', status: 'idle' }],
          }));
      }
      return Promise.resolve(jsonResponse({ schedules: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store } = await freshStore();

    await expect(bootstrap()).rejects.toThrow('snapshot unavailable');
    const events = FakeEventSource.instance;
    // Closing here would kill EventSource's own retry and strand the page until
    // a manual refresh.
    expect(events?.closed).toBe(false);
    expect(store.sessions.has('recovered-session')).toBe(false);

    events?.open();
    await vi.waitFor(() => {
      expect(store.sessions.has('recovered-session')).toBe(true);
    });
  });
});

// ─── P1-14：Workbench-only 身份启动即空列表 ──────────────────────────────────
//
// 生产的飞书 H5 / 平台 teammate 身份走窄门禁，`/api/schedules` 不在能力表里，
// 服务端回的是 **401 + HTML 登录页**。旧 bootstrap 把 sessions 和 schedules 一起
// 塞进 `Promise.all`，那份 HTML 让 `.json()` 抛 SyntaxError，于是**已经成功的**
// 会话快照被一起丢掉，`replaceSnapshot` 从不执行——工作台一进去就是空会话列表。
describe('dashboard store bootstrap · optional resources cannot sink the session snapshot', () => {
  it('installs the sessions snapshot even when /api/schedules answers 401 with an HTML login page', async () => {
    const scheduleAttempts: Array<'wall' | 'network-error'> = ['wall', 'network-error'];
    const sessionRows = [
      [{ sessionId: 'workbench-session', status: 'idle', repoName: 'botmux' }],
      [{ sessionId: 'workbench-session', status: 'working', repoName: 'botmux' }],
    ];
    const fetchMock = vi.fn((path: string) => {
      if (path === '/api/sessions?view=board') {
        return Promise.resolve(jsonResponse({ sessions: sessionRows.shift() ?? [] }));
      }
      // 第一次是真实的 401 HTML 门禁页，第二次换成网络失败：两种「拿不到」都不许
      // 拖垮会话快照。
      return scheduleAttempts.shift() === 'wall'
        ? Promise.resolve(authWallResponse())
        : Promise.reject(new TypeError('Failed to fetch'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store } = await freshStore();

    // bootstrap 必须正常完成：排程是可选资源，不是启动条件。
    await expect(bootstrap()).resolves.toBeUndefined();

    expect(store.sessions.get('workbench-session')).toMatchObject({ status: 'idle' });
    expect(store.getSnapshot().sessions.size).toBe(1);
    // 排程降级为空，并明确标记「读不到」，UI 据此隐藏排程区块而不是画空面板。
    expect(store.schedules.size).toBe(0);
    expect(store.getSnapshot().schedulesAvailable).toBe(false);

    // 重连后的 reconcile 走的是同一条路径，同样不能被排程失败废掉。
    FakeEventSource.instance?.open();
    await vi.waitFor(() => {
      expect(store.sessions.get('workbench-session')).toMatchObject({ status: 'working' });
    });
    expect(store.getSnapshot().schedulesAvailable).toBe(false);
  });

  it('skips the /api/schedules round trip entirely for an identity without the capability', async () => {
    const fetchMock = vi.fn((path: string) => Promise.resolve(
      path === '/api/sessions?view=board'
        ? jsonResponse({ sessions: [{ sessionId: 'h5-session', status: 'idle' }] })
        : authWallResponse(),
    ));
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store } = await freshStore();

    await bootstrap({ canReadSchedules: () => false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions?view=board', {
      headers: { accept: 'application/vnd.botmux.sessions-packed+json' },
    });
    expect(store.sessions.has('h5-session')).toBe(true);
    expect(store.getSnapshot().schedulesAvailable).toBe(false);
    expect(store.getSnapshot().schedulesReady).toBe(true);
  });

  it('still loads schedules and the effective timezone for an identity that has the capability', async () => {
    const fetchMock = vi.fn((path: string) => Promise.resolve(
      path === '/api/sessions?view=board'
        ? jsonResponse({ sessions: [{ sessionId: 'owner-session', status: 'idle' }] })
        : jsonResponse({ schedules: [{ id: 'sch-1', nextRunAt: '2026-01-01T00:00:00Z' }], timezone: 'Asia/Shanghai' }),
    ));
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store } = await freshStore();

    await bootstrap({ canReadSchedules: () => true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(store.sessions.has('owner-session')).toBe(true);
    expect(store.schedules.get('sch-1')).toMatchObject({ id: 'sch-1' });
    expect(store.getSnapshot().scheduleTimeZone).toBe('Asia/Shanghai');
    expect(store.getSnapshot().schedulesAvailable).toBe(true);
  });
});

// ─── `/events` 连接寿命：僵尸流看门狗 + 后台标签页挂起 ─────────────────────────
//
// 经中心化平台访问时浏览器↔平台是 HTTP/1.1，同一机器子域最多 6 条并发连接，每个
// 标签页常驻一条 `/events`：第 7 个页面会整页卡在浏览器的连接队列里。daemon 重启
// 又会让平台反代把旧页面的 `/events` 挂成僵尸（不报错、不重连、白占连接）。
describe('dashboard store bootstrap · /events connection lifetime', () => {
  const HEARTBEAT_MS = 15_000;

  const sessionFetches = (fetchMock: ReturnType<typeof vi.fn>): number => (
    fetchMock.mock.calls.filter(([path]) => path === '/api/sessions?view=board').length
  );

  function okFetch() {
    return vi.fn((path: string) => Promise.resolve(
      path === '/api/sessions?view=board'
        ? jsonResponse({ sessions: [] })
        : jsonResponse({ schedules: [] }),
    ));
  }

  /** dashboard 自己按 15s 节奏推心跳、链路实时转发：每帧到达间隔 = 服务端时间戳间隔。 */
  async function liveHeartbeats(source: FakeEventSource, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      source.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('replaces an OPEN stream that went silent after live heartbeats, re-syncing at once and ignoring the dead one', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store, SSE_STALE_MS } = await freshStore();

    await bootstrap();
    const zombie = FakeEventSource.instances[0];
    zombie.open();
    await liveHeartbeats(zombie, 2);

    // 上游没了，但连接还挂着：没有 error，也没有任何帧。
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS - HEARTBEAT_MS - 5_000);
    expect(zombie.closed).toBe(false);
    const fetchesBeforeReplace = sessionFetches(fetchMock);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(zombie.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(store.getSnapshot().online).toBe(false);
    // 不等新流 open 就补拉快照：僵尸期间漏掉的变化马上收敛。
    await vi.waitFor(() => expect(sessionFetches(fetchMock)).toBe(fetchesBeforeReplace + 1));

    const fresh = FakeEventSource.instances[1];
    expect(fresh.url).toBe('/events');
    fresh.open();
    expect(store.getSnapshot().online).toBe(true);

    // 被替换掉的旧流迟到的回调不能再改在线状态，也不能往 store 里写帧
    //（无论这一帧是直接落库，还是先进缓冲、等快照装好后回放）。
    zombie.fail();
    zombie.emit('session.spawned', { session: { sessionId: 'ghost', status: 'idle' } });
    await vi.advanceTimersByTimeAsync(100);
    expect(store.getSnapshot().online).toBe(true);
    expect(store.sessions.has('ghost')).toBe(false);
  });

  it('keeps a stream whose heartbeats keep arriving', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap } = await freshStore();

    await bootstrap();
    const live = FakeEventSource.instances[0];
    live.open();
    await liveHeartbeats(live, 12);

    expect(live.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('never arms the watchdog on a stream that has not delivered a single frame (buffering proxy)', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap } = await freshStore();

    await bootstrap();
    const buffered = FakeEventSource.instances[0];
    buffered.open();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(buffered.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('does not kill a healthy stream that a proxy flushes in batches', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap } = await freshStore();

    await bootstrap();
    const batched = FakeEventSource.instances[0];
    batched.open();
    // 反代每 60s 才放行一次，一次吐出攒下的 4 帧心跳：时间戳相差 15s，到达却在同一刻。
    for (let flush = 0; flush < 6; flush++) {
      await vi.advanceTimersByTimeAsync(60_000);
      const base = Date.now() - 60_000;
      for (let i = 1; i <= 4; i++) batched.emit('heartbeat', { ts: base + i * HEARTBEAT_MS, source: 'dashboard' });
    }

    expect(batched.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('does not treat a single heartbeat as proof that frames flow in real time', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap } = await freshStore();

    await bootstrap();
    const held = FakeEventSource.instances[0];
    held.open();
    // 反代先放出一帧，之后又把流压住：只凭一帧看不出链路是不是逐帧实时转发。
    held.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(held.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('judges realtime delivery by the dashboard\'s own heartbeat, not the daemon heartbeats relayed alongside it', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap, SSE_STALE_MS } = await freshStore();

    await bootstrap();
    const stream = FakeEventSource.instances[0];
    stream.open();
    // 多 bot 机器：每个 daemon 的心跳也经 aggregator 转发，几条挤在同一刻到达。
    for (let round = 0; round < 3; round++) {
      stream.emit('heartbeat', { ts: Date.now(), source: 'dashboard' });
      for (let bot = 0; bot < 3; bot++) stream.emit('heartbeat', { ts: Date.now() + bot });
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    }
    // 链路一直是实时的；之后上游没了，这条流仍得被看门狗换掉。
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + 10_000);

    expect(stream.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('makes every replacement stream prove itself instead of inheriting the old stream\'s verdict', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap, SSE_STALE_MS } = await freshStore();

    await bootstrap();
    const zombie = FakeEventSource.instances[0];
    zombie.open();
    await liveHeartbeats(zombie, 2);
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + 10_000);
    expect(zombie.closed).toBe(true);

    // 新连接 open 了但正文被缓冲：还没证明自己是实时的，不能套用上一条的结论把它反复关掉。
    const buffered = FakeEventSource.instances[1];
    buffered.open();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(buffered.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(2);

    // 它一旦自己证明了实时、随后又断流，照样归看门狗管。
    await liveHeartbeats(buffered, 2);
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + 10_000);
    expect(buffered.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it('makes a native EventSource retry prove itself again on the same object', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap, SSE_STALE_MS } = await freshStore();

    await bootstrap();
    const stream = FakeEventSource.instances[0];
    stream.open();
    await liveHeartbeats(stream, 2);
    // 断线后 EventSource 自己重连成功（同一个对象再次 open），新响应的正文被缓冲着。
    stream.fail();
    stream.open();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(stream.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);

    // 新响应自己证明了实时、随后断流：照样归看门狗管。
    await liveHeartbeats(stream, 2);
    await vi.advanceTimersByTimeAsync(SSE_STALE_MS + 10_000);
    expect(stream.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('leaves a CONNECTING stream to EventSource\'s own retry', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap } = await freshStore();

    await bootstrap();
    const retrying = FakeEventSource.instances[0];
    retrying.open();
    await liveHeartbeats(retrying, 2);
    retrying.fail();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(retrying.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('closes /events once the tab stays hidden, then reconnects and re-syncs at once on return', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, SSE_HIDDEN_SUSPEND_MS } = await freshStore();

    await bootstrap();
    const first = FakeEventSource.instances[0];
    first.open();

    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS - 1_000);
    expect(first.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.closed).toBe(true);

    // 挂起期间不重连，看门狗也不会把它拉起来。
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(FakeEventSource.instances).toHaveLength(1);

    const fetchesBeforeReturn = sessionFetches(fetchMock);
    doc.setHidden(false);
    expect(FakeEventSource.instances).toHaveLength(2);
    // 快照不等新流 open：缓冲型反代可能一直压着 open，挂起期间的变化得马上补拉。
    await vi.waitFor(() => expect(sessionFetches(fetchMock)).toBe(fetchesBeforeReturn + 1));
  });

  it('relays bots.changed after a reconnect only when the roster digest actually moved', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap, store, SSE_HIDDEN_SUSPEND_MS } = await freshStore();
    const botsChanged = vi.fn();
    store.onBotsChanged(botsChanged);

    const suspendAndReturn = async (): Promise<FakeEventSource> => {
      doc.setHidden(true);
      await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS);
      doc.setHidden(false);
      const next = FakeEventSource.instances.at(-1)!;
      next.open();
      await vi.advanceTimersByTimeAsync(0);
      return next;
    };

    await bootstrap();
    const first = FakeEventSource.instances[0];
    first.open();
    first.emit('bots.roster', { digest: 'roster-a', phase: 'connect' });
    await vi.advanceTimersByTimeAsync(0);
    // 首连只是记下摘要，不是「漏了变更」。
    expect(botsChanged).not.toHaveBeenCalled();

    // 名册没变：切后台再回来不补发——否则 Bot 配置页重拉会卸掉编辑器、丢未保存草稿。
    (await suspendAndReturn()).emit('bots.roster', { digest: 'roster-a', phase: 'connect' });
    await vi.advanceTimersByTimeAsync(0);
    expect(botsChanged).not.toHaveBeenCalled();

    // 挂起期间名册变了：补发一次。
    const third = await suspendAndReturn();
    third.emit('bots.roster', { digest: 'roster-b', phase: 'connect' });
    await vi.advanceTimersByTimeAsync(0);
    expect(botsChanged).toHaveBeenCalledTimes(1);

    // 实时收到的 bots.changed 也会更新已知摘要，下次重连不重复补发。
    third.emit('bots.changed', { signature: 'x', digest: 'roster-c' });
    await vi.advanceTimersByTimeAsync(0);
    expect(botsChanged).toHaveBeenCalledTimes(2);
    const fourth = await suspendAndReturn();
    fourth.emit('bots.roster', { digest: 'roster-c', phase: 'connect' });
    await vi.advanceTimersByTimeAsync(0);
    expect(botsChanged).toHaveBeenCalledTimes(2);

    // 连接期间 daemon 原地重启（签名没变、代次变了）：live 摘要只同步基线、不触发刷新，
    // 之后挂起再恢复也不会拿着过期基线白白补发。
    fourth.emit('bots.roster', { digest: 'roster-d', phase: 'live' });
    await vi.advanceTimersByTimeAsync(0);
    expect(botsChanged).toHaveBeenCalledTimes(2);
    (await suspendAndReturn()).emit('bots.roster', { digest: 'roster-d', phase: 'connect' });
    await vi.advanceTimersByTimeAsync(0);
    expect(botsChanged).toHaveBeenCalledTimes(2);
  });

  it('relays bots.changed on recovery when the first roster digest never arrived before the stream closed', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap, store, SSE_HIDDEN_SUSPEND_MS } = await freshStore();
    const botsChanged = vi.fn();
    store.onBotsChanged(botsChanged);

    await bootstrap();
    FakeEventSource.instances[0].open();
    // 首份摘要被缓冲着没到，标签页就进了后台：断开前手里没有基线。
    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS);
    doc.setHidden(false);
    const recovered = FakeEventSource.instances[1];
    recovered.open();
    recovered.emit('bots.roster', { digest: 'roster-a', phase: 'connect' });
    await vi.advanceTimersByTimeAsync(0);

    // 不知道挂起期间名册变没变，只能当它变了。
    expect(botsChanged).toHaveBeenCalledTimes(1);
  });

  it('treats a native EventSource retry as recovery for the roster baseline', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap, store } = await freshStore();
    const botsChanged = vi.fn();
    store.onBotsChanged(botsChanged);

    await bootstrap();
    const stream = FakeEventSource.instances[0];
    stream.open();
    // 首份摘要没赶在断线前到达；EventSource 自己重连上之后才收到。
    stream.fail();
    stream.open();
    stream.emit('bots.roster', { digest: 'roster-a', phase: 'connect' });
    await vi.advanceTimersByTimeAsync(0);

    expect(botsChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps the stream across short trips to the background, restarting the countdown each time', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('fetch', okFetch());
    const { bootstrap, SSE_HIDDEN_SUSPEND_MS } = await freshStore();

    await bootstrap();
    const stream = FakeEventSource.instances[0];
    stream.open();
    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS / 2);
    doc.setHidden(false);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS / 4);
    // 第二次进后台要重新计满整段：上一次的倒计时不能接着走完。
    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS / 2);
    expect(stream.closed).toBe(false);
    doc.setHidden(false);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS * 2);

    expect(stream.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('starts the suspend countdown for a tab that was opened in the background', async () => {
    const doc = new FakeDocument();
    doc.hidden = true;
    vi.stubGlobal('document', doc);
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store, SSE_HIDDEN_SUSPEND_MS } = await freshStore();

    await bootstrap();
    // 后台打开也照常装好首份快照，只是不长期占着连接。
    expect(sessionFetches(fetchMock)).toBe(1);
    expect(store.getSnapshot().bootstrapped).toBe(true);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS);

    expect(FakeEventSource.instances[0].closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});

describe('closed session history loading', () => {
  it('fetches only the board snapshot at startup and includes pagination metadata', async () => {
    const fetchMock = vi.fn((path: string) => Promise.resolve(jsonResponse(
      path === '/api/sessions?view=board'
        ? { sessions: [{ sessionId: 'live', status: 'idle' }], closedCursor: 'next', closedTotal: 2000 }
        : { schedules: [] },
    )));
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store } = await freshStore();
    await bootstrap();
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(['/api/sessions?view=board', '/api/schedules']);
    expect(store.getSnapshot()).toMatchObject({ closedCursor: 'next', closedTotal: 2000 });
  });

  it('coalesces page clicks and replays updates for historical rows without overwriting live rows', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([{ sessionId: 'live', status: 'working' }], [], undefined, { closedCursor: 'next' });
    const response = deferred<Response>();
    const fetchMock = vi.fn(() => response.promise);
    vi.stubGlobal('fetch', fetchMock);
    const load = store.loadMoreClosedSessions();
    const same = store.loadMoreClosedSessions();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    store.applySse('session.update', { sessionId: 'old', patch: { status: 'working', title: 'resumed' } });
    response.resolve(jsonResponse({ sessions: [
      { sessionId: 'old', status: 'closed', title: 'stale' },
      { sessionId: 'live', status: 'closed' },
    ], closedCursor: null }));
    await Promise.all([load, same]);
    expect(store.sessions.get('old')).toMatchObject({ status: 'working', title: 'resumed' });
    expect(store.sessions.get('live')?.status).toBe('working');
    expect(store.getSnapshot().closedCursor).toBeNull();
    await store.loadMoreClosedSessions();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('discards an old page after snapshot reconciliation and retries the click once against the new snapshot', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([], [], undefined, { closedCursor: 'old-cursor' });
    const response = deferred<Response>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(jsonResponse({ sessions: [{ sessionId: 'fresh', status: 'closed' }], closedCursor: 'after-fresh' }));
    vi.stubGlobal('fetch', fetchMock);
    const load = store.loadMoreClosedSessions();
    store.replaceSnapshot([{ sessionId: 'new', status: 'idle' }], [], undefined, { closedCursor: 'new-cursor' });
    response.resolve(jsonResponse({ sessions: [{ sessionId: 'stale', status: 'closed' }], closedCursor: null }));
    await load;
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/sessions?view=closed&cursor=old-cursor',
      '/api/sessions?view=closed&cursor=new-cursor',
    ]);
    expect([...store.sessions.keys()]).toEqual(['new', 'fresh']);
    expect(store.getSnapshot().closedCursor).toBe('after-fresh');
  });

  it('gives up after one stale retry instead of looping while snapshots keep changing', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([], [], undefined, { closedCursor: 'c0' });
    const pending = [deferred<Response>(), deferred<Response>()];
    const fetchMock = vi.fn().mockReturnValueOnce(pending[0].promise).mockReturnValueOnce(pending[1].promise);
    vi.stubGlobal('fetch', fetchMock);
    const load = store.loadMoreClosedSessions();
    store.replaceSnapshot([], [], undefined, { closedCursor: 'c1' });
    pending[0].resolve(jsonResponse({ sessions: [{ sessionId: 'a', status: 'closed' }], closedCursor: null }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    store.replaceSnapshot([], [], undefined, { closedCursor: 'c2' });
    pending[1].resolve(jsonResponse({ sessions: [{ sessionId: 'b', status: 'closed' }], closedCursor: null }));
    await load;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(store.sessions.size).toBe(0);
    expect(store.getSnapshot().closedCursor).toBe('c2');
  });

  it('keeps already-loaded closed history across a paginated reconcile, letting snapshot rows win', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([{ sessionId: 'live', status: 'working' }], [], undefined, { closedCursor: 'c1', closedTotal: 3 });
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({
      sessions: [{ sessionId: 'old-a', status: 'closed' }, { sessionId: 'old-b', status: 'closed', title: 'before' }],
      closedCursor: null,
    }));
    vi.stubGlobal('fetch', fetchMock);
    await store.loadMoreClosedSessions();
    // Reconnect: 'old-b' was revived meanwhile (snapshot row wins); 'live' has closed and fell off the first page.
    store.replaceSnapshot([{ sessionId: 'old-b', status: 'idle', title: 'after' }], [], undefined, { closedCursor: 'c1', closedTotal: 4 });
    expect(store.sessions.get('old-a')?.status).toBe('closed');
    expect(store.sessions.get('old-b')).toMatchObject({ status: 'idle', title: 'after' });
    expect(store.sessions.has('live')).toBe(false);
    expect(store.getSnapshot()).toMatchObject({ closedCursor: 'c1', closedTotal: 4 });
    // A legacy full snapshot (no pagination fields) is complete: nothing is carried over.
    store.replaceSnapshot([{ sessionId: 'only', status: 'idle' }], []);
    expect([...store.sessions.keys()]).toEqual(['only']);
  });

  it('keeps paging past pages whose rows are all loaded already, so a click always shows something new', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([{ sessionId: 'dup-1', status: 'closed' }, { sessionId: 'dup-2', status: 'closed' }], [], undefined, { closedCursor: 'p1' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ sessions: [{ sessionId: 'dup-1', status: 'closed' }], closedCursor: 'p2' }))
      .mockResolvedValueOnce(jsonResponse({ sessions: [{ sessionId: 'dup-2', status: 'closed' }], closedCursor: 'p3' }))
      .mockResolvedValueOnce(jsonResponse({ sessions: [{ sessionId: 'new-3', status: 'closed' }], closedCursor: 'p4' }));
    vi.stubGlobal('fetch', fetchMock);
    await store.loadMoreClosedSessions();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(store.sessions.has('new-3')).toBe(true);
    expect(store.getSnapshot().closedCursor).toBe('p4');
  });

  it('does not refetch a deep link the store already holds', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([{ sessionId: 'held', status: 'closed' }], []);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await store.ensureSession('held');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows the same deep link to reload in a new snapshot while its old request is pending', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([], []);
    const old = deferred<Response>();
    const fresh = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    vi.stubGlobal('fetch', fetchMock);
    const first = store.ensureSession('deep');
    store.replaceSnapshot([], []);
    const second = store.ensureSession('deep');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fresh.resolve(jsonResponse({ sessions: [{ sessionId: 'deep', status: 'working' }] }));
    await second;
    old.resolve(jsonResponse({ sessions: [{ sessionId: 'deep', status: 'closed' }] }));
    await first;
    expect(store.sessions.get('deep')?.status).toBe('working');
  });

  it('refreshes a previously loaded archive row’s snapshot marker without replacing newer session data', async () => {
    const { store } = await freshStore();
    const latest = { sessionId: 'archived', status: 'closed', title: 'Live update' };
    store.replaceSessionsSnapshot([latest], { closedCursor: 'older' });
    const archive = { ...latest, title: 'Older title' };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ sessions: [{ ...archive, snapshotStale: true }] }))
      .mockResolvedValueOnce(jsonResponse({ sessions: [archive] })));
    await store.searchClosedSessions('first query');
    expect(store.sessions.get(latest.sessionId)).toMatchObject({ title: 'Live update', snapshotStale: true });
    await store.searchClosedSessions('second query');
    expect(store.sessions.get(latest.sessionId)?.title).toBe('Live update');
    expect(store.sessions.get(latest.sessionId)?.snapshotStale).toBeUndefined();
  });

  it('keeps the newer freshness marker when an older concurrent page response resolves late (stale late)', async () => {
    const { store } = await freshStore();
    store.replaceSessionsSnapshot(
      [{ sessionId: 'race-stale-late', status: 'closed', title: 'Base' }],
      { closedCursor: 'race-cursor-1' },
    );
    const oldStale = deferred<Response>();
    const newFresh = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn()
      .mockReturnValueOnce(oldStale.promise)
      .mockReturnValueOnce(newFresh.promise));
    // Request A starts first (older observation) but is delayed; B starts
    // second (newer observation) and resolves first.
    const older = store.searchClosedSessions('race stale late old query');
    const newer = store.searchClosedSessions('race stale late new query');
    newFresh.resolve(jsonResponse({
      sessions: [{ sessionId: 'race-stale-late', status: 'closed', title: 'Base' }],
    }));
    await newer;
    expect(store.sessions.get('race-stale-late')?.snapshotStale).toBeUndefined();
    oldStale.resolve(jsonResponse({
      sessions: [{ sessionId: 'race-stale-late', status: 'closed', title: 'Base', snapshotStale: true }],
    }));
    await older;
    // The older response must not overwrite the newer fresh observation.
    expect(store.sessions.get('race-stale-late')?.snapshotStale).toBeUndefined();
  });

  it('keeps the newer stale marker when an older concurrent page response resolves late (fresh late)', async () => {
    const { store } = await freshStore();
    store.replaceSessionsSnapshot(
      [{ sessionId: 'race-fresh-late', status: 'closed', title: 'Base' }],
      { closedCursor: 'race-cursor-2' },
    );
    const oldFresh = deferred<Response>();
    const newStale = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn()
      .mockReturnValueOnce(oldFresh.promise)
      .mockReturnValueOnce(newStale.promise));
    const older = store.searchClosedSessions('race fresh late old query');
    const newer = store.searchClosedSessions('race fresh late new query');
    newStale.resolve(jsonResponse({
      sessions: [{ sessionId: 'race-fresh-late', status: 'closed', title: 'Base', snapshotStale: true }],
    }));
    await newer;
    expect(store.sessions.get('race-fresh-late')?.snapshotStale).toBe(true);
    oldFresh.resolve(jsonResponse({
      sessions: [{ sessionId: 'race-fresh-late', status: 'closed', title: 'Base' }],
    }));
    await older;
    // The older fresh response must not clear the newer stale warning.
    expect(store.sessions.get('race-fresh-late')?.snapshotStale).toBe(true);
  });

  it('keeps the cursor on failure so retry fetches the same bounded page', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([], [], undefined, { closedCursor: 'retry-cursor' });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ sessions: [{ sessionId: 'old', status: 'closed' }], closedCursor: null }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(store.loadMoreClosedSessions()).rejects.toThrow();
    expect(store.getSnapshot().closedCursor).toBe('retry-cursor');
    await store.loadMoreClosedSessions();
    expect(fetchMock.mock.calls[0]).toEqual(fetchMock.mock.calls[1]);
    expect(store.sessions.has('old')).toBe(true);
  });

  it('loads deep-linked archive rows individually and rejects failed snapshots', async () => {
    const { store, bootstrap } = await freshStore();
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ sessions: [{ sessionId: 'deep', status: 'closed' }] }))
      .mockResolvedValueOnce(new Response('{"error":"unavailable"}', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await store.ensureSession('deep');
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions?view=single&sessionId=deep');
    expect(store.sessions.has('deep')).toBe(true);
    await expect(bootstrap({ canReadSchedules: () => false })).rejects.toThrow('session_snapshot_unavailable');
    expect(store.sessions.has('deep')).toBe(true);
  });
});

describe('closed session keyword search', () => {
  it('asks the server over the whole archive and merges matches without touching live rows or the page cursor', async () => {
    const { store } = await freshStore();
    store.replaceSnapshot([{ sessionId: 'live', status: 'working', title: 'needle live' }], [], undefined, { closedCursor: 'board-cursor', closedTotal: 900 });
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({
      sessions: [{ sessionId: 'old-needle', status: 'closed', title: 'needle archive' }, { sessionId: 'live', status: 'closed' }],
      closedCursor: 'search-cursor',
      closedTotal: 2,
    }));
    vi.stubGlobal('fetch', fetchMock);
    await store.searchClosedSessions('  needle   archive ');
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions?view=closed&q=needle%20archive', {
      headers: { accept: 'application/vnd.botmux.sessions-packed+json' },
    });
    expect(store.sessions.get('old-needle')?.title).toBe('needle archive');
    expect(store.sessions.get('live')?.status).toBe('working');
    expect(store.getSnapshot()).toMatchObject({ closedCursor: 'board-cursor', closedTotal: 900 });
  });

  it('skips the request for a blank query or when every closed row is already loaded', async () => {
    const { store } = await freshStore();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    store.replaceSnapshot([], [], undefined, { closedCursor: 'more', closedTotal: 80 });
    await store.searchClosedSessions(' \t ');
    store.replaceSnapshot([], [], undefined, { closedCursor: null, closedTotal: 30 });
    await store.searchClosedSessions('needle');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends only queries the server accepts, however the text was typed or pasted', async () => {
    const { store } = await freshStore();
    const { selectSessionPage } = await import('../src/dashboard/session-pagination.js');
    store.replaceSnapshot([], [], undefined, { closedCursor: 'more', closedTotal: 80 });
    const fetchMock = vi.fn(async () => jsonResponse({ sessions: [], closedCursor: null }));
    vi.stubGlobal('fetch', fetchMock);
    await store.searchClosedSessions(`line one\nline two\u0000${'x'.repeat(500)}`);
    const sent = new URL(String(fetchMock.mock.calls[0][0]), 'http://dashboard.test');
    expect(() => selectSessionPage([], sent.searchParams)).not.toThrow();
    expect(sent.searchParams.get('q')).toMatch(/^line one line two x+$/);
  });
});

describe('closed history survives the reconciles a normal visit triggers', () => {
  // 2029 closed + 69 open, served by the real pagination function.
  const rows = Array.from({ length: 2098 }, (_, index) => ({
    sessionId: `s-${String(index).padStart(4, '0')}`,
    status: index < 69 ? 'idle' : 'closed',
    lastMessageAt: 1_700_000_000_000 + index * 1000,
  }));

  async function serverFetch() {
    const { selectSessionPage } = await import('../src/dashboard/session-pagination.js');
    return vi.fn((path: string) => {
      const url = new URL(path, 'http://dashboard.test');
      return Promise.resolve(jsonResponse(
        url.pathname === '/api/sessions' ? selectSessionPage(rows, url.searchParams) : { schedules: [] },
      ));
    });
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('a click that races the first-open reconcile still loads a page', async () => {
    vi.stubGlobal('fetch', await serverFetch());
    const { bootstrap, store } = await freshStore();
    await bootstrap({ canReadSchedules: () => false });
    expect(store.sessions.size).toBe(119);
    FakeEventSource.instances[0].open();
    await store.loadMoreClosedSessions();
    await vi.advanceTimersByTimeAsync(10);
    expect(store.sessions.size).toBe(169);
  });

  it('loaded pages stay after a minute in the background', async () => {
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    const fetchMock = await serverFetch();
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store, SSE_HIDDEN_SUSPEND_MS } = await freshStore();
    await bootstrap({ canReadSchedules: () => false });
    FakeEventSource.instances[0].open();
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => path === '/api/sessions?view=board')).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(10);
    await store.loadMoreClosedSessions();
    await store.loadMoreClosedSessions();
    expect(store.sessions.size).toBe(219);

    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(SSE_HIDDEN_SUSPEND_MS + 1_000);
    doc.setHidden(false);
    FakeEventSource.instances.at(-1)!.open();
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => path === '/api/sessions?view=board')).toHaveLength(3));
    await vi.advanceTimersByTimeAsync(10);
    expect(store.sessions.size).toBe(219);
    // The next click continues past what is already on screen instead of re-adding it.
    await store.loadMoreClosedSessions();
    expect(store.sessions.size).toBe(269);
  });
});

describe('content search request ownership', () => {
  it('keeps the newest same-query result and separates an unavailable result in the other surface', async () => {
    const { Store, contentSearchForQuery } = await freshStore();
    const requests: Array<{ path: string; reply: ReturnType<typeof deferred<Response>> }> = [];
    const searchStore = new Store(path => {
      const reply = deferred<Response>();
      requests.push({ path, reply });
      return reply.promise;
    });
    const first = searchStore.searchContent('deploy', 'workbench');
    const middle = searchStore.searchContent('build', 'workbench');
    const newest = searchStore.searchContent('deploy', 'workbench');
    const other = searchStore.searchContent('deploy', 'command-palette');
    expect(requests.map(({ path }) => new URL(path, 'http://localhost').searchParams.get('q')))
      .toEqual(['deploy', 'build', 'deploy', 'deploy']);
    const inFlight = searchStore.getSnapshot().contentSearch;
    const result = { sessionId: 'newest', snippet: 'deployed yesterday', time: null };
    requests[2].reply.resolve(jsonResponse({ contentSearch: 'ok', contentMatches: [result], sessions: [] }));
    await newest;
    requests[3].reply.resolve(new Response(null, { status: 503 }));
    await other;
    requests[1].reply.resolve(jsonResponse({ contentSearch: 'unavailable', sessions: [] }));
    requests[0].reply.resolve(new Response(null, { status: 503 }));
    await Promise.all([first, middle]);

    const final = searchStore.getSnapshot().contentSearch;
    expect(contentSearchForQuery(inFlight, 'deploy', 'workbench')?.status).toBe('loading');
    expect(contentSearchForQuery(final, 'deploy', 'workbench')?.matches.get('newest')).toEqual({
      snippet: result.snippet, time: null, rank: 0,
    });
    expect(contentSearchForQuery(final, 'build', 'workbench')).toBeUndefined();
    expect(contentSearchForQuery(final, 'deploy', 'command-palette')?.status).toBe('unavailable');
    expect(requests).toHaveLength(4);
  });
});

describe('packed snapshots and on-demand exchange previews', () => {
  it('decodes the negotiated bootstrap representation before installing rows', async () => {
    const packed = packSessionRows([{ sessionId: 'packed', status: 'idle', workspace: { rootPath: '/workspace/demo' } }]);
    const fetchMock = vi.fn((path: string, _init?: RequestInit) => Promise.resolve(jsonResponse(
      path === '/api/sessions?view=board'
        ? { ...packed, closedCursor: null, closedTotal: 0 }
        : { schedules: [] },
    )));
    vi.stubGlobal('fetch', fetchMock);
    const { bootstrap, store } = await freshStore();
    await bootstrap();
    expect(store.sessions.get('packed')).toMatchObject({ sessionId: 'packed', workspace: { rootPath: '/workspace/demo' } });
    expect(fetchMock.mock.calls[0]?.[1]).toEqual({ headers: { accept: 'application/vnd.botmux.sessions-packed+json' } });
  });

  it('deduplicates preview reads and merges only preview fields from the full single row', async () => {
    const reply = deferred<Response>();
    const request = vi.fn(() => reply.promise);
    const { Store } = await freshStore();
    const previewStore = new Store(request);
    previewStore.replaceSessionsSnapshot([{ sessionId: 's1', title: 'current', status: 'idle', previewUserAt: 10, previewBotAt: 11, previewBotState: 'replied' }], { closedCursor: null });
    const left = previewStore.ensureSessionPreview('s1');
    const right = previewStore.ensureSessionPreview('s1');
    expect(request).toHaveBeenCalledTimes(1);
    reply.resolve(jsonResponse({ sessions: [{
      sessionId: 's1', title: 'stale-detail-title', status: 'working',
      previewUserText: 'short user', previewUserFullText: 'full user',
      previewBotText: 'short bot', previewBotFullText: 'full bot',
    }] }));
    await Promise.all([left, right]);
    expect(previewStore.sessions.get('s1')).toMatchObject({
      title: 'current', status: 'idle', previewUserFullText: 'full user', previewBotFullText: 'full bot',
    });
    await previewStore.ensureSessionPreview('s1');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('hydrates provider rows that carry preview markers without Lark timestamps', async () => {
    const projected = projectSessionRowsForList([{ sessionId: 'wecom-1', provider: 'wecom', status: 'idle',
      previewUserText: 'provider user', previewBotText: 'provider bot' }], 'board');
    expect(projected[0]).toMatchObject({ previewUserAvailable: true, previewBotAvailable: true });
    const request = vi.fn(async () => jsonResponse({ sessions: [{ sessionId: 'wecom-1', provider: 'wecom',
      previewUserText: 'provider user', previewUserFullText: 'provider full user',
      previewBotText: 'provider bot', previewBotFullText: 'provider full bot' }] }));
    const { Store } = await freshStore();
    const previewStore = new Store(request);
    previewStore.replaceSessionsSnapshot(projected, { closedCursor: null });
    await previewStore.ensureSessionPreview('wecom-1');
    expect(request).toHaveBeenCalledTimes(1);
    expect(previewStore.sessions.get('wecom-1')).toMatchObject({
      previewUserFullText: 'provider full user', previewBotFullText: 'provider full bot',
    });
  });

  it('does not let a delayed preview response overwrite a newer same-timestamp SSE preview', async () => {
    const reply = deferred<Response>();
    const { Store } = await freshStore();
    const previewStore = new Store(() => reply.promise);
    previewStore.replaceSessionsSnapshot([{ sessionId: 's1', status: 'working', previewUserAt: 10 }], { closedCursor: null });
    const read = previewStore.ensureSessionPreview('s1');
    previewStore.applySse('session.update', { sessionId: 's1', patch: { previewUserText: 'newest', previewUserFullText: 'newest full' } });
    reply.resolve(jsonResponse({ sessions: [{ sessionId: 's1', previewUserAt: 10, previewUserText: 'old', previewUserFullText: 'old full' }] }));
    await read;
    expect(previewStore.sessions.get('s1')).toMatchObject({ previewUserAt: 10, previewUserText: 'newest', previewUserFullText: 'newest full' });
  });

  it('does not let a delayed preview response resurrect an explicitly cleared SSE preview', async () => {
    const reply = deferred<Response>();
    const { Store } = await freshStore();
    const previewStore = new Store(() => reply.promise);
    previewStore.replaceSessionsSnapshot([{ sessionId: 's1', status: 'working', previewUserAt: 10 }], { closedCursor: null });
    const read = previewStore.ensureSessionPreview('s1');
    previewStore.applySse('session.update', { sessionId: 's1', patch: { previewUserText: null, previewUserFullText: null } });
    reply.resolve(jsonResponse({ sessions: [{ sessionId: 's1', previewUserAt: 10, previewUserText: 'old', previewUserFullText: 'old full' }] }));
    await read;
    expect(previewStore.sessions.get('s1')).toMatchObject({ previewUserText: null, previewUserFullText: null });
  });

  it('does not reuse an old-generation in-flight preview read across a same-signature snapshot replacement', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const pending = [first, second];
    const request = vi.fn(() => pending.shift()!.promise);
    const { Store } = await freshStore();
    const previewStore = new Store(request);
    const row = { sessionId: 's1', status: 'working', previewUserAt: 10 };
    previewStore.replaceSessionsSnapshot([row], { closedCursor: null });

    const read1 = previewStore.ensureSessionPreview('s1');
    expect(request).toHaveBeenCalledTimes(1);

    // Authoritative snapshot replacement advances the generation and clears
    // hydration/observations; the new row keeps the same preview signature.
    previewStore.replaceSessionsSnapshot([{ ...row }], { closedCursor: null });
    const read2 = previewStore.ensureSessionPreview('s1');
    expect(request).toHaveBeenCalledTimes(2);

    // The stale-generation response is dropped and must not hydrate the row.
    first.resolve(jsonResponse({ sessions: [{ sessionId: 's1', previewUserText: 'old', previewUserFullText: 'old full' }] }));
    await read1;
    const staleRow = previewStore.sessions.get('s1')!;
    expect(staleRow).not.toHaveProperty('previewUserText');
    expect(staleRow.previewUserFullText).toBeUndefined();

    // The current-generation read supplies the preview.
    second.resolve(jsonResponse({ sessions: [{ sessionId: 's1', previewUserText: 'new', previewUserFullText: 'new full' }] }));
    await read2;
    expect(previewStore.sessions.get('s1')).toMatchObject({ previewUserFullText: 'new full' });
  });
});
