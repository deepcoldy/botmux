// POST /api/sessions/:sessionId/suspend 的排队半边：会话正在产出回复时不杀
// worker（那会把这一轮丢掉），改为记 pendingSuspendReason 并回 reason:'deferred'，
// 由 worker-pool 的 runPendingSuspendIfSettled 在 idle/limited 边沿兑现。
// 兑现半边见 deferred-suspend.test.ts。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as idleSweeper from '../src/core/idle-worker-sweeper.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';

let handle: IpcServerHandle | null = null;
const HOST_SECRET = 'idle-suspend-test-secret';

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  setLarkAppId('');
  workerPool.setActiveSessionsRegistry(undefined);
  vi.restoreAllMocks();
});

async function postSuspend(sessionId: string, signed = false): Promise<Response> {
  handle ??= await startIpcServer({ port: 0, host: '127.0.0.1' });
  const path = `/api/sessions/${sessionId}/suspend`;
  const headers = { 'content-type': 'application/json' };
  return fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST',
    headers: signed
      ? daemonIpcAuthHeaders({ secret: HOST_SECRET, port: handle.port, method: 'POST', path, headers })
      : headers,
    body: '{}',
  });
}

function activeSession(over: Record<string, unknown> = {}) {
  const old = Date.now() - 60_000;
  const base = {
    session: {
      sessionId: 's-susp',
      status: 'active',
      cliId: 'traex',
      lastMessageAt: new Date(old).toISOString(),
    },
    initConfig: { backendType: 'tmux', cliId: 'traex' },
    worker: { killed: false, pid: 4242 },
    workerReady: true,
    lastScreenStatus: 'idle',
    larkAppId: 'cli_test',
    spawnedAt: old,
    lastMessageAt: old,
  } as any;
  return {
    ...base,
    ...over,
    session: { ...base.session, ...((over.session as object | undefined) ?? {}) },
    initConfig: { ...base.initConfig, ...((over.initConfig as object | undefined) ?? {}) },
    worker: over.worker === null
      ? null
      : { ...base.worker, ...((over.worker as object | undefined) ?? {}) },
  } as any;
}

