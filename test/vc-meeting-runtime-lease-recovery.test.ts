import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import type { PersistentBackendType } from '../src/core/persistent-backend.js';
import type { PersistentBackendTarget } from '../src/adapters/backend/types.js';
import type { VcMeetingDeliveryRequest } from '../src/services/vc-meeting-delivery-protocol.js';
import type { VcMeetingAmbiguousReceiptRef } from '../src/services/vc-meeting-delivery-store.js';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient, LoggerLevel: { error: 0, warn: 1, info: 2 } };
});

import {
  __testOnly_createVcMeetingRuntimeLeaseRecovery as createRecovery,
  __testOnly_vcMeetingPersistentScope as persistentScope,
} from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';
import * as persistentBackend from '../src/core/persistent-backend.js';
import { resetHcAvailabilityCache } from '../src/setup/ensure-hc.js';

type FakeSession = DaemonSession & { testPersistentScope?: PersistentBackendType | 'none' | 'unknown' };

function ref(overrides: Partial<VcMeetingAmbiguousReceiptRef> = {}): VcMeetingAmbiguousReceiptRef {
  return {
    listenerAppId: 'listener_test',
    meetingId: 'meeting_test',
    memberId: 'member_a',
    memberEpoch: 1,
    deliveryKey: 'delivery_a',
    receiverSessionId: 'session_a',
    workerGeneration: 7,
    dispatchAttempt: 1,
    ambiguousReplayCount: 1,
    ...overrides,
  };
}

function delivery(sessionId = 'session_a', memberId = 'member_a'): VcMeetingDeliveryRequest {
  return {
    schemaVersion: 1,
    meeting: {
      listenerAppId: 'listener_test',
      meetingId: 'meeting_test',
      ownerBootId: 'owner_boot',
      ownerEpoch: 1,
    },
    member: {
      memberId,
      agentAppId: 'agent_test',
      role: 'reviewer',
      epoch: 1,
      membershipGeneration: 1,
    },
    stream: {
      fromSeq: 1,
      toSeq: 1,
      batchId: `batch_${memberId}`,
      inputHash: 'unused_by_gate',
      final: false,
    },
    entries: [{ deliverySeq: 1, kind: 'item', rawText: 'hello' }],
    target: { sessionId, chatId: 'chat_test' },
    instructionVersion: 'v1',
  };
}

function fakeSession(options: {
  sessionId?: string;
  memberId?: string;
  worker?: boolean;
  workerGeneration?: number;
  persistentScope?: FakeSession['testPersistentScope'];
} = {}): FakeSession {
  const sessionId = options.sessionId ?? 'session_a';
  return {
    session: {
      sessionId,
      vcMeetingReceiver: {
        listenerAppId: 'listener_test',
        meetingId: 'meeting_test',
        memberId: options.memberId ?? 'member_a',
        memberEpoch: 1,
      },
    },
    larkAppId: 'agent_test',
    workerGeneration: options.workerGeneration ?? 7,
    worker: options.worker === false ? null : { killed: false },
    testPersistentScope: options.persistentScope ?? 'tmux',
  } as unknown as FakeSession;
}

