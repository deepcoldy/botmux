// A type-ahead message's UserPromptSubmit hook fires while the running turn is
// still the managed origin; the claim route must hand back that message's own
// sidecar from the real store.
import { mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_WAKE_ATTEMPT_WINDOW_MS,
  NATIVE_WAKE_CLAIM_RETRY_MS,
  NATIVE_WAKE_SYNC_WAIT_MS,
} from '../src/services/claude-native-wake.js';

let tmpRoot: string;
let prevDataDir: string | undefined;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-pctx-type-ahead-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = tmpRoot;
});

const { setIpcAuthSecret, startIpcServer } = await import('../src/core/dashboard-ipc-server.js');
const { daemonIpcAuthHeaders } = await import('../src/core/daemon-ipc-auth.js');
const workerPool = await import('../src/core/worker-pool.js');
const { writePromptContext, fingerprintPromptText, prefixOf } = await import('../src/services/prompt-context-store.js');
const {
  dropTypeAheadPromptTurn,
  noteTypeAheadDelivery,
  noteTypeAheadPromptTurn,
} = await import('../src/core/type-ahead-prompt-queue.js');
const { sessionWaiting } = await import('../src/core/session-waiting.js');
const { claimPromptContextEnvelopeWithRetry, claimPromptContextEnvelopeWithLiveOrigin } = await import('../src/services/prompt-context-claim-client.js');

const HOST_SECRET = 'test-ipc-claim-type-ahead-secret';
let handle: Awaited<ReturnType<typeof startIpcServer>> | null = null;