describe('POST /api/sessions/:sessionId/suspend — 延迟挂起', () => {
  it('clears the bulk prompt-injection resume obligation on the idempotent no-worker branch', async () => {
    const ds = activeSession({ worker: null });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const clearSpy = vi.spyOn(workerPool, 'clearPromptInjectionResumeForExternalSuspend').mockReturnValue(true);

    const res = await postSuspend('s-susp');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, suspended: false, reason: 'no_live_worker' });
    expect(clearSpy).toHaveBeenCalledWith('s-susp');
  });

  it('returns 503 when the no-worker resume clear cannot be written', async () => {
    const ds = activeSession({ worker: null });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    vi.spyOn(workerPool, 'clearPromptInjectionResumeForExternalSuspend').mockReturnValue(false);

    const res = await postSuspend('s-susp');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: 'suspend_state_write_failed' });
  });

  it.each(['working', 'analyzing'])('queues instead of killing while %s', async (status) => {
    const ds = activeSession({ lastScreenStatus: status });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync');

    const res = await postSuspend('s-susp');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true, sessionId: 's-susp', suspended: false, reason: 'deferred', waitingFor: ['turn'],
    });
    // 关键回归：正在产出的那一轮回复不能被切断。
    expect(suspendSpy).not.toHaveBeenCalled();
    expect(ds.pendingSuspendReason).toBe('manual_suspend');
  });

  it.each(['idle', 'limited'])('suspends immediately when already settled (%s)', async (status) => {
    const ds = activeSession({ lastScreenStatus: status });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);

    const res = await postSuspend('s-susp');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessionId: 's-susp', suspended: true });
    expect(suspendSpy).toHaveBeenCalledWith(ds, 'manual_suspend');
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  // 状态未知（worker 还没报过 screen_update）不属于 working/analyzing，走原有立即挂起路径。
  it('does not queue when the screen status is unknown', async () => {
    const ds = activeSession({ lastScreenStatus: undefined });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);

    const res = await postSuspend('s-susp');

    expect((await res.json()).suspended).toBe(true);
    expect(suspendSpy).toHaveBeenCalled();
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  it('queues while the CLI of an idle session has not taken the message that woke it', async () => {
    const ds = activeSession({ lastScreenStatus: 'idle' });
    workerPool.recordWorkerCliInputBacklog(ds.worker, { pending: true, writingTurnId: 'om_wake' });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync');

    const res = await postSuspend('s-susp');

    expect(await res.json()).toEqual({
      ok: true, sessionId: 's-susp', suspended: false, reason: 'deferred', waitingFor: ['input'],
    });
    expect(suspendSpy).not.toHaveBeenCalled();
    expect(ds.pendingSuspendReason).toBe('manual_suspend');
  });

  // 屏幕已空闲，但上一轮的回复还在写飞书：立即挂起会让这次投递在归属核对处放弃。
  // 和排队兜现、自动回收用同一套等待，并把等待上限告诉调用方。
  it('queues while the reply to the last turn is still being delivered', async () => {
    const ds = activeSession({ lastScreenStatus: 'idle' });
    const finishDelivery = beginFinalOutputDelivery(ds, 'om_answered');
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync');

    const body = await (await postSuspend('s-susp')).json();

    expect(body).toEqual({
      ok: true, sessionId: 's-susp', suspended: false, reason: 'deferred',
      waitingFor: ['reply'], replyHoldUntil: expect.any(Number),
    });
    expect(body.replyHoldUntil).toBeGreaterThan(Date.now());
    expect(suspendSpy).not.toHaveBeenCalled();
    expect(ds.pendingSuspendReason).toBe('manual_suspend');
    // 收尾：这里的 worker 是假的，不走兑现。
    ds.pendingSuspendReason = undefined;
    finishDelivery();
  });

  // 幂等分支必须排在排队检查之前：worker 早就没了要如实回 no_live_worker，
  // 不能被误报成 deferred（否则 CLI 的排队计数——决策 2 的安全阀——会虚高）。
  it('reports no_live_worker instead of deferred when the worker is already gone', async () => {
    const ds = activeSession({ lastScreenStatus: 'working', worker: null });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    vi.spyOn(workerPool, 'clearPromptInjectionResumeForExternalSuspend').mockReturnValue(true);

    const res = await postSuspend('s-susp');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true, sessionId: 's-susp', suspended: false, reason: 'no_live_worker',
    });
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  // 不可挂起的 backend 现在（busy 时）就是 409：suspendWorker 会拒。排队不能把它
  // 变成一个「200 deferred，然后到点静默失败」的谎——守卫必须排在排队检查之前。
  it('keeps the backend_not_suspendable guard ahead of queueing', async () => {
    const ds = activeSession({ lastScreenStatus: 'working', initConfig: { backendType: 'pty' } });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);

    const res = await postSuspend('s-susp');

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('backend_not_suspendable');
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  // adopt 会话 botmux 从未拥有那个 CLI，挂起会杀掉用户自己的 pane —— 保持现有守卫，
  // 在排队检查之前 return。
  it('keeps the adopt guard ahead of queueing', async () => {
    const ds = activeSession({ lastScreenStatus: 'working', adoptedFrom: 'tmux:user-pane' });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);

    const res = await postSuspend('s-susp');

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('adopt_suspend_unsupported');
    expect(ds.pendingSuspendReason).toBeUndefined();
  });
});

