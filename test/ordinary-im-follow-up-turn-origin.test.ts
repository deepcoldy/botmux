// A follow-up IM turn on a long-lived worker must publish its own requesting
// user to the daemon exactly like the opening turn does, after the relay has
// rebound the runtime to the real CLI pid, without leaving its delivery
// unconfirmed or its queued input unprotected. Drives the real daemon IPC
// handlers, contract controller, worker event scope and IPC send, and both
// identity routes; only the Lark/network edges are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as bots from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as tokens from '../src/utils/user-token.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { resolveDaemonCurrentActor } from '../src/core/current-actor-attestation.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import { hasManagedTurnOriginPending, managedTurnEpochValue } from '../src/core/managed-turn-epoch.js';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { prepareLarkToolEnv } from '../src/core/lark-tool-binding.js';
import { clearLarkToolDelegations } from '../src/core/lark-tool-delegation.js';
import { readAttestedProcessStartIdentity, readProcessStartIdentity } from '../src/utils/process-identity.js';
import { NATIVE_WAKE_CLAIM_RETRY_MS } from '../src/services/claude-native-wake.js';
import { fingerprintPromptText, prefixOf } from '../src/services/prompt-context-store.js';
import { logger } from '../src/utils/logger.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import type { DaemonSession } from '../src/core/types.js';

const APP = 'cli_follow_up_origin';
const SESSION = 'follow-up-origin-session';
const OPENING = 'om_opening_turn';
const FOLLOW_UP = 'om_follow_up_turn';
const caller = (openId: string) => ({ requestUserOpenId: openId, requestLarkAppId: APP, senderType: 'user' as const });
const physicalId = (pid: number) => `${pid}:${readProcessStartIdentity(pid)}`;

let dir: string;
let sessionReply: ReturnType<typeof vi.fn>;
let previousDataDir: string;
let ipc: IpcServerHandle | undefined;
let scenario: ReturnType<typeof startScenario> | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'follow-up-origin-'));
  previousDataDir = config.session.dataDir; config.session.dataDir = dir;
  workerPool.__testOnly_resetOrdinaryImDeliveries();
  workerPool.__testOnly_setSuspendBackingVerifier(() => true);
  vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined);
  vi.spyOn(bots, 'getBot').mockReturnValue({
    config: { larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'FollowUpBot',
  } as any);
  sessionReply = vi.fn(async () => 'om_reply');
  workerPool.initWorkerPool({
    sessionReply,
    getSessionWorkingDir: () => dir,
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  } as any);
});