afterEach(async () => {
  vi.useRealTimers();
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function ensureClaimServer(): Promise<void> {
  if (handle) return;
  setIpcAuthSecret(HOST_SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
}

async function claim(
  sessionId: string,
  prompt: string,
  hookPrompt = prompt,
  nativeWakeTaskIds?: string[],
  nativeWakeRequestId?: string,
  nativeWakeDeadlineAt?: number,
): Promise<Response> {
  await ensureClaimServer();
  const path = `/api/sessions/${sessionId}/prompt-ctx/claim`;
  return fetch(`http://127.0.0.1:${handle!.port}${path}`, {
    method: 'POST',
    headers: daemonIpcAuthHeaders({
      secret: HOST_SECRET,
      port: handle!.port,
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json' },
    }),
    body: JSON.stringify({
      fingerprint: fingerprintPromptText(hookPrompt), prefix: prefixOf(hookPrompt),
      nativeWakeTaskIds,
      ...(nativeWakeRequestId ? { nativeWakeRequestId } : {}),
      ...(nativeWakeDeadlineAt !== undefined ? { nativeWakeDeadlineAt } : {}),
    }),
  });
}

const NATIVE_WAKE_PROMPT = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>completed</status>\n</task-notification>';

/** A resolvable signal the test awaits instead of guessing with fixed clock steps. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

/** A live worker that acknowledges each background wake after `ackDelayMs`
 * (never, when it returns undefined, so the caller can end it itself). */
function nativeWakeWorker(
  sessionId: string,
  ackDelayMs: (index: number) => number | undefined,
  onSend?: () => void,
): {
  ds: import('../src/core/types.js').DaemonSession;
  worker: EventEmitter;
  sent: Array<{
    fingerprint?: string;
    prefix?: string;
    nativeWake?: { requestId: string; taskIds: string[]; turnId?: string; dispatchAttempt?: number };
  }>;
  sentAt: number[];
} {
  const worker = new EventEmitter();
  const sent: Array<{
    fingerprint?: string;
    prefix?: string;
    nativeWake?: { requestId: string; taskIds: string[]; turnId?: string; dispatchAttempt?: number };
  }> = [];
  const sentAt: number[] = [];
  const ds = {
    session: { sessionId, status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: { turnId: 'om_current', capability: 'a'.repeat(64) },
    workerGeneration: 1,
    worker: Object.assign(worker, {
      connected: true,
      killed: false,
      send(message: {
        fingerprint?: string;
        prefix?: string;
        nativeWake?: { requestId: string; taskIds: string[]; turnId?: string; dispatchAttempt?: number };
      }) {
        sent.push(message);
        sentAt.push(Date.now());
        onSend?.();
        const delay = ackDelayMs(sent.length - 1);
        const ack = () => worker.emit('message', {
          type: 'prompt_submitted_processed', requestId: message.nativeWake?.requestId, disposition: 'ordinary',
        });
        if (delay === undefined) return;
        setTimeout(ack, delay);
      },
    }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as import('../src/core/types.js').DaemonSession);
  return { ds: ds as unknown as import('../src/core/types.js').DaemonSession, worker, sent, sentAt };
}

async function delayedNativeWakeRetry(
  sessionId: string,
  requestId: string,
  beforeRetry: (fixture: ReturnType<typeof nativeWakeWorker>) => void,
  disposition: 'retained' | 'ordinary' = 'retained',
  initiallyOwnerless = false,
): Promise<{ retry: Response; fixture: ReturnType<typeof nativeWakeWorker> }> {
  await ensureClaimServer();
  vi.useFakeTimers();
  let announceSend!: () => void;
  const sent = new Promise<void>(resolve => { announceSend = resolve; });
  const fixture = nativeWakeWorker(sessionId, () => undefined, announceSend);
  if (initiallyOwnerless) fixture.ds.managedTurnOrigin = undefined;
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const firstPending = claim(sessionId, NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], requestId, deadlineAt);
  await sent;
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_SYNC_WAIT_MS);
  const first = await firstPending;
  expect(first.status).toBe(503);
  expect(await first.json()).toMatchObject({ error: 'native_wake_worker_unconfirmed' });

  let announceRetryLookup!: () => void;
  const retryLookup = new Promise<void>(resolve => { announceRetryLookup = resolve; });
  let retryLookups = 0;
  vi.mocked(workerPool.findActiveBySessionId).mockImplementation((id: string) => {
    if (id === sessionId && ++retryLookups === 1) announceRetryLookup();
    return fixture.ds;
  });
  beforeRetry(fixture);
  const retryPending = claim(sessionId, NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], requestId, deadlineAt);
  await retryLookup;
  fixture.worker.emit('message', {
    type: 'prompt_submitted_processed', requestId, disposition,
  });
  const retry = await retryPending;
  return { retry, fixture };
}

it.each(['revoked', 'stale'] as const)('returns a native wake only after the correct daemon disposition (%s)', async (disposition) => {
  const worker = new EventEmitter();
  const origin = { turnId: 'om_old_turn', capability: 'a'.repeat(64) };
  const ds = {
    session: { sessionId: 'native-wake', status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: origin as typeof origin | undefined,
    workerGeneration: 1,
    worker: Object.assign(worker, { connected: true, killed: false, send(message: { nativeWake: { requestId: string } }) {
      worker.emit('message', { type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition });
      if (disposition === 'revoked') setTimeout(() => { ds.managedTurnOrigin = undefined; }, 20);
    } }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as import('../src/core/types.js').DaemonSession);
  const prompt = '<task-notification>\n<task-id>fixture-task</task-id>';
  const res = await claim('native-wake', prompt, prompt, ['fixture-task']);
  if (disposition === 'revoked') {
    expect(ds.managedTurnOrigin).toBeUndefined();
    expect(res.status).toBe(200);
  } else {
    expect(ds.managedTurnOrigin).toBe(origin);
    expect(res.status).toBe(503);
  }
});

it.each([
  { turnId: 'om_successor', capability: 'b'.repeat(64), policyCapability: 'session-policy' },
  { turnId: 'om_old_turn', capability: 'b'.repeat(64), policyCapability: 'session-policy' },
])('rejects a revoked native wake when another live origin replaces the old one (%s)', async (replacement) => {
  const worker = new EventEmitter();
  const ds = {
    session: { sessionId: 'native-wake-owner-change', status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: { turnId: 'om_old_turn', capability: 'a'.repeat(64), policyCapability: 'session-policy' } as { turnId: string; capability: string; policyCapability: string } | undefined,
    workerGeneration: 1,
    worker: Object.assign(worker, { connected: true, killed: false, send(message: { nativeWake: { requestId: string } }) {
      worker.emit('message', { type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'revoked' });
      setTimeout(() => { ds.managedTurnOrigin = replacement; }, 20);
    } }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as import('../src/core/types.js').DaemonSession);
  const prompt = '<task-notification>\n<task-id>fixture-task</task-id>';
  const res = await claim('native-wake-owner-change', prompt, prompt, ['fixture-task']);
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: 'native_wake_owner_changed' });
});

it('allows a revoked wake after live authority becomes the exact policy-only revocation residue', async () => {
  const worker = new EventEmitter();
  const origin = {
    turnId: 'om_old_turn', capability: 'a'.repeat(64), policyCapability: 'session-policy',
  };
  const ds = {
    session: { sessionId: 'native-wake-policy-residue', status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: origin as typeof origin | { capability: string; policyCapability: string } | undefined,
    workerGeneration: 1,
    worker: Object.assign(worker, { connected: true, killed: false, send(message: { nativeWake: { requestId: string } }) {
      worker.emit('message', { type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'revoked' });
      setTimeout(() => {
        ds.managedTurnOrigin = { capability: 'c'.repeat(64), policyCapability: 'session-policy' };
      }, 20);
    } }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as import('../src/core/types.js').DaemonSession);
  const prompt = '<task-notification>\n<task-id>fixture-task</task-id>';
  const res = await claim('native-wake-policy-residue', prompt, prompt, ['fixture-task']);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

it('rejects a native wake when its worker is unavailable', async () => {
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
    session: { sessionId: 'native-wake-no-worker', status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: { turnId: 'om_old_turn', capability: 'a'.repeat(64) },
    worker: null,
  } as unknown as import('../src/core/types.js').DaemonSession);
  const prompt = '<task-notification>\n<task-id>fixture-task</task-id>';
  const res = await claim('native-wake-no-worker', prompt, prompt, ['fixture-task']);
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: 'native_wake_worker_unavailable' });
});

// A worker that is merely slow used to be indistinguishable from a dead one:
// the daemon answered `native_wake_worker_unavailable` and the hook blocked the
// background completion notice, which then had no way to be delivered again.
it('answers a slow worker with a retryable unconfirmed code and resolves the retry from the same attempt', async () => {
  const { sent } = nativeWakeWorker('native-wake-slow', () => 900);
  const wakeId = 'f'.repeat(32);
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;

  const first = await claim('native-wake-slow', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], wakeId, deadlineAt);
  expect(first.status).toBe(503);
  expect(await first.json()).toMatchObject({ error: 'native_wake_worker_unconfirmed' });

  // The retry is the same wake: the worker sees one submit, not two.
  const retry = await claim('native-wake-slow', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], wakeId, deadlineAt);
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual({ ok: true });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.nativeWake?.requestId).toBe(wakeId);
});

it('queues a second background wake for the same worker behind the first instead of dropping it', async () => {
  const { sent, sentAt } = nativeWakeWorker('native-wake-queue', index => (index === 0 ? 400 : 30));

  const [first, second] = await Promise.all([
    claim('native-wake-queue', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], 'a'.repeat(32)),
    claim('native-wake-queue', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], 'b'.repeat(32)),
  ]);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(sent.map(message => message.nativeWake?.requestId)).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
  // The second send waits for the first acknowledgement, rather than racing both
  // native wake episodes into the same worker.
  expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(300);
});

