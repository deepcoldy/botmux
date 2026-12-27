import { describe, expect, it, vi } from 'vitest';
import {
  TraexAutoModelController,
  traexAutoModelPolicyKey,
  type TraexAutoModelConfig,
  type TraexAutoModelRuntimeState,
} from '../src/services/traex-auto-model.js';

describe('beginTurn proposal atomicity and commitSwitch cross-turn isolation', () => {
  it('keeps quota beginTurn switch proposals side-effect free so a refused switch remains retryable', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      trigger: 'quota',
      models: ['core', 'backup', 'last'],
      queueTimeoutMs: 10_000,
    };
    const controller = new TraexAutoModelController(config);
    expect(controller.beginTurn('turn-1')).toEqual({ kind: 'none' });
    const failed = controller.observeQuotaFailure(
      'turn-1',
      new Map([['core', { depleted: true, resetAtMs: 5_000 }]]),
      1_000,
    );
    expect(failed).toMatchObject({ kind: 'switch', reason: 'quota_exhausted', toModel: 'backup', toIndex: 1 });
    if (failed.kind !== 'switch') throw new Error('expected quota switch');
    expect(controller.commitSwitch(failed, 1_000)).toBe(true);
    controller.markInputSubmitted('turn-1');
    expect(controller.awaitingModelActivity()).toBe(true);

    // Core recovers before turn-2 starts.
    controller.refreshQuotaEvidence(new Map([['core', { depleted: false }]]), 6_000);

    const firstProposal = controller.beginTurn('turn-2');
    expect(firstProposal).toEqual({
      kind: 'switch',
      reason: 'new_turn',
      turnId: 'turn-2',
      fromModel: 'backup',
      toModel: 'core',
      toIndex: 0,
    });

    // Host refuses the proposal: controller must not have adopted turn-2 or cleared turn-1's latch.
    expect(controller.currentTurnId()).toBe('turn-1');
    expect(controller.currentModel()).toBe('backup');
    expect(controller.awaitingModelActivity()).toBe(true);

    // Retrying beginTurn('turn-2') still yields the switch proposal instead of short-circuiting to none.
    const retriedProposal = controller.beginTurn('turn-2');
    expect(retriedProposal).toEqual(firstProposal);

    if (retriedProposal.kind !== 'switch') throw new Error('expected switch proposal');
    expect(controller.commitSwitch(retriedProposal, 6_100)).toBe(true);
    expect(controller.currentTurnId()).toBe('turn-2');
    expect(controller.currentModel()).toBe('core');
    expect(controller.awaitingModelActivity()).toBe(false);
  });

  it('clears previous turn recovery and queue state when quota beginTurn retains the current model', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      trigger: 'quota',
      models: ['core', 'backup', 'last'],
      queueTimeoutMs: 5_000,
    };
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');

    // Simulate access refusal during turn-1 on core, switching to backup and observing a queue there.
    const accessSwitch = controller.observeModelAccessFailure('turn-1', null);
    expect(accessSwitch).toMatchObject({ kind: 'switch', toModel: 'backup', toIndex: 1 });
    if (accessSwitch.kind !== 'switch') throw new Error('expected access switch');
    expect(controller.commitSwitch(accessSwitch, 1_000)).toBe(true);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 2_000, queuePosition: 17 });
    expect(controller.queueObserved()).toBe(true);
    expect(controller.modelAccessRecoveryActive()).toBe(true);

    // Mark core quota-depleted so turn-2 retains backup (toIndex === currentIndex).
    controller.refreshQuotaEvidence(new Map([['core', { depleted: true, resetAtMs: Date.now() + 60_000 }]]));
    expect(controller.beginTurn('turn-2')).toEqual({ kind: 'none' });

    expect(controller.currentTurnId()).toBe('turn-2');
    expect(controller.currentModel()).toBe('backup');
    expect(controller.modelAccessRecoveryActive()).toBe(false);
    expect(controller.queueObserved()).toBe(false);
    expect(controller.capacityCurrentlyBlocking()).toBe(false);
    expect(controller.runtimeState('native').modelAccessRecovery).toBeUndefined();

    // Subsequent turn-2 unavailability must not inherit turn-1's access blocks or queue positions.
    expect(controller.recordUnavailableModel('turn-2')).toBe(true);
    expect(controller.runtimeState('native').modelAccessRecovery).toEqual({
      turnId: 'turn-2',
      blockedModels: ['backup'],
      queuedModels: [],
      queuePositions: [],
    });
  });

  it('reports catalog-eligible modelCount and clears prior turn recovery when quota beginTurn is exhausted', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      trigger: 'quota',
      models: ['core', 'backup', 'removed'],
      queueTimeoutMs: 5_000,
    };
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');
    controller.observeModelCatalog(new Set(['core', 'backup']));
    const future = Date.now() + 60_000;
    controller.refreshQuotaEvidence(new Map([
      ['core', { depleted: true, resetAtMs: future }],
      ['backup', { depleted: true, resetAtMs: future }],
    ]));

    expect(controller.beginTurn('turn-2')).toEqual({
      kind: 'exhausted',
      turnId: 'turn-2',
      model: 'core',
      modelCount: 2,
    });
    expect(controller.currentTurnId()).toBe('turn-2');
    expect(controller.modelAccessRecoveryActive()).toBe(false);
  });

  it('preserves awaitingPreferredModelReset and turn-1 recovery state when capacity beginTurn proposal is refused', () => {
    vi.useFakeTimers();
    try {
      const config: TraexAutoModelConfig = {
        enabled: true,
        models: ['core', 'backup-1', 'backup-2'],
        queueTimeoutMs: 5_000,
        reselectPerTurn: true,
      };
      const controller = new TraexAutoModelController(config);
      controller.beginTurn('turn-1');

      // Core hits 3004 -> advances to backup-1.
      const toB1 = controller.observeCapacityFailure('turn-1', null);
      if (toB1.kind !== 'switch') throw new Error('expected switch to backup-1');
      expect(controller.commitSwitch(toB1)).toBe(true);

      // backup-1 observes real queue evidence, then advances to backup-2.
      const t0 = Date.now();
      controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: t0, queuePosition: 25 });
      vi.advanceTimersByTime(5_000);
      expect(controller.observeCapacityQueue({
        turnId: 'turn-1', queued: true, nowMs: Date.now(), queuePosition: 25,
      }).kind).toBe('load_check');
      const toB2 = controller.resolveModelLoads('turn-1', null);
      if (toB2.kind !== 'switch') throw new Error('expected switch to backup-2');
      expect(controller.commitSwitch(toB2)).toBe(true);

      // backup-2 hits 3004 -> falls back to queued backup-1 with final-wait latch.
      const waitB1 = controller.observeCapacityFailure('turn-1', null);
      expect(waitB1).toMatchObject({ kind: 'switch', reason: 'queued_wait', toModel: 'backup-1' });
      if (waitB1.kind !== 'switch') throw new Error('expected queued_wait switch');
      expect(controller.commitSwitch(waitB1)).toBe(true);

      // Degraded CLI returns to composer (pane no longer queued), but reset latch must stay armed.
      controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, nowMs: Date.now() + 100 });
      expect(controller.capacityCurrentlyBlocking()).toBe(false);
      expect(controller.awaitingPreferredModelReset()).toBe(true);
      expect(controller.modelAccessRecoveryActive()).toBe(true);

      // turn-2 proposes reset to core, then host refuses the switch.
      const proposal = controller.beginTurn('turn-2');
      expect(proposal).toEqual({
        kind: 'switch',
        reason: 'new_turn',
        turnId: 'turn-2',
        fromModel: 'backup-1',
        toModel: 'core',
        toIndex: 0,
      });

      // Because proposal was not committed, the preferred-reset latch and turn-1 recovery state stay intact.
      expect(controller.currentTurnId()).toBe('turn-1');
      expect(controller.currentModel()).toBe('backup-1');
      expect(controller.awaitingPreferredModelReset()).toBe(true);
      expect(controller.runtimeState('native').waitingOnFinalModel).toBe(true);
      expect(controller.modelAccessRecoveryActive()).toBe(true);
      expect(controller.runtimeState('native').modelAccessRecovery?.blockedModels).toEqual(['core', 'backup-2']);

      // Once the host commits the cross-turn reset, it succeeds despite core being blocked in turn-1.
      if (proposal.kind !== 'switch') throw new Error('expected switch');
      expect(controller.commitSwitch(proposal)).toBe(true);
      expect(controller.currentTurnId()).toBe('turn-2');
      expect(controller.currentModel()).toBe('core');
      expect(controller.awaitingPreferredModelReset()).toBe(false);
      expect(controller.modelAccessRecoveryActive()).toBe(false);
      expect(controller.runtimeState('native').modelAccessRecovery).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('unblocks cross-turn catalog_unavailable commit while keeping same-turn access blocks enforced', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      models: ['m0', 'm1'],
      queueTimeoutMs: 5_000,
    };
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');

    // turn-1 marks m0 access-blocked and moves to m1.
    const toM1 = controller.observeModelAccessFailure('turn-1', null);
    expect(toM1).toMatchObject({ kind: 'switch', toModel: 'm1', toIndex: 1 });
    if (toM1.kind !== 'switch') throw new Error('expected switch to m1');
    expect(controller.commitSwitch(toM1, 1_000)).toBe(true);

    // Catalog removes m1, leaving only m0.
    controller.observeModelCatalog(new Set(['m0']));

    // Same-turn catalog_unavailable to m0 must still be rejected because m0 is access-blocked for turn-1.
    const sameTurnCatalog = controller.catalogAdmissionDecision('turn-1');
    expect(sameTurnCatalog).toMatchObject({ kind: 'switch', reason: 'catalog_unavailable', turnId: 'turn-1', toModel: 'm0' });
    if (sameTurnCatalog.kind !== 'switch') throw new Error('expected catalog switch');
    expect(controller.commitSwitch(sameTurnCatalog, 2_000)).toBe(false);
    expect(controller.currentModel()).toBe('m1');

    // Cross-turn catalog_unavailable for turn-2 must commit cleanly and clear turn-1 recovery state.
    const nextTurnCatalog = controller.beginTurn('turn-2');
    expect(nextTurnCatalog).toEqual({
      kind: 'switch',
      reason: 'catalog_unavailable',
      turnId: 'turn-2',
      fromModel: 'm1',
      toModel: 'm0',
      toIndex: 0,
    });
    expect(controller.currentTurnId()).toBe('turn-1');
    if (nextTurnCatalog.kind !== 'switch') throw new Error('expected catalog switch for turn-2');
    expect(controller.commitSwitch(nextTurnCatalog, 3_000)).toBe(true);
    expect(controller.currentModel()).toBe('m0');
    expect(controller.currentTurnId()).toBe('turn-2');
    expect(controller.modelAccessRecoveryActive()).toBe(false);
    expect(controller.runtimeState('native').modelAccessRecovery).toBeUndefined();
  });

  it('clears prior turn queuePositions and access blocks on cross-turn preflight switches', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      models: ['core', 'backup-1', 'backup-2'],
      queueTimeoutMs: 5_000,
      reselectPerTurn: true,
      preflightLoadCheck: true,
      overloadThresholdPercent: 100,
    };
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');

    // turn-1 records queuePosition on core and transitions to backup-1 via capacity timeout.
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 1_000, queuePosition: 42 });
    expect(controller.observeCapacityQueue({
      turnId: 'turn-1', queued: true, nowMs: 6_000, queuePosition: 42,
    }).kind).toBe('load_check');
    const toBackup1 = controller.resolveModelLoads('turn-1', new Map([
      ['core', 150], ['backup-1', 120], ['backup-2', 130],
    ]));
    if (toBackup1.kind !== 'switch') throw new Error('expected switch to backup-1');
    expect(controller.commitSwitch(toBackup1, 6_000)).toBe(true);

    // turn-2 runs preflight_available onto backup-2 without endTurn('turn-1').
    const preflightAvailable = controller.preflightDecision('turn-2', new Map([
      ['core', 180], ['backup-1', 150], ['backup-2', 40],
    ]), { preferFirstModel: true });
    expect(preflightAvailable).toMatchObject({ kind: 'switch', reason: 'preflight_available', toModel: 'backup-2' });
    if (preflightAvailable.kind !== 'switch') throw new Error('expected preflight switch');
    expect(controller.commitSwitch(preflightAvailable, 7_000)).toBe(true);

    // If turn-2 now encounters an access refusal, turn-1's stale queuePosition on core must NOT leak.
    expect(controller.recordUnavailableModel('turn-2')).toBe(true);
    expect(controller.runtimeState('native').modelAccessRecovery).toEqual({
      turnId: 'turn-2',
      blockedModels: ['backup-2'],
      queuedModels: [],
      queuePositions: [],
    });

    // turn-3 runs preflight_lowest_load back onto backup-2 (which was blocked in turn-2).
    const preflightLowest = controller.preflightDecision('turn-3', new Map([
      ['core', 190], ['backup-1', 180], ['backup-2', 120],
    ]), { preferFirstModel: true });
    // Currently on backup-2 so preflight holds; move via observeRunningModel to verify cross-turn commit onto blocked index.
    expect(preflightLowest).toMatchObject({ kind: 'hold', model: 'backup-2' });

    // Start from backup-1 while backup-2 is in turn-2's accessBlockedModels.
    const controller2 = new TraexAutoModelController(config);
    controller2.beginTurn('turn-2');
    const blockCore = controller2.observeModelAccessFailure('turn-2', null);
    if (blockCore.kind !== 'switch') throw new Error('expected switch to backup-1');
    expect(controller2.commitSwitch(blockCore, 1_000)).toBe(true);
    const backToCore = controller2.preflightDecision('turn-3', new Map([
      ['core', 110], ['backup-1', 160], ['backup-2', 170],
    ]), { preferFirstModel: true });
    expect(backToCore).toMatchObject({ kind: 'switch', reason: 'preflight_lowest_load', toModel: 'core', toIndex: 0 });
    if (backToCore.kind !== 'switch') throw new Error('expected preflight_lowest_load switch');
    expect(controller2.commitSwitch(backToCore, 2_000)).toBe(true);
    expect(controller2.currentModel()).toBe('core');
    expect(controller2.currentTurnId()).toBe('turn-3');
    expect(controller2.modelAccessRecoveryActive()).toBe(false);
  });

  it('rejects commitSwitch in quota mode when the target model became quota-blocked before commit', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      trigger: 'quota',
      models: ['core', 'backup'],
      queueTimeoutMs: 5_000,
    };
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');

    const proposal = controller.observeQuotaFailure(
      'turn-1',
      new Map([['core', { depleted: true, resetAtMs: 50_000 }]]),
      10_000,
    );
    expect(proposal).toMatchObject({ kind: 'switch', reason: 'quota_exhausted', toModel: 'backup', toIndex: 1 });
    if (proposal.kind !== 'switch') throw new Error('expected quota switch');

    // Concurrent quota refresh marks backup depleted before the host commits the switch.
    controller.refreshQuotaEvidence(new Map([['backup', { depleted: true, resetAtMs: 20_000 }]]), 10_500);
    expect(controller.commitSwitch(proposal, 11_000)).toBe(false);
    expect(controller.currentModel()).toBe('core');

    // Once backup's reset window passes, commit succeeds.
    expect(controller.commitSwitch(proposal, 20_000)).toBe(true);
    expect(controller.currentModel()).toBe('backup');
  });
});

