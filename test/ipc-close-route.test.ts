// POST /api/sessions/:sessionId/close route-level authorization matrix.
// Trusted host callers retain dashboard/admin behavior; an untrusted in-session
// caller may only close the exact live session whose rotating capability it owns.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setDurableSessionLifecycleHandler,
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import * as globalConfig from '../src/global-config.js';

const CAP = 'c0ffee12'.repeat(8);
const HOST_SECRET = 'test-ipc-close-host-secret';
let handle: IpcServerHandle | null = null;
const ORIGINAL_COORDINATION_MODE = process.env.BOTMUX_COORDINATION_MODE;

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  setDurableSessionLifecycleHandler(null);
  if (ORIGINAL_COORDINATION_MODE === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
  else process.env.BOTMUX_COORDINATION_MODE = ORIGINAL_COORDINATION_MODE;
  vi.restoreAllMocks();
});

async function postClose(sessionId: string, opts: {
  auth?: 'capability' | 'signed' | 'none';
  authRequired?: boolean;
  capability?: string;
  rootId?: string;
  scheduledIdleCleanup?: boolean;
  dashboardClose?: boolean;
  signal?: AbortSignal;
  cardVisibility?: 'private';
} = {}): Promise<Response> {
  if (!handle) {
    if (opts.authRequired) setIpcAuthSecret(HOST_SECRET);
    handle = await startIpcServer({
      port: 0,
      host: '127.0.0.1',
      ...(opts.authRequired ? { authRequired: true } : {}),
    });
  }
  const auth = opts.auth ?? 'capability';
  const path = `/api/sessions/${sessionId}/close`;
  const body: Record<string, unknown> = {};
  if (auth === 'capability') body.originCapability = opts.capability ?? CAP;
  if (opts.rootId) body.rootId = opts.rootId;
  if (opts.scheduledIdleCleanup) {
    body.idleCleanup = true;
    body.idleCleanupSource = 'scheduled';
  }
  if (opts.dashboardClose) body.closeSource = 'dashboard';
  if (opts.cardVisibility) body.cardVisibility = opts.cardVisibility;
  const headers: HeadersInit = auth === 'signed'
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
    signal: opts.signal,
  });
}