describe('GET /api/sessions/suspend-preview', () => {
  async function getPreviews(signed = true, authRequired = true): Promise<Response> {
    setIpcAuthSecret(HOST_SECRET);
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1', authRequired });
    const path = '/api/sessions/suspend-preview';
    const headers = signed
      ? daemonIpcAuthHeaders({ secret: HOST_SECRET, port: handle.port, method: 'GET', path })
      : {};
    return fetch(`http://127.0.0.1:${handle.port}${path}`, { headers });
  }

  it('previews the daemon decisions without queueing or stopping any worker', async () => {
    const cases = [
      [activeSession({ lastScreenStatus: undefined, session: { sessionId: 's-ready' } }), 'suspend'],
      [activeSession({ lastScreenStatus: 'working', session: { sessionId: 's-working' } }), 'defer'],
      [activeSession({ worker: null, lastScreenStatus: 'working', session: { sessionId: 's-gone' } }), 'no_worker'],
      [activeSession({ adoptedFrom: 'tmux:user-pane', session: { sessionId: 's-adopted' } }), 'adopt'],
      [activeSession({ lastScreenStatus: 'working', initConfig: { backendType: 'pty' }, session: { sessionId: 's-pty' } }), 'not_suspendable'],
      [activeSession({ session: { sessionId: 's-protected', queued: true } }), 'protected'],
      [activeSession({ session: { sessionId: 's-transfer', queued: true } }), 'transferring'],
    ] as const;
    workerPool.setActiveSessionsRegistry(new Map(cases.map(([ds]) => [ds.session.sessionId, ds])));
    vi.spyOn(workerPool, 'isSessionTransferring')
      .mockImplementation(ds => ds.session.sessionId === 's-transfer');
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);

    const res = await getPreviews();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      sessions: cases.map(([ds, plan]) => ({ sessionId: ds.session.sessionId, plan })),
    });
    expect(suspendSpy).not.toHaveBeenCalled();
    for (const [ds] of cases) expect(ds.pendingSuspendReason).toBeUndefined();
  });

  it('requires trusted-host authentication', async () => {
    const res = await getPreviews(false);

    expect(res.status).toBe(401);
  });

  it('also denies preview when server-wide auth is disabled', async () => {
    const res = await getPreviews(false, false);

    expect(res.status).toBe(403);
  });

  it('rechecks a replacement worker and its new input after the preview', async () => {
    const original = activeSession({ workerGeneration: 1 });
    workerPool.setActiveSessionsRegistry(new Map([['s-susp', original]]));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);
    expect((await (await getPreviews()).json()).sessions).toEqual([{ sessionId: 's-susp', plan: 'suspend' }]);

    const replacement = activeSession({ workerGeneration: 2 });
    workerPool.recordWorkerCliInputBacklog(replacement.worker, { pending: true, writingTurnId: 'om_new' });
    workerPool.setActiveSessionsRegistry(new Map([['s-susp', replacement]]));
    const response = await postSuspend('s-susp', true);

    expect(await response.json()).toEqual({
      ok: true, sessionId: 's-susp', suspended: false, reason: 'deferred', waitingFor: ['input'],
    });
    expect(suspendSpy).not.toHaveBeenCalled();
    expect(original.pendingSuspendReason).toBeUndefined();
    expect(replacement.pendingSuspendGeneration).toBe(2);
  });

  it('recomputes the final reply wait when the hold expires after preview', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const ds = activeSession();
    const finishDelivery = beginFinalOutputDelivery(ds, 'om_answered');
    workerPool.setActiveSessionsRegistry(new Map([['s-susp', ds]]));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);
    try {
      expect((await (await getPreviews()).json()).sessions).toEqual([{ sessionId: 's-susp', plan: 'defer' }]);
      expect(ds.pendingSuspendReason).toBeUndefined();
      now += 60 * 60_000;

      const response = await postSuspend('s-susp', true);
      expect(await response.json()).toEqual({ ok: true, sessionId: 's-susp', suspended: true });
      expect(suspendSpy).toHaveBeenCalledWith(ds, 'manual_suspend');
    } finally {
      finishDelivery();
    }
  });
});

