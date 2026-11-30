import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { applyNativeReasoningObservation } from '../src/core/native-reasoning-observation.js';
import { withCardRuntimeIdentity } from '../src/core/card-runtime-identity.js';
import { buildReplyCardFooter, cardUsageRuntimeSegment } from '../src/im/lark/md-card.js';
import type { NativeReasoningObservation } from '../src/services/native-reasoning-observation.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

const NOW = 1_799_000_000_000;
const SID = 'acp-11111111-2222-4333-8444-555555555555';
const worker = {} as NonNullable<DaemonSession['worker']>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

function makeDaemonSession(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    worker,
    workerGeneration: 4,
    session: {
      sessionId: 'botmux-atomcode-sid',
      cliSessionId: SID,
      cliId: 'atomcode',
      reasoningEffort: 'high',
      workerGeneration: 4,
    },
    ...overrides,
  } as DaemonSession;
}

function wireDaemon(state: DaemonSession) {
  const patched: ReturnType<typeof withCardRuntimeIdentity>[] = [];
  const handle = loadWorkerPoolMessageHandlers(['native_reasoning', 'active_runtime', 'local_process_attestation'], {
    ds: state,
    worker,
    workerGeneration: 4,
    effectiveCliId: 'atomcode',
    applyNativeReasoningObservation,
    scheduleActiveRuntimePatch: () => patched.push(
      withCardRuntimeIdentity(state, { context: null, tokens: null }, 'atomcode'),
    ),
    logger: { warn: vi.fn() },
    t: 'atomcode',
  });
  return { patched, handle };
}

