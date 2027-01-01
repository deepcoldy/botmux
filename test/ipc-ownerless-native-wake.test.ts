// A background task often settles after the turn that launched it has ended (a
// scheduled turn never retains its authority). The isolated hook then has no
// capability to present, and refusing it loses the completion notice for good.
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { BackgroundTurnAuthorityHold } from '../src/core/background-turn-authority.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import { resetOriginAuthRefusalLogCache, setIpcAuthSecret, startIpcServer } from '../src/core/dashboard-ipc-server.js';
import { PEER_SCAN_BUDGET_MS, readProcStart } from '../src/core/loopback-peer-process.js';
import { beginManagedTurnOriginPending, noteManagedTurnPublication, settleManagedTurnOriginPending } from '../src/core/managed-turn-epoch.js';
import * as workerPool from '../src/core/worker-pool.js';
import { NATIVE_WAKE_CLAIM_RETRY_MS, NATIVE_WAKE_SYNC_WAIT_MS } from '../src/services/claude-native-wake.js';
import { fingerprintPromptText, prefixOf, writePromptContext } from '../src/services/prompt-context-store.js';
import { spawnTsEval } from './helpers/ts-runner.js';
import { loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const SID = 'ownerless-wake';
const PROMPT = '<task-notification>\n<task-id>task-1</task-id>\n<status>completed</status>';
const LIVE = { turnId: 'om_live', capability: 'a'.repeat(64) };
let handle: Awaited<ReturnType<typeof startIpcServer>>;
let root: string;
let previous: string | undefined;
let send: ReturnType<typeof vi.fn>;
let ds: any;
let worker: any;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'botmux-ownerless-wake-'));
  previous = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = root;
  resetOriginAuthRefusalLogCache();
  worker = new EventEmitter();
  send = vi.fn((message: any) => {
    if (message.nativeWake) worker.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
    });
  });
  const start = readProcStart(process.pid, '/proc');
  ds = {
    session: { sessionId: SID, status: 'active', cliId: 'claude-code' },
    chatId: 'oc_wake', larkAppId: 'cli_wake', workerGeneration: 1, managedTurnOrigin: undefined,
    localProcessAttestation: {
      workerGeneration: 1, cliPid: process.pid, cliProcStart: start, nativeWakeOwnerlessFence: true,
    },
    worker: Object.assign(worker, { pid: process.pid, connected: true, killed: false, send }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => (id === SID ? ds : undefined));
  setIpcAuthSecret('ownerless-wake-secret');
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  vi.useRealTimers();
  await handle.close();
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

interface ClaimOptions {
  requestId?: string;
  deadlineAt?: number;
  origin?: { turnId?: string; capability: string; dispatchAttempt?: number };
}
const url = () => `http://127.0.0.1:${handle.port}/api/sessions/${SID}/prompt-ctx/claim`;
const payload = (native = true, opts: ClaimOptions = {}) => JSON.stringify({
  fingerprint: fingerprintPromptText(PROMPT), prefix: prefixOf(PROMPT),
  ...(native ? {
    nativeWakeTaskIds: ['task-1'],
    ...(opts.requestId ? { nativeWakeRequestId: opts.requestId } : {}),
    ...(opts.deadlineAt !== undefined ? { nativeWakeDeadlineAt: opts.deadlineAt } : {}),
    ...(opts.origin ? {
      originCapability: opts.origin.capability,
      ...(opts.origin.turnId ? { originTurnId: opts.origin.turnId } : {}),
      ...(opts.origin.dispatchAttempt !== undefined ? { originDispatchAttempt: opts.origin.dispatchAttempt } : {}),
    } : {}),
  } : {}),
});
/** Unsigned unless the case explicitly supplies a live-turn capability. */
async function claim(native = true, opts: ClaimOptions = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(url(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload(native, opts) });
  return { status: res.status, body: await res.json() };
}
function memberOfSession(proven: boolean, duringLookup?: () => void): void {
  vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementation(async () => {
    duringLookup?.();
    return { ok: true, peer: { pid: 4242 } } as any;
  });
  vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockImplementation(() => (proven ? ds : null));
}

function publishLiveTurn(turn = LIVE): void {
  noteManagedTurnPublication(ds, turn);
  ds.managedTurnOrigin = turn;
}
const newWakeRequestId = (): string => randomBytes(16).toString('hex');

function installRealWorkerHandler(live = true) {
  const authority = new ActiveTurnAuthority();
  if (live) {
    authority.reserve({ turnId: LIVE.turnId });
    authority.markStarted({ turnId: LIVE.turnId });
  }
  const wire: any[] = [];
  const publishScreenStatus = vi.fn();
  const env: any = {
    activeTurnAuthority: authority,
    backgroundAuthorityHold: new BackgroundTurnAuthorityHold(),
    isPromptReady: true,
    promptReadinessRevision: 0,
    revokePromptReadiness: () => { env.isPromptReady = false; },
    idleDetector: { reset: vi.fn() },
    idleTranscriptSettle: { cancel: vi.fn() },
    cancelAllIdleTranscriptSettles: vi.fn(),
    writtenInputs: { takeSubmittedIdentity: () => undefined },
    inFlightKeepaliveFingerprints: new Map(),
    KEEPALIVE_HOOK_CLAIM_MS: 10_000,
    publishScreenStatus,
    send: (message: any) => { wire.push(message); worker.emit('message', message); },
    log: vi.fn(),
  };
  const handleMessage = loadWorkerMessageHandler('prompt_submitted', env);
  return { authority, env, wire, publishScreenStatus, handleMessage };
}
const nativeEpisodes = (wire: any[]) => wire.filter(message => message.type === 'direct_submit_started');

it('delivers the wake of an ended turn to the worker without naming an owner', async () => {
  memberOfSession(true);
  expect(await claim()).toEqual({ status: 200, body: { ok: true } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0].nativeWake).toEqual({
    requestId: expect.any(String), taskIds: ['task-1'], ownerlessAdmission: true,
  });
  expect(ds.managedTurnOrigin).toBeUndefined();
});

it('accepts a session that retains only its anonymous policy residue', async () => {
  ds.managedTurnOrigin = { capability: 'c'.repeat(64), policyCapability: 'session-policy' };
  memberOfSession(true);
  expect((await claim()).status).toBe(200);
});

it('accepts the exact policy residue produced by an ownerless wake revocation', async () => {
  ds.managedTurnOrigin = { capability: 'c'.repeat(64), policyCapability: 'session-policy' };
  memberOfSession(true);
  send.mockImplementation((message: any) => {
    ds.managedTurnOrigin = { capability: 'd'.repeat(64), policyCapability: 'session-policy' };
    worker.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'revoked',
    });
  });
  expect(await claim()).toEqual({ status: 200, body: { ok: true } });
});