function harness(input: {
  sessions?: FakeSession[];
  probe?: (backend: PersistentBackendType, sessionName: string) => 'exists' | 'missing' | 'unknown';
  missingPersistentScope?: FakeSession['testPersistentScope'];
  backendAvailable?: (backend: PersistentBackendType) => boolean;
  persistedTarget?: PersistentBackendTarget;
  retireDispatch?: (sessionId: string, turnId: string, dispatchAttempt: number) => boolean;
  /** Override the teardown; the default kills. A no-op models killWorker's
   *  refusal of an unprepared live remote worker (P0-2). */
  killWorker?: (ds: FakeSession) => void;
  /** Worker processes still dying for a session id after its registry entry
   *  is gone (process-only retirements). */
  resolveRetiringWorkers?: (sessionId: string) => readonly unknown[];
  /** Model an identity-verified teardown refusing a changed backing route. */
  backingKillError?: Error;
} = {}) {
  const sessions = new Map((input.sessions ?? []).map(ds => [ds.session.sessionId, ds]));
  const sent: Array<{ sessionId: string; turnId: string; dispatchAttempt: number }> = [];
  const killed: string[] = [];
  const backingKills: string[] = [];
  const backingKillCalls: Array<{ backend: string; sessionName: string; sessionId: string }> = [];
  const backingTargets: PersistentBackendTarget[] = [];
  const probes: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const retired: Array<{ sessionId: string; turnId: string; dispatchAttempt: number }> = [];
  const recovery = createRecovery({
    findSession: (sessionId: string) => sessions.get(sessionId),
    sendExpiry: (ds: FakeSession, message: { turnId: string; dispatchAttempt: number }) => {
      sent.push({
        sessionId: ds.session.sessionId,
        turnId: message.turnId,
        dispatchAttempt: message.dispatchAttempt,
      });
    },
    killWorker: (ds: FakeSession) => {
      killed.push(ds.session.sessionId);
      if (input.killWorker) input.killWorker(ds);
      else ds.worker = null;
    },
    resolveRetiringWorkers: input.resolveRetiringWorkers,
    resolvePersistentScope: (ds: FakeSession) => ds.testPersistentScope ?? 'unknown',
    resolveMissingPersistentScope: () => input.missingPersistentScope ?? 'unknown',
    resolvePersistentTarget: () => input.persistedTarget,
    backendAvailable: (backend: PersistentBackendType) => input.backendAvailable?.(backend) ?? true,
    killPersistent: (backend: string, sessionName: string, sessionId: string, target: PersistentBackendTarget) => {
      backingKills.push(`${backend}:${sessionName}`);
      backingKillCalls.push({ backend, sessionName, sessionId });
      backingTargets.push(target);
      if (input.backingKillError) throw input.backingKillError;
    },
    probePersistent: (backend: PersistentBackendType, sessionName: string) => {
      probes.push(`${backend}:${sessionName}`);
      return input.probe?.(backend, sessionName) ?? 'missing';
    },
    retireDispatch: (sessionId: string, turnId: string, dispatchAttempt: number) => {
      retired.push({ sessionId, turnId, dispatchAttempt });
      return input.retireDispatch?.(sessionId, turnId, dispatchAttempt) ?? true;
    },
    warn: (message: string) => warnings.push(message),
    error: (message: string) => errors.push(message),
  } as any);
  return { recovery, sessions, sent, killed, backingKills, backingKillCalls, backingTargets, probes, retired, warnings, errors };
}

