import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { SessionController } from '../src/core/session-controller.js';
import { withCardRuntimeIdentity, resolveStaleWindowLaunchModel } from '../src/core/card-runtime-identity.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

describe('same-process runtime observation rebind and post-restart card model identity', () => {
  it.each([
    { type: 'active_runtime', model: 'Gemini 4 Carbon (High)', reasoningEffort: null },
    { type: 'pi_transcript_runtime', path: '/tmp/native-1.jsonl', writableTreeRoot: '/tmp/root' },
    { type: 'native_reasoning', nativeSessionId: 'native-1', reasoningEffort: 'high' },
    { type: 'claude_effort', claudeSessionId: 'native-1', reasoningEffort: 'high' },
    { type: 'model_fallback', claudeSessionId: 'native-1', servingModel: 'claude-opus-5' },
    { type: 'codex_service_tier', snapshot: { tier: 'flex' } },
  ] as const)(
    'admits $type from a launcher-bound observer across same-process rebind while fencing unbound and replaced processes',
    payload => {
      const dir = mkdtempSync(join(tmpdir(), 'bmx-runtime-obs-rebind-'));
      const appId = 'cli_obs_rebind_test';
      const store = new SessionContractStore(dir, appId);
      try {
        const ref = { appId, sessionId: 'sess-obs-1' };
        const ds = {
          larkAppId: appId,
          chatId: 'oc_obs',
          session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active' },
          cliReadyGeneration: 0,
        } as DaemonSession;
        const controller = new SessionController(ds, store);
        const worker = controller.bindWorker(1).worker;

        const scope = new WorkerSessionEventScope(ref, worker);
        const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
          workerSessionEventScope: scope,
          isStructuredNoticeProtocolMessage: () => false,
        });

        // 1. Launcher process binding B1 (e.g. systemd-run / launcher wrapper) + settled Turn 1 in ALS.
        const launcher = scope.beginRuntime(undefined, 'physical-cli-1');
        const launcherRuntime = controller.reserveBinding(launcher.bindingId, worker);
        controller.bindRuntime(launcher.bindingId, worker, {
          backend: 'tmux', physicalId: '100:launcher', nativeSessionId: 'native-1', proof: 'process_start',
        });
        scope.assign(launcher.bindingId, launcherRuntime);

        const settledTurn = controller.admitInput('om_turn_1', 1);
        store.bindQueuedExecution(ref, settledTurn, launcherRuntime);
        store.apply(ref, {
          type: 'execution_terminal',
          execution: settledTurn,
          runtime: launcherRuntime,
          status: 'succeeded',
          evidence: 'native_terminal',
        });
        scope.noteAdmission({ ref: settledTurn, runtime: launcherRuntime, phase: 'succeeded' });

        // 2. Worker starts in-process semantic rebind B2 (launcher PID -> real CLI PID), unassigned on worker.
        const rebind = scope.beginRuntime(undefined, launcher.physicalId);
        const pendingWire = scope.run(launcher, () => metadata({ ...payload }), settledTurn);
        expect(pendingWire.sessionContract.scope.runtime).toEqual(launcherRuntime);
        expect(pendingWire.sessionContract.scope.execution).toBeUndefined();
        expect(controller.ingest(pendingWire, worker)).toMatchObject({ kind: 'current' });

        // 3. Daemon commits B2 with continuesBindingId before runtime_binding_reserved reaches worker.
        const realRuntime = controller.reserveBinding(rebind.bindingId, worker);
        controller.bindRuntime(rebind.bindingId, worker, {
          backend: 'tmux', physicalId: '200:real-cli', nativeSessionId: 'native-1', proof: 'process_start',
        }, undefined, launcher.bindingId);

        const olderInFlightWire = scope.run(launcher, () => metadata({ ...payload }), settledTurn);
        const newerInFlightWire = scope.run(launcher, () => metadata({ ...payload }), settledTurn);
        expect(newerInFlightWire.sessionContract.scope.runtime).toEqual(launcherRuntime);
        expect(newerInFlightWire.sessionContract.scope.execution).toBeUndefined();
        expect(controller.ingest(newerInFlightWire, worker)).toMatchObject({ kind: 'current' });
        // Out-of-order observation against the continued live runtime is rejected.
        expect(controller.ingest(olderInFlightWire, worker)).toMatchObject({
          kind: 'reject',
          reason: 'stale_observation_sequence',
        });

        // 4. Worker receives runtime assignment for B2; launcher-bound timer upgrades to realRuntime.
        scope.assign(rebind.bindingId, realRuntime);
        const postAssignWire = scope.run(launcher, () => metadata({ ...payload }), settledTurn);
        expect(postAssignWire.sessionContract.scope.runtime).toEqual(realRuntime);
        expect(postAssignWire.sessionContract.scope.execution).toBeUndefined();
        expect(controller.ingest(postAssignWire, worker)).toMatchObject({ kind: 'current' });

        // 5. Unbound observer (no ALS binding) stays fail-closed.
        const unboundWire = metadata({ ...payload });
        expect(unboundWire.sessionContract.scope.runtime).toBeUndefined();
        expect(controller.ingest(unboundWire, worker)).toMatchObject({
          kind: 'reject',
          reason: 'runtime_scope_missing',
        });

        // 6. Replaced physical CLI process (/restart without continuesBindingId) rejects old process timer.
        const restartOp = controller.beginControl('restart').operation;
        controller.controlStarted(restartOp.operationId);
        const respawn = scope.beginRuntime(restartOp.operationId, 'physical-cli-2');
        const respawnRuntime = controller.reserveBinding(respawn.bindingId, worker);
        controller.bindRuntime(respawn.bindingId, worker, {
          backend: 'tmux', physicalId: '300:respawn-cli', nativeSessionId: 'native-1', proof: 'process_start',
        }, restartOp.operationId);
        scope.assign(respawn.bindingId, respawnRuntime);
        expect(store.read(ref)?.activeRuntime).toEqual(respawnRuntime);

        const staleProcessWire = scope.run(launcher, () => metadata({ ...payload }), settledTurn);
        expect(staleProcessWire.sessionContract.scope.runtime).toEqual(launcherRuntime);
        expect(controller.ingest(staleProcessWire, worker)).toMatchObject({
          kind: 'reject',
          reason: 'stale_runtime_scope',
        });
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('prefers the new launch model over stale/seeded activeModel after /restart until a live turn reports', () => {
    const worker = {} as any;
    const patches: Array<string | undefined> = [];
    const ds: any = {
      worker,
      workerGeneration: 2,
      activeModel: 'Gemini 4 Neon (High)',
      session: {
        sessionId: 's-restart-model',
        cliId: 'antigravity',
        model: 'gemini-4-carbon-high',
        workerGeneration: 2,
      },
    };
    const handle = loadWorkerPoolMessageHandlers(['local_process_attestation', 'active_runtime'], {
      resolveStaleWindowLaunchModel,
      ds,
      worker,
      workerGeneration: 2,
      effectiveCliId: 'antigravity',
      scheduleActiveRuntimePatch: () => {
        patches.push(withCardRuntimeIdentity(ds, { context: null, tokens: null }, 'antigravity').model);
      },
      sessionStore: { updateSession: vi.fn() },
    });

    // Fresh CLI spawn after /botconfig + /restart invalidates pre-restart Neon on cards immediately.
    handle({
      type: 'local_process_attestation',
      backendType: 'tmux',
      credentialIsolated: false,
      cliSpawnGeneration: 2,
      statuslineLaunchGen: 'gen-carbon',
    });
    expect(ds.statuslineActiveModelStale).toBe(true);
    expect(patches.at(-1)).toBe('gemini-4-carbon-high');
    expect(withCardRuntimeIdentity(ds, { context: null, tokens: null }, 'antigravity').model).toBe('gemini-4-carbon-high');

    // Resumed conversation DB seeds historical pre-restart Neon before the first post-restart turn runs.
    handle({ type: 'active_runtime', model: 'Gemini 4 Neon (High)', reasoningEffort: null, seeded: true });
    expect(ds.activeModelFromSeed).toBe(true);
    expect(withCardRuntimeIdentity(ds, { context: null, tokens: null }, 'antigravity').model).toBe('gemini-4-carbon-high');

    // First post-restart turn commits live metadata -> native display model takes over.
    handle({ type: 'active_runtime', model: 'Gemini 4 Carbon (High)', reasoningEffort: null });
    expect(ds.statuslineActiveModelStale).toBe(false);
    expect(ds.activeModelFromSeed).toBe(false);
    expect(withCardRuntimeIdentity(ds, { context: null, tokens: null }, 'antigravity').model).toBe('Gemini 4 Carbon (High)');

    // When no launch model is configured on the session, historical seed remains the fallback.
    const unconfiguredDs: any = {
      activeModel: 'Gemini 4 Neon (High)',
      statuslineActiveModelStale: true,
      activeModelFromSeed: true,
      session: { sessionId: 's-unconfigured', cliId: 'antigravity' },
    };
    expect(withCardRuntimeIdentity(unconfiguredDs, { context: null, tokens: null }, 'antigravity').model).toBe('Gemini 4 Neon (High)');

    // Warm reattach (not stale, not post-spawn seed) keeps the surviving pane's observed model.
    const reattachDs: any = {
      activeModel: 'Claude Opus 5.5 (High)',
      statuslineActiveModelStale: false,
      activeModelFromSeed: false,
      session: { sessionId: 's-reattach', cliId: 'antigravity', model: 'gemini-4-carbon-high' },
    };
    expect(withCardRuntimeIdentity(reattachDs, { context: null, tokens: null }, 'antigravity').model).toBe('Claude Opus 5.5 (High)');
  });

  it('prefers a one-shot spawnModelOverride over the persisted session.model in the stale window', () => {
    // Shared launch-resolution precedence: spawnModelOverride > session.model > initConfig.
    expect(resolveStaleWindowLaunchModel({
      spawnModelOverride: 'new-once', session: { model: 'recorded-old' }, statuslineActiveModelStale: true,
    } as DaemonSession)).toBe('new-once');
    expect(resolveStaleWindowLaunchModel({
      session: { model: 'recorded-old' }, statuslineActiveModelStale: true,
    } as DaemonSession)).toBe('recorded-old');
    expect(resolveStaleWindowLaunchModel({
      session: { model: 'recorded-old' }, initConfig: { model: 'frozen-launch' },
    } as DaemonSession)).toBe('recorded-old');
    // While the stale fence is up the initConfig fallback stays closed, matching
    // resolveExpectedStatuslineModel's compatibility rule.
    expect(resolveStaleWindowLaunchModel({
      session: {}, initConfig: { model: 'frozen-launch' }, statuslineActiveModelStale: true,
    } as DaemonSession)).toBeUndefined();

    // R2 P2 shape: the previous generation's live model already equals the
    // one-shot override, while session.model keeps the older recorded launch.
    const overrideDs: any = {
      activeModel: 'new-once',
      statuslineActiveModelStale: true,
      activeModelFromSeed: true,
      spawnModelOverride: 'new-once',
      session: { sessionId: 's-override-card', cliId: 'antigravity', model: 'recorded-old' },
    };
    expect(withCardRuntimeIdentity(overrideDs, { context: null, tokens: null }, 'antigravity').model).toBe('new-once');

    // Real attestation clause with a genuine model switch: the latched previous
    // model diverges from the override, so the patch fires and the patched card
    // must resolve to the override rather than the stale session.model record.
    const worker = {} as any;
    const patches: Array<string | undefined> = [];
    const ds: any = {
      worker,
      workerGeneration: 2,
      activeModel: 'Gemini 4 Neon (High)',
      spawnModelOverride: 'gemini-4-carbon-high',
      session: { sessionId: 's-override-att', cliId: 'antigravity', model: 'gemini-4-neon-high', workerGeneration: 2 },
    };
    const handle = loadWorkerPoolMessageHandlers(['local_process_attestation'], {
      resolveStaleWindowLaunchModel,
      ds,
      worker,
      workerGeneration: 2,
      effectiveCliId: 'antigravity',
      scheduleActiveRuntimePatch: () => {
        patches.push(withCardRuntimeIdentity(ds, { context: null, tokens: null }, 'antigravity').model);
      },
      sessionStore: { updateSession: vi.fn() },
    });
    handle({
      type: 'local_process_attestation',
      backendType: 'tmux',
      credentialIsolated: false,
      cliSpawnGeneration: 2,
      statuslineLaunchGen: 'gen-override',
    });
    expect(ds.statuslineActiveModelStale).toBe(true);
    expect(patches).toEqual(['gemini-4-carbon-high']);

    // Exact R2 regression shape: activeModel already equals the effective
    // override and differs from the persisted session.model. The shared
    // divergence check must not schedule a patch that would repaint the card
    // with the older session.model. The divergent fixture above is the positive
    // control proving the spy/patch wiring executes.
    const equalWorker = {} as any;
    const patchSpy = vi.fn();
    const equalDs: any = {
      worker: equalWorker,
      workerGeneration: 2,
      activeModel: 'new-once',
      spawnModelOverride: 'new-once',
      session: { sessionId: 's-override-equal', cliId: 'antigravity', model: 'recorded-old', workerGeneration: 2 },
    };
    const equalHandle = loadWorkerPoolMessageHandlers(['local_process_attestation'], {
      resolveStaleWindowLaunchModel,
      ds: equalDs,
      worker: equalWorker,
      workerGeneration: 2,
      effectiveCliId: 'antigravity',
      scheduleActiveRuntimePatch: patchSpy,
      sessionStore: { updateSession: vi.fn() },
    });
    equalHandle({
      type: 'local_process_attestation',
      backendType: 'tmux',
      credentialIsolated: false,
      cliSpawnGeneration: 2,
    });
    expect(equalDs.statuslineActiveModelStale).toBe(true);
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it('keeps the observation sequence watermark continuous on the continued live runtime across reordering', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-runtime-obs-watermark-'));
    const appId = 'cli_obs_watermark';
    const store = new SessionContractStore(dir, appId);
    try {
      const ref = { appId, sessionId: 'sess-watermark-1' };
      const ds = {
        larkAppId: appId,
        chatId: 'oc_watermark',
        session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active' },
        cliReadyGeneration: 0,
      } as DaemonSession;
      const controller = new SessionController(ds, store);
      const worker = controller.bindWorker(1).worker;
      const scope = new WorkerSessionEventScope(ref, worker);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
        workerSessionEventScope: scope,
        isStructuredNoticeProtocolMessage: () => false,
      });

      // Launcher binding R1 with a settled turn captured in the observer ALS.
      const launcher = scope.beginRuntime(undefined, 'physical-cli-wm');
      const launcherRuntime = controller.reserveBinding(launcher.bindingId, worker);
      controller.bindRuntime(launcher.bindingId, worker, {
        backend: 'tmux', physicalId: '100:launcher', nativeSessionId: 'native-wm', proof: 'process_start',
      });
      scope.assign(launcher.bindingId, launcherRuntime);
      const settledTurn = controller.admitInput('om_wm_turn_1', 1);
      store.bindQueuedExecution(ref, settledTurn, launcherRuntime);
      store.apply(ref, {
        type: 'execution_terminal', execution: settledTurn, runtime: launcherRuntime,
        status: 'succeeded', evidence: 'native_terminal',
      });
      scope.noteAdmission({ ref: settledTurn, runtime: launcherRuntime, phase: 'succeeded' });

      // Same-process rebind B2: the predecessor-window wire is minted while B2
      // is still unassigned on the worker, before the daemon commits R2 with
      // the continuation chain and the worker assigns B2 to it.
      const rebind = scope.beginRuntime(undefined, launcher.physicalId);
      const latePredecessorWire = scope.run(launcher, () => metadata({
        type: 'active_runtime', model: 'Old Launcher Model', reasoningEffort: null,
      }), settledTurn);
      expect(latePredecessorWire.sessionContract.scope.runtime).toEqual(launcherRuntime);

      const liveRuntime = controller.reserveBinding(rebind.bindingId, worker);
      controller.bindRuntime(rebind.bindingId, worker, {
        backend: 'tmux', physicalId: '200:real-cli', nativeSessionId: 'native-wm', proof: 'process_start',
      }, undefined, launcher.bindingId);
      scope.assign(rebind.bindingId, liveRuntime);

      // A newer direct live-runtime wire is ingested first (deferred/replayed
      // ordering); its sequence advances the watermark on the live runtime R2.
      const newerLiveWire = scope.run(rebind, () => metadata({
        type: 'active_runtime', model: 'New Live Model', reasoningEffort: null,
      }));
      expect(newerLiveWire.sessionContract.scope.runtime).toEqual(liveRuntime);
      expect(controller.ingest(newerLiveWire, worker)).toMatchObject({ kind: 'current' });

      // The older predecessor-window wire is remapped onto R2 and must be
      // fenced by R2's watermark. Keying the watermark on R1 would admit it
      // and let the stale observation reach the pool handler and clobber state.
      expect(controller.ingest(latePredecessorWire, worker)).toMatchObject({
        kind: 'reject', reason: 'stale_observation_sequence',
      });
      // Duplicate delivery of the same wire is fenced by the same watermark.
      expect(controller.ingest(latePredecessorWire, worker)).toMatchObject({
        kind: 'reject', reason: 'stale_observation_sequence',
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