it('accepts ordinary ACK completion after an anonymous capability rotation with no live turn', async () => {
  ds.managedTurnOrigin = { capability: 'c'.repeat(64), policyCapability: 'session-policy' };
  memberOfSession(true);
  send.mockImplementation((message: any) => {
    ds.managedTurnOrigin = { capability: 'z'.repeat(64), policyCapability: 'session-policy' };
    worker.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
    });
  });
  expect(await claim()).toEqual({ status: 200, body: { ok: true } });
});

it('refuses a caller outside the session process tree', async () => {
  memberOfSession(false);
  expect(await claim()).toEqual({ status: 403, body: { ok: false, error: 'origin_unproven' } });
  expect(send).not.toHaveBeenCalled();
});

it('refuses ownerless admission before send when the worker has not advertised its fence', async () => {
  delete ds.localProcessAttestation.nativeWakeOwnerlessFence;
  memberOfSession(true);
  expect(await claim()).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unavailable' } });
  expect(attestation.resolveLoopbackPeerProcesses).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('never accepts process membership in place of a live turn capability', async () => {
  publishLiveTurn();
  memberOfSession(true);
  expect((await claim()).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});

it('refuses when a turn goes live during the peer lookup', async () => {
  memberOfSession(true, () => { publishLiveTurn(); });
  expect(await claim()).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).not.toHaveBeenCalled();
});

it('accepts a late live-turn capability on a frozen long-deadline retry after 403', async () => {
  publishLiveTurn();
  const requestId = newWakeRequestId();
  // The hook chooses this budget from an empty relay before the first attempt;
  // the absolute deadline is frozen while credentials are re-read per retry.
  const deadlineAt = Date.now() + PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS;
  expect(await claim(true, { requestId, deadlineAt })).toMatchObject({
    status: 403, body: { error: 'origin_unproven' },
  });
  const retry = await claim(true, { requestId, deadlineAt, origin: LIVE });
  expect(retry.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0].nativeWake).toMatchObject({ requestId, turnId: LIVE.turnId });
});

it('refuses when a turn goes live during the worker round trip', async () => {
  memberOfSession(true);
  send.mockImplementation((message: any) => {
    publishLiveTurn();
    worker.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'revoked',
    });
  });
  expect(await claim()).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
});