describe('VC meeting runtime lease recovery', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('gates only live receiver A until its exact worker-generation ACK', () => {
    const h = harness({ sessions: [fakeSession()] });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.sent).toEqual([{ sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 1 }]);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
    expect(h.recovery.isBlocked(delivery('session_b', 'member_b'))).toBe(false);

    expect(h.recovery.acknowledge({
      sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 1, workerGeneration: 6,
      disposition: 'queued_removed',
    })).toBe(false);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
    expect(h.recovery.acknowledge({
      sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 1, workerGeneration: 7,
      disposition: 'queued_removed',
    })).toBe(true);
    expect(h.recovery.isBlocked(delivery())).toBe(false);
  });

  it('accepts cli_fenced ACK only when the persisted exact backend probes missing', () => {
    const h = harness({ sessions: [fakeSession({ persistentScope: 'tmux' })] });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.recovery.acknowledge({
      sessionId: 'session_a',
      turnId: 'delivery_a',
      dispatchAttempt: 1,
      workerGeneration: 7,
      disposition: 'cli_fenced',
    })).toBe(true);
    expect(h.probes).toEqual(['tmux:bmx-session_']);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('escalates an unproven cli_fenced ACK and ignores its duplicate until teardown proves missing', async () => {
    let probeState: 'exists' | 'missing' = 'exists';
    const h = harness({
      sessions: [fakeSession({ persistentScope: 'tmux' })],
      probe: () => probeState,
    });
    h.recovery.arm(ref(), 'agent_test');
    const ack = {
      sessionId: 'session_a',
      turnId: 'delivery_a',
      dispatchAttempt: 1,
      workerGeneration: 7,
      disposition: 'cli_fenced' as const,
    };

    expect(h.recovery.acknowledge(ack)).toBe(false);
    expect(h.killed).toEqual(['session_a']);
    expect(h.recovery.snapshot()).toMatchObject([{ phase: 'escalating', timerArmed: true }]);
    expect(h.recovery.acknowledge(ack)).toBe(false);

    probeState = 'missing';
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('never clears while the producer worker process is still live (gate 3: mojo fail-open)', async () => {
    // A mojo-shaped receiver: persistent scope 'unknown', no backend installed,
    // so every pane probe reads `missing` — and a teardown that leaves the
    // worker running (killWorker refuses an unprepared live remote worker,
    // P0-2). Before the producer-liveness gate, allMissing was true and the
    // fence cleared while the producer process kept running: hub replay could
    // then double-deliver.
    const live = fakeSession({ persistentScope: 'unknown' });
    (live.worker as unknown as { exitCode: number | null; signalCode: string | null }).exitCode = null;
    (live.worker as unknown as { exitCode: number | null; signalCode: string | null }).signalCode = null;
    const h = harness({
      sessions: [live],
      backendAvailable: () => false,
      killWorker: () => { /* refused: live remote worker without prepare/commit */ },
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.recovery.acknowledge({
      sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 1,
      workerGeneration: 7, disposition: 'cli_fenced',
    })).toBe(false);
    await vi.advanceTimersByTimeAsync(8_000);

    // Zero surviving panes — but the producer process is alive, so the fence
    // MUST stay gated.
    expect(h.recovery.snapshot()).not.toEqual([]);
    expect(h.errors.some(m => m.includes('worker process still live'))).toBe(true);

    // The retirement backstop finally lands: the process exits, and the next
    // reprobe clears the fence.
    (live.worker as unknown as { exitCode: number | null }).exitCode = 0;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('stays gated when armed AFTER deregistration while a retirement is still dying (round-5 A1)', async () => {
    // The other half of the collision-loser timing: the registry entry is
    // deleted first, the process-only retirement dies asynchronously, and an
    // ambiguous receipt arms the fence in between. findSession resolves
    // nothing, so neither ds nor arm-time capture ever saw the producer — the
    // retiring-worker index is the only remaining reference, and skipping it
    // cleared the fence over a still-live producer.
    const dying = { killed: false, exitCode: null as number | null, signalCode: null as string | null };
    const h = harness({
      sessions: [],                       // registry entry already gone
      backendAvailable: () => false,      // mojo-shaped: no panes to probe
      missingPersistentScope: 'unknown',
      resolveRetiringWorkers: (sessionId: string) =>
        sessionId === 'session_a' ? [dying] : [],
    });
    h.recovery.arm(ref(), 'agent_test');

    // Zero panes and zero registry state — but the producer process from the
    // in-flight retirement is alive, so the fence must stay gated.
    expect(h.recovery.snapshot()).not.toEqual([]);
    expect(h.errors.some(m => m.includes('worker process still live'))).toBe(true);

    // The retirement backstop lands: next reprobe clears.
    dying.exitCode = 0;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('kills and probes a workerless owned pane, unlocking only after authoritative missing', () => {
    const h = harness({
      sessions: [fakeSession({ worker: false, persistentScope: 'tmux' })],
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.killed).toEqual(['session_a']);
    expect(h.backingKills).toEqual(['tmux:bmx-session_']);
    expect(h.probes).toEqual(['tmux:bmx-session_']);
    expect(h.retired).toEqual([{
      sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 1,
    }]);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('keeps a workerless receiver fenced when exact ledger retirement cannot persist', async () => {
    let retirementWorks = false;
    const h = harness({
      sessions: [fakeSession({ worker: false, persistentScope: 'tmux' })],
      retireDispatch: () => retirementWorks,
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.recovery.snapshot()).toMatchObject([{ phase: 'blocked', timerArmed: true }]);
    expect(h.errors.some(message => message.includes('dispatch retirement failed'))).toBe(true);

    retirementWorks = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.retired).toHaveLength(2);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('passes the full receiver session id to ZMX teardown', () => {
    const h = harness({
      sessions: [fakeSession({ worker: false, persistentScope: 'zmx' })],
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.backingKillCalls).toEqual([{
      backend: 'zmx',
      sessionName: 'bmx-session_',
      sessionId: 'session_a',
    }]);
    expect(h.probes).toEqual(['zmx:bmx-session_']);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('tears down an hc receiver on the core its terminal was frozen onto, with the full session id', () => {
    const frozen: PersistentBackendTarget = {
      backendType: 'hc',
      sessionName: 'bmx-session_',
      hcSession: 'botmux',
      socket: '/tmp/vc-hc-frozen/herdr-core/botmux.sock',
    };
    const h = harness({
      sessions: [fakeSession({ worker: false, persistentScope: 'hc' })],
      persistedTarget: frozen,
      probe: backend => backend === 'hc' ? 'unknown' : 'missing',
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.backingKillCalls).toEqual([{ backend: 'hc', sessionName: 'bmx-session_', sessionId: 'session_a' }]);
    expect(h.backingTargets).toEqual([frozen]);
    expect(h.probes).toEqual(['hc:bmx-session_']);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
  });

  it('keeps worker-exit replay gated while its persistent pane exists, without blocking another member', async () => {
    let probeState: 'exists' | 'missing' = 'exists';
    const h = harness({
      sessions: [fakeSession({ worker: false, persistentScope: 'tmux' })],
      probe: () => probeState,
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.recovery.isBlocked(delivery('session_a', 'member_a'))).toBe(true);
    expect(h.recovery.isBlocked(delivery('session_b', 'member_b'))).toBe(false);
    expect(h.recovery.snapshot()).toMatchObject([{ phase: 'blocked', timerArmed: true }]);

    probeState = 'missing';
    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.recovery.isBlocked(delivery('session_a', 'member_a'))).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.recovery.isBlocked(delivery('session_a', 'member_a'))).toBe(false);
  });

  it('probes every deterministic backend when ds is missing and keeps unknown fail-closed', () => {
    const h = harness({
      probe: backend => backend === 'zellij' ? 'unknown' : 'missing',
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.backingKills.map(value => value.split(':')[0])).toEqual(['tmux', 'herdr', 'zellij', 'zmx', 'hc']);
    expect(h.probes.map(value => value.split(':')[0])).toEqual(['tmux', 'herdr', 'zellij', 'zmx', 'hc']);
    expect(h.recovery.snapshot()).toMatchObject([{
      receiverSessionId: 'session_a',
      deliveryKey: 'delivery_a',
      dispatchAttempt: 1,
      phase: 'blocked',
      timerArmed: true,
    }]);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
    expect(h.errors.some(message => message.includes('backing unknown'))).toBe(true);
  });

  it('uses persisted backend type for a missing ds instead of unknown cross-backend probes', () => {
    const h = harness({ missingPersistentScope: 'tmux' });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.backingKills).toEqual(['tmux:bmx-session_']);
    expect(h.probes).toEqual(['tmux:bmx-session_']);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('excludes unavailable backends when a missing ds has no persisted backend type', () => {
    const h = harness({
      backendAvailable: backend => backend === 'tmux',
    });
    h.recovery.arm(ref(), 'agent_test');

    expect(h.backingKills).toEqual(['tmux:bmx-session_']);
    expect(h.probes).toEqual(['tmux:bmx-session_']);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('reprobes an unknown missing-ds fence and unlocks once every available backend is missing', async () => {
    let probeState: 'unknown' | 'missing' = 'unknown';
    const h = harness({ probe: () => probeState });
    h.recovery.arm(ref(), 'agent_test');
    expect(h.recovery.snapshot()).toMatchObject([{ phase: 'blocked', timerArmed: true }]);

    probeState = 'missing';
    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('ignores a late ACK after timeout escalation until teardown probe completes', async () => {
    const h = harness({ sessions: [fakeSession()] });
    h.recovery.arm(ref(), 'agent_test');

    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.killed).toEqual(['session_a']);
    expect(h.recovery.snapshot()).toMatchObject([{ phase: 'escalating', timerArmed: true }]);
    expect(h.recovery.acknowledge({
      sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 1, workerGeneration: 7,
      disposition: 'queued_removed',
    })).toBe(false);
    expect(h.recovery.isBlocked(delivery())).toBe(true);

    await vi.advanceTimersByTimeAsync(7_999);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.killed).toEqual(['session_a', 'session_a']);
    expect(h.recovery.snapshot()).toEqual([]);
  });

  it('keeps the receiver gated across retries when owned backing teardown refuses', async () => {
    const h = harness({
      sessions: [fakeSession({ worker: false, persistentScope: 'tmux' })],
      probe: () => 'exists',
      backingKillError: new Error('native witness changed'),
    });
    h.recovery.arm(ref(), 'agent_test');
    expect(h.recovery.isBlocked(delivery())).toBe(true);
    expect(h.retired).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.backingKills).toEqual(['tmux:bmx-session_', 'tmux:bmx-session_']);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
    expect(h.retired).toEqual([]);
  });

  it('never sends expiry to or accepts proof from a non-exact live worker generation', () => {
    const h = harness({ sessions: [fakeSession({ workerGeneration: 9 })] });
    h.recovery.arm(ref({ workerGeneration: 8 }), 'agent_test');

    expect(h.sent).toEqual([]);
    expect(h.killed).toEqual(['session_a']);
    expect(h.recovery.snapshot()).toMatchObject([{ phase: 'escalating', timerArmed: true }]);
    expect(h.recovery.acknowledge({
      sessionId: 'session_a',
      turnId: 'delivery_a',
      dispatchAttempt: 1,
      workerGeneration: 9,
      disposition: 'queued_removed',
    })).toBe(false);
    expect(h.recovery.isBlocked(delivery())).toBe(true);
  });

  it('does not let an old-attempt ACK release a newer fence on the same stream', () => {
    const h = harness({ sessions: [fakeSession()] });
    h.recovery.arm(ref(), 'agent_test');
    h.recovery.arm(ref({ dispatchAttempt: 2 }), 'agent_test');

    expect(h.recovery.acknowledge({
      sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 1, workerGeneration: 7,
      disposition: 'queued_removed',
    })).toBe(false);
    expect(h.recovery.snapshot()).toMatchObject([{ dispatchAttempt: 2, phase: 'awaiting_ack' }]);
    expect(h.recovery.acknowledge({
      sessionId: 'session_a', turnId: 'delivery_a', dispatchAttempt: 2, workerGeneration: 7,
      disposition: 'queued_removed',
    })).toBe(true);
  });
});

describe('VC meeting persistent scope of a receiver without a live ds', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetHcAvailabilityCache();
  });

  it('keeps an hc-stamped receiver on hc instead of fanning out across every backend', () => {
    vi.spyOn(sessionStore, 'getSession').mockImplementation(sessionId => ({
      sessionId,
      backendType: sessionId === 'hc_row' ? 'hc' : sessionId === 'pty_row' ? 'pty' : undefined,
    }) as any);
    expect(persistentScope.resolveMissing('hc_row')).toBe('hc');
    expect(persistentScope.resolveMissing('pty_row')).toBe('none');
    expect(persistentScope.resolveMissing('legacy_row')).toBe('unknown');
  });

  it('counts hc as reachable only when a usable herdr-core is discoverable', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-vc-hc-'));
    try {
      const bin = join(root, 'herdr-core');
      writeFileSync(bin, '#!/bin/sh\necho "hc 0.1.19"\n', { mode: 0o755 });
      vi.stubEnv('BOTMUX_HC_BIN', bin);
      resetHcAvailabilityCache();
      expect(persistentScope.backendAvailable('hc')).toBe(true);

      vi.stubEnv('BOTMUX_HC_BIN', join(root, 'absent'));
      resetHcAvailabilityCache();
      expect(persistentScope.backendAvailable('hc')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('VC persistent teardown ownership wiring', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses only the owning-row teardown and never falls back after a refusal', () => {
    const ds = fakeSession({ worker: false });
    ds.session.larkAppId = 'agent_test';
    ds.session.nativeStatusRelayWitness = { version: 1 } as DaemonSession['session']['nativeStatusRelayWitness'];
    const target: PersistentBackendTarget = {
      backendType: 'tmux', sessionName: 'bmx-session_', socketName: 'botmux', socketRoot: '/tmp/fixture',
    };
    const refusal = new Error('native witness changed');
    const owned = vi.spyOn(persistentBackend, 'killOwnedPersistentBackendTarget').mockImplementation(() => { throw refusal; });
    const legacy = vi.spyOn(persistentBackend, 'killPersistentBackendTarget').mockImplementation(() => {});

    expect(() => persistentScope.killPersistent(
      'tmux', target.sessionName, ds.session.sessionId, target, ds.session,
    )).toThrow(refusal);
    expect(owned).toHaveBeenCalledExactlyOnceWith(target, ds.session);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('retains the legacy target primitive only when no owning row is available', () => {
    const target: PersistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-session_' };
    const owned = vi.spyOn(persistentBackend, 'killOwnedPersistentBackendTarget');
    const legacy = vi.spyOn(persistentBackend, 'killPersistentBackendTarget').mockImplementation(() => {});
    persistentScope.killPersistent('tmux', target.sessionName, 'session_a', target);
    expect(legacy).toHaveBeenCalledExactlyOnceWith(target, 'session_a');
    expect(owned).not.toHaveBeenCalled();
  });
});