describe('AtomCode runtime and reasoning_observed wiring', () => {
  it('validates worker ACP runtime and reasoning_observed markers strictly for the active atomcode session', async () => {
    const activeRuntimes: unknown[] = [];
    const reasoningObservations: unknown[] = [];
    const scope = {
      lastInitConfig: { cliId: 'atomcode', cliSessionId: SID } as Record<string, unknown>,
      cliAdapter: { runnerFramedInput: true },
      publishActiveRuntime: (runtime: unknown) => activeRuntimes.push(runtime),
      publishNativeReasoningObservation: (obs: unknown) => reasoningObservations.push(obs),
      rejectCodexAppControlMarker: vi.fn(),
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker',
      scope,
    );

    // Valid runtime + reasoning_observed markers pass through.
    expect(await handle('runtime', { threadId: SID, model: 'AtomGit-glm5.3-flash', reasoningEffort: 'high' })).toBe(true);
    expect(await handle('runtime', { threadId: SID, model: 'AtomGit-qwen3.8-27b' })).toBe(true);
    expect(await handle('reasoning_observed', { nativeSessionId: SID, reasoningEffort: 'high' })).toBe(true);
    expect(await handle('reasoning_observed', { nativeSessionId: SID, reasoningEffort: null })).toBe(true);
    expect(activeRuntimes).toEqual([
      { model: 'AtomGit-glm5.3-flash', reasoningEffort: 'high' },
      { model: 'AtomGit-qwen3.8-27b' },
    ]);
    expect(reasoningObservations).toEqual([
      { cliId: 'atomcode', nativeSessionId: SID, reasoningEffort: 'high', source: 'acp-config' },
      { cliId: 'atomcode', nativeSessionId: SID, reasoningEffort: null, source: 'acp-config' },
    ]);

    // Foreign session, oversized model, non-canonical effort ('off'), and non-framed adapters fail closed.
    expect(await handle('runtime', { threadId: 'acp-foreign', model: 'foreign' })).toBe(false);
    expect(await handle('runtime', { threadId: SID, model: 'm'.repeat(257) })).toBe(false);
    expect(await handle('runtime', { threadId: SID, model: 'AtomGit-glm5.3-flash', reasoningEffort: 'off' })).toBe(false);
    expect(await handle('reasoning_observed', { nativeSessionId: 'acp-foreign', reasoningEffort: 'high' })).toBe(false);
    expect(await handle('reasoning_observed', { nativeSessionId: SID, reasoningEffort: 'off' })).toBe(false);

    scope.lastInitConfig = { cliId: 'atomcode' };
    expect(await handle('runtime', { threadId: '', model: 'no-session' })).toBe(false);
    expect(await handle('reasoning_observed', { nativeSessionId: '', reasoningEffort: 'high' })).toBe(false);

    scope.lastInitConfig = { cliId: 'atomcode', cliSessionId: SID };
    scope.cliAdapter.runnerFramedInput = false;
    expect(await handle('runtime', { threadId: SID, model: 'untrusted' })).toBe(false);
    expect(await handle('reasoning_observed', { nativeSessionId: SID, reasoningEffort: 'high' })).toBe(false);
    expect(activeRuntimes).toHaveLength(2);
    expect(reasoningObservations).toHaveLength(2);
  });

  it('projects ACP runtime model and effort onto Feishu cards and never leaks launch or stale snapshot effort', () => {
    const state = makeDaemonSession();
    const { patched, handle } = wireDaemon(state);

    // AtomCode is ACP-only (strict effort): before ACP reports, do not fabricate effort from saved launch config.
    const preHandshake = withCardRuntimeIdentity(
      state,
      { context: null, tokens: null, reasoningEffort: 'stale-snapshot-effort' },
      'atomcode',
    );
    expect(preHandshake.reasoningEffort).toBeUndefined();
    expect(preHandshake.reasoningEffortSource).toBeUndefined();

    // ACP handshake publishes active model + selected effort.
    handle({ type: 'active_runtime', model: 'AtomGit-glm5.3-flash', reasoningEffort: 'max' });
    handle({
      type: 'native_reasoning',
      cliId: 'atomcode',
      nativeSessionId: SID,
      reasoningEffort: 'max',
      source: 'acp-config',
      model: 'must-not-override-model',
    });
    const observedCard = patched.at(-1)!;
    expect(observedCard).toMatchObject({
      model: 'AtomGit-glm5.3-flash',
      reasoningEffort: 'max',
      reasoningEffortSource: 'selected',
    });
    expect(cardUsageRuntimeSegment(observedCard, 'zh')).toBe('**AtomGit-glm5.3-flash**\u00a0max（已选）');
    expect(buildReplyCardFooter({ usage: observedCard })?.content).toContain('AtomGit-glm5.3-flash');

    // Switching ACP reasoning_effort to 'off' clears activeReasoningEffort and emits reasoningEffort=null,
    // suppressing both the saved launch fallback 'high' and any stale snapshot reasoningEffort.
    handle({ type: 'active_runtime', model: 'AtomGit-qwen3.8-27b', reasoningEffort: null });
    handle({
      type: 'native_reasoning',
      cliId: 'atomcode',
      nativeSessionId: SID,
      reasoningEffort: null,
      source: 'acp-config',
    });
    const clearedCard = withCardRuntimeIdentity(
      state,
      { context: null, tokens: null, reasoningEffort: 'stale-snapshot-effort' },
      'atomcode',
    );
    expect(clearedCard.model).toBe('AtomGit-qwen3.8-27b');
    expect(clearedCard.reasoningEffort).toBeUndefined();
    expect(cardUsageRuntimeSegment(clearedCard, 'zh')).toBe('**AtomGit-qwen3.8-27b**');
  });

  it('rejects non-acp-config sources, foreign sessions, and clears both active and observed effort on generation advance', () => {
    const state = makeDaemonSession({
      activeModel: 'AtomGit-glm5.3-flash',
      activeReasoningEffort: 'max',
      localProcessAttestation: { cliSpawnGeneration: 1 } as DaemonSession['localProcessAttestation'],
    });
    const source = { worker, workerGeneration: 4, cliId: 'atomcode' };
    const base: NativeReasoningObservation = {
      cliId: 'atomcode',
      nativeSessionId: SID,
      reasoningEffort: 'high',
      source: 'acp-config',
      cliSpawnGeneration: 1,
    };

    expect(applyNativeReasoningObservation(state, { ...base, source: 'native-settings' }, source)).toBe(false);
    expect(applyNativeReasoningObservation(state, { ...base, source: 'native-summary' }, source)).toBe(false);
    expect(applyNativeReasoningObservation(state, { ...base, nativeSessionId: 'acp-foreign' }, source)).toBe(false);
    expect(applyNativeReasoningObservation(state, base, { ...source, workerGeneration: 3 })).toBe(false);
    expect(state.nativeReasoningObservation).toBeUndefined();

    expect(applyNativeReasoningObservation(state, base, source)).toBe(true);
    expect(withCardRuntimeIdentity(state, { context: null, tokens: null }, 'atomcode').reasoningEffort).toBe('high');

    // Advancing cliSpawnGeneration retires BOTH nativeReasoningObservation and Gen-1 activeReasoningEffort,
    // and never resurrects the saved launch default onto the card.
    const { handle, patched } = wireDaemon(state);
    handle({ type: 'local_process_attestation', cliSpawnGeneration: 2 });
    expect(state.nativeReasoningObservation).toBeUndefined();
    expect(state.activeReasoningEffort).toBeUndefined();
    expect(withCardRuntimeIdentity(state, { context: null, tokens: null }, 'atomcode').reasoningEffort).toBeUndefined();
    expect(patched.at(-1)?.reasoningEffort).toBeUndefined();
    expect(applyNativeReasoningObservation(state, base, source)).toBe(false);

    // Even when only activeReasoningEffort was populated (without nativeReasoningObservation),
    // a fresh spawn generation still clears it and schedules a card refresh.
    const activeOnlyState = makeDaemonSession({
      activeModel: 'AtomGit-glm5.3-flash',
      activeReasoningEffort: 'max',
      localProcessAttestation: { cliSpawnGeneration: 1 } as DaemonSession['localProcessAttestation'],
    });
    const activeOnlyWire = wireDaemon(activeOnlyState);
    activeOnlyWire.handle({ type: 'local_process_attestation', cliSpawnGeneration: 2 });
    expect(activeOnlyState.activeReasoningEffort).toBeUndefined();
    expect(activeOnlyWire.patched).toHaveLength(1);
    expect(activeOnlyWire.patched[0]?.reasoningEffort).toBeUndefined();
  });

  it('retires the previous generation activeModel on a fresh atomcode spawn when the new runner first resume reports no model', () => {
    // Cross-generation shape from review P2: gen-1 already observed a live
    // model on ds.activeModel. A respawned runner owns a fresh
    // AtomcodeAcpSession whose first empty resume (no model option) skips
    // onRuntime (pinned by the no-model-config ACP test), so no runtime clear
    // reaches the daemon. The cliSpawnGeneration boundary must retire the
    // stale model itself; the card may fall back to the frozen launch model
    // but must never keep the previous generation's observed model.
    const state = makeDaemonSession({
      session: {
        sessionId: 'botmux-atomcode-sid',
        cliSessionId: SID,
        cliId: 'atomcode',
        reasoningEffort: 'high',
        workerGeneration: 4,
        model: 'launch-model',
      },
      activeModel: 'previous-spawn-model',
      activeReasoningEffort: 'high',
      localProcessAttestation: { cliSpawnGeneration: 1 } as DaemonSession['localProcessAttestation'],
    });
    const wire = wireDaemon(state);

    wire.handle({ type: 'local_process_attestation', cliSpawnGeneration: 2 });

    expect(state.activeModel).toBeUndefined();
    expect(state.activeReasoningEffort).toBeUndefined();
    const retiredCard = wire.patched.at(-1)!;
    expect(retiredCard.model).toBe('launch-model');
    expect(retiredCard.reasoningEffort).toBeUndefined();
    expect(cardUsageRuntimeSegment(retiredCard, 'zh')).toBe('**launch-model**');

    // The new generation's first ACP runtime reading repopulates the card.
    wire.handle({ type: 'active_runtime', model: 'AtomGit-qwen3.8-27b', reasoningEffort: 'high' });
    expect(state.activeModel).toBe('AtomGit-qwen3.8-27b');
    expect(wire.patched.at(-1)?.model).toBe('AtomGit-qwen3.8-27b');
    expect(cardUsageRuntimeSegment(wire.patched.at(-1)!, 'zh').startsWith('**AtomGit-qwen3.8-27b**')).toBe(true);
  });

  it('recovers the card on a replacement worker generation when the surviving runner replays its warm-turn snapshot', async () => {
    // Persistent-backend worker replacement (tmux/zellij family):
    // setupWorkerHandlers clears ds runtime state for workerGeneration 5 while
    // the original runner and its warm ACP connection survive. The runner's
    // warm-turn replay emits the unchanged snapshot again; the NEW worker's
    // marker dedupe is empty, so the markers must validate against W2 and
    // repopulate the gen-5 daemon state and the final card.
    const worker2 = {} as NonNullable<DaemonSession['worker']>;
    const state = makeDaemonSession({
      worker: worker2,
      workerGeneration: 5,
      session: {
        sessionId: 'botmux-atomcode-sid',
        cliSessionId: SID,
        cliId: 'atomcode',
        reasoningEffort: 'high',
        workerGeneration: 5,
        model: 'launch-model',
      },
    });
    // Mirror setupWorkerHandlers' generation-bound runtime clear.
    state.activeModel = undefined;
    state.activeReasoningEffort = undefined;
    state.nativeReasoningObservation = undefined;

    const patched: ReturnType<typeof withCardRuntimeIdentity>[] = [];
    const handlePool = loadWorkerPoolMessageHandlers(['active_runtime', 'native_reasoning'], {
      ds: state,
      worker: worker2,
      workerGeneration: 5,
      effectiveCliId: 'atomcode',
      applyNativeReasoningObservation,
      scheduleActiveRuntimePatch: () => patched.push(
        withCardRuntimeIdentity(state, { context: null, tokens: null }, 'atomcode'),
      ),
      logger: { warn: vi.fn() },
      t: 'atomcode',
    });

    const handleMarker = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker',
      {
        lastInitConfig: { cliId: 'atomcode', cliSessionId: SID } as Record<string, unknown>,
        cliAdapter: { runnerFramedInput: true },
        // Forward the worker's IPC publishes straight into the gen-5 daemon
        // handlers to exercise marker validation -> pool state -> card projection.
        publishActiveRuntime: (runtime: unknown) =>
          handlePool({ type: 'active_runtime', ...(runtime as Record<string, unknown>) }),
        publishNativeReasoningObservation: (observation: unknown) =>
          handlePool({ type: 'native_reasoning', ...(observation as Record<string, unknown>) }),
        rejectCodexAppControlMarker: vi.fn(),
      },
    );

    // The surviving runner's warm-turn replay markers (covered end-to-end in
    // atomcode-runner.test.ts) arrive at the replacement worker.
    expect(await handleMarker('runtime', { threadId: SID, model: 'codingplan/glm-5', reasoningEffort: 'high' })).toBe(true);
    expect(await handleMarker('reasoning_observed', { nativeSessionId: SID, reasoningEffort: 'high' })).toBe(true);

    expect(state.activeModel).toBe('codingplan/glm-5');
    expect(state.activeReasoningEffort).toBe('high');
    const card = patched.at(-1)!;
    expect(card.model).toBe('codingplan/glm-5');
    expect(card.reasoningEffort).toBe('high');
    expect(card.reasoningEffortSource).toBe('selected');
    expect(cardUsageRuntimeSegment(card, 'zh')).toContain('glm-5');
  });
});