it('does not open ordinary claims or meeting receivers to process membership', async () => {
  memberOfSession(true);
  writePromptContext(SID, 'om_old', PROMPT, 'IM context');
  expect((await claim(false)).status).toBe(403);
  ds.session.vcMeetingReceiver = {};
  expect((await claim()).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});

it('fences a worker-ahead live authority before any native episode or readiness change', async () => {
  memberOfSession(true);
  const real = installRealWorkerHandler();
  send.mockImplementation((message: any) => { void real.handleMessage(message); });
  const response = await claim();
  expect(response).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(real.authority.snapshot()?.turnId).toBe(LIVE.turnId);
  expect(nativeEpisodes(real.wire)).toEqual([]);
  expect(real.publishScreenStatus).not.toHaveBeenCalled();
  expect(real.env.isPromptReady).toBe(true);
  expect(real.wire).toContainEqual(expect.objectContaining({
    type: 'prompt_submitted_processed', disposition: 'stale',
  }));
});

it('rejects an ownerless-live-ownerless ABA through the worker fence, not a late 200', async () => {
  memberOfSession(true);
  const real = installRealWorkerHandler();
  send.mockImplementation((message: any) => {
    publishLiveTurn();
    void real.handleMessage(message);
    ds.managedTurnOrigin = undefined;
  });
  const response = await claim();
  expect(response).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(nativeEpisodes(real.wire)).toEqual([]);
  expect(real.publishScreenStatus).not.toHaveBeenCalled();
});

it('rechecks a queued ownerless wake before its actual send', async () => {
  memberOfSession(true);
  const real = installRealWorkerHandler(false);
  send.mockImplementation(() => undefined); // Hold the first ACK so the second wake queues.
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const firstRequestId = newWakeRequestId();
  const secondRequestId = newWakeRequestId();
  const firstPending = claim(true, { requestId: firstRequestId, deadlineAt });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const secondPending = claim(true, { requestId: secondRequestId, deadlineAt });
  await vi.waitFor(() => expect(attestation.attestSessionProcessLoopbackPeer).toHaveBeenCalledTimes(2));
  await new Promise(resolve => setTimeout(resolve, 0));
  real.authority.reserve({ turnId: LIVE.turnId });
  real.authority.markStarted({ turnId: LIVE.turnId });
  publishLiveTurn();
  worker.emit('message', {
    type: 'prompt_submitted_processed', requestId: firstRequestId, disposition: 'ordinary',
  });
  const [first, second] = await Promise.all([firstPending, secondPending]);
  expect(first).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(second).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(nativeEpisodes(real.wire)).toEqual([]);
});

it('rejects a queued ABA even when no contract-order metadata exists', async () => {
  memberOfSession(true);
  let holdFirst = true;
  send.mockImplementation((message: any) => {
    if (holdFirst) { holdFirst = false; return; }
    worker.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
    });
  });
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const firstRequestId = newWakeRequestId();
  const secondRequestId = newWakeRequestId();
  const firstPending = claim(true, { requestId: firstRequestId, deadlineAt });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const secondPending = claim(true, { requestId: secondRequestId, deadlineAt });
  await vi.waitFor(() => expect(attestation.attestSessionProcessLoopbackPeer).toHaveBeenCalledTimes(2));
  await new Promise(resolve => setTimeout(resolve, 0));
  publishLiveTurn();
  ds.managedTurnOrigin = undefined;
  worker.emit('message', {
    type: 'prompt_submitted_processed', requestId: firstRequestId, disposition: 'ordinary',
  });
  const [first, second] = await Promise.all([firstPending, secondPending]);
  expect(first).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(second).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps ownerless admission on the attempt when a retry uses the new capability', async () => {
  memberOfSession(true);
  vi.useFakeTimers();
  let announceSend!: () => void;
  const firstSent = new Promise<void>(resolve => { announceSend = resolve; });
  send.mockImplementation(() => { announceSend(); });
  const requestId = newWakeRequestId();
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const firstPending = claim(true, { requestId, deadlineAt });
  await firstSent;
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_SYNC_WAIT_MS);
  expect(await firstPending).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });

  publishLiveTurn();
  worker.emit('message', {
    type: 'prompt_submitted_processed', requestId, disposition: 'revoked',
  });
  const retry = await claim(true, { requestId, deadlineAt, origin: LIVE });
  expect(retry).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).toHaveBeenCalledTimes(1);
});

