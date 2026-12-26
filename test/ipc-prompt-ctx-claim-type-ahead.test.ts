// A type-ahead message's UserPromptSubmit hook fires while the running turn is
// still the managed origin; the claim route must hand back that message's own
// sidecar from the real store.
import { mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function claim(
  sessionId: string,
  prompt: string,
  hookPrompt = prompt,
  nativeWakeTaskIds?: string[],
  nativeWakeRequestId?: string,
  nativeWakeDeadlineAt?: number,
): Promise<Response> {
  if (!handle) {
    setIpcAuthSecret(HOST_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  }
  const path = `/api/sessions/${sessionId}/prompt-ctx/claim`;
  return fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST',
    headers: daemonIpcAuthHeaders({
      secret: HOST_SECRET,
      port: handle.port,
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

type NativeWakeAck = number
  | { delayMs: number; disposition: 'retained' | 'revoked' | 'ordinary' | 'stale' }
  | undefined;

/** A live worker that acknowledges each background wake after `ackDelayMs`
 * (never, when it returns undefined, so the caller can end it itself). */
function nativeWakeWorker(sessionId: string, ackDelayMs: (index: number) => NativeWakeAck): {
  ds: import('../src/core/types.js').DaemonSession;
  worker: EventEmitter;
  sent: Array<{ nativeWake?: { requestId: string } }>;
  sentAt: number[];
} {
  const worker = new EventEmitter();
  const sent: Array<{ nativeWake?: { requestId: string } }> = [];
  const sentAt: number[] = [];
  const ds = {
    session: { sessionId, status: 'active', cliId: 'claude-code' },
    managedTurnOrigin: { turnId: 'om_current', capability: 'a'.repeat(64) } as
      { turnId: string; capability: string } | undefined,
    workerGeneration: 1,
    worker: Object.assign(worker, {
      connected: true,
      killed: false,
      send(message: { nativeWake?: { requestId: string } }) {
        sent.push(message);
        sentAt.push(Date.now());
        const ack = ackDelayMs(sent.length - 1);
        if (ack === undefined) return;
        const { delayMs, disposition } = typeof ack === 'number'
          ? { delayMs: ack, disposition: 'ordinary' as const }
          : ack;
        setTimeout(() => worker.emit('message', {
          type: 'prompt_submitted_processed', requestId: message.nativeWake?.requestId, disposition,
        }), delayMs);
      },
    }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as import('../src/core/types.js').DaemonSession);
  return { ds: ds as unknown as import('../src/core/types.js').DaemonSession, worker, sent, sentAt };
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

  const first = await claim('native-wake-slow', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], wakeId);
  expect(first.status).toBe(503);
  expect(await first.json()).toMatchObject({ error: 'native_wake_worker_unconfirmed' });

  // The retry is the same wake: the worker sees one submit, not two.
  const retry = await claim('native-wake-slow', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], wakeId);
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
  // The queued wake was refused, not delivered.
  expect(sent.map(message => message.nativeWake?.requestId)).toEqual(['d'.repeat(32)]);
});

// The ACK of an old wake belongs to the turn that asked for it. A successor
// owner must not turn it into permission to run that wake under its own turn.
it('refuses a late retained ACK for the previous owner after the owner changes', async () => {
  const { ds, sent } = nativeWakeWorker('native-wake-owner-switched',
    () => ({ delayMs: 900, disposition: 'retained' }));
  const wakeId = '1'.repeat(32);

  const first = await claim('native-wake-owner-switched', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], wakeId);
  expect(first.status).toBe(503);
  expect(await first.json()).toMatchObject({ error: 'native_wake_worker_unconfirmed' });

  // The daemon advances to a successor turn while the old wake is unconfirmed.
  ds.managedTurnOrigin = { turnId: 'om_successor', capability: 'b'.repeat(64) };
  const retry = await claim('native-wake-owner-switched', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['fixture-task'], wakeId);
  expect(retry.status).toBe(503);
  expect(await retry.json()).toMatchObject({ error: 'native_wake_owner_changed' });
  expect(sent).toHaveLength(1);
});

// The attempt key is session + hook request id. A different wake that reuses both
// must not inherit the stored attempt's acknowledgement.
it('refuses to answer a different wake from a stored attempt with the same id', async () => {
  const { sent } = nativeWakeWorker('native-wake-reused-id', () => 20);
  const wakeId = '2'.repeat(32);

  const first = await claim('native-wake-reused-id', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['task-a'], wakeId);
  expect(first.status).toBe(200);

  const otherTask = await claim('native-wake-reused-id', NATIVE_WAKE_PROMPT, NATIVE_WAKE_PROMPT, ['task-b'], wakeId);
  expect(otherTask.status).toBe(503);
  expect(await otherTask.json()).toMatchObject({ error: 'native_wake_request_mismatch' });

  const otherPrompt = '<task-notification>\n<task-id>task-a</task-id>\n<status>failed</status>\n</task-notification>';
  const otherWake = await claim('native-wake-reused-id', otherPrompt, otherPrompt, ['task-a'], wakeId);
  expect(otherWake.status).toBe(503);
  expect(await otherWake.json()).toMatchObject({ error: 'native_wake_request_mismatch' });
  expect(sent).toHaveLength(1);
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