describe('POST /api/host-overload/sweep suspend_idle', () => {
  it('skips an idle session whose CLI has not taken the input delivered to it yet', async () => {
    const waiting = activeSession({
      lastScreenStatus: 'idle',
      worker: { killed: false },
      session: { sessionId: 's-waiting', status: 'active' },
    });
    const settled = activeSession({
      lastScreenStatus: 'idle',
      worker: { killed: false },
      session: { sessionId: 's-settled', status: 'active' },
    });
    workerPool.recordWorkerCliInputBacklog(waiting.worker, { pending: true, writingTurnId: 'om_wake' });
    workerPool.setActiveSessionsRegistry(new Map([['waiting', waiting], ['settled', settled]]));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/host-overload/sweep`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'suspend_idle' }),
    });

    expect(await res.json()).toEqual({ ok: true, mode: 'suspend_idle', affected: 1 });
    expect(suspendSpy.mock.calls.map(([ds]) => ds.session.sessionId)).toEqual(['s-settled']);
  });
});

describe('POST /api/tmux-upgrade/suspend-idle', () => {
  function tmuxSession(sessionId: string, socketName: string | undefined, over: Record<string, unknown> = {}) {
    return activeSession({
      ...over,
      worker: { killed: false },
      session: {
        sessionId,
        status: 'active',
        persistentBackendTarget: { backendType: 'tmux', sessionName: `bmx-${sessionId}`, ...(socketName ? { socketName } : {}) },
      },
    });
  }
  async function post(body: unknown): Promise<Response> {
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1' });
    return fetch(`http://127.0.0.1:${handle.port}/api/tmux-upgrade/suspend-idle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  it('dry run counts idle sessions on the named server without touching them', async () => {
    workerPool.setActiveSessionsRegistry(new Map([
      ['a', tmuxSession('s-a', 'botmux')],
      ['b', tmuxSession('s-b', undefined)],
      ['c', tmuxSession('s-c', 'botmux', { lastScreenStatus: 'working' })],
    ]));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorker').mockReturnValue(true);
    const res = await post({ socketName: 'botmux', olderThanMs: 1, dryRun: true });
    expect(await res.json()).toEqual({ ok: true, candidates: 1, affected: 0 });
    expect(suspendSpy).not.toHaveBeenCalled();
  });

  it('suspends only idle sessions on the server being replaced', async () => {
    workerPool.setActiveSessionsRegistry(new Map([
      ['a', tmuxSession('s-a', 'botmux')],
      ['b', tmuxSession('s-b', undefined)],
      ['c', tmuxSession('s-c', 'botmux', { lastScreenStatus: 'working' })],
    ]));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorker').mockReturnValue(true);
    const res = await post({ socketName: 'botmux', olderThanMs: 1, dryRun: false });
    expect(await res.json()).toEqual({ ok: true, candidates: 1, affected: 1 });
    expect(suspendSpy.mock.calls.map(([ds]) => ds.session.sessionId)).toEqual(['s-a']);
  });

  it('a session that starts replying while earlier ones are suspended is skipped, not interrupted', async () => {
    const first = tmuxSession('s-first', 'botmux');
    const second = tmuxSession('s-second', 'botmux');
    workerPool.setActiveSessionsRegistry(new Map([['first', first], ['second', second]]));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorker').mockImplementation(ds => {
      // While the first candidate is being taken down, the other one gets a message.
      const other = ds === first ? second : first;
      other.lastScreenStatus = 'working';
      return true;
    });
    const res = await post({ socketName: 'botmux', olderThanMs: 1, dryRun: false });
    expect(await res.json()).toEqual({ ok: true, candidates: 2, affected: 1 });
    expect(suspendSpy).toHaveBeenCalledTimes(1);
    expect(suspendSpy.mock.calls[0]![0].lastScreenStatus).not.toBe('working');
  });

  it.each([
    ['two app ids in one daemon', ['cli_a', 'cli_b'], 'cli_a'],
    ['registry app id mismatches the bound app id', ['cli_b'], 'cli_a'],
  ])('refuses ambiguous daemon scope before execution (%s)', async (_label, appIds, boundAppId) => {
    setLarkAppId(boundAppId);
    workerPool.setActiveSessionsRegistry(new Map(appIds.map((appId, index) => [
      `s-${index}`, tmuxSession(`s-${index}`, 'botmux', { larkAppId: appId }),
    ])));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorker').mockReturnValue(true);
    const res = await post({ socketName: 'botmux', olderThanMs: 1, dryRun: false });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: 'ambiguous_daemon_scope' });
    expect(suspendSpy).not.toHaveBeenCalled();
  });

  it('rejects a malformed request before reading any session', async () => {
    workerPool.setActiveSessionsRegistry(new Map([['a', tmuxSession('s-a', 'botmux')]]));
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorker').mockReturnValue(true);
    expect((await post({ socketName: '../../x', olderThanMs: 1, dryRun: false })).status).toBe(400);
    expect((await post('{')).status).toBe(400);
    expect(suspendSpy).not.toHaveBeenCalled();
  });
});