afterEach(async () => {
  clearLarkToolDelegations(dir, SESSION);
  await ipc?.close(); ipc = undefined; setIpcAuthSecret(null);
  scenario?.controller.store.close(); scenario = undefined;
  workerPool.__testOnly_resetOrdinaryImDeliveries();
  workerPool.__testOnly_setSuspendBackingVerifier();
  config.session.dataDir = previousDataDir;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function startScenario() {
  const worker = new EventEmitter() as any;
  worker.killed = false; worker.connected = true; worker.pid = process.pid;
  worker.kill = vi.fn(); worker.stdout = new EventEmitter(); worker.stderr = new EventEmitter();
  const toWorker: any[] = [];
  worker.send = vi.fn((message: any, callback?: (error: Error | null) => void) => {
    toWorker.push(message); callback?.(null); return true;
  });
  const ds = {
    session: {
      sessionId: SESSION, chatId: 'oc_group', chatType: 'group', status: 'active', cliId: 'claude-code',
      createdAt: new Date().toISOString(), workerGeneration: 1,
      replyTargets: {
        [OPENING]: { rootMessageId: OPENING, senderOpenId: 'ou_opening_sender', updatedAt: new Date().toISOString() },
        [FOLLOW_UP]: { rootMessageId: FOLLOW_UP, senderOpenId: 'ou_follow_up_sender', updatedAt: new Date().toISOString() },
      },
    },
    larkAppId: APP, chatId: 'oc_group', chatType: 'group', scope: 'chat',
    worker, workerGeneration: 1, workerPort: 0, workerToken: 'token',
    spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(), hasHistory: true,
  } as unknown as DaemonSession;

  // forkWorker's contract bootstrap: the opening turn rides on init.
  const controller = controllerForSession(ds, true)!;
  const contract = controller.bindWorker(1);
  const openingExecution = controller.admitInput(OPENING);
  ds.initConfig = { type: 'init', sessionId: SESSION, cliId: 'claude-code', backendType: 'tmux', turnId: OPENING, sessionContract: contract } as any;
  workerPool.__testOnly_setupWorkerHandlers(ds, worker, undefined, 1);

  // Worker side: the real event scope, envelope builder, IPC admission and
  // IPC send. The runtime was first bound to the relay's launcher process.
  const scope = new WorkerSessionEventScope(controller.ref, contract.worker);
  const binding = scope.beginRuntime();
  const runtime = controller.reserveBinding(binding.bindingId, contract.worker);
  controller.bindRuntime(binding.bindingId, contract.worker, {
    backend: 'tmux', physicalId: physicalId(process.ppid), nativeSessionId: SESSION, proof: 'process_start',
  });
  scope.assign(binding.bindingId, runtime);
  scope.rememberExecution(openingExecution, binding);
  const inFlight: Promise<unknown>[] = [];
  const ws: any = {
    workerSessionEventScope: scope, pendingMessages: [], pendingRawInputs: [], pendingAdoptMessages: [],
    cliSubmissionInFlight: null, submitFailureChains: { size: () => 0 }, publishedCliInputBacklog: 'false:',
    universalOutputHandoff: null, closeRequested: false, isWorkflowWorker: () => false,
    ordinaryImTurnDedupe: { commit: vi.fn() },
    process: { send: (payload: unknown) => {
      inFlight.push(Promise.all(worker.listeners('message').map((listener: (value: unknown) => unknown) => listener(payload))));
    } },
  };
  for (const name of ['sessionEventMetadata', 'workerIpcPayload', 'cliInputBacklogKey', 'cliInputBacklog',
    'publishCliInputBacklog', 'send', 'acknowledgeTurnInputCommitted']) ws[name] = loadWorkerFunction(name, ws);
  const drain = async () => { while (inFlight.length) await Promise.all(inFlight.splice(0)); };
  const post = async (payload: unknown) => { ws.process.send(payload); await drain(); };
  const toDaemon = async (message: any) => { ws.send(message); await drain(); };
  // Mirrors the worker's process.on('message') fence for daemon -> worker IPC.
  const receive = (message: any, work: () => void) => {
    const current = scope.currentBinding()!;
    const admission = admitSessionCommand(message.type, message.sessionCommand, current.runtime ?? current.proposedRuntime);
    if (!admission.allowed) throw new Error(`worker rejected ${message.type}: ${admission.reason}`);
    if (message.sessionCommand?.execution) scope.rememberExecution(message.sessionCommand.execution);
    return scope.run(current, work, message.sessionCommand?.execution, message.sessionCommand?.operationId);
  };
  let capabilitySequence = 0;
  const publishOrigin = async (turnId: string, trustedCaller: unknown, dispatchAttempt?: number) => {
    const capability = `capability-${++capabilitySequence}`;
    await toDaemon({ type: 'managed_turn_origin', sessionId: SESSION, capability, policyCapability: 'policy-capability',
      trustedCaller: trustedCaller ?? null, identityTurnId: turnId, turnId,
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}) });
    return capability;
  };
  // flushPending: enter the written turn, publish its authority and, unless the
  // input was already committed to the queue, commit it.
  const writeTurn = (turnId: string, trustedCaller: unknown, commit = true) => scope.run(binding, async () => {
    scope.enterTurn(turnId);
    const capability = await publishOrigin(turnId, trustedCaller);
    await toDaemon({ type: 'turn_execution_started', turnId });
    if (commit) await toDaemon({ type: 'turn_input_committed', turnId });
    return capability;
  });
  const republishTurn = (turnId: string, trustedCaller: unknown, dispatchAttempt?: number) => scope.run(binding, async () => {
    scope.enterTurn(turnId, dispatchAttempt);
    return publishOrigin(turnId, trustedCaller, dispatchAttempt);
  });
  const finishTurn = (turnId: string, capability: string) => scope.run(binding, async () => {
    scope.enterTurn(turnId);
    // Production emitTurnTerminal publishes terminal acceptance before it
    // releases authority and sends the exact-capability revoke.
    await toDaemon({ type: 'turn_terminal', sessionId: SESSION, turnId, status: 'completed' });
    await toDaemon({ type: 'managed_turn_origin_revoked', sessionId: SESSION, capability, turnId });
  });
  const boot = async () => {
    await scope.run(binding, () => toDaemon({ type: 'ready', port: 0, token: 'token' }));
    await scope.run(binding, () => toDaemon({ type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliPid: process.pid, cliProcStart: readAttestedProcessStartIdentity(process.pid) }));
    await scope.run(binding, () => toDaemon({ type: 'prompt_ready' }));
  };
  // The relay swaps its launcher pid for the real CLI pid and re-announces the
  // runtime; the daemon refuses the changed identity and keeps the old binding.
  const relayRebind = () => scope.run(binding, () => toDaemon({ type: 'runtime_binding', bindingId: binding.bindingId,
    identity: { backend: 'tmux', physicalId: physicalId(process.pid), nativeSessionId: SESSION, proof: 'process_start' } }));
  const deliverFollowUp = () => {
    expect(workerPool.sendWorkerInput(ds, 'follow-up question', FOLLOW_UP, { trustedCaller: caller('ou_follow_up_sender') })).toBe(true);
    const delivered = toWorker.find(message => message.type === 'message' && message.turnId === FOLLOW_UP);
    expect(delivered.sessionCommand?.execution).toMatchObject({ turnId: FOLLOW_UP });
    return delivered;
  };
  // The worker's message case: receipt ACK, enqueue, then the commit ACK.
  const queueFollowUp = (delivered: any) => receive(delivered, async () => {
    await toDaemon({ type: 'turn_input_received', turnId: FOLLOW_UP });
    ws.pendingMessages.push({ turnId: FOLLOW_UP, content: 'follow-up question' });
    ws.acknowledgeTurnInputCommitted(FOLLOW_UP);
    await drain();
  });
  return { ds, worker, controller, scope, binding, toWorker, ws, drain, post, toDaemon, receive, writeTurn, republishTurn, finishTurn, boot, relayRebind, deliverFollowUp, queueFollowUp };
}