it('expires a legacy queued wake instead of sending it after the one-shot hook has ended', async () => {
  await ensureClaimServer();
  vi.useFakeTimers();
  let announceFirstSend!: () => void;
  const firstSent = new Promise<void>(resolve => { announceFirstSend = resolve; });
  let announceSecondRoute!: () => void;
  const secondRoute = new Promise<void>(resolve => { announceSecondRoute = resolve; });
  let awaitingSecondRoute = false;
  const fixture = nativeWakeWorker(
    'native-wake-legacy-queue-expiry', index => (index === 0 ? undefined : 0), announceFirstSend,
  );
  const { sent } = fixture;
  vi.mocked(workerPool.findActiveBySessionId).mockImplementation((id: string) => {
    if (id === 'native-wake-legacy-queue-expiry' && awaitingSecondRoute) {
      awaitingSecondRoute = false;
      announceSecondRoute();
    }
    return fixture.ds;
  });
  const runOneShot = async (requestId: string) => {
    const statuses: number[] = [];
    let finishedAt = -1;
    try {
      await claimPromptContextEnvelopeWithRetry(async () => {
        const response = await claim(
          'native-wake-legacy-queue-expiry', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], requestId,
        );
        statuses.push(response.status);
        return response;
      }, {
        retryForMs: 0,
        retryErrorCodes: ['native_wake_worker_unconfirmed'],
        now: () => Date.now(),
      });
    } finally {
      finishedAt = Date.now();
    }
    return { statuses, finishedAt };
  };
  const first = runOneShot('e'.repeat(32));
  await firstSent;
  // The first run (including any currentness lookup) has finished. Therefore
  // the next lookup is exactly the second request entering the route, even when
  // a mutation removes that run guard.
  awaitingSecondRoute = true;
  const second = runOneShot('0'.repeat(32));
  await secondRoute;
  // Both real HTTP requests are inside the route and their server-side wait
  // timers are armed. Advance the fake clock by exactly that window once, then
  // wait for the REAL loopback responses. Pumping a fixed 100x25ms loop without
  // waiting for HTTP delivery let the fake clock run ahead of a loaded event
  // loop and left the hooks parked on unserviced fake timers (#6293).
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_SYNC_WAIT_MS);
  const results = await Promise.all([first, second]);
  expect(results.map(result => result.statuses.at(-1))).toEqual([503, 503]);
  const hooksFinishedAt = Math.max(...results.map(result => result.finishedAt));

  // Drain the predecessor's full ACK window and the queue. The legacy second
  // hook had no retry budget left, so its queued attempt must not reach worker.
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_CLAIM_RETRY_MS);
  expect(sent.map(message => message.nativeWake?.requestId)).toEqual(['e'.repeat(32)]);
  expect(hooksFinishedAt).toBeLessThan(Date.now());
  const expiredRetry = await claim(
    'native-wake-legacy-queue-expiry', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], '0'.repeat(32),
  );
  expect(await expiredRetry.json()).toMatchObject({ error: 'native_wake_attempt_expired' });
  expect(sent).toHaveLength(1);
});

// A wake queued behind one that never acknowledges must not be sent after the
// hook that asked for it already blocked it: the CLI runs nothing for it, so a
// worker told to start it would record a phantom episode.
it('never sends a queued wake after the asking hook ran out of budget', async () => {
  // Start the server before choosing the deadline: claim() otherwise lazily
  // starts it and can spend the whole short test budget before the request.
  setIpcAuthSecret(HOST_SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  const { sent } = nativeWakeWorker('native-wake-expired-budget', () => undefined);
  const deadline = Date.now() + 300;

  const [first, second] = await Promise.all([
    claim('native-wake-expired-budget', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], 'd'.repeat(32), deadline),
    claim('native-wake-expired-budget', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], 'e'.repeat(32), deadline),
  ]);
  expect(first.status).toBe(503);
  expect(second.status).toBe(503);
  expect(await second.json()).toMatchObject({ error: 'native_wake_attempt_expired' });
  expect(sent.map(message => message.nativeWake?.requestId)).toEqual(['d'.repeat(32)]);
});