it('rejects a live-turn retry even while the ownerless attempt is still unconfirmed', async () => {
  memberOfSession(true);
  let announceSend!: () => void;
  const firstSent = new Promise<void>(resolve => { announceSend = resolve; });
  send.mockImplementation(() => { announceSend(); });
  const requestId = newWakeRequestId();
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const firstPending = claim(true, { requestId, deadlineAt });
  await firstSent;
  expect(await firstPending).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });

  publishLiveTurn();
  const retry = await claim(true, { requestId, deadlineAt, origin: LIVE });
  expect(retry).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).toHaveBeenCalledTimes(1);
});

it('rejects an ownerless-live-ownerless ABA completed during peer lookup', async () => {
  let releasePeer!: (value: any) => void;
  let announceLookup!: () => void;
  const peerPromise = new Promise<any>(resolve => { releasePeer = resolve; });
  const lookup = new Promise<void>(resolve => { announceLookup = resolve; });
  vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementation(() => {
    announceLookup();
    return peerPromise;
  });
  vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockImplementation(() => ds);
  const requestId = newWakeRequestId();
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const pending = claim(true, { requestId, deadlineAt });
  await lookup;
  publishLiveTurn();
  ds.managedTurnOrigin = undefined;
  releasePeer({ ok: true, peer: { pid: 4242 } });
  const response = await pending;
  expect(response).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).not.toHaveBeenCalled();
});

it('keeps the first admission epoch through pending and rejects the same requestId after it clears', async () => {
  let releasePeer!: (value: any) => void;
  let announceLookup!: () => void;
  const peerPromise = new Promise<any>(resolve => { releasePeer = resolve; });
  const lookup = new Promise<void>(resolve => { announceLookup = resolve; });
  vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementation(() => {
    announceLookup();
    return peerPromise;
  });
  vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockImplementation(() => ds);
  const requestId = newWakeRequestId();
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const firstPending = claim(true, { requestId, deadlineAt });
  await lookup;
  const publication = beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin', turnId: LIVE.turnId }, 'publication');
  noteManagedTurnPublication(ds, { turnId: LIVE.turnId });
  const revoke = beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin_revoked', turnId: LIVE.turnId }, 'revoke');
  ds.managedTurnOrigin = undefined;
  releasePeer({ ok: true, peer: { pid: 4242 } });
  expect(await firstPending).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).not.toHaveBeenCalled();

  settleManagedTurnOriginPending(ds, publication);
  settleManagedTurnOriginPending(ds, revoke);
  expect(await claim(true, { requestId, deadlineAt })).toMatchObject({
    status: 503, body: { error: 'native_wake_owner_changed' },
  });
  expect(send).not.toHaveBeenCalled();
});

it('holds a deferred publication through replay and lets the stable retry proceed', async () => {
  const deferred = beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin', turnId: LIVE.turnId }, 'deferred-event');
  noteManagedTurnPublication(ds, { turnId: LIVE.turnId });
  memberOfSession(true);
  const requestId = newWakeRequestId();
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  expect(await claim(true, { requestId, deadlineAt })).toMatchObject({
    status: 503, body: { error: 'native_wake_worker_unconfirmed' },
  });
  expect(send).not.toHaveBeenCalled();

  expect(beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin', turnId: LIVE.turnId }, 'deferred-event')).toBe(deferred);
  noteManagedTurnPublication(ds, { turnId: LIVE.turnId });
  settleManagedTurnOriginPending(ds, deferred);
  expect(await claim(true, { requestId, deadlineAt })).toEqual({ status: 200, body: { ok: true } });
  expect(send).toHaveBeenCalledTimes(1);
});

function delayPeerLookup(scanMs: number): Promise<void> {
  memberOfSession(true);
  vi.useFakeTimers();
  const lookup = Promise.withResolvers<void>();
  vi.mocked(attestation.resolveLoopbackPeerProcesses).mockImplementation(async () => {
    lookup.resolve();
    await new Promise(resolve => setTimeout(resolve, scanMs));
    return { ok: true, peer: { pid: 4242 } } as any;
  });
  return lookup.promise;
}

it.each([8_000, PEER_SCAN_BUDGET_MS])('holds the same socket through a %dms scan and a delayed ACK', async scanMs => {
  const lookup = delayPeerLookup(scanMs);
  const requestId = newWakeRequestId();
  const deadlineAt = Date.now() + PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS;
  send.mockImplementation(() => {
    setTimeout(() => worker.emit('message', {
      type: 'prompt_submitted_processed', requestId, disposition: 'ordinary',
    }), 2 * NATIVE_WAKE_SYNC_WAIT_MS);
  });
  const pending = claim(true, { requestId, deadlineAt });
  await Promise.race([lookup, pending]);
  await vi.advanceTimersByTimeAsync(scanMs - 1);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1 + 2 * NATIVE_WAKE_SYNC_WAIT_MS);
  expect(await pending).toEqual({ status: 200, body: { ok: true } });
  expect(attestation.resolveLoopbackPeerProcesses).toHaveBeenCalledTimes(1);
  expect(attestation.attestSessionProcessLoopbackPeer).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0].nativeWake).toMatchObject({ requestId, ownerlessAdmission: true });
});