async function runToFollowUp() {
  const s = scenario = startScenario();
  // Opening turn: the CLI's first prompt_ready lands before the opening prompt
  // is flushed, then the turn runs and terminates normally.
  await s.boot();
  const openingCapability = await s.writeTurn(OPENING, caller('ou_opening_sender'));
  const opening = { ...s.ds.managedTurnOrigin };
  await s.finishTurn(OPENING, openingCapability);
  await s.scope.run(s.binding, () => s.toDaemon({ type: 'prompt_ready' }));
  await s.relayRebind();

  // An ordinary IM follow-up on the same worker, through the daemon's real
  // ordinary-IM delivery path; flushPending then writes it to the CLI.
  const delivered = s.deliverFollowUp();
  await s.queueFollowUp(delivered);
  s.ws.pendingMessages.length = 0;
  await s.writeTurn(FOLLOW_UP, delivered.trustedCaller, false);
  return { s, opening };
}

describe('ordinary IM follow-up turn origin', () => {
  it('publishes the follow-up turn and its own sender as the daemon live origin after the relay rebinds the pid', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { s, opening } = await runToFollowUp();
    expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringContaining('runtime_identity_changed'));
    expect(s.controller.store.runtime(s.controller.ref)?.identity?.physicalId).toBe(physicalId(process.ppid));
    expect(opening).toMatchObject({ turnId: OPENING, callerOpenId: 'ou_opening_sender' });
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, callerOpenId: 'ou_follow_up_sender' });
    // The worker's commit ACK for the follow-up settles the tracked delivery.
    expect(workerPool.hasPendingOrdinaryImDelivery(s.ds)).toBe(false);
  });

  it('ACKs an exact managed origin only after applying it and rejects a stale worker generation', async () => {
    const s = scenario = startScenario();
    const ackObservations: Array<{ message: any; liveOrigin: unknown }> = [];
    s.worker.send = vi.fn((message: any) => {
      if (message.type === 'managed_turn_origin_applied') {
        ackObservations.push({ message, liveOrigin: structuredClone(s.ds.managedTurnOrigin) });
      }
      s.toWorker.push(message);
      return true;
    });
    s.scope.enterTurn(OPENING);
    await s.scope.run(s.binding, () => s.toDaemon({
      type: 'managed_turn_origin', sessionId: SESSION, requestId: 'origin-applied', workerGeneration: 1,
      capability: 'capability-acked', turnId: OPENING, trustedCaller: caller('ou_opening_sender'),
    }));
    expect(ackObservations).toHaveLength(1);
    expect(ackObservations[0]).toEqual({
      message: {
        type: 'managed_turn_origin_applied', sessionId: SESSION, requestId: 'origin-applied', workerGeneration: 1,
        turnId: OPENING, capability: 'capability-acked', ok: true,
      },
      liveOrigin: expect.objectContaining({ turnId: OPENING, capability: 'capability-acked' }),
    });
    expect(admitSessionCommand('managed_turn_origin_applied', undefined, s.binding.runtime)).toEqual({ allowed: true });

    await s.scope.run(s.binding, () => s.toDaemon({
      type: 'managed_turn_origin', sessionId: SESSION, requestId: 'origin-stale', workerGeneration: 2,
      capability: 'capability-stale', turnId: OPENING, trustedCaller: caller('ou_opening_sender'),
    }));
    expect(ackObservations).toHaveLength(2);
    expect(ackObservations[1].message).toMatchObject({
      requestId: 'origin-stale', workerGeneration: 2, turnId: OPENING,
      capability: 'capability-stale', ok: false, error: 'stale_worker_generation',
    });
    await s.scope.run(s.binding, () => s.toDaemon({
      type: 'managed_turn_origin', sessionId: SESSION, requestId: 'origin-unbound', workerGeneration: 1,
      capability: 'unbound', turnId: 'unadmitted', trustedCaller: caller('ou_opening_sender'),
    }));
    expect(ackObservations[2]?.message).toMatchObject({ requestId: 'origin-unbound', ok: false });
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: OPENING, capability: 'capability-acked' });
  });

  it.each([false, true])(
    'treats the worker revoke after terminal as idempotent (same-turn republication=%s)',
    async republished => {
      const { s } = await runToFollowUp();
      const firstCapability = s.ds.managedTurnOrigin!.capability;
      let currentCapability = firstCapability;
      const warn = vi.spyOn(logger, 'warn');
      const staleWarnings = () => warn.mock.calls.map(([line]) => String(line))
        .filter(line => line.includes('Ignored stale live capability in managed turn origin revoke'));

      if (republished) {
        // Retire the old token first, then publish its same-turn replacement.
        // The second arrival of the old revoke must not ride the idempotent
        // post-terminal exemption: a real turn-bearing origin is still live.
        await s.scope.run(s.binding, () => s.toDaemon({
          type: 'managed_turn_origin_revoked', sessionId: SESSION, capability: firstCapability, turnId: FOLLOW_UP,
        }));
        currentCapability = await s.republishTurn(FOLLOW_UP, caller('ou_follow_up_sender'));
        await s.scope.run(s.binding, () => s.toDaemon({
          type: 'managed_turn_origin_revoked', sessionId: SESSION, capability: firstCapability, turnId: FOLLOW_UP,
        }));
        expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, capability: currentCapability });
        expect(staleWarnings()).toHaveLength(1);
      }

      warn.mockClear();
      await s.finishTurn(FOLLOW_UP, currentCapability);

      expect(staleWarnings()).toEqual([]);
      expect(s.ds.managedTurnOrigin).toEqual({
        capability: expect.any(String), policyCapability: 'policy-capability',
      });
      expect(s.ds.managedTurnOrigin!.capability).not.toBe(currentCapability);
      expect(s.ds.revokedManagedOriginCapabilities?.tokens.has(currentCapability)).toBe(true);
    },
  );

  it('does not let a primary-flush delay overwrite a successor with a pre-terminal publication after lost revoke', async () => {
    const { s } = await runToFollowUp();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let blockNextFlush = true;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => {
      if (blockNextFlush) { blockNextFlush = false; return gate; }
      return Promise.resolve();
    });
    const emit = (message: any) => {
      const payload = s.scope.run(s.binding, () => {
        s.scope.enterTurn(FOLLOW_UP);
        return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
      });
      return Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    };
    const send = async (message: any) => s.scope.run(s.binding, async () => {
      const turnId = message.turnId as string;
      if (!s.scope.executionForTurn(turnId, message.dispatchAttempt)) {
        const execution = s.controller.admitInput(turnId);
        s.scope.rememberExecution(execution, s.binding);
      }
      s.scope.enterTurn(turnId);
      await s.toDaemon(message);
    });

    // On-wire order is origin(A) -> terminal(A) -> origin(B). The daemon's A
    // origin handler is held at its real primary-flush await until B is live.
    const publication = emit({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'late-rotated-capability',
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: FOLLOW_UP, turnId: FOLLOW_UP });
    try {
      await emit({ type: 'turn_terminal', sessionId: SESSION, turnId: FOLLOW_UP, status: 'completed' });
      expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();
      await send({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'successor-capability',
        policyCapability: 'policy-capability', trustedCaller: caller('ou_next_sender'),
        identityTurnId: 'om_next_turn', turnId: 'om_next_turn' });
      expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: 'om_next_turn', capability: 'successor-capability' });
    } finally {
      release();
    }
    await publication;

    const peer = { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid)! };
    const actor = await resolveDaemonCurrentActor({
      sessionId: SESSION, peer, findSession: id => id === SESSION ? s.ds : undefined,
      resolveIdentity: async (_appId, openId) => ({ openId, type: 'user', email: `${openId}@example.test` }) as any,
    });
    expect(actor).toEqual({ ok: true, document: {
      schema: 'botmux.current-actor.v2', status: 'verified', chatId: 'oc_group', turnId: 'om_next_turn',
      actor: { email: 'ou_next_sender@example.test' },
    } });
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: 'om_next_turn', capability: 'successor-capability' });
  });

  it('fences a delayed older turn even when that turn never emitted a terminal', async () => {
    const { s } = await runToFollowUp();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let blockNextFlush = true;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => {
      if (blockNextFlush) { blockNextFlush = false; return gate; }
      return Promise.resolve();
    });
    const emit = (message: any) => {
      const payload = s.scope.run(s.binding, () => {
        s.scope.enterTurn(message.turnId);
        return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
      });
      return Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    };
    const nextTurn = 'om_next_without_old_terminal';
    const nextExecution = s.controller.admitInput(nextTurn);
    s.scope.rememberExecution(nextExecution, s.binding);

    const publicationA = emit({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'old-turn-delayed',
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: FOLLOW_UP, turnId: FOLLOW_UP });
    try {
      await emit({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'new-turn-current',
        policyCapability: 'policy-capability', trustedCaller: caller('ou_next_sender'),
        identityTurnId: nextTurn, turnId: nextTurn });
      expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: nextTurn, capability: 'new-turn-current',
        callerOpenId: 'ou_next_sender' });
    } finally {
      release();
    }
    await publicationA;
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: nextTurn, capability: 'new-turn-current',
      callerOpenId: 'ou_next_sender' });
  });

  it('keeps the global publication fence after per-execution evidence is evicted', async () => {
    const { s } = await runToFollowUp();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let blockNextFlush = true;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => {
      if (blockNextFlush) { blockNextFlush = false; return gate; }
      return Promise.resolve();
    });
    const emit = (message: any) => {
      const payload = s.scope.run(s.binding, () => {
        s.scope.enterTurn(FOLLOW_UP);
        return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
      });
      return Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    };
    const send = async (turnId: string, capability: string) => {
      if (!s.scope.executionForTurn(turnId)) {
        const execution = s.controller.admitInput(turnId);
        s.scope.rememberExecution(execution, s.binding);
      }
      await s.scope.run(s.binding, () => {
        s.scope.enterTurn(turnId);
        return s.toDaemon({ type: 'managed_turn_origin', sessionId: SESSION, capability,
          policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
          identityTurnId: turnId, turnId });
      });
    };

    const publicationA = emit({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'eviction-delayed-old',
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: FOLLOW_UP, turnId: FOLLOW_UP });
    try {
      await send(FOLLOW_UP, 'eviction-current-target');
      for (let i = 0; i < 512; i++) await send(`om_eviction_${i}`, `eviction-capability-${i}`);
      expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: 'om_eviction_511', capability: 'eviction-capability-511' });
    } finally {
      release();
    }
    await publicationA;
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: 'om_eviction_511', capability: 'eviction-capability-511' });
  }, 120_000);

  it('allows a delayed newer publication after the previous token is revoked', async () => {
    const { s } = await runToFollowUp();
    const previousCapability = s.ds.managedTurnOrigin!.capability;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let blockNextFlush = true;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => {
      if (blockNextFlush) { blockNextFlush = false; return gate; }
      return Promise.resolve();
    });
    const emit = (message: any) => {
      const payload = s.scope.run(s.binding, () => {
        s.scope.enterTurn(FOLLOW_UP);
        return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
      });
      return Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    };
    const publicationB = emit({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'new-B-after-old-revoke',
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: FOLLOW_UP, turnId: FOLLOW_UP });
    try {
      await emit({ type: 'managed_turn_origin_revoked', sessionId: SESSION,
        capability: previousCapability, turnId: FOLLOW_UP });
      expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();
      release();
      await publicationB;
    } finally {
      release();
    }
    await publicationB;
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP,
      capability: 'new-B-after-old-revoke', callerOpenId: 'ou_follow_up_sender' });
  });

  it.each([false, true])(
    'retires an older installed origin when a newer delayed publication is revoked before either resumes (origin already absent=%s)',
    async originAlreadyAbsent => {
    const { s } = await runToFollowUp();
    const initialCapability = s.ds.managedTurnOrigin!.capability;
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const gateB = new Promise<void>(resolve => { releaseB = resolve; });
    let flushCount = 0;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => {
      flushCount += 1;
      if (flushCount === 1) return gateA;
      if (flushCount === 2) return gateB;
      return Promise.resolve();
    });
    const emit = (message: any) => {
      const payload = s.scope.run(s.binding, () => {
        s.scope.enterTurn(FOLLOW_UP);
        return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
      });
      return Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    };
    const origin = (capability: string) => ({ type: 'managed_turn_origin', sessionId: SESSION, capability,
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: FOLLOW_UP, turnId: FOLLOW_UP });
    if (originAlreadyAbsent) {
      s.ds.managedTurnOrigin = undefined;
      if (s.ds.managedTurnOriginContractOrder) s.ds.managedTurnOriginContractOrder.current = undefined;
    }
    const publicationA = emit(origin('delayed-A-before-revoke'));
    const publicationB = emit(origin('delayed-B-before-revoke'));
    try {
      await emit({ type: 'managed_turn_origin_revoked', sessionId: SESSION,
        capability: 'delayed-B-before-revoke', turnId: FOLLOW_UP });
      // B was never installed, but its newer revoke still retires the older
      // installed origin instead of leaving that token live.
      expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();
      expect(s.ds.managedTurnOrigin?.capability).not.toBe(initialCapability);
      releaseB();
      await publicationB;
      releaseA();
      await publicationA;
    } finally {
      releaseA();
      releaseB();
    }
    await Promise.all([publicationA, publicationB]);
    expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();
    expect(s.ds.managedTurnOrigin?.capability).not.toBe('delayed-A-before-revoke');
    expect(s.ds.managedTurnOrigin?.capability).not.toBe('delayed-B-before-revoke');
    },
  );

  it('fences a delayed pre-terminal publication without blocking later background-held rotations', async () => {
    const { s } = await runToFollowUp();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let blockNextFlush = true;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => {
      if (blockNextFlush) { blockNextFlush = false; return gate; }
      return Promise.resolve();
    });
    const emit = (message: any) => {
      const payload = s.scope.run(s.binding, () => {
        s.scope.enterTurn(FOLLOW_UP);
        return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
      });
      return Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    };

    // A is sent first but its daemon handler resumes last. B and C are both
    // legitimate same-caller rotations of the background-held execution.
    const publicationA = emit({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'stale-old-A',
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: FOLLOW_UP, turnId: FOLLOW_UP });
    let capabilityB!: string;
    try {
      await emit({ type: 'turn_terminal', sessionId: SESSION, turnId: FOLLOW_UP, status: 'completed',
        authorityHeldForBackground: true, backgroundTasks: 1 });
      capabilityB = await s.republishTurn(FOLLOW_UP, caller('ou_follow_up_sender'));
      expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, capability: capabilityB });
    } finally {
      release();
    }
    await publicationA;
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, capability: capabilityB,
      callerOpenId: 'ou_follow_up_sender' });

    const capabilityC = await s.republishTurn(FOLLOW_UP, caller('ou_follow_up_sender'));
    expect(capabilityC).not.toBe(capabilityB);
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, capability: capabilityC,
      callerOpenId: 'ou_follow_up_sender' });
  });

  it('allows a higher-sequence origin for a new dispatch attempt after the previous attempt terminal', async () => {
    const { s } = await runToFollowUp();
    await s.finishTurn(FOLLOW_UP, s.ds.managedTurnOrigin!.capability);
    const retry = s.controller.admitInput(FOLLOW_UP, 2);
    s.scope.noteAdmission({ ref: retry, phase: 'queued' });
    s.scope.rememberExecution(retry, s.binding);

    const retryCapability = await s.republishTurn(FOLLOW_UP, caller('ou_follow_up_sender'), 2);
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, dispatchAttempt: 2,
      capability: retryCapability, callerOpenId: 'ou_follow_up_sender' });
  });

  it('allows background-held republication but fences the same execution after its final revoke', async () => {
    const { s } = await runToFollowUp();
    const firstCapability = s.ds.managedTurnOrigin!.capability;
    await s.scope.run(s.binding, async () => {
      s.scope.enterTurn(FOLLOW_UP);
      await s.toDaemon({ type: 'turn_terminal', sessionId: SESSION, turnId: FOLLOW_UP,
        status: 'completed', authorityHeldForBackground: true, backgroundTasks: 1 });
    });
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, capability: firstCapability });

    const heldCapability = await s.republishTurn(FOLLOW_UP, caller('ou_follow_up_sender'));
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId: FOLLOW_UP, capability: heldCapability });
    await s.scope.run(s.binding, async () => {
      s.scope.enterTurn(FOLLOW_UP);
      await s.toDaemon({ type: 'managed_turn_origin_revoked', sessionId: SESSION,
        capability: heldCapability, turnId: FOLLOW_UP });
    });
    expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();

    const lateCapability = await s.republishTurn(FOLLOW_UP, caller('ou_follow_up_sender'));
    expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();
    expect(s.ds.managedTurnOrigin?.capability).not.toBe(lateCapability);
  });

  it.skipIf(process.platform !== 'linux')('serves the follow-up sender to actor current and the lark-tool user route', async () => {
    const { s } = await runToFollowUp();
    const peer = { pid: process.pid, procStart: readProcessStartIdentity(process.pid)! };
    const actor = await resolveDaemonCurrentActor({
      sessionId: SESSION, peer, findSession: id => id === SESSION ? s.ds : undefined,
      resolveIdentity: async (_appId, openId) => ({ openId, type: 'user', email: `${openId}@example.test` }) as any,
    });
    expect(actor).toMatchObject({ ok: true, document: { status: 'verified', turnId: FOLLOW_UP, actor: { email: 'ou_follow_up_sender@example.test' } } });

    const binding = prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir: dir, sessionId: SESSION, appId: APP });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SESSION ? s.ds : undefined);
    vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockImplementation(async (_appId, openId) => ({ openId, type: 'user' }) as any);
    vi.spyOn(tokens, 'resolveUserToken').mockImplementation(async (_appId, _secret, _brand, openId) => `user-token:${openId}`);
    setIpcAuthSecret('follow-up-origin-key');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const response = await fetch(`http://127.0.0.1:${ipc.port}/api/sessions/${SESSION}/lark-tool-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
      body: JSON.stringify({ mode: 'user' }),
    });
    expect(await response.json()).toMatchObject({ ok: true, mode: 'user', credential: 'user-token:ou_follow_up_sender' });
  });

  it('does not report the committed follow-up as unconfirmed when its worker is suspended', async () => {
    const { s } = await runToFollowUp();
    const error = vi.spyOn(logger, 'error');
    sessionReply.mockClear();
    expect(workerPool.suspendWorker(s.ds, 'suspended_idle')).toBe(true);
    s.worker.emit('exit', 0, null);
    await Promise.resolve();
    expect(error.mock.calls.map(([line]) => String(line)).filter(line => line.includes('worker_retired_before_commit'))).toEqual([]);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('keeps a follow-up queued behind the running turn from being suspended after its commit ACK', async () => {
    const s = scenario = startScenario();
    await s.boot();
    const openingCapability = await s.writeTurn(OPENING, caller('ou_opening_sender'));
    await s.relayRebind();

    // The CLI is still on the opening turn: the worker queues the follow-up.
    // It is handed over BEFORE the install-change reclaim is requested, so it
    // belongs to this worker; input arriving after the request is instead held
    // for the replacement runtime (covered by the PR2 reclaim tests).
    await s.queueFollowUp(s.deliverFollowUp());
    s.ds.pendingSuspendReason = 'cli_install_changed'; s.ds.pendingSuspendGeneration = 1;
    expect(workerPool.hasPendingOrdinaryImDelivery(s.ds)).toBe(false);
    expect(workerPool.hasUnacceptedCliInput(s.ds)).toBe(true);

    // The opening turn ends and the screen goes idle before the queue drains.
    await s.finishTurn(OPENING, openingCapability);
    await s.scope.run(s.binding, () => s.toDaemon({ type: 'screen_update', status: 'idle', content: '' }));
    await new Promise(resolve => setImmediate(resolve));
    expect(s.ds.worker).toBe(s.worker);
    expect(s.ds.pendingSuspendReason).toBe('cli_install_changed');

    // The backlog still needs this worker as its producer.
    const forged = s.scope.run(s.binding, () => s.ws.sessionEventMetadata({ type: 'cli_input_backlog', pending: false }));
    await s.post({ ...forged, sessionContract: { ...forged.sessionContract, producer: { workerId: 'retired-worker', generation: 0 } } });
    await new Promise(resolve => setImmediate(resolve));
    expect(workerPool.hasUnacceptedCliInput(s.ds)).toBe(true);
    expect(s.ds.worker).toBe(s.worker);

    // Once the worker reports its queue drained, the claim is held rather than
    // cashed in: the follow-up turn is now the live turn but has not reported
    // its terminal, so the queued suspend waits for that reply to settle instead
    // of stopping the CLI at the start of the turn (and dropping its answer).
    s.ws.pendingMessages.length = 0;
    await s.scope.run(s.binding, async () => { s.ws.publishCliInputBacklog(); await s.drain(); });
    await new Promise(resolve => setImmediate(resolve));
    expect(workerPool.hasUnacceptedCliInput(s.ds)).toBe(false);
    expect(s.ds.pendingSuspendReason).toBe('cli_install_changed');
    expect(s.ds.worker).toBe(s.worker);

    // The follow-up turn completes; its terminal re-runs the suspend checkpoint
    // and the now-settled claim is fulfilled.
    const followUpCapability = await s.writeTurn(FOLLOW_UP, caller('ou_follow_up_sender'), false);
    await s.finishTurn(FOLLOW_UP, followUpCapability);
    await new Promise(resolve => setImmediate(resolve));
    expect(s.ds.pendingSuspendReason).toBeUndefined();
  });

  // `botmux suspend` while a follow-up is on its way queues behind that input.
  // The worker may refuse it before admission: it never reaches the queue, so
  // no backlog report and no screen edge follows to cash the suspend in.
  it('carries out a suspend queued behind a follow-up once the worker has refused it', async () => {
    const s = scenario = startScenario();
    await s.boot();
    const openingCapability = await s.writeTurn(OPENING, caller('ou_opening_sender'));
    await s.finishTurn(OPENING, openingCapability);
    await s.scope.run(s.binding, () => s.toDaemon({ type: 'screen_update', status: 'idle', content: '' }));

    const delivered = s.deliverFollowUp();
    expect(workerPool.manualSuspendWaits(s.ds).waitingFor).toEqual(['input']);
    workerPool.queueManualSuspend(s.ds, workerPool.manualSuspendWaits(s.ds));
    // Refused before admission on both attempts: the delivery fails.
    for (let attempt = 0; attempt < 2; attempt++) {
      await s.receive(delivered, () => s.toDaemon({ type: 'turn_input_rejected', turnId: FOLLOW_UP, reason: 'busy', rejectedBeforeAdmission: true }));
    }
    await vi.waitFor(() => expect(workerPool.hasPendingOrdinaryImDelivery(s.ds)).toBe(false));
    await new Promise(resolve => setImmediate(resolve));
    expect(s.ds.worker).toBeNull();
    expect(s.ds.pendingSuspendReason).toBeUndefined();
  });

  it('blocks ownerless wake admission while an authenticated origin publication awaits flushPrimary', async () => {
    const { s } = await runToFollowUp();
    const turnId = 'om_flush_pending_turn';
    const capability = 'pending-turn-capability';
    const execution = s.controller.admitInput(turnId);
    s.scope.rememberExecution(execution, s.binding);
    const emit = (message: any) => {
      const payload = s.scope.run(s.binding, () => {
        s.scope.enterTurn(turnId);
        return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
      });
      return Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    };
    const prompt = '<task-notification>\n<task-id>pending-task</task-id>\n<status>completed</status>';
    const body = JSON.stringify({
      fingerprint: fingerprintPromptText(prompt), prefix: prefixOf(prompt), nativeWakeTaskIds: ['pending-task'],
      nativeWakeRequestId: 'e'.repeat(32), nativeWakeDeadlineAt: Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS,
    });
    const claim = async () => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/${SESSION}/prompt-ctx/claim`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      return { status: response.status, body: await response.json() };
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SESSION ? s.ds : undefined);
    s.ds.localProcessAttestation!.nativeWakeOwnerlessFence = true;
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({ ok: true, peer: { pid: 4242, procStart: '1' } } as any);
    vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockReturnValue(s.ds);
    vi.spyOn(s.worker, 'send').mockImplementation((message: any, callback?: (error: Error | null) => void) => {
      s.toWorker.push(message);
      if (message.nativeWake) s.worker.emit('message', {
        type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
      });
      callback?.(null);
      return true;
    });
    setIpcAuthSecret('pending-origin-secret');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let blockNextFlush = true;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => {
      if (blockNextFlush) { blockNextFlush = false; return gate; }
      return Promise.resolve();
    });
    s.ds.managedTurnOrigin = undefined;
    const baselineEpoch = managedTurnEpochValue(s.ds);
    const publication = emit({ type: 'managed_turn_origin', sessionId: SESSION, capability,
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: turnId, turnId });
    await vi.waitFor(() => expect(hasManagedTurnOriginPending(s.ds)).toBe(true));

    const beforeFlush = await claim();
    expect(beforeFlush).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
    expect(s.toWorker.filter(message => message.type === 'prompt_submitted' && message.nativeWake)).toEqual([]);
    expect(hasManagedTurnOriginPending(s.ds)).toBe(true);

    release();
    await publication;
    expect(hasManagedTurnOriginPending(s.ds)).toBe(false);
    expect(managedTurnEpochValue(s.ds)).toBe(baselineEpoch + 1);
    expect(s.ds.managedTurnOrigin).toMatchObject({ turnId, capability });
    await emit({ type: 'managed_turn_origin_revoked', sessionId: SESSION, capability, turnId });
    expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();
    expect(managedTurnEpochValue(s.ds)).toBe(baselineEpoch + 1);

    expect(await claim()).toEqual({ status: 200, body: { ok: true } });
    expect(s.toWorker.filter(message => message.type === 'prompt_submitted' && message.nativeWake)).toHaveLength(1);
  });

  it('keeps the origin fence through gateway defer until actual deferred delivery', async () => {
    const { s } = await runToFollowUp();
    const turnId = 'om_gateway_deferred_turn';
    const capability = 'gateway-deferred-capability';
    const execution = s.controller.admitInput(turnId);
    s.scope.rememberExecution(execution, s.binding);
    const metadataFor = (message: any) => s.scope.run(s.binding, () => {
      s.scope.enterTurn(turnId);
      return s.ws.sessionEventMetadata(s.ws.workerIpcPayload(message));
    });
    const publicationPayload = metadataFor({ type: 'managed_turn_origin', sessionId: SESSION, capability,
      policyCapability: 'policy-capability', trustedCaller: caller('ou_follow_up_sender'),
      identityTurnId: turnId, turnId });
    const emit = (payload: any) => Promise.all(s.worker.listeners('message').map((listener: any) => listener.call(s.worker, payload)));
    const prompt = '<task-notification>\n<task-id>deferred-task</task-id>\n<status>completed</status>';
    const body = JSON.stringify({
      fingerprint: fingerprintPromptText(prompt), prefix: prefixOf(prompt), nativeWakeTaskIds: ['deferred-task'],
      nativeWakeRequestId: 'd'.repeat(32), nativeWakeDeadlineAt: Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS,
    });
    const claim = async () => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/${SESSION}/prompt-ctx/claim`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      return { status: response.status, body: await response.json() };
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SESSION ? s.ds : undefined);
    s.ds.localProcessAttestation!.nativeWakeOwnerlessFence = true;
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({ ok: true, peer: { pid: 4242, procStart: '1' } } as any);
    vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockReturnValue(s.ds);
    vi.spyOn(s.worker, 'send').mockImplementation((message: any, callback?: (error: Error | null) => void) => {
      s.toWorker.push(message);
      if (message.nativeWake) s.worker.emit('message', {
        type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
      });
      callback?.(null);
      return true;
    });
    setIpcAuthSecret('deferred-origin-secret');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    s.ds.managedTurnOrigin = undefined;
    const baselineEpoch = managedTurnEpochValue(s.ds);
    const gateway = vi.spyOn(s.controller.gateway, 'admit').mockReturnValueOnce({ kind: 'defer' } as any);
    await emit(publicationPayload);
    expect(hasManagedTurnOriginPending(s.ds)).toBe(true);
    expect(await claim()).toMatchObject({ status: 503, body: { error: 'native_wake_worker_unconfirmed' } });
    expect(s.toWorker.filter(message => message.type === 'prompt_submitted' && message.nativeWake)).toEqual([]);

    gateway.mockRestore();
    await emit(publicationPayload); // Actual deferred delivery of the same eventId.
    expect(hasManagedTurnOriginPending(s.ds)).toBe(false);
    expect(managedTurnEpochValue(s.ds)).toBe(baselineEpoch + 1);
    await emit(metadataFor({ type: 'managed_turn_origin_revoked', sessionId: SESSION, capability, turnId }));
    expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();
    expect(await claim()).toEqual({ status: 200, body: { ok: true } });
    expect(s.toWorker.filter(message => message.type === 'prompt_submitted' && message.nativeWake)).toHaveLength(1);
  });

  it('warns when the current worker\'s turn origin or revocation is dropped, but not for a replaced worker', async () => {
    const s = scenario = startScenario();
    const warn = vi.spyOn(logger, 'warn');
    const dropped = () => warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes('Dropped managed_turn_origin'));
    const unadmitted = 'om_never_admitted';
    await s.scope.run(s.binding, () => s.toDaemon({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'unproven',
      trustedCaller: caller('ou_follow_up_sender'), identityTurnId: unadmitted, turnId: unadmitted }));
    await s.scope.run(s.binding, () => s.toDaemon({ type: 'managed_turn_origin_revoked', sessionId: SESSION, capability: 'unproven', turnId: unadmitted }));
    expect(dropped()).toEqual([
      expect.stringMatching(new RegExp(`^\\[${SESSION.slice(0, 8)}[^\\]]*\\] Dropped managed_turn_origin from current worker turn=${unadmitted} reason=execution_scope_missing$`)),
      expect.stringMatching(new RegExp(`Dropped managed_turn_origin_revoked from current worker turn=${unadmitted} reason=execution_scope_missing$`)),
    ]);
    expect(s.ds.managedTurnOrigin?.turnId).toBeUndefined();

    warn.mockClear();
    s.ds.worker = { ...s.worker, pid: 1 } as any;
    await s.scope.run(s.binding, () => s.toDaemon({ type: 'managed_turn_origin', sessionId: SESSION, capability: 'stale',
      trustedCaller: caller('ou_follow_up_sender'), identityTurnId: unadmitted, turnId: unadmitted }));
    expect(dropped()).toEqual([]);
  });
});