it.each([
  { wakeCount: 2, lastAckDelayMs: 30 },
  { wakeCount: 3, lastAckDelayMs: 30 },
  { wakeCount: 3, lastAckDelayMs: undefined },
])('keeps $wakeCount queued wakes inside one absolute deadline (last ACK=$lastAckDelayMs)', async ({ wakeCount, lastAckDelayMs }) => {
  await ensureClaimServer();
  const sessionId = `native-wake-queue-deadline-${wakeCount}-${lastAckDelayMs ?? 'none'}`;
  let announceFirstSend!: () => void;
  const firstSent = new Promise<void>(resolve => { announceFirstSend = resolve; });
  let announceNextRoute: (() => void) | undefined;
  const fixture = nativeWakeWorker(
    sessionId, index => (index === wakeCount - 1 ? lastAckDelayMs : undefined), announceFirstSend,
  );
  const { sent, sentAt } = fixture;
  vi.mocked(workerPool.findActiveBySessionId).mockImplementation((id: string) => {
    if (id === sessionId && announceNextRoute) {
      const announce = announceNextRoute;
      announceNextRoute = undefined;
      announce();
    }
    return fixture.ds;
  });
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const runHook = async (requestId: string) => {
    const statuses: number[] = [];
    let finishedAt = -1;
    try {
      await claimPromptContextEnvelopeWithRetry(async () => {
        const response = await claim(
          sessionId, NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], requestId, deadlineAt,
        );
        statuses.push(response.status);
        return response;
      }, {
        retryForMs: NATIVE_WAKE_CLAIM_RETRY_MS,
        retryIntervalMs: 25,
        retryErrorCodes: ['native_wake_worker_unconfirmed'],
        now: () => Date.now(),
        sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
      });
    } finally {
      finishedAt = Date.now();
    }
    return { statuses, finishedAt };
  };
  const requestIds = Array.from({ length: wakeCount }, (_, index) => (index + 3).toString(16).repeat(32));
  const pending: Array<ReturnType<typeof runHook>> = [runHook(requestIds[0]!)];
  await firstSent;
  // Once the first send (and its currentness lookup) has completed, each next
  // lookup belongs to the hook just started below. No fake time advances until
  // every request has deterministically entered the real route.
  for (const requestId of requestIds.slice(1)) {
    const routeEntered = new Promise<void>(resolve => { announceNextRoute = resolve; });
    pending.push(runHook(requestId));
    await routeEntered;
  }
  // Use real timers for the real loopback server. Fake-timer batching in Bun can
  // otherwise advance the client clock independently of actual HTTP delivery.
  const results = await Promise.all(pending);
  const lastResult = results.at(-1)!;

  for (const result of results.slice(0, -1)) expect(result.statuses.at(-1)).toBe(503);
  for (const [index, sentAtMs] of sentAt.entries()) {
    expect(sentAtMs, JSON.stringify({ index, results, sent, sentAt, deadlineAt })).toBeLessThan(deadlineAt);
  }
  expect(lastResult.statuses.at(-1), JSON.stringify({ results, sent, sentAt, deadlineAt }))
    .toBe(lastAckDelayMs === undefined ? 503 : 200);
  expect(sent.map(message => message.nativeWake?.requestId)).toEqual(requestIds);
  expect(sentAt.at(-1)!).toBeLessThanOrEqual(lastResult.finishedAt);
}, 30_000);