describe('quota cache expiry, pruning, and malformed restore hardening', () => {
  it('never escalates stale depleted evidence with resetAtMs <= nowMs into a permanent block', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      trigger: 'quota',
      models: ['core', 'backup'],
      queueTimeoutMs: 5_000,
    };
    const controller = new TraexAutoModelController(config);

    // Exact boundary (resetAtMs === nowMs) and already-past (resetAtMs < nowMs) must be ignored.
    controller.refreshQuotaEvidence(new Map([
      ['core', { depleted: true, resetAtMs: 10_000 }],
      ['backup', { depleted: true, resetAtMs: 9_999 }],
    ]), 10_000);

    expect(controller.hasQuotaBlocks(10_000)).toBe(false);
    expect(controller.runtimeState('native', 10_000).quotaBlocks).toEqual([]);
    expect(controller.beginTurn('turn-1')).toEqual({ kind: 'none' });
    expect(controller.currentModel()).toBe('core');

    // Unknown reset time (no resetAtMs) still blocks until explicitly cleared, and future resetAtMs blocks until expiry.
    controller.refreshQuotaEvidence(new Map([
      ['core', { depleted: true }],
      ['backup', { depleted: true, resetAtMs: 20_000 }],
    ]), 10_000);
    expect(controller.runtimeState('native', 10_000).quotaBlocks).toEqual([
      { model: 'core' },
      { model: 'backup', resetAtMs: 20_000 },
    ]);

    // Stale past snapshot for backup at t=25_000 prunes backup instead of turning it permanent.
    controller.refreshQuotaEvidence(new Map([
      ['backup', { depleted: true, resetAtMs: 20_000 }],
    ]), 25_000);
    expect(controller.runtimeState('native', 25_000).quotaBlocks).toEqual([{ model: 'core' }]);
  });

  it('prunes expired quota blocks on hasQuotaBlocks and runtimeState reads', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const config: TraexAutoModelConfig = {
        enabled: true,
        trigger: 'quota',
        models: ['core', 'backup'],
        queueTimeoutMs: 5_000,
      };
      const controller = new TraexAutoModelController(config);
      controller.refreshQuotaEvidence(new Map([
        ['core', { depleted: true, resetAtMs: 5_000 }],
      ]), 1_000);

      expect(controller.hasQuotaBlocks(4_999)).toBe(true);
      expect(controller.runtimeState('native', 4_999).quotaBlocks).toEqual([
        { model: 'core', resetAtMs: 5_000 },
      ]);

      // Zero-arg calls use wall clock and prune automatically once resetAtMs is reached.
      vi.setSystemTime(5_000);
      expect(controller.hasQuotaBlocks()).toBe(false);
      expect(controller.runtimeState('native').quotaBlocks).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores malformed and expired restored.quotaBlocks entries without crashing', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const config: TraexAutoModelConfig = {
        enabled: true,
        trigger: 'quota',
        models: ['core', 'backup', 'last'],
        queueTimeoutMs: 5_000,
      };
      const malformedState = {
        model: 'core',
        waitingOnFinalModel: false,
        policyKey: traexAutoModelPolicyKey(config),
        nativeSessionId: 'native',
        quotaBlocks: [
          null,
          undefined,
          'bad-entry',
          42,
          {},
          { model: 123 },
          { model: 'not-in-pool', resetAtMs: 200_000 },
          { model: 'core', resetAtMs: 100_000 }, // expired at boundary
          { model: 'backup', resetAtMs: 160_000 }, // still active
          { model: 'last' }, // unknown reset window
        ],
      } as unknown as TraexAutoModelRuntimeState;

      const controller = new TraexAutoModelController(config, malformedState);
      expect(controller.hasQuotaBlocks()).toBe(true);
      expect(controller.runtimeState('native').quotaBlocks).toEqual([
        { model: 'backup', resetAtMs: 160_000 },
        { model: 'last' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('preflightDecision catalog-unavailable boundary', () => {
  it.each([
    { preflightLoadCheck: true, expectedReason: 'load_unavailable' as const },
    { preflightLoadCheck: false, expectedReason: 'disabled' as const },
  ])('returns a valid checkedModel when all pool models are excluded from catalog (preflight=$preflightLoadCheck)', ({
    preflightLoadCheck,
    expectedReason,
  }) => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      models: ['core', 'backup'],
      queueTimeoutMs: 5_000,
      reselectPerTurn: true,
      preflightLoadCheck,
    };
    const loads = new Map([['core', 10], ['backup', 20]]);

    const viaCatalog = new TraexAutoModelController(config);
    viaCatalog.observeModelCatalog(new Set(['unrelated-model']));
    const catalogDecision = viaCatalog.preflightDecision('turn-1', loads, { preferFirstModel: true });
    expect(catalogDecision).toEqual({
      kind: 'keep',
      reason: expectedReason,
      model: 'core',
      checkedModel: 'core',
    });

    const viaPruned = new TraexAutoModelController(config);
    viaPruned.observeRunningModel('backup');
    viaPruned.markCatalogPruned(['core', 'backup'], { ...config, models: [], catalogUnavailable: true });
    const prunedDecision = viaPruned.preflightDecision('turn-2', loads, { preferFirstModel: true });
    expect(prunedDecision).toEqual({
      kind: 'keep',
      reason: expectedReason,
      model: 'backup',
      checkedModel: 'backup',
    });
  });
});

describe('observeCapacityQueue non-finite timestamp and clock rollback guards', () => {
  it('ignores non-finite nowMs values so NaN or Infinity cannot bypass timeout or cooldown', () => {
    const config: TraexAutoModelConfig = {
      enabled: true,
      models: ['core', 'backup-1', 'backup-2'],
      queueTimeoutMs: 10_000,
      switchCooldownMs: 60_000,
      reselectPerTurn: false,
    };
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');

    // Open queue window at t=1_000; non-finite observations must not trigger load_check or switch.
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 1_000 })).toEqual({ kind: 'none' });
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: badNow })).toEqual({ kind: 'none' });
    }
    expect(controller.currentModel()).toBe('core');

    // Queue window remained intact and fires cleanly once 10s elapse.
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 11_000 })).toEqual({
      kind: 'load_check',
      turnId: 'turn-1',
    });
    const firstSwitch = controller.resolveModelLoads('turn-1', new Map([['core', 200], ['backup-1', 50]]));
    if (firstSwitch.kind !== 'switch') throw new Error('expected switch to backup-1');
    expect(controller.commitSwitch(firstSwitch, 11_000)).toBe(true);

    // Move to turn-2 (searchingBackups=false) inside the 60s switch cooldown window.
    controller.endTurn('turn-1');
    expect(controller.beginTurn('turn-2')).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 12_000 })).toEqual({ kind: 'none' });
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: badNow })).toEqual({ kind: 'none' });
    }
    // Cooldown still blocks at t=22_000 (only 11s since lastSwitchAtMs=11_000).
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 22_000 })).toEqual({ kind: 'none' });
  });

  it('re-anchors queueSinceMs on clock rollback so queueing recovers within one timeout window', () => {
    const controller = new TraexAutoModelController({
      enabled: true,
      models: ['core', 'backup'],
      queueTimeoutMs: 10_000,
    });
    controller.beginTurn('turn-1');

    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 100_000 })).toEqual({ kind: 'none' });
    // Clock steps backwards by 80s.
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 20_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 29_999 })).toEqual({ kind: 'none' });
    // Fires 10s after the re-anchored rollback time instead of freezing until 110_000.
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 30_000 })).toEqual({
      kind: 'load_check',
      turnId: 'turn-1',
    });
  });

  it('re-anchors progressSinceMs on clock rollback so backup progress still completes in 2s', () => {
    const controller = new TraexAutoModelController({
      enabled: true,
      models: ['core', 'backup-1', 'backup-2'],
      queueTimeoutMs: 30_000,
      switchCooldownMs: 5_000,
    });
    controller.beginTurn('turn-1');
    expect(controller.commitSwitch({
      kind: 'switch',
      reason: 'capacity_timeout',
      turnId: 'turn-1',
      fromModel: 'core',
      toModel: 'backup-1',
      toIndex: 1,
    }, 10_000)).toBe(true);

    // Backup begins progressing at t=100_000, then clock rolls back to t=20_000.
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 100_000 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 20_000 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 21_999 });
    // After 2_000ms from rollback anchor, searchingBackups is cleared (no longer uses 1s backup confirmation).
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 22_000 });

    // Confirm searchingBackups became false: a 1s queue does not trigger load_check, full 30s does.
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 23_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 24_500 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 53_000 })).toEqual({
      kind: 'load_check',
      turnId: 'turn-1',
    });
  });

  it('re-anchors lastSwitchAtMs on clock rollback while preserving the configured cooldown window', () => {
    const controller = new TraexAutoModelController({
      enabled: true,
      models: ['core', 'backup-1', 'backup-2'],
      queueTimeoutMs: 10_000,
      switchCooldownMs: 60_000,
      reselectPerTurn: false,
    });
    controller.beginTurn('turn-1');
    expect(controller.commitSwitch({
      kind: 'switch',
      reason: 'capacity_timeout',
      turnId: 'turn-1',
      fromModel: 'core',
      toModel: 'backup-1',
      toIndex: 1,
    }, 100_000)).toBe(true);

    // Next turn keeps backup-1 with searchingBackups=false and lastSwitchAtMs=100_000.
    controller.endTurn('turn-1');
    expect(controller.beginTurn('turn-2')).toEqual({ kind: 'none' });

    // Clock rolls back 80s to t=20_000; lastSwitchAtMs re-anchors to 20_000.
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 20_000 })).toEqual({ kind: 'none' });
    // After queueTimeoutMs (10s), cooldown still holds (only 10s < 60s elapsed).
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 30_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 79_999 })).toEqual({ kind: 'none' });
    // At 60s from re-anchored rollback time (80_000 instead of 160_000), cooldown lifts.
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 80_000 })).toEqual({
      kind: 'load_check',
      turnId: 'turn-2',
    });
  });
});