describe('POST /api/sessions/:sessionId/close', () => {
  it.each([
    { scheduledIdleCleanup: true, error: 'idle_cleanup_admission_busy' },
    { scheduledIdleCleanup: false, error: 'close_admission_busy' },
  ])('lets new turns through when close cannot drain an earlier admission ($error)', async ({ scheduledIdleCleanup, error }) => {
    const larkAppId = `app-${error}`;
    const sessionId = `s-${error}`;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({
      sessionCleanup: { enabled: true, olderThanHours: 24 },
    });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId, larkAppId, status: 'active', lastMessageAt: new Date(Date.now() - 48 * 3600_000).toISOString() },
      larkAppId,
    } as any);
    const closeSpy = vi.spyOn(workerPool, 'closeSession')
      .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: false });
    // Warm the one-time server/broker construction before arming the request
    // deadline: the first start can take seconds on a loaded worker, and the
    // 3s abort budget must cover only the ~1s bounded gate wait.
    setIpcAuthSecret(HOST_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const hold = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    const earlier = withBotTurnAdmission(larkAppId, async () => {
      admitted.resolve();
      await hold.promise;
    });
    await admitted.promise;
    const close = {
      auth: 'signed', authRequired: true, scheduledIdleCleanup, dashboardClose: !scheduledIdleCleanup,
    } as const;

    try {
      const response = await postClose(sessionId, { ...close, signal: AbortSignal.timeout(3_000) });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, error });
      const next = vi.fn();
      await withBotTurnAdmission(larkAppId, next);
      expect(next).toHaveBeenCalledOnce();
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      hold.resolve();
      await earlier;
    }

    expect(closeSpy).not.toHaveBeenCalled();
    const retried = await postClose(sessionId, close);
    expect(retried.status).toBe(200);
    expect(closeSpy).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining(
      scheduledIdleCleanup ? { backgroundExecutionCleanup: true } : { userClosed: true },
    ));
  });

  it.each(['new message', 'busy worker', 'locked', 'cleanup disabled', 'threshold raised'] as const)(
    'retains a candidate changed while scheduled cleanup waits: %s', async change => {
      const larkAppId = 'app-idle-revalidate';
      const sessionId = 's-idle-revalidate';
      const settings: globalConfig.SessionCleanupGlobalConfig = { enabled: true, olderThanHours: 24 };
      const session = {
        sessionId, larkAppId, status: 'active', locked: false,
        lastMessageAt: new Date(Date.now() - 48 * 3600_000).toISOString(),
      };
      const live = { session, larkAppId, worker: { killed: false }, lastScreenStatus: 'idle' };
      vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: settings });
      const inspected = Promise.withResolvers<void>();
      vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => {
        if (id !== sessionId) return undefined;
        inspected.resolve();
        return live as unknown as ReturnType<typeof workerPool.findActiveBySessionId>;
      });
      const closeSpy = vi.spyOn(workerPool, 'closeSession')
        .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: false });
      const hold = Promise.withResolvers<void>();
      const admitted = Promise.withResolvers<void>();
      const earlier = withBotTurnAdmission(larkAppId, async () => {
        admitted.resolve();
        await hold.promise;
        switch (change) {
          case 'new message':
            session.lastMessageAt = new Date().toISOString();
            break;
          case 'busy worker':
            live.lastScreenStatus = 'working';
            break;
          case 'locked':
            session.locked = true;
            break;
          case 'cleanup disabled':
            settings.enabled = false;
            break;
          case 'threshold raised':
            settings.olderThanHours = 72;
            break;
        }
      });
      await admitted.promise;
      const cleanup = postClose(sessionId, {
        auth: 'signed', authRequired: true, scheduledIdleCleanup: true, signal: AbortSignal.timeout(3_000),
      });
      try {
        await Promise.race([inspected.promise, cleanup]);
      } finally {
        hold.resolve();
        await earlier;
      }
      const response = await cleanup;
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ ok: false, error: 'idle_cleanup_candidate_changed' });
      expect(closeSpy).not.toHaveBeenCalled();
      expect((await postClose(sessionId, { auth: 'signed' })).status).toBe(200);
      expect(closeSpy).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ userClosed: true }));
    },
  );

  it('routes a trusted-host close through durable lifecycle control in primary mode', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-primary' },
      larkAppId: 'app-1',
    } as any);
    const closeSpy = vi.spyOn(workerPool, 'closeSession');
    const durableClose = vi.fn(async () => ({
      ok: true as const,
      outcome: 'closed' as const,
    }));
    setDurableSessionLifecycleHandler(durableClose);

    const res = await postClose('s-primary', {
      auth: 'signed',
      authRequired: true,
      rootId: 'om_primary_root',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'closed' });
    expect(durableClose).toHaveBeenCalledWith({
      sessionId: 's-primary',
      action: 'close',
      rootId: 'om_primary_root',
    });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('forwards a trusted routing anchor when the upgraded replica has no local row', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
    const closeSpy = vi.spyOn(workerPool, 'closeSession');
    const durableClose = vi.fn(async () => ({
      ok: true as const,
      outcome: 'closed' as const,
    }));
    setDurableSessionLifecycleHandler(durableClose);

    const res = await postClose('s-primary-remote', {
      auth: 'signed',
      authRequired: true,
      rootId: 'om_primary_remote_root',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'closed' });
    expect(durableClose).toHaveBeenCalledWith({
      sessionId: 's-primary-remote',
      action: 'close',
      rootId: 'om_primary_remote_root',
    });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('does not queue an unconditional durable close for a scheduled idle cleanup', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    const closeSpy = vi.spyOn(workerPool, 'closeSession');
    const durableClose = vi.fn(async () => ({ ok: true as const, outcome: 'closed' as const }));
    setDurableSessionLifecycleHandler(durableClose);

    const response = await postClose('s-primary-scheduled', {
      auth: 'signed', authRequired: true, scheduledIdleCleanup: true,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'durable_primary_idle_cleanup_unsupported' });
    expect(durableClose).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('does not let an in-session capability mint trusted-host primary control', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-primary-cap' },
      managedTurnOrigin: { capability: CAP },
      larkAppId: 'app-1',
    } as any);
    const durableClose = vi.fn();
    setDurableSessionLifecycleHandler(durableClose);

    const res = await postClose('s-primary-cap', { authRequired: true });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: 'durable_primary_requires_host_control',
    });
    expect(durableClose).not.toHaveBeenCalled();
  });

  it('accepts the exact live session capability and delegates to canonical closeSession', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-close' },
      managedTurnOrigin: { capability: CAP },
      larkAppId: 'app-1',
    } as any);
    const closeSpy = vi.spyOn(workerPool, 'closeSession')
      .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: false });

    const res = await postClose('s-close', { authRequired: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'closed', alreadyClosed: false });
    expect(closeSpy).toHaveBeenCalledWith('s-close', expect.objectContaining({ onCodexCleanupRelease: expect.any(Function) }));
  });

  it('rejects a missing or stale capability without closing anything', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-close-denied' },
      managedTurnOrigin: { capability: CAP },
      larkAppId: 'app-1',
    } as any);
    const closeSpy = vi.spyOn(workerPool, 'closeSession')
      .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: false });

    const missing = await postClose('s-close-denied', {
      auth: 'none',
      authRequired: true,
    });
    expect(missing.status).toBe(403);
    expect(await missing.json()).toMatchObject({ ok: false, error: 'origin_unproven' });

    const stale = await postClose('s-close-denied', {
      capability: 'bad0'.repeat(16),
    });
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ ok: false, error: 'origin_unproven' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('does not reveal whether an unproven target session exists', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
    const closeSpy = vi.spyOn(workerPool, 'closeSession')
      .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: true });

    const res = await postClose('missing', { authRequired: true });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: 'origin_unproven' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('keeps trusted-host close idempotent for an already missing session', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
    const closeSpy = vi.spyOn(workerPool, 'closeSession')
      .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: true });

    const res = await postClose('missing', {
      auth: 'signed',
      authRequired: true,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'closed', alreadyClosed: true });
    expect(closeSpy).toHaveBeenCalledWith('missing', expect.objectContaining({ onCodexCleanupRelease: expect.any(Function) }));
  });

  it('forwards private card visibility for a trusted peer dismissal close', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-peer-private' },
      larkAppId: 'app-1',
    } as any);
    const closeSpy = vi.spyOn(workerPool, 'closeSession')
      .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: false });

    const res = await postClose('s-peer-private', {
      auth: 'signed', authRequired: true, cardVisibility: 'private',
    });

    expect(res.status).toBe(200);
    expect(closeSpy).toHaveBeenCalledWith('s-peer-private', expect.objectContaining({ cardVisibility: 'private' }));
  });

  it('replays the residual for an already-closed row instead of a bare success', async () => {
    // The closed-row fast path short-circuits before closeSession(). A closed row
    // can still carry an UNCANCELLED remote session (a quarantined lineage is
    // parked, not cancelled), so a client that lost the first response — or simply
    // retries — must still learn about it.
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
    // A CLOSED durable row still carrying a parked (uncancelled) lineage.
    vi.spyOn(sessionStore, 'getSession').mockReturnValue({
      sessionId: 's-closed-residual',
      status: 'closed',
      backendType: 'mojo',
      larkAppId: 'app-residual',
      mojoQuarantinedLineage: 'mojo-parked-9',
    } as never);
    const closeSpy = vi.spyOn(workerPool, 'closeSession');

    const res = await postClose('s-closed-residual', {
      auth: 'signed',
      authRequired: true,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'mojo_lineage_quarantined', taskId: 'mojo-parked-9' },
      alreadyClosed: true,
    });
    // Fast path: the authoritative close is not re-run for an already-closed row.
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('replays the permanent legacy TMates residual after its notice was acknowledged', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
    vi.spyOn(sessionStore, 'getSession').mockReturnValue({
      sessionId: 's-closed-legacy-tmates',
      status: 'closed',
      backendType: 'remote-runner',
      larkAppId: 'app-legacy',
      legacyTMatesResidual: { remoteTaskIds: ['123456', '4242'], retiredAt: '2026-01-01T00:00:00Z' },
      // The pending notice is already gone; the remote risk is still permanent.
      legacyTMatesRetirementNotice: undefined,
    } as never);
    const closeSpy = vi.spyOn(workerPool, 'closeSession');

    const res = await postClose('s-closed-legacy-tmates', { auth: 'signed', authRequired: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456, 4242' },
      alreadyClosed: true,
    });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('denies receiver-session self-close through the ordinary capability aperture', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-receiver', vcMeetingReceiver: { meetingId: 'm' } },
      managedTurnOrigin: { capability: CAP },
      larkAppId: 'app-1',
    } as any);
    const closeSpy = vi.spyOn(workerPool, 'closeSession')
      .mockResolvedValue({ ok: true, outcome: 'closed', alreadyClosed: false });

    const res = await postClose('s-receiver', { authRequired: true });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: 'managed_action_required' });
    expect(closeSpy).not.toHaveBeenCalled();
  });
});