it('never sends a queued wake to its old worker after a replacement has refused the retry', async () => {
  await ensureClaimServer();
  vi.useFakeTimers();
  const sessionId = 'native-wake-queue-worker-replacement';
  let announceFirstSend!: () => void;
  const firstSent = new Promise<void>(resolve => { announceFirstSend = resolve; });
  let announceSecondRoute!: () => void;
  const secondRoute = new Promise<void>(resolve => { announceSecondRoute = resolve; });
  let awaitingSecondRoute = false;
  // The client retry sleep is gated by a signal rather than pumped in fixed
  // fake-clock steps: real loopback HTTP delivery must never race the fake
  // clock (#6293).
  const retrySleepGate = deferred<void>();
  const firstResponse = [deferred<string | undefined>(), deferred<string | undefined>()];
  const retryResponse = [deferred<string | undefined>(), deferred<string | undefined>()];
  const retryRoute = [deferred<void>(), deferred<void>()];
  let retryRoutesRemaining = 0;
  let retryRouteIndex = 0;
  const fixture = nativeWakeWorker(sessionId, index => (index === 0 ? undefined : 0), announceFirstSend);
  const { sent, sentAt } = fixture;
  let secondRouteLookups = 0;
  let retryLookups = 0;
  vi.mocked(workerPool.findActiveBySessionId).mockImplementation((id: string) => {
    if (id === sessionId) {
      // The route snapshots the epoch before reading the body and refreshes the
      // session afterwards. Release the fake clock only at that post-body lookup.
      if (awaitingSecondRoute && ++secondRouteLookups === 2) {
        awaitingSecondRoute = false;
        announceSecondRoute();
      }
      if (retryRoutesRemaining > 0 && ++retryLookups % 2 === 0) {
        retryRoutesRemaining -= 1;
        retryRoute[retryRouteIndex++]?.resolve();
      }
    }
    return fixture.ds;
  });
  const startedAt = Date.now();
  const deadlineAt = startedAt + NATIVE_WAKE_CLAIM_RETRY_MS;
  const runHook = async (requestId: string, hookIndex: number) => {
    const statuses: number[] = [];
    const errors: unknown[] = [];
    let finishedAt = -1;
    try {
      await claimPromptContextEnvelopeWithRetry(async () => {
        const response = await claim(sessionId, NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], requestId, deadlineAt);
        statuses.push(response.status);
        const answer = await response.clone().json().catch(() => undefined) as { error?: unknown } | undefined;
        errors.push(answer?.error);
        if (statuses.length === 1) firstResponse[hookIndex]!.resolve(answer?.error as string | undefined);
        if (statuses.length === 2) retryResponse[hookIndex]!.resolve(answer?.error as string | undefined);
        return response;
      }, {
        retryForMs: NATIVE_WAKE_CLAIM_RETRY_MS,
        retryIntervalMs: 25,
        retryErrorCodes: ['native_wake_worker_unconfirmed'],
        now: () => Date.now(),
        // Released by the test only after the old worker has been retired.
        sleep: () => retrySleepGate.promise,
      });
    } finally {
      finishedAt = Date.now();
    }
    return { statuses, errors, finishedAt };
  };
  const requestIds = ['b'.repeat(32), 'c'.repeat(32)];
  const pending: Array<ReturnType<typeof runHook>> = [runHook(requestIds[0]!, 0)];
  await firstSent;
  awaitingSecondRoute = true;
  pending.push(runHook(requestIds[1]!, 1));
  await secondRoute;

  // Let both requests complete their first synchronous wait and answer
  // unconfirmed, then observe the REAL responses before retiring the worker.
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_SYNC_WAIT_MS);
  await Promise.all(firstResponse.map(signal => signal.promise));

  const replacement = Object.assign(new EventEmitter(), {
    connected: true, killed: false, send: vi.fn(),
  });
  fixture.ds.worker = replacement as unknown as import('../src/core/types.js').DaemonSession['worker'];

  // Release the retries only after the worker swap, and wait until both retry
  // requests have actually entered the real route before advancing the clock.
  retryRoutesRemaining = 2;
  retryRouteIndex = 0;
  retrySleepGate.resolve();
  await Promise.all(retryRoute.map(signal => signal.promise));
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_SYNC_WAIT_MS);
  // The retry itself must be refused by the replacement worker path, not by
  // the ACK window expiring first.
  await expect(Promise.all(retryResponse.map(signal => signal.promise)))
    .resolves.toEqual(['native_wake_worker_unavailable', 'native_wake_worker_unavailable']);
  const results = await Promise.all(pending);
  for (const result of results) {
    expect(result.statuses.at(-1)).toBe(503);
    expect(result.errors.at(-1)).toBe('native_wake_worker_unavailable');
    expect(result.finishedAt).toBeLessThan(startedAt + NATIVE_WAKE_ATTEMPT_WINDOW_MS);
  }

  // The first attempt's ACK window now closes, but the retired worker must not
  // receive the queued second wake after both hooks have already refused it.
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_ATTEMPT_WINDOW_MS);
  expect(sent.map(message => message.nativeWake?.requestId), JSON.stringify({ results, sentAt }))
    .toEqual([requestIds[0]]);
  expect(replacement.send).not.toHaveBeenCalled();
});

it('rejects an old retained ACK after the owner changes to a successor', async () => {
  const { retry, fixture } = await delayedNativeWakeRetry('native-wake-retry-owner-change', '5'.repeat(32), ({ ds }) => {
    ds.managedTurnOrigin = { turnId: 'om_successor', capability: 'b'.repeat(64) };
  });
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_owner_changed' });
  expect(fixture.sent).toHaveLength(1);
});

it('rejects an old ordinary ACK after the owner changes to a successor', async () => {
  const { retry, fixture } = await delayedNativeWakeRetry('native-wake-retry-ordinary-owner-change', 'f'.repeat(32), ({ ds }) => {
    ds.managedTurnOrigin = { turnId: 'om_successor', capability: 'b'.repeat(64) };
  }, 'ordinary');
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_owner_changed' });
  expect(fixture.sent).toHaveLength(1);
});

it('rejects an ordinary ACK when an ownerless session becomes managed', async () => {
  const { retry } = await delayedNativeWakeRetry('native-wake-retry-ownerless-to-managed', 'e'.repeat(32), ({ ds }) => {
    ds.managedTurnOrigin = { turnId: 'om_new_owner', capability: 'b'.repeat(64) };
  }, 'ordinary', true);
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_owner_changed' });
});

