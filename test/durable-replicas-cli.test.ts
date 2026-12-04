import { describe, expect, it } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableReplicaPoolRegistry } from '../src/services/durable-replica-pool.js';
import {
  executeDurableReplicasCommand,
  isReplicasTimeoutResult,
  parseDurableReplicasArgs,
  runDurableReplicasCommand,
  teardownReplicasRuntime,
} from '../src/cli/durable-replicas.js';

describe('botmux replicas CLI', () => {
  it('parses list, drain, and resume arguments with strict validation', () => {
    expect(parseDurableReplicasArgs(['list', '--bot', 'cli_abc123', '--json'])).toEqual({
      action: 'list',
      larkAppId: 'cli_abc123',
      json: true,
    });
    expect(parseDurableReplicasArgs([
      'drain', 'pod-a', '--reason', 'rolling upgrade', '--actor', 'ci-bot',
      '--wait', '--timeout', '90', '--poll-ms', '250', '--json',
    ])).toEqual({
      action: 'drain',
      replicaId: 'pod-a',
      reason: 'rolling upgrade',
      actor: 'ci-bot',
      wait: true,
      timeoutSec: 90,
      pollMs: 250,
      json: true,
    });
    expect(parseDurableReplicasArgs(['resume', 'pod-a'])).toEqual({
      action: 'resume',
      replicaId: 'pod-a',
      json: false,
    });

    expect(() => parseDurableReplicasArgs([])).toThrow(/usage:/);
    expect(() => parseDurableReplicasArgs(['list', '--wait'])).toThrow(/only valid for drain/);
    expect(() => parseDurableReplicasArgs(['resume', 'pod-a', '--timeout', '10'])).toThrow(/only valid for drain/);
    expect(() => parseDurableReplicasArgs(['drain'])).toThrow(/exactly one/);
    expect(() => parseDurableReplicasArgs(['drain', 'bad::id'])).toThrow(/replicaId/);
    expect(() => parseDurableReplicasArgs(['list', '--bot', 'not_a_lark_app'])).toThrow(/Lark app id/);
  });

  it('lists replicas as table or JSON and executes drain/resume mutations', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'seed', now: () => now, ttlMs: 30_000 });
    await reg.publishBotNode({
      replicaId: 'pod-1',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 4,
      activeTurns: 1,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    await reg.publishBotNode({
      replicaId: 'pod-2',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    const listText = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['list']),
      { store, now: () => now },
    );
    expect(listText.exitCode).toBe(0);
    expect(listText.output).toContain('Replicas: 2/2 online');
    expect(listText.output).toContain('Recommended target: pod-2');
    expect(listText.output).toContain('pod-2 *');

    const listJson = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['list', '--json']),
      { store, now: () => now },
    );
    expect(JSON.parse(listJson.output)).toMatchObject({
      ok: true,
      recommendedTarget: 'pod-2',
      summary: { total: 2, online: 2 },
    });

    const drainRes = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'pod-1', '--reason', 'deploy', '--actor', 'ci', '--json']),
      { store, now: () => now },
    );
    expect(drainRes.exitCode).toBe(0);
    expect(JSON.parse(drainRes.output)).toMatchObject({
      ok: true,
      replicaId: 'pod-1',
      control: { mode: 'draining', generation: 1, reason: 'deploy', requestedBy: 'ci' },
    });

    const resumeRes = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['resume', 'pod-1', '--json']),
      { store, now: () => now },
    );
    expect(resumeRes.exitCode).toBe(0);
    expect(JSON.parse(resumeRes.output)).toMatchObject({
      ok: true,
      control: { mode: 'serving', generation: 2 },
    });
    await store.close();
  });

  it('waits until target replica confirms drain and clears work, or fails cleanly on supersede/timeout', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const daemon = createDurableReplicaPoolRegistry({ store, ownerId: 'daemon', now: () => now, ttlMs: 60_000 });
    const otherOp = createDurableReplicaPoolRegistry({ store, ownerId: 'other-op', now: () => now, ttlMs: 60_000 });

    await daemon.publishBotNode({
      replicaId: 'pod-w',
      larkAppId: 'cli_w',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 2,
      activeTurns: 1,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    // 1. Successful --wait: replica confirms gen 1 and drains on poll #2.
    let polls = 0;
    const waited = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'pod-w', '--wait', '--timeout', '30', '--poll-ms', '500', '--json']),
      {
        store,
        now: () => now,
        sleep: async ms => {
          now += ms;
          polls += 1;
          if (polls === 1) {
            await daemon.publishBotNode({
              replicaId: 'pod-w',
              larkAppId: 'cli_w',
              status: 'draining',
              claimPausedReason: 'operator_drain',
              activeSessions: 1,
              activeTurns: 0,
              startedAt: 1_000,
              appliedControlGeneration: 1,
            });
          } else if (polls === 2) {
            await daemon.publishBotNode({
              replicaId: 'pod-w',
              larkAppId: 'cli_w',
              status: 'draining',
              claimPausedReason: 'operator_drain',
              activeSessions: 0,
              activeTurns: 0,
              startedAt: 1_000,
              appliedControlGeneration: 1,
            });
          }
        },
      },
    );
    expect(waited.exitCode).toBe(0);
    const waitedJson = JSON.parse(waited.output) as {
      ok: boolean;
      drained: boolean;
      replicaId: string;
      replica?: {
        drainConfirmed: boolean;
        drained: boolean;
        activeSessions: number;
        activeTurns: number;
      };
    };
    expect(waitedJson).toMatchObject({ ok: true, drained: true, replicaId: 'pod-w' });
    // The command must report success only on the poll where the generation is
    // confirmed AND sessions/turns are zero. The intermediate poll state is
    // already generation-confirmed but still has 1 active session; returning
    // early on drainConfirmed alone would let a CI gate proceed mid-drain.
    expect(waitedJson.replica?.drainConfirmed).toBe(true);
    expect(waitedJson.replica?.drained).toBe(true);
    expect(waitedJson.replica?.activeSessions).toBe(0);
    expect(waitedJson.replica?.activeTurns).toBe(0);

    // 2. Superseded by concurrent resume -> immediate failure with drain_superseded.
    await daemon.publishBotNode({
      replicaId: 'pod-w',
      larkAppId: 'cli_w',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 2,
      activeTurns: 1,
      startedAt: 1_000,
      appliedControlGeneration: 1,
    });
    const superseded = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'pod-w', '--wait', '--timeout', '30', '--poll-ms', '500', '--json']),
      {
        store,
        now: () => now,
        sleep: async ms => {
          now += ms;
          await otherOp.setControlMode({ replicaId: 'pod-w', mode: 'serving', reason: 'abort deploy' });
        },
      },
    );
    expect(superseded.exitCode).toBe(1);
    expect(JSON.parse(superseded.output)).toMatchObject({ ok: false, error: 'drain_superseded' });

    // 3. Timeout when work never finishes.
    const timedOut = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'pod-w', '--wait', '--timeout', '2', '--poll-ms', '1000', '--json']),
      {
        store,
        now: () => now,
        sleep: async ms => { now += ms; },
      },
    );
    expect(timedOut.exitCode).toBe(1);
    expect(JSON.parse(timedOut.output)).toMatchObject({ ok: false, error: 'drain_timeout' });
    await store.close();
  });

  it('fails closed for a control-only replica that never reported node records', async () => {
    let now = 20_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    // No registry node publish: the drain write creates only the control record,
    // so aggregation projects the id as offline/drained without any node evidence.
    const phantom = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'never-registered', '--wait', '--timeout', '1', '--poll-ms', '100', '--json']),
      {
        store,
        now: () => now,
        sleep: async ms => { now += ms; },
      },
    );
    expect(phantom.exitCode).toBe(1);
    const phantomJson = JSON.parse(phantom.output) as {
      ok: boolean;
      error: string;
      replica?: { liveness: string; bots: unknown[]; drainConfirmed: boolean; drained: boolean };
    };
    expect(phantomJson).toMatchObject({ ok: false, error: 'drain_target_not_registered' });
    // The aggregation projection itself still looks offline/drained; the wait
    // gate must refuse that control-only phantom instead of reporting success.
    expect(phantomJson.replica?.liveness).toBe('offline');
    expect(phantomJson.replica?.bots).toEqual([]);
    expect(phantomJson.replica?.drained).toBe(true);

    // Without --wait the control write is still an applied mutation (explicit
    // operator intent); only the wait completion claim is gated on node evidence.
    const writeOnly = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'never-registered', '--json']),
      { store, now: () => now },
    );
    expect(writeOnly.exitCode).toBe(0);
    expect(JSON.parse(writeOnly.output)).toMatchObject({ ok: true, replicaId: 'never-registered', control: { mode: 'draining' } });
    await store.close();
  });

  it('accepts a previously registered replica whose node is an offline tombstone', async () => {
    let now = 30_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const daemon = createDurableReplicaPoolRegistry({ store, ownerId: 'daemon', now: () => now, ttlMs: 60_000 });
    await daemon.publishBotNode({
      replicaId: 'pod-gone',
      larkAppId: 'cli_gone',
      status: 'offline',
      claimPausedReason: 'shutdown',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    const result = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'pod-gone', '--wait', '--timeout', '5', '--poll-ms', '100', '--json']),
      {
        store,
        now: () => now,
        sleep: async ms => { now += ms; },
      },
    );
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.output) as {
      ok: boolean;
      drained: boolean;
      replicaId: string;
      replica?: { liveness: string; bots: unknown[] };
    };
    expect(json).toMatchObject({ ok: true, drained: true, replicaId: 'pod-gone' });
    expect(json.replica?.liveness).toBe('offline');
    expect(json.replica?.bots).toHaveLength(1);
    await store.close();
  });

  it('bounds --timeout across slow in-flight snapshot I/O', async () => {
    const store = new SqliteDurableCoordinationStore(':memory:');
    const daemon = createDurableReplicaPoolRegistry({ store, ownerId: 'daemon', ttlMs: 60_000 });
    await daemon.publishBotNode({
      replicaId: 'pod-slow',
      larkAppId: 'cli_slow',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 1,
      startedAt: Date.now() - 1_000,
      appliedControlGeneration: 0,
    });

    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let firstList = true;
    const slowStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAuxiliaryStates: async (input: Parameters<typeof store.listAuxiliaryStates>[0]) => {
        if (!firstList) {
          await new Promise<void>(resolve => {
            slowTimer = setTimeout(resolve, 2_500);
            slowTimer.unref?.();
          });
        }
        firstList = false;
        return store.listAuxiliaryStates(input);
      },
    });

    const started = Date.now();
    const res = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'pod-slow', '--wait', '--timeout', '1', '--poll-ms', '100', '--json']),
      { store: slowStore },
    );
    const elapsedMs = Date.now() - started;
    if (slowTimer) clearTimeout(slowTimer);
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.output)).toMatchObject({ ok: false, error: 'drain_timeout' });
    expect(elapsedMs).toBeLessThan(1_800);
    await store.close();
  });

  it('classifies timeout results for hard provider teardown', () => {
    const timeout = (error: string) => ({ exitCode: 1, output: '', data: { ok: false, error } });
    expect(isReplicasTimeoutResult(timeout('drain_timeout'))).toBe(true);
    expect(isReplicasTimeoutResult(timeout('drain_target_not_registered'))).toBe(true);
    expect(isReplicasTimeoutResult(timeout('drain_superseded'))).toBe(false);
    expect(isReplicasTimeoutResult(timeout('replica_control_occupied'))).toBe(false);
    expect(isReplicasTimeoutResult({ exitCode: 0, output: '', data: { ok: true } })).toBe(false);
    expect(isReplicasTimeoutResult({ exitCode: 1, output: '', data: null })).toBe(false);
  });

  it('tears down the runtime with terminate on timeout results and close otherwise', async () => {
    const calls: string[] = [];
    const fakeRuntime = {
      close: async () => { calls.push('close'); },
      terminate: () => { calls.push('terminate'); },
    };

    await teardownReplicasRuntime(
      fakeRuntime,
      { exitCode: 1, output: '', data: { ok: false, error: 'drain_timeout' } },
    );
    expect(calls).toEqual(['terminate']);

    calls.length = 0;
    await teardownReplicasRuntime(
      fakeRuntime,
      { exitCode: 1, output: '', data: { ok: false, error: 'drain_target_not_registered' } },
    );
    expect(calls).toEqual(['terminate']);

    calls.length = 0;
    await teardownReplicasRuntime(
      fakeRuntime,
      { exitCode: 0, output: '', data: { ok: true } },
    );
    expect(calls).toEqual(['close']);

    calls.length = 0;
    await teardownReplicasRuntime(fakeRuntime, undefined);
    expect(calls).toEqual(['close']);

    const fallbackRuntime = {
      close: async () => { throw new Error('close failed'); },
      terminate: () => { calls.push('terminate-fallback'); },
    };
    calls.length = 0;
    await teardownReplicasRuntime(
      fallbackRuntime,
      { exitCode: 0, output: '', data: { ok: true } },
    );
    expect(calls).toEqual(['terminate-fallback']);
  });

  it('pins the control-write timeout unknown-outcome fields', async () => {
    const store = new SqliteDurableCoordinationStore(':memory:');
    const daemon = createDurableReplicaPoolRegistry({ store, ownerId: 'daemon', ttlMs: 60_000 });
    await daemon.publishBotNode({
      replicaId: 'pod-ctrl-slow',
      larkAppId: 'cli_ctrl',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      startedAt: Date.now() - 1_000,
      appliedControlGeneration: 0,
    });

    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    const slowStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      acquireSessionLease: async (input: Parameters<typeof store.acquireSessionLease>[0]) => {
        await new Promise<void>(resolve => {
          slowTimer = setTimeout(resolve, 2_500);
          slowTimer.unref?.();
        });
        return store.acquireSessionLease(input);
      },
    });

    const started = Date.now();
    const res = await executeDurableReplicasCommand(
      parseDurableReplicasArgs(['drain', 'pod-ctrl-slow', '--wait', '--timeout', '1', '--poll-ms', '100', '--json']),
      { store: slowStore },
    );
    const elapsedMs = Date.now() - started;
    if (slowTimer) clearTimeout(slowTimer);

    expect(res.exitCode).toBe(1);
    const json = JSON.parse(res.output) as {
      error: string;
      phase?: string;
      outcome?: string;
      verifyWith?: string;
    };
    expect(json).toMatchObject({
      error: 'drain_timeout',
      phase: 'control_write',
      outcome: 'unknown',
      verifyWith: 'botmux replicas list --json',
    });
    expect(elapsedMs).toBeLessThan(1_800);
    await store.close();
  });

  it('blocks session-scoped execution and requires primary coordination mode', async () => {
    await expect(runDurableReplicasCommand(['list'], { isBlockedInSession: true }))
      .rejects.toThrow(/trusted host shell/);
    await expect(runDurableReplicasCommand(['list'], { env: {} }))
      .rejects.toThrow(/BOTMUX_COORDINATION_MODE=primary/);
  });
});