describe('POST /api/maintenance/suspend-idle', () => {
  async function postIdle(
    body: Record<string, unknown>,
    signed = true,
  ): Promise<Response> {
    setIpcAuthSecret(HOST_SECRET);
    setLarkAppId('cli_a');
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = '/api/maintenance/suspend-idle';
    const headers = signed
      ? daemonIpcAuthHeaders({
          secret: HOST_SECRET,
          port: handle.port,
          method: 'POST',
          path,
          headers: { 'content-type': 'application/json' },
        })
      : { 'content-type': 'application/json' };
    return fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  it('requires trusted-host HMAC even on loopback', async () => {
    workerPool.setActiveSessionsRegistry(new Map());
    const res = await postIdle({ execute: false, olderThanMs: 7 * 24 * 60 * 60_000 }, false);
    expect(res.status).toBe(401);
  });

  it('returns a daemon-authoritative dry-run without mutating workers', async () => {
    const now = Date.now();
    const old = activeSession({
      larkAppId: 'cli_a',
      workerReady: true,
      lastScreenStatus: 'idle',
      lastMessageAt: now - 8 * 24 * 60 * 60_000,
      spawnedAt: now - 9 * 24 * 60 * 60_000,
      worker: { killed: false, pid: 4242 },
      session: {
        sessionId: 's-old',
        status: 'active',
        title: 'old session',
        cliId: 'traex',
        lastMessageAt: new Date(now - 8 * 24 * 60 * 60_000).toISOString(),
      },
    });
    const recent = activeSession({
      larkAppId: 'cli_a',
      workerReady: true,
      lastScreenStatus: 'idle',
      lastMessageAt: now - 24 * 60 * 60_000,
      spawnedAt: now - 2 * 24 * 60 * 60_000,
      session: {
        sessionId: 's-recent',
        status: 'active',
        title: 'recent session',
        cliId: 'traex',
        lastMessageAt: new Date(now - 24 * 60 * 60_000).toISOString(),
      },
    });
    workerPool.setActiveSessionsRegistry(new Map([['old', old], ['recent', recent]]));

    const res = await postIdle({ execute: false, olderThanMs: 7 * 24 * 60 * 60_000 });
    const body = await res.json() as any;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, execute: false, larkAppId: 'cli_a', affected: 0 });
    expect(body.candidates.map((candidate: any) => candidate.sessionId)).toEqual(['s-old']);
    expect(old.worker).not.toBe(null);
    expect(recent.worker).not.toBe(null);
  });

  it('rejects malformed bodies and thresholds', async () => {
    workerPool.setActiveSessionsRegistry(new Map());
    expect((await postIdle({ olderThanMs: 1_000 })).status).toBe(400);
    expect((await postIdle({ execute: false, olderThanMs: 0 })).status).toBe(400);
    expect((await postIdle({ execute: false, olderThanMs: 1.5 })).status).toBe(400);
  });

  it('caps the trusted maintenance request body', async () => {
    workerPool.setActiveSessionsRegistry(new Map());
    const res = await postIdle({
      execute: false,
      olderThanMs: 1_000,
      padding: 'x'.repeat(5_000),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: 'body_too_large' });
  });

  it('reports per-candidate execution failures without hiding successes', async () => {
    const active = activeSession({ larkAppId: 'cli_a' });
    workerPool.setActiveSessionsRegistry(new Map([['active', active]]));
    const candidate = {
      sessionId: 's-susp',
      larkAppId: 'cli_a',
      title: 'old session',
      lastActivityAt: Date.now() - 8 * 24 * 60 * 60_000,
      idleForMs: 8 * 24 * 60 * 60_000,
      workerPid: 4242,
      backendType: 'tmux',
      backendTarget: 'bmx-s-susp',
      processTypes: ['botmux __worker', 'tmux session', 'traex'],
      backingReleased: true,
      workerRetirementRequested: true,
    };
    const failed = { ...candidate, sessionId: 's-failed' };
    vi.spyOn(idleSweeper, 'sweepIdleWorkersByAgeAfterTurnDrain').mockResolvedValue({
      candidates: [candidate, failed],
      suspended: [candidate],
      failures: [{ candidate: failed, error: 'suspend_refused' }],
    });

    const res = await postIdle({ execute: true, olderThanMs: 7 * 24 * 60 * 60_000 });
    const body = await res.json() as any;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: false, execute: true, affected: 1 });
    expect(body.suspended).toEqual([candidate]);
    expect(body.failures).toEqual([{ candidate: failed, error: 'suspend_refused' }]);
  });

  it('returns a retryable conflict when the mutation gate is busy', async () => {
    workerPool.setActiveSessionsRegistry(new Map([[
      'active', activeSession({ larkAppId: 'cli_a' }),
    ]]));
    vi.spyOn(idleSweeper, 'sweepIdleWorkersByAgeAfterTurnDrain').mockResolvedValue(null);

    const res = await postIdle({ execute: true, olderThanMs: 1_000 });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: 'mutation_gate_busy' });
  });

  // The handler-level gate must remain even when the server runs without the
  // global HMAC middleware (tests / dev servers): loopback alone is not
  // identity for a batch process-kill route.
  it('still refuses when the server was started without authRequired', async () => {
    const unauth = await startIpcServer({ port: 0, host: '127.0.0.1' });
    try {
      const res = await fetch(`http://127.0.0.1:${unauth.port}/api/maintenance/suspend-idle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ execute: false, olderThanMs: 7 * 24 * 60 * 60_000 }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'trusted_host_required' });
    } finally {
      await unauth.close();
    }
  });

  it('rejects in durable primary coordination mode before reading any state', async () => {
    const previous = process.env.BOTMUX_COORDINATION_MODE;
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    try {
      workerPool.setActiveSessionsRegistry(new Map());
      const res = await postIdle({ execute: false, olderThanMs: 7 * 24 * 60 * 60_000 });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ ok: false, error: 'durable_primary_unsupported' });
    } finally {
      if (previous === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
      else process.env.BOTMUX_COORDINATION_MODE = previous;
    }
  });

  it.each([
    ['two app ids in one daemon', ['cli_a', 'cli_b'], 'cli_a'],
    ['registry app id mismatches the bound app id', ['cli_b'], 'cli_a'],
  ])('refuses ambiguous daemon scope (%s)', async (_label, appIds, boundAppId) => {
    setLarkAppId(boundAppId);
    workerPool.setActiveSessionsRegistry(new Map(appIds.map((appId, index) => [
      `s-${index}`,
      activeSession({ larkAppId: appId }),
    ])));

    const res = await postIdle({ execute: false, olderThanMs: 7 * 24 * 60 * 60_000 });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: 'ambiguous_daemon_scope' });
  });
});