it('allows an ordinary ACK while an ownerless session stays ownerless', async () => {
  const { retry } = await delayedNativeWakeRetry(
    'native-wake-retry-ownerless-stable', 'd'.repeat(32), () => {}, 'ordinary', true,
  );
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual({ ok: true });
});

it('rejects an ABA owner replacement even when turn id and capability return to the same values', async () => {
  const { retry, fixture } = await delayedNativeWakeRetry('native-wake-retry-owner-aba', '6'.repeat(32), ({ ds }) => {
    const original = ds.managedTurnOrigin!;
    ds.managedTurnOrigin = { turnId: 'om_intermediate', capability: 'b'.repeat(64) };
    ds.managedTurnOrigin = { ...original };
  });
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_owner_changed' });
  expect(fixture.sent).toHaveLength(1);
});

it('rejects an in-place owner capability mutation using the original field snapshot', async () => {
  const { retry, fixture } = await delayedNativeWakeRetry('native-wake-retry-owner-in-place', 'c'.repeat(32), ({ ds }) => {
    ds.managedTurnOrigin!.capability = 'b'.repeat(64);
  });
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_owner_changed' });
  expect(fixture.sent).toHaveLength(1);
});

it('does not accept an old worker ACK after same-generation worker replacement', async () => {
  const { retry, fixture } = await delayedNativeWakeRetry('native-wake-retry-worker-change', '7'.repeat(32), ({ ds }) => {
    ds.worker = Object.assign(new EventEmitter(), {
      connected: true, killed: false, send: vi.fn(),
    }) as unknown as import('../src/core/types.js').DaemonSession['worker'];
  });
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_worker_unavailable' });
  expect(fixture.sent).toHaveLength(1);
});

it('does not accept an old generation ACK after a generation change on the same worker handle', async () => {
  const { retry, fixture } = await delayedNativeWakeRetry('native-wake-retry-generation-change', '8'.repeat(32), ({ ds }) => {
    ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
  });
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_worker_unavailable' });
  expect(fixture.sent).toHaveLength(1);
});

it.each([
  {
    name: 'task ids only',
    secondPrompt: NATIVE_WAKE_PROMPT,
    secondTaskIds: ['another-task'],
    moveDeadlineAt: false,
  },
  {
    name: 'fingerprint and prefix only',
    secondPrompt: '<task-notification>\n<task-id>another-task</task-id>\n<status>completed</status>\n</task-notification>',
    secondTaskIds: ['fixture-task'],
    moveDeadlineAt: false,
  },
  {
    name: 'absolute deadline only',
    secondPrompt: NATIVE_WAKE_PROMPT,
    secondTaskIds: ['fixture-task'],
    moveDeadlineAt: true,
  },
])('rejects same-id reuse when $name changes', async ({ secondPrompt, secondTaskIds, moveDeadlineAt }) => {
  await ensureClaimServer();
  vi.useFakeTimers();
  const sessionId = `native-wake-payload-${moveDeadlineAt ? 'deadline' : secondTaskIds[0]}`;
  const worker = new EventEmitter();
  const sent: Array<{ nativeWake: { requestId: string; taskIds: string[] } }> = [];
  const ds = {
    session: { sessionId, status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: { turnId: 'om_current', capability: 'a'.repeat(64) },
    workerGeneration: 1,
    worker: Object.assign(worker, {
      connected: true,
      killed: false,
      send(message: { nativeWake: { requestId: string; taskIds: string[] } }) {
        sent.push(message);
        worker.emit('message', {
          type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'retained',
        });
      },
    }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as import('../src/core/types.js').DaemonSession);
  const requestId = '9'.repeat(32);
  const deadlineAt = Date.now() + 1_000;
  const first = await claim(sessionId, NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], requestId, deadlineAt);
  expect(first.status).toBe(200);

  const second = await claim(
    sessionId, secondPrompt, secondPrompt, secondTaskIds, requestId, moveDeadlineAt ? deadlineAt + 1 : deadlineAt,
  );
  expect(second.status).toBe(503);
  expect(await second.json()).toMatchObject({ error: 'native_wake_request_conflict' });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.nativeWake.taskIds).toEqual(['fixture-task']);
});

it('rejects a native wake deadline beyond the bounded queue window before sending', async () => {
  await ensureClaimServer();
  vi.useFakeTimers();
  const { sent } = nativeWakeWorker('native-wake-invalid-deadline', () => 0);
  const res = await claim(
    'native-wake-invalid-deadline', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], 'a'.repeat(32),
    Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS + 1,
  );
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: 'native_wake_invalid_request' });
  expect(sent).toHaveLength(0);
});

it('rejects a malformed request id instead of minting a new id per retry', async () => {
  const { sent } = nativeWakeWorker('native-wake-invalid-id', () => undefined);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await claim('native-wake-invalid-id', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], 'not-a-request-id');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'native_wake_invalid_request' });
  }
  expect(sent).toHaveLength(0);
});