it.each(['generation', 'live turn'] as const)('refuses a changed %s during a long peer scan', async change => {
  const lookup = delayPeerLookup(PEER_SCAN_BUDGET_MS);
  const deadlineAt = Date.now() + PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS;
  const pending = claim(true, { requestId: newWakeRequestId(), deadlineAt });
  await Promise.race([lookup, pending]);
  await vi.advanceTimersByTimeAsync(PEER_SCAN_BUDGET_MS - 1);
  if (change === 'generation') {
    ds.workerGeneration++;
    ds.localProcessAttestation.workerGeneration = ds.workerGeneration;
  } else {
    publishLiveTurn();
    ds.managedTurnOrigin = undefined;
  }
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ status: 503, body: {
    error: change === 'generation' ? 'native_wake_worker_unavailable' : 'native_wake_owner_changed',
  } });
  expect(send).not.toHaveBeenCalled();
});

it('does not send a wake when the peer scan outlives the full hook deadline', async () => {
  const budget = PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS;
  const lookup = delayPeerLookup(budget + 1);
  const pending = claim(true, { requestId: newWakeRequestId(), deadlineAt: Date.now() + budget });
  await Promise.race([lookup, pending]);
  await vi.advanceTimersByTimeAsync(budget);
  expect(await pending).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
  await vi.advanceTimersByTimeAsync(1);
  expect(send).not.toHaveBeenCalled();
});

it.each(['session', 'worker', 'generation'])('pins the first pending admission across a %s replacement', async changed => {
  memberOfSession(true);
  const opts = { requestId: newWakeRequestId(), deadlineAt: Date.now() + PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS };
  const publication = beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin', turnId: LIVE.turnId }, 'pending');
  expect(await claim(true, opts)).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
  settleManagedTurnOriginPending(ds, publication);
  if (changed === 'session') ds = { ...ds };
  else if (changed === 'worker') ds.worker = Object.assign(new EventEmitter(), { connected: true, send });
  else ds.localProcessAttestation.workerGeneration = ++ds.workerGeneration;
  expect(await claim(true, opts)).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unavailable' } });
  expect(send).not.toHaveBeenCalled();
});

it('never upgrades an unconfirmed ownerless retry into a new live-turn grant', async () => {
  memberOfSession(true);
  vi.useFakeTimers();
  const opts = { requestId: newWakeRequestId(), deadlineAt: Date.now() + PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS };
  const publication = beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin', turnId: LIVE.turnId }, 'pending');
  expect(await claim(true, opts)).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
  publishLiveTurn();
  settleManagedTurnOriginPending(ds, publication);
  await vi.advanceTimersByTimeAsync(PEER_SCAN_BUDGET_MS + 1);
  expect(await claim(true, { ...opts, origin: LIVE })).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
  expect(send).not.toHaveBeenCalled();
});

it('retries an unsent queued wake when pending publication clears without changing authority', async () => {
  memberOfSession(true);
  const deadlineAt = Date.now() + PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS;
  const first = { requestId: newWakeRequestId(), deadlineAt };
  const second = { requestId: newWakeRequestId(), deadlineAt };
  send.mockImplementationOnce(() => undefined);
  const a = claim(true, first);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const b = claim(true, second);
  await vi.waitFor(() => expect(attestation.attestSessionProcessLoopbackPeer).toHaveBeenCalledTimes(2));
  const publication = beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin', turnId: LIVE.turnId }, 'pending');
  worker.emit('message', { type: 'prompt_submitted_processed', requestId: first.requestId, disposition: 'ordinary' });
  for (const response of await Promise.all([a, b])) {
    expect(response).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
  }
  expect(send).toHaveBeenCalledOnce();
  settleManagedTurnOriginPending(ds, publication);
  expect((await claim(true, second)).status).toBe(200);
  expect((await claim(true, second)).status).toBe(200);
  expect(send.mock.calls.map(([msg]) => msg.nativeWake.requestId)).toEqual([first.requestId, second.requestId]);
});

