import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  WecomOnboardingManager,
  handleWecomOnboardingApi,
  type OnboardingActor,
  type WecomOnboardingOptions,
} from '../src/dashboard/wecom/onboarding.js';
import { commitWecomConfiguration } from '../src/im/wecom/config/config.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';

const actor: OnboardingActor = {
  userId: 'hardening-owner',
  authSessionId: 'hardening-session-1',
};

const readyTarget = { port: 12345, instanceId: 'inst-1', coreIdentity: 'core-1' };
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeConnections(handlers: {
  start?: (id: string, options: { beforeStart?: () => void; onSpawn?: (pid: number) => void }) => unknown;
  stop?: (id: string) => unknown;
  connection?: (id: string) => Promise<any>;
  idle?: (id: string) => Promise<void>;
  noteFailure?: (id: string, failure: { action: string; reason: string; message: string }) => void;
} = {}): NonNullable<WecomOnboardingOptions['manager']> {
  const start = handlers.start ?? (async () => undefined);
  const stop = handlers.stop ?? (async () => undefined);
  return {
    connection: handlers.connection ?? (async () => undefined),
    idle: handlers.idle ?? (async () => undefined),
    noteFailure: handlers.noteFailure,
    begin: (action: string, id: string, options: { beforeStart?: () => void; onSpawn?: (pid: number) => void } = {}) => {
      options.beforeStart?.();
      const settled = Promise.resolve()
        .then(() => (action === 'stop' ? stop(id) : start(id, options)))
        .then(
          (result: any) => (result && typeof result === 'object' && 'ok' in result
            ? result
            : { ok: true, state: action === 'stop' ? 'stopped' : 'started', message: '' }),
          (error: unknown) => ({
            ok: false,
            reason: 'cli_failed',
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      return { view: {} as any, settled };
    },
  } as unknown as NonNullable<WecomOnboardingOptions['manager']>;
}

function createFixture(extra: Partial<WecomOnboardingOptions> = {}, botCounter = { n: 0 }) {
  const root = mkdtempSync(join(tmpdir(), 'wecom-onboarding-hardening-'));
  roots.push(root);
  const authorize = vi.fn(async () => {
    const seq = ++botCounter.n;
    return {
      authUrl: `https://work.weixin.qq.com/qr-hardening-${seq}`,
      expiresAt: Date.now() + 60_000,
      waitForCredentials: vi.fn(async () => ({
        botId: `hardening-bot-${seq}`,
        secret: `hardening-secret-${seq}`,
      })),
      cancel: vi.fn(),
    };
  });
  const pair = vi.fn(async (options: any) => {
    options.beforeConnect?.();
    options.onChallenge('BOTMUX-HARDEN-123456');
    return { userid: 'hardening-userid', verifiedAt: new Date().toISOString() };
  });
  const start = vi.fn(async (_id: string) => undefined);
  const stop = vi.fn(async (_id: string) => undefined);
  const options: WecomOnboardingOptions = {
    root,
    preflight: async () => ({
      appName: 'Hardening Bot',
      cliId: 'codex',
      workingDir: root,
      backend: 'hc',
      port: 20456,
      dirMode: 'fixed',
      mode: 'qr',
    }),
    authorize,
    pair,
    manager: makeConnections({ start, stop }),
    waitForReady: async () => readyTarget,
    sendOnboardingTips: vi.fn(async () => true),
    ...extra,
  };
  const service = new WecomOnboardingManager(options);
  return { root, authorize, pair, start, stop, options, service };
}

function readReceipt(root: string, id: string): Record<string, any> {
  return JSON.parse(readFileSync(join(root, 'onboarding', `${id}.json`), 'utf8'));
}

async function waitForStatus(service: WecomOnboardingManager, id: string, status: string) {
  await vi.waitFor(() => expect(service.get(id, actor)?.status).toBe(status), { timeout: 8_000, interval: 10 });
  await new Promise(done => setImmediate(done));
}

async function callApi(
  service: WecomOnboardingManager,
  method: string,
  pathname: string,
  opts: { actor?: OnboardingActor; hostAdmin?: boolean; csrfValid?: boolean } = {},
) {
  let status: number | undefined;
  let body: any;
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(payload: string) {
      body = JSON.parse(payload);
    },
  } as unknown as ServerResponse;
  const handled = await handleWecomOnboardingApi(
    { method } as IncomingMessage,
    res,
    new URL(`http://dashboard${pathname}`),
    {
      manager: service,
      actor: opts.actor ?? actor,
      hostAdmin: opts.hostAdmin ?? true,
      csrfValid: () => opts.csrfValid ?? true,
    },
  );
  return { handled, status, body };
}

describe('WeCom onboarding concurrent state hardening', () => {
  it('blocks phantom startRequestedAt and begin(start) when cancelled while manager.connection() is pending', async () => {
    const connEntered = deferred<void>();
    const connRelease = deferred<any>();
    const beginStart = vi.fn(async () => undefined);
    const beginStop = vi.fn(async () => undefined);
    const f = createFixture({
      manager: makeConnections({
        connection: async () => {
          connEntered.resolve();
          return connRelease.promise;
        },
        start: beginStart,
        stop: beginStop,
      }),
    });

    const job = await f.service.start({}, actor);
    await connEntered.promise;
    expect(f.service.get(job.id, actor)?.status).toBe('starting_bot');

    // Cancel while startConnection() is awaiting manager.connection(id).
    const cancelled = await f.service.action(job.id, 'cancel', actor);
    expect(cancelled?.status).toBe('cancelled');

    // Now unblock manager.connection(id) and let the stale gen=1 coroutine unwind.
    connRelease.resolve(undefined);
    await new Promise(done => setTimeout(done, 80));

    const durable = readReceipt(f.root, job.id);
    expect(durable.snapshot.status).toBe('cancelled');
    expect(durable.startRequestedAt).toBeUndefined();
    expect(durable.stopOwed).toBeUndefined();
    expect(beginStart).not.toHaveBeenCalled();
    expect(beginStop).not.toHaveBeenCalled();
  });

  it('blocks phantom startRequestedAt and begin(start) when expired while manager.connection() is pending', async () => {
    let now = 10_000;
    const connEntered = deferred<void>();
    const connRelease = deferred<any>();
    const beginStart = vi.fn(async () => undefined);
    const f = createFixture({
      now: () => now,
      manager: makeConnections({
        connection: async () => {
          connEntered.resolve();
          return connRelease.promise;
        },
        start: beginStart,
      }),
    });

    const job = await f.service.start({}, actor);
    await connEntered.promise;

    now = job.resumeUntil + 1;
    expect(f.service.get(job.id, actor)).toMatchObject({
      status: 'failed',
      error: 'wecom_onboarding_expired',
      retryable: false,
    });

    connRelease.resolve(undefined);
    await new Promise(done => setTimeout(done, 80));

    const durable = readReceipt(f.root, job.id);
    expect(durable.snapshot.error).toBe('wecom_onboarding_expired');
    expect(durable.startRequestedAt).toBeUndefined();
    expect(beginStart).not.toHaveBeenCalled();
  });

  it('prevents post-commit recovery branch from overwriting a cancelled generation', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const beginStart = vi.fn(async () => undefined);
    const f = createFixture({
      commit: async options => {
        // Perform the rename, then pause before throwing a durability error while cancel runs.
        await commitWecomConfiguration(options);
        entered.resolve();
        await release.promise;
        throw new Error('synthetic post-rename fsync failure');
      },
      manager: makeConnections({ start: beginStart }),
    });

    const job = await f.service.start({}, actor);
    await entered.promise;
    await f.service.action(job.id, 'cancel', actor);
    release.resolve();
    await new Promise(done => setTimeout(done, 80));

    const durable = readReceipt(f.root, job.id);
    expect(durable.snapshot.status).toBe('cancelled');
    expect(durable.snapshot.saved).toBe(false);
    expect(beginStart).not.toHaveBeenCalled();
  });

  it('ignores stale onSpawn callbacks after a job is retried with a newer start request', async () => {
    const spawnedCallbacks: Array<(pid: number) => void> = [];
    let readyGate = deferred<void>();
    let startCount = 0;
    const f = createFixture({
      waitForReady: async () => readyGate.promise,
      manager: makeConnections({
        start: async (_id, options) => {
          startCount++;
          if (options.onSpawn) {
            spawnedCallbacks.push(options.onSpawn);
          }
        },
      }),
    });

    const job = await f.service.start({}, actor);
    await vi.waitFor(() => expect(startCount).toBe(1));
    await f.service.action(job.id, 'cancel', actor);
    readyGate.resolve();
    // Wait for owed stop to settle and clear startRequestedAt.
    await vi.waitFor(() => expect(readReceipt(f.root, job.id).stopOwed).toBeUndefined());

    // Retry with a new start request.
    readyGate = deferred<void>();
    await f.service.action(job.id, 'retry', actor);
    await vi.waitFor(() => expect(startCount).toBe(2));

    // Fire the stale onSpawn from the first start attempt — must be ignored.
    spawnedCallbacks[0]?.(999_991);
    expect(readReceipt(f.root, job.id).startCommand).toBeUndefined();

    // Fire the current onSpawn from the second start attempt — must be recorded.
    spawnedCallbacks[1]?.(999_992);
    expect(readReceipt(f.root, job.id).startCommand?.pid).toBe(999_992);

    readyGate.resolve();
    await waitForStatus(f.service, job.id, 'completed');
  });
});

describe('WeCom onboarding owed-stop backoff and busy loop hardening', () => {
  it('cancels stale backoff timer on retry and grants a fresh retry budget to a subsequent cancel', async () => {
    let readyGate = deferred<void>();
    let stopCalls = 0;
    let shouldSucceedAtCall = 4; // cancel #1 fails twice (hits 5s backoff), cancel #2 fails once then succeeds on call 4
    const noted: Array<{ id: string; reason: string }> = [];
    let startCalls = 0;

    const f = createFixture({
      // Attempt 1 fails -> 5ms -> attempt 2 fails (failures===2===delays.length) -> 5_000ms backoff.
      // Without aborting and resetting failures on retry/re-cancel, cancel #2 would either wait 5_000ms
      // or give up immediately on its very first failure!
      stopRetryDelaysMs: [5, 5_000],
      waitForReady: async () => readyGate.promise,
      manager: makeConnections({
        start: async () => {
          startCalls++;
        },
        stop: async () => {
          stopCalls++;
          if (stopCalls < shouldSucceedAtCall) {
            return { ok: false, reason: 'fleet_busy', message: 'busy' };
          }
          return { ok: true, state: 'stopped', message: '' };
        },
        noteFailure: (id, failure) => noted.push({ id, reason: failure.reason }),
      }),
    });

    const job = await f.service.start({}, actor);
    await vi.waitFor(() => expect(startCalls).toBe(1));

    // Cancel #1: let stop fail twice so the loop enters the 5_000ms backoff sleep with failures=2.
    await f.service.action(job.id, 'cancel', actor);
    await vi.waitFor(() => expect(stopCalls).toBe(2));
    readyGate.resolve();
    await vi.waitFor(() => expect(readReceipt(f.root, job.id).stopOwed?.attempts).toBe(2));

    // Retry while cancel #1's owed-stop loop is sleeping in the 5_000ms backoff.
    readyGate = deferred<void>();
    await vi.waitFor(() => f.service.action(job.id, 'retry', actor), { timeout: 2_000, interval: 10 });
    await vi.waitFor(() => expect(startCalls).toBe(2));

    // Cancel #2: must start immediately (not blocked by cancel #1's 5_000ms sleep) and receive a full
    // retry budget (fails call #3, retries after 5ms, succeeds on call #4, never calls noteFailure).
    const t0 = Date.now();
    await f.service.action(job.id, 'cancel', actor);
    await vi.waitFor(() => expect(stopCalls).toBe(4), { timeout: 2_000, interval: 10 });
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(noted).toEqual([]);
    await vi.waitFor(() => expect(readReceipt(f.root, job.id).stopOwed).toBeUndefined());
    readyGate.resolve();
  });

  it('backs off on manager busy errors instead of spinning tightly, and aborts busy backoff on retry', async () => {
    let readyGate = deferred<void>();
    let stopBeginAttempts = 0;
    let startCalls = 0;

    const manager = {
      connection: async () => undefined,
      idle: async () => undefined,
      begin: (action: string, _id: string, options: { beforeStart?: () => void } = {}) => {
        options.beforeStart?.();
        if (action === 'start') {
          startCalls++;
          return { view: {} as any, settled: Promise.resolve({ ok: true, state: 'started', message: '' }) };
        }
        stopBeginAttempts++;
        if (stopBeginAttempts <= 3) {
          throw new Error('wecom_operation_in_progress');
        }
        return { view: {} as any, settled: Promise.resolve({ ok: true, state: 'stopped', message: '' }) };
      },
    } as unknown as NonNullable<WecomOnboardingOptions['manager']>;

    const f = createFixture({
      manager,
      waitForReady: async () => readyGate.promise,
    });

    const job = await f.service.start({}, actor);
    await vi.waitFor(() => expect(startCalls).toBe(1));

    const t0 = Date.now();
    await f.service.action(job.id, 'cancel', actor);
    // Wait a short slice: with backoff (>=100ms base), 150ms must NOT spin tens/hundreds of times.
    await new Promise(done => setTimeout(done, 150));
    expect(stopBeginAttempts).toBeLessThanOrEqual(3);

    // Eventually completes cleanly once busy clears.
    await vi.waitFor(() => expect(readReceipt(f.root, job.id).stopOwed).toBeUndefined(), { timeout: 4_000, interval: 15 });
    expect(stopBeginAttempts).toBe(4);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
    readyGate.resolve();

    // Verify retry immediately aborts an in-progress busy backoff without further stop attempts.
    readyGate = deferred<void>();
    stopBeginAttempts = 0; // force busy again on next cancel
    await vi.waitFor(() => f.service.action(job.id, 'retry', actor), { timeout: 2_000, interval: 10 });
    await vi.waitFor(() => expect(startCalls).toBe(2));
    await f.service.action(job.id, 'cancel', actor);
    readyGate.resolve();
    await vi.waitFor(() => expect(stopBeginAttempts).toBeGreaterThanOrEqual(1));
    readyGate = deferred<void>();
    await vi.waitFor(() => f.service.action(job.id, 'retry', actor), { timeout: 2_000, interval: 10 });
    const countAfterRetry = stopBeginAttempts;
    await new Promise(done => setTimeout(done, 250));
    expect(stopBeginAttempts).toBe(countAfterRetry);
    readyGate.resolve();
    await waitForStatus(f.service, job.id, 'completed');
  });
});

describe('WeCom onboarding revoked session, stale expire safety, and list isolation', () => {
  it('rejects action() for revoked sessions before mutating receipt or deleting stopOwed', async () => {
    let live = true;
    const readyGate = deferred<void>();
    const stopGate = deferred<void>();
    let startCalls = 0;
    let stopEntered = deferred<void>();

    const f = createFixture({
      isActorLive: () => live,
      waitForReady: async () => readyGate.promise,
      manager: makeConnections({
        start: async () => {
          startCalls++;
        },
        stop: async () => {
          stopEntered.resolve();
          await stopGate.promise;
          return { ok: false, reason: 'fleet_busy', message: 'busy' };
        },
      }),
      stopRetryDelaysMs: [60_000],
    });

    const job = await f.service.start({}, actor);
    await vi.waitFor(() => expect(startCalls).toBe(1));
    await f.service.action(job.id, 'cancel', actor);
    await stopEntered.promise;
    readyGate.resolve();

    const beforeRevoke = readReceipt(f.root, job.id);
    expect(beforeRevoke.stopOwed).toBeTruthy();

    // Revoke the host auth session; retry and cancel must fail closed without touching stopOwed.
    live = false;
    await expect(f.service.action(job.id, 'retry', actor)).rejects.toThrow('wecom_onboarding_cancelled');
    await expect(f.service.action(job.id, 'cancel', actor)).rejects.toThrow('wecom_onboarding_cancelled');

    const apiRetry = await callApi(f.service, 'POST', `/api/bot-onboarding/${job.id}/retry`);
    expect(apiRetry.status).toBe(409);

    const afterRevoke = readReceipt(f.root, job.id);
    expect(afterRevoke.generation).toBe(beforeRevoke.generation);
    expect(afterRevoke.stopOwed).toEqual(beforeRevoke.stopOwed);
    expect(afterRevoke.snapshot.status).toBe('cancelled');

    stopGate.resolve();
  });

  it('does not delete a newer generation secret on stale expire, evicts stale cache, and isolates list/API', async () => {
    let now = 1_000;
    const pairGate2 = deferred<{ userid: string; verifiedAt: string }>();
    let pairCount = 0;
    const f = createFixture({
      now: () => now,
      pair: async () => {
        pairCount++;
        if (pairCount === 1) {
          throw new Error('temporary pairing network error');
        }
        return pairGate2.promise;
      },
    });

    // Job 1 created at now=1_000; settles to failed (not running) with .secret retained on disk.
    const job1 = await f.service.start({}, actor);
    await waitForStatus(f.service, job1.id, 'failed');
    const secretFile1 = join(f.root, 'onboarding', `${job1.id}.secret`);
    expect(existsSync(secretFile1)).toBe(true);

    // Job 2 created later at now=50_000 so its resumeUntil is further in the future.
    now = 50_000;
    const job2 = await f.service.start({}, actor);
    await waitForStatus(f.service, job2.id, 'verifying');

    // Simulate another process advancing job1's generation on disk (e.g. gen 1 -> gen 9)
    // and updating its receipt while keeping the draft secret intact.
    const receiptPath1 = join(f.root, 'onboarding', `${job1.id}.json`);
    const diskReceipt1 = readReceipt(f.root, job1.id);
    diskReceipt1.generation = 9;
    diskReceipt1.snapshot.status = 'cancelled';
    diskReceipt1.snapshot.error = undefined;
    diskReceipt1.snapshot.resumeUntil = job2.resumeUntil;
    diskReceipt1.snapshot.message = 'updated-by-peer-process';
    writeFileSync(receiptPath1, JSON.stringify(diskReceipt1), { mode: 0o600 });

    // Also drop a corrupted JSON file to verify list() isolates bad files.
    writeFileSync(
      join(f.root, 'onboarding', 'wecom-00000000-0000-4000-8000-000000000000.json'),
      '{not-valid-json',
      { mode: 0o600 },
    );

    // Advance clock past job1's OLD cached resumeUntil (but still before job2's / disk job1's resumeUntil).
    now = job1.resumeUntil + 1;

    // GET /api/bot-onboarding/wecom-jobs must succeed with 200 and return healthy job2 instead of crashing.
    const apiList = await callApi(f.service, 'GET', '/api/bot-onboarding/wecom-jobs');
    expect(apiList.handled).toBe(true);
    expect(apiList.status).toBe(200);
    expect(apiList.body.jobs.map((j: any) => j.id)).toContain(job2.id);

    // Critical invariant: stale expire MUST NOT delete the newer generation's .secret file!
    expect(existsSync(secretFile1)).toBe(true);

    // Because stale job1 was evicted from cache, the next get() reloads fresh gen=9 from disk.
    const reloadedJob1 = f.service.get(job1.id, actor);
    expect(reloadedJob1?.message).toBe('updated-by-peer-process');
    expect(reloadedJob1?.error).toBeUndefined();

    // Clean up pending promise.
    await f.service.action(job2.id, 'cancel', actor);
    pairGate2.resolve({ userid: 'u2', verifiedAt: new Date(now).toISOString() });
  });

  it('does not poison cached memory when action() hits a cross-process stale generation', async () => {
    const pairGate = deferred<{ userid: string; verifiedAt: string }>();
    const f = createFixture({
      pair: async () => pairGate.promise,
    });
    const job = await f.service.start({}, actor);
    await waitForStatus(f.service, job.id, 'verifying');

    // Peer process cancels the receipt on disk.
    const peer = new WecomOnboardingManager(f.options);
    await peer.action(job.id, 'cancel', actor);

    // Original instance tries to cancel its stale cached job -> rejects without poisoning cache.
    await expect(f.service.action(job.id, 'cancel', actor)).rejects.toThrow('wecom_onboarding_stale_generation');

    // Next get() on original instance reloads fresh cancelled state from disk.
    expect(f.service.get(job.id, actor)?.status).toBe('cancelled');
    pairGate.resolve({ userid: 'late', verifiedAt: new Date().toISOString() });
  });
});

describe('WeCom onboarding credential cleanup and terminal job cache eviction', () => {
  it('clears pendingCredentials immediately after draft write on both initial failure-after-write and retry recovery', async () => {
    // Part A: writeDraft succeeds, then receipt patch throws stale generation — pendingCredentials must already be gone.
    let fA!: ReturnType<typeof createFixture>;
    let capturedId = '';
    const writeDraftA = vi.fn((filePath: string, content: string, options?: any) => {
      atomicWriteFileSync(filePath, content, options);
      // Advance generation on disk right after writeDraft succeeds so the subsequent patch() throws.
      const receiptPath = filePath.replace(/\.secret$/, '.json');
      const disk = JSON.parse(readFileSync(receiptPath, 'utf8'));
      capturedId = disk.snapshot.id;
      disk.generation += 5;
      writeFileSync(receiptPath, JSON.stringify(disk), { mode: 0o600 });
    });
    fA = createFixture({ writeDraft: writeDraftA });
    const jobA = await fA.service.start({}, actor);
    await vi.waitFor(() => expect(writeDraftA).toHaveBeenCalledTimes(1));
    await new Promise(done => setTimeout(done, 50));
    const internalJobsA: Map<string, any> = (fA.service as any).jobs;
    expect(internalJobsA.get(capturedId || jobA.id)?.pendingCredentials).toBeUndefined();

    // Part B: writeDraft fails once, retry writes draft and must immediately clear pendingCredentials before pairing.
    const pairEntered = deferred<void>();
    const pairRelease = deferred<{ userid: string; verifiedAt: string }>();
    const writeDraftB = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error('transient disk error');
      })
      .mockImplementation((filePath: string, content: string, options?: any) => {
        atomicWriteFileSync(filePath, content, options);
      });
    const fB = createFixture({
      writeDraft: writeDraftB,
      pair: async () => {
        pairEntered.resolve();
        return pairRelease.promise;
      },
    });

    const jobB = await fB.service.start({}, actor);
    await waitForStatus(fB.service, jobB.id, 'failed');
    // Before retry, pendingCredentials is still retained so retry can persist it without a second QR.
    expect((fB.service as any).jobs.get(jobB.id)?.pendingCredentials).toBeTruthy();

    await fB.service.action(jobB.id, 'retry', actor);
    await pairEntered.promise;
    // As soon as retry wrote .secret, pendingCredentials must already be deleted from heap memory.
    expect((fB.service as any).jobs.get(jobB.id)?.pendingCredentials).toBeUndefined();

    pairRelease.resolve({ userid: 'recovered-user', verifiedAt: new Date().toISOString() });
    await waitForStatus(fB.service, jobB.id, 'completed');
  });

  it('evicts completed and expired jobs from memory and keeps jobs Map bounded across repeated list/get calls', async () => {
    let now = 10_000;
    const f = createFixture({ now: () => now });
    const internalJobs: Map<string, unknown> = (f.service as any).jobs;

    // Complete 3 jobs; each must be evicted from internalJobs once settled.
    const completedIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const job = await f.service.start({}, actor);
      await waitForStatus(f.service, job.id, 'completed');
      completedIds.push(job.id);
    }
    await vi.waitFor(() => expect(internalJobs.size).toBe(0));

    // Repeated get()/list()/action() on completed receipts must NOT repopulate internalJobs.
    for (let i = 0; i < 5; i++) {
      expect(f.service.list(actor)).toEqual([]);
      for (const id of completedIds) {
        expect(f.service.get(id, actor)?.status).toBe('completed');
        await expect(f.service.action(id, 'retry', actor)).rejects.toThrow('wecom_onboarding_already_completed');
      }
    }
    expect(internalJobs.size).toBe(0);

    // Expire a job while it is actively waiting in pair(), then let it unwind and verify eviction.
    const pairGate = deferred<{ userid: string; verifiedAt: string }>();
    const fExp = createFixture({
      now: () => now,
      pair: async () => pairGate.promise,
    });
    const expJobs: Map<string, unknown> = (fExp.service as any).jobs;
    const expJob = await fExp.service.start({}, actor);
    await waitForStatus(fExp.service, expJob.id, 'verifying');
    expect(expJobs.size).toBe(1);

    now = expJob.resumeUntil + 1;
    expect(fExp.service.get(expJob.id, actor)?.error).toBe('wecom_onboarding_expired');
    pairGate.resolve({ userid: 'late-expired', verifiedAt: new Date(now).toISOString() });
    await vi.waitFor(() => expect(expJobs.size).toBe(0));

    // Fresh manager reloading disk with both completed and expired receipts must stay at size 0 after list/get.
    const reloadedCompleted = new WecomOnboardingManager(f.options);
    expect(reloadedCompleted.list(actor)).toEqual([]);
    for (const id of completedIds) {
      expect(reloadedCompleted.get(id, actor)?.status).toBe('completed');
    }
    expect((reloadedCompleted as any).jobs.size).toBe(0);

    const reloadedExpired = new WecomOnboardingManager(fExp.options);
    expect(reloadedExpired.list(actor)).toHaveLength(1);
    expect(reloadedExpired.get(expJob.id, actor)?.error).toBe('wecom_onboarding_expired');
    expect((reloadedExpired as any).jobs.size).toBe(0);
  });
});