it('still reports a dead worker as unavailable rather than as unconfirmed', async () => {
  const { worker, sent } = nativeWakeWorker('native-wake-exit', () => undefined);
  const wakeId = 'c'.repeat(32);
  const pending = claim('native-wake-exit', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], wakeId);
  await new Promise<void>(resolve => setTimeout(resolve, 50));
  worker.emit('exit', 1);
  const res = await pending;
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: 'native_wake_worker_unavailable' });
  expect(sent).toHaveLength(1);
});

it('rejects an invalid native task list without consuming the matching IM context', async () => {
  const worker = new EventEmitter();
  const send = vi.fn();
  const ds = {
    session: { sessionId: 'native-wake-invalid', status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: { turnId: 'om_old_turn', capability: 'a'.repeat(64) },
    workerGeneration: 1,
    worker: Object.assign(worker, { connected: true, killed: false, send }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as import('../src/core/types.js').DaemonSession);
  const prompt = `<task-notification>\n${Array.from({ length: 17 }, (_, i) => `<task-id>task-${i}</task-id>`).join('\n')}\n<status>completed</status>`;
  writePromptContext('native-wake-invalid', 'om_old_turn', prompt, 'IM context');
  const taskIds = Array.from({ length: 17 }, (_, i) => `task-${i}`);

  const native = await claim('native-wake-invalid', prompt, prompt, taskIds);
  expect(native.status).toBe(503);
  expect(await native.json()).toMatchObject({ error: 'native_wake_invalid_request' });
  expect(send).not.toHaveBeenCalled();

  // The failed native request did not pop the sidecar or emit an ordinary submit.
  const ordinary = await claim('native-wake-invalid', prompt);
  expect(ordinary.status).toBe(200);
  expect(await ordinary.json()).toEqual({ ok: true, envelope: 'IM context' });
});

describe('prompt-ctx claim for a type-ahead message', () => {
  it('returns the queued turn\'s own envelope while the earlier turn is still running', async () => {
    const ds = {
      session: { sessionId: 's-type-ahead', status: 'active' },
      managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
      larkAppId: 'app-1',
      typeAheadPromptTurnIds: ['om_queued'],
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as any);
    writePromptContext('s-type-ahead', 'om_queued', '插一句：顺便把评审也提了', '<sender name="董思琪" />');

    const res = await claim('s-type-ahead', '插一句：顺便把评审也提了');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, envelope: '<sender name="董思琪" />' });
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
    expect((await claim('s-type-ahead', '插一句：顺便把评审也提了')).status).toBe(404);
  });

  it('does not hand out a sidecar of a turn the worker never reported as type-ahead', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-unreported', status: 'active' },
      managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
      larkAppId: 'app-1',
    } as any);
    writePromptContext('s-unreported', 'om_other', '继续', '<sender name="someone" />');

    const res = await claim('s-unreported', '继续');

    expect(res.status).toBe(404);
  });

  it('fails open without consuming either sidecar when a missed turn and a later turn share a fingerprint', async () => {
    const ds = {
      session: { sessionId: 's-ambiguous', status: 'active' },
      managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
      larkAppId: 'app-1',
      typeAheadPromptTurnIds: ['om_missed', 'om_later'],
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as any);
    writePromptContext('s-ambiguous', 'om_missed', '继续', 'OLD_ENVELOPE');
    writePromptContext('s-ambiguous', 'om_later', '继续', 'NEW_ENVELOPE');

    expect((await claim('s-ambiguous', '继续')).status).toBe(404);
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_missed', 'om_later']);

    // The old turn's eventual drop removes only its own candidate. The later
    // hook can then claim its own envelope instead of inheriting the old one.
    dropTypeAheadPromptTurn(ds as any, 'om_missed');
    const res = await claim('s-ambiguous', '继续');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, envelope: 'NEW_ENVELOPE' });
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
  });

  it('also fails open on ambiguous prefix matches while a later exact match wins globally', async () => {
    const common = 'abcdefghijklmnopqrstuvwxyz一二三四五六七八九十';
    const oldPrompt = `${common}-old-tail`;
    const newPrompt = `${common}-new-tail`;
    const ds = {
      session: { sessionId: 's-prefix', status: 'active' },
      managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
      larkAppId: 'app-1',
      typeAheadPromptTurnIds: ['om_old', 'om_new'],
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as any);
    writePromptContext('s-prefix', 'om_old', oldPrompt, 'OLD_ENVELOPE');
    writePromptContext('s-prefix', 'om_new', newPrompt, 'NEW_ENVELOPE');

    // Neither full fingerprint matches: two prefix candidates must not be popped.
    expect((await claim('s-prefix', newPrompt, `${common}-corrupted-tail`)).status).toBe(404);
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_old', 'om_new']);

    // With an exact match for the new turn, the old turn's matching prefix must
    // not win merely because it appeared earlier in the queue.
    const res = await claim('s-prefix', newPrompt);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, envelope: 'NEW_ENVELOPE' });
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_old']);
  });

  it('retries a 404 after the registration crosses the claim response boundary', async () => {
    const ds = {
      session: { sessionId: 's-delayed', status: 'active' },
      managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
      larkAppId: 'app-1',
      typeAheadPromptTurnIds: [] as string[],
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as any);
    writePromptContext('s-delayed', 'om_delayed', '继续', 'DELAYED_ENVELOPE');
    let attempts = 0;
    const envelope = await claimPromptContextEnvelopeWithRetry(async () => {
      attempts++;
      const res = await claim('s-delayed', '继续');
      if (attempts === 1) {
        expect(res.status).toBe(404);
        // The 404 is already on the wire when the worker's queued IPC lands.
        ds.typeAheadPromptTurnIds = ['om_delayed'];
      }
      return res;
    }, { retryForMs: 200, retryIntervalMs: 1 });

    expect(envelope).toBe('DELAYED_ENVELOPE');
    expect(attempts).toBe(2);
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
  });

  it('re-reads capability auth after a 404 so an advance cannot turn the retry into a stale 403', async () => {
    const capA = 'a'.repeat(64);
    const capB = 'b'.repeat(64);
    const ds = {
      session: { sessionId: 's-capability', status: 'active' },
      managedTurnOrigin: { capability: capA, turnId: 'om_A' },
      larkAppId: 'app-1',
      typeAheadPromptTurnIds: [] as string[],
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as any);
    writePromptContext('s-capability', 'om_B', '继续', 'CAPABILITY_ENVELOPE');
    // Start the authenticated server without registering the queued candidate.
    expect((await claim('s-capability', '继续')).status).toBe(404);

    let origin = { capability: capA, turnId: 'om_A' };
    let attempts = 0;
    const envelope = await claimPromptContextEnvelopeWithLiveOrigin({
      fingerprint: fingerprintPromptText('继续'),
      prefix: prefixOf('继续'),
      readOrigin: () => origin,
      request: async body => {
        attempts++;
        const path = '/api/sessions/s-capability/prompt-ctx/claim';
        const res = await fetch(`http://127.0.0.1:${handle!.port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (attempts === 1) {
          expect(res.status).toBe(404);
          origin = { capability: capB, turnId: 'om_B' };
          ds.managedTurnOrigin = { capability: capB, turnId: 'om_B' };
          ds.typeAheadPromptTurnIds = ['om_B'];
        }
        return res;
      },
    }, { retryForMs: 200, retryIntervalMs: 1 });

    expect(envelope).toBe('CAPABILITY_ENVELOPE');
    expect(attempts).toBe(2);
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
  });

  it.each(['claim-before-delivery', 'delivery-before-claim'] as const)(
    'keeps Claude Code previous_turn projection on Steer across prompt-ctx claim (%s)',
    async (ordering) => {
      const ds = {
        session: { sessionId: `s-wait-${ordering}`, status: 'active', rootMessageId: 'om_root', cliId: 'claude-code' },
        worker: { killed: false },
        workerGeneration: 1,
        currentTurnId: 'om_queued',
        lastScreenStatus: 'working',
        captureIdentity: { workerGeneration: 1, revision: 1, turnId: 'om_running', dispatchAttempt: 1 },
        streamCardDisplayTarget: {
          messageId: 'om_card', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_queued',
        },
        managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
        larkAppId: 'app-1',
      } as any;
      vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
      writePromptContext(ds.session.sessionId, 'om_queued', '插一句：顺便查下日志', '<sender name="Alice" />');

      noteTypeAheadPromptTurn(ds, 'om_queued', 'write-1');
      expect(sessionWaiting(ds, 1_000)?.dispatch).toEqual({ state: 'pending', cliId: 'claude-code' });

      if (ordering === 'claim-before-delivery') {
        const res = await claim(ds.session.sessionId, '插一句：顺便查下日志');
        expect(res.status).toBe(200);
        expect(ds.typeAheadPromptTurnIds).toEqual([]);
        expect(sessionWaiting(ds, 1_001)?.dispatch).toEqual({ state: 'pending', cliId: 'claude-code' });

        noteTypeAheadDelivery(ds, 'om_queued', 'write-1', { channel: 'adapter-write' });
        expect(sessionWaiting(ds, 1_002)?.dispatch).toEqual({ state: 'steer', cliId: 'claude-code' });
      } else {
        noteTypeAheadDelivery(ds, 'om_queued', 'write-1', { channel: 'adapter-write' });
        expect(sessionWaiting(ds, 1_001)?.dispatch).toEqual({ state: 'steer', cliId: 'claude-code' });

        const res = await claim(ds.session.sessionId, '插一句：顺便查下日志');
        expect(res.status).toBe(200);
        expect(ds.typeAheadPromptTurnIds).toEqual([]);
        expect(sessionWaiting(ds, 1_002)?.dispatch).toEqual({ state: 'steer', cliId: 'claude-code' });
      }

      // Duplicate claim still returns 404, and retiring the turn clears claimed/delivery state.
      expect((await claim(ds.session.sessionId, '插一句：顺便查下日志')).status).toBe(404);
      dropTypeAheadPromptTurn(ds, 'om_queued');
      expect(ds.typeAheadClaimedTurnIds).toBeUndefined();
      expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
      expect(sessionWaiting(ds, 1_003)?.dispatch).toEqual({ state: 'pending', cliId: 'claude-code' });
    },
  );
});