it('returns a retryable peer refusal instead of creating an expired attempt after a slow proof', async () => {
  memberOfSession(true);
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const deadlineAt = NATIVE_WAKE_CLAIM_RETRY_MS;
  vi.mocked(attestation.resolveLoopbackPeerProcesses).mockImplementation(async () => {
    now.mockReturnValue(deadlineAt + 600);
    return { ok: true, peer: { pid: 4242 } } as any;
  });
  const response = await claim(true, { requestId: newWakeRequestId(), deadlineAt });
  expect(response).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
  expect(send).not.toHaveBeenCalled();
});

it('times out one peer wait inside the sync window and admits the same wake on retry', async () => {
  memberOfSession(true);
  vi.useFakeTimers();
  let announceLookup!: () => void;
  const lookup = new Promise<void>(resolve => { announceLookup = resolve; });
  vi.mocked(attestation.resolveLoopbackPeerProcesses).mockImplementation(() => {
    announceLookup();
    return new Promise<any>(() => undefined);
  });
  const requestId = newWakeRequestId();
  const deadlineAt = Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS;
  const firstPending = claim(true, { requestId, deadlineAt });
  await lookup;
  await vi.advanceTimersByTimeAsync(NATIVE_WAKE_SYNC_WAIT_MS);
  expect(await firstPending).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
  expect(send).not.toHaveBeenCalled();

  vi.mocked(attestation.resolveLoopbackPeerProcesses).mockResolvedValue({ ok: true, peer: { pid: 4242 } } as any);
  expect(await claim(true, { requestId, deadlineAt })).toEqual({ status: 200, body: { ok: true } });
  expect(send).toHaveBeenCalledTimes(1);
});

it('rejects a replacement worker that did not advertise the fence at proof return', async () => {
  memberOfSession(true);
  const replacement: any = Object.assign(new EventEmitter(), {
    pid: process.pid, connected: true, killed: false,
    send: vi.fn((message: any) => replacement.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
    })),
  });
  vi.mocked(attestation.attestSessionProcessLoopbackPeer).mockImplementation(() => {
    ds.worker = replacement;
    ds.localProcessAttestation = { workerGeneration: 1, cliPid: process.pid, cliProcStart: readProcStart(process.pid, '/proc') };
    return ds;
  });
  expect(await claim()).toMatchObject({ status: 403, body: { error: 'origin_unproven' } });
  expect(replacement.send).not.toHaveBeenCalled();
});

it('allows a valid live-turn attempt while an unrelated origin event is pending', async () => {
  ds.managedTurnOrigin = LIVE;
  memberOfSession(true);
  beginManagedTurnOriginPending(ds, { type: 'managed_turn_origin', turnId: 'om_other' }, 'other-event');
  expect(await claim(true, { origin: LIVE })).toEqual({ status: 200, body: { ok: true } });
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not let a replacement worker inherit the peer proof', async () => {
  memberOfSession(true);
  const replacement: any = Object.assign(new EventEmitter(), {
    pid: process.pid, connected: true, killed: false, send: vi.fn(),
  });
  vi.mocked(attestation.attestSessionProcessLoopbackPeer).mockImplementation(() => {
    queueMicrotask(() => {
      ds.worker = replacement;
      ds.workerGeneration = 2;
      ds.localProcessAttestation.workerGeneration = 2;
    });
    return ds;
  });
  const response = await claim();
  expect(response).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unavailable' } });
  expect(send).not.toHaveBeenCalled();
  expect(replacement.send).not.toHaveBeenCalled();
});

// Real socket and process lineage: a child stands in for the hook.
const viaChild = () => new Promise<number>((resolve, reject) => {
  const source = `fetch(${JSON.stringify(url())},{method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(payload())}}).then(async r=>{await r.text();process.stdout.write(String(r.status))})`;
  const child = spawnTsEval(source);
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.on('error', reject);
  child.on('close', () => resolve(Number(out)));
});
it('proves a real descendant of the attested CLI, and only that', async () => {
  expect(await viaChild()).toBe(200);
  ds.localProcessAttestation.cliProcStart = 'not-this-process';
  expect(await viaChild()).toBe(403);
}, 40_000);
